//! The line JSON-RPC client over an SSH attach child.
//!
//! `ssh -T -- host "$HOME/.cottage/bin/cottage-agent" attach --stdio` carries
//! one session. The framing is one JSON value per line, UTF-8, with a hard
//! 64 MiB cap and no chunking, which is the same frame `cottage-agent` reads.
//!
//! One background reader task owns the read half and one writer task owns the
//! write half, so responses and model notifications share a single ordered
//! writer and never split a line. `request` writes an envelope, parks a oneshot
//! by request id, and waits for the reader to answer it within
//! [`REQUEST_TIMEOUT`]. An answer for an id nobody is waiting for is a protocol
//! error; an answer for a request that already timed out is dropped, because
//! the reader cannot tell a slow answer from a duplicate.
//!
//! The reader also serves the local end of the model bridge: an inbound
//! `model.request` runs [`LocalModelHost::stream`] and forwards each event as
//! `model.event`, an inbound `model.cancel` drops that stream, and at most
//! [`MAX_ACTIVE_STREAMS`] streams run at once. A fifth request is refused with
//! one terminal `error` event for its own stream; the first four are untouched.
//! Nothing on this path logs message text or credentials.
//!
//! Wire shape: `cottage-agent` takes `{ "protocol": 1, "client": "cottage",
//! "version": "<app version>" }` for `initialize` and answers
//! `{ protocol, agent, version, capabilities }`. `fs.list` is scoped to a
//! session and takes `{ "session": "<id>", "path": "<relative>" }`, which is
//! why the client carries a session id once the caller has created one.

use std::collections::{HashMap, HashSet};
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::task::{Context, Poll};
use std::time::Duration;

use cottage_security::PermissionMode;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, ReadBuf};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use super::host::validate_alias;
use super::model_host::{
    bridge_error, event_is_terminal, model_event, validate_stream_id, LocalModelHost, ModelRequest,
    MAX_ACTIVE_STREAMS,
};
use super::web_host::{
    validate_web_request_id, web_done_event, web_error_event, LocalWebHost, WebRequest,
    MAX_ACTIVE_WEB_REQUESTS, MAX_WEB_RESPONSE_BYTES, WEB_CANCEL, WEB_REQUEST,
};

/// The protocol version this client speaks.
pub const PROTOCOL_VERSION: u32 = 1;

/// The agent name the helper must report.
pub const AGENT_NAME: &str = "cottage-agent";

/// Hard cap on one framed line, matching `cottage-agent`.
pub const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;

/// How long one request may take before it fails.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// The daemon notification that carries one session event.
pub const SESSION_EVENT: &str = "session.event";

/// Frames that may wait for the writer task.
///
/// The writer drains as fast as the daemon reads. A peer that stops reading must
/// not make the app buffer a model stream without bound: the forwarder awaits
/// capacity, so provider production slows down to what the wire carries.
const WRITER_QUEUE: usize = 64;

/// The answer to `initialize`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct InitializeResult {
    /// The protocol the agent speaks.
    pub protocol: u32,
    /// The agent name; must be [`AGENT_NAME`].
    pub agent: String,
    /// The helper's crate version.
    pub version: String,
    /// What the helper reports it can do.
    #[serde(default)]
    pub capabilities: Capabilities,
}

/// The capabilities `cottage-agent` reports.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
pub struct Capabilities {
    /// Filesystem methods are available.
    #[serde(default)]
    pub fs: bool,
    /// Sessions can be created and listed.
    #[serde(default)]
    pub sessions: bool,
    /// A model bridge is available over this connection.
    #[serde(default)]
    pub model: bool,
    /// Remote rules are available.
    #[serde(default)]
    pub rules: bool,
    /// The daemon runs an agent turn behind the session.
    #[serde(default)]
    pub agent: bool,
}

/// One directory entry from `fs.list`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct FsEntry {
    /// The entry name, without a path.
    pub name: String,
    /// What the entry is.
    pub kind: FsEntryKind,
}

/// The kind `cottage-agent` reports for one entry.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FsEntryKind {
    /// A regular file.
    File,
    /// A directory.
    Dir,
    /// A symbolic link.
    Symlink,
    /// A socket, FIFO, device, or anything else.
    #[serde(other)]
    Other,
}

/// One directory entry from `fs.browse`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct FsBrowseEntry {
    /// The folder name, without a path.
    pub name: String,
    /// The absolute path to that folder.
    pub path: String,
}

/// One `fs.browse` reply: the current host folder, its parent, and its folders.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct FsBrowse {
    /// The absolute canonical folder the listing names.
    pub path: String,
    /// The parent folder, or null at the filesystem root.
    pub parent: Option<String>,
    /// The folders inside it, sorted by name.
    pub entries: Vec<FsBrowseEntry>,
    /// True when the listing hit the daemon's entry cap.
    #[serde(default)]
    pub truncated: bool,
    /// Whether the listed folder itself can be a project root. Older daemons
    /// omit this field; they accepted whatever path the picker sent, so the
    /// default stays true.
    #[serde(default = "default_selectable")]
    pub selectable: bool,
    /// A policy refusal when [`Self::selectable`] is false, or a warning
    /// label (`filesystem_root`, `home_directory`, `above_home`) when a
    /// selectable folder grants broad access.
    #[serde(default)]
    pub reason: Option<String>,
}

fn default_selectable() -> bool {
    true
}

/// One user shell rule, as `rules.list` returns it.
///
/// Scope and the built-in floor never cross the wire: only rules the person
/// can revoke are listed.
#[derive(Clone, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuleView {
    /// The stable id `rules.revoke` takes.
    pub id: String,
    /// The exact argv, joined by one space for display.
    pub pattern: String,
    /// `allow`, `ask`, or `deny`.
    pub effect: String,
    /// Why the rule was added, when the daemon recorded one.
    pub note: Option<String>,
    /// UTC, second precision.
    pub created_at: String,
}

/// The answer to `rules.revoke`.
#[derive(Clone, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
pub struct RuleRevocation {
    /// False for an unknown id or a built-in rule, which never changes.
    pub removed: bool,
    /// Every user rule after the call.
    pub rules: Vec<RuleView>,
}

/// Why a request failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ClientError {
    /// The alias would not be safe as an `ssh` argument.
    InvalidAlias,
    /// The `ssh` child could not be started or lost a stream.
    Spawn {
        /// The operating system message.
        message: String,
    },
    /// The pipe closed before an answer arrived.
    ///
    /// `sent` is true when the request frame may have reached the peer: it was
    /// handed to the writer, or the pipe failed while it was being written. A
    /// caller may retry only when the frame certainly never left, because the
    /// daemon does not deduplicate a repeated write.
    Closed {
        /// Whether the request frame may have reached the peer.
        sent: bool,
    },
    /// A line crossed [`MAX_FRAME_BYTES`].
    TooLarge,
    /// No answer arrived within the request timeout.
    Timeout,
    /// The agent sent a line that is not the expected JSON shape.
    Malformed {
        /// What was wrong, without the raw bytes.
        message: String,
    },
    /// The agent answered, but not with a protocol this client understands.
    Protocol {
        /// What did not match.
        message: String,
    },
    /// The agent answered with an `error` object.
    Remote {
        /// The JSON-RPC error code.
        code: i64,
        /// The message the agent chose.
        message: String,
    },
    /// The transport failed at the operating-system level.
    Transport {
        /// The operating system message.
        message: String,
    },
}

impl ClientError {
    /// Maps an I/O failure, treating a dead endpoint as [`Self::Closed`].
    ///
    /// A read failure ends a request that was already written, and a write
    /// failure may leave a partial frame on the wire, so the closed error says
    /// the frame may have reached the peer.
    fn from_io(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::BrokenPipe
            | io::ErrorKind::UnexpectedEof
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::ConnectionAborted => Self::Closed { sent: true },
            _ => Self::Transport {
                message: error.to_string(),
            },
        }
    }
}

impl std::fmt::Display for ClientError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidAlias => formatter.write_str("invalid SSH host alias"),
            Self::Spawn { message } => write!(formatter, "could not start ssh: {message}"),
            Self::Closed { .. } => formatter.write_str("the remote agent closed the connection"),
            Self::TooLarge => formatter.write_str("the remote agent sent an oversized message"),
            Self::Timeout => formatter.write_str("the remote agent did not answer in time"),
            Self::Malformed { message } => {
                write!(formatter, "the remote agent sent a bad message: {message}")
            }
            Self::Protocol { message } => {
                write!(formatter, "the remote agent is incompatible: {message}")
            }
            Self::Remote { code, message } => write!(
                formatter,
                "the remote agent refused the request ({code}): {message}"
            ),
            Self::Transport { message } => {
                write!(formatter, "the remote connection failed: {message}")
            }
        }
    }
}

impl std::error::Error for ClientError {}

/// A client speaking line JSON-RPC over one attached SSH session.
///
/// Construction needs a Tokio runtime: the reader and writer run as background
/// tasks and stop when this value is dropped.
pub struct AttachClient {
    writer: mpsc::Sender<Value>,
    pending: Arc<Mutex<Pending>>,
    streams: Arc<Mutex<Streams>>,
    host: HostSlot,
    web_host: WebHostSlot,
    /// The reader's frame cap. Production never changes it after construction,
    /// so only a test keeps the handle, to shrink it.
    #[cfg(test)]
    frame_cap: Arc<AtomicUsize>,
    /// Set once the reader or writer stops, so a later request fails fast
    /// instead of waiting out the timeout on a connection that is gone.
    closed: Arc<AtomicBool>,
    next_id: u64,
    timeout: Duration,
    session: SessionSlot,
    conversation: ConversationSlot,
    events: EventSink,
    tasks: Tasks,
}

/// One answer waiting for the reader, keyed by request id.
#[derive(Default)]
struct Pending {
    waiting: HashMap<u64, oneshot::Sender<Result<Value, ClientError>>>,
    /// Ids whose request timed out. A late answer for one is dropped rather
    /// than reported as an unexpected id.
    abandoned: HashSet<u64>,
}

impl Pending {
    fn lock(pending: &Mutex<Self>) -> MutexGuard<'_, Self> {
        pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// The model streams this client is running.
#[derive(Default)]
struct Streams {
    active: HashMap<String, Arc<CancellationToken>>,
    web: HashMap<String, Arc<CancellationToken>>,
}

impl Streams {
    fn lock(streams: &Mutex<Self>) -> MutexGuard<'_, Self> {
        streams
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Releases `id`, but only while it still names `token`, so a reused id
    /// cannot be taken away from a live stream.
    fn release(streams: &Mutex<Self>, id: &str, token: &Arc<CancellationToken>) {
        let mut guard = Self::lock(streams);
        let mine = guard
            .active
            .get(id)
            .is_some_and(|existing| Arc::ptr_eq(existing, token));
        if mine {
            guard.active.remove(id);
        }
    }

    /// Releases one web request slot while it still names `token`.
    fn release_web(streams: &Mutex<Self>, id: &str, token: &Arc<CancellationToken>) {
        let mut guard = Self::lock(streams);
        let mine = guard
            .web
            .get(id)
            .is_some_and(|existing| Arc::ptr_eq(existing, token));
        if mine {
            guard.web.remove(id);
        }
    }
}

/// The local model host, installed once by the app.
type HostSlot = Arc<Mutex<Option<Arc<dyn LocalModelHost>>>>;
/// The local web host, installed once by the app.
type WebHostSlot = Arc<Mutex<Option<Arc<dyn LocalWebHost>>>>;

/// Locks the host slot, recovering from a poisoned lock the way the rest of
/// this module does: the value is a plain handle, so poisoning carries no state.
fn lock_host(
    slot: &Mutex<Option<Arc<dyn LocalModelHost>>>,
) -> MutexGuard<'_, Option<Arc<dyn LocalModelHost>>> {
    slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock_web_host(
    slot: &Mutex<Option<Arc<dyn LocalWebHost>>>,
) -> MutexGuard<'_, Option<Arc<dyn LocalWebHost>>> {
    slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The daemon session this client addresses, shared with the reader.
type SessionSlot = Arc<Mutex<Option<String>>>;
/// The app conversation that owns the remote session, shared with the reader.
type ConversationSlot = Arc<Mutex<Option<String>>>;
/// The sink `session.event` notifications are sent to, shared with the reader.
type EventSink = Arc<Mutex<Option<mpsc::UnboundedSender<Value>>>>;

/// Locks a slot the way this module does and returns the guard.
fn lock_slot<T>(slot: &Mutex<Option<T>>) -> MutexGuard<'_, Option<T>> {
    slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The two background tasks, aborted when the client drops.
struct Tasks {
    reader: JoinHandle<()>,
    writer: JoinHandle<()>,
}

impl AttachClient {
    /// Wraps one connected stream and starts its reader and writer.
    ///
    /// The frame cap is shared with the reader so a test can shrink it after
    /// construction; a real client keeps [`MAX_FRAME_BYTES`].
    pub fn new<S>(stream: S) -> Self
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        Self::with_queue(stream, WRITER_QUEUE)
    }

    /// Wraps one stream with a writer queue of `queue` frames.
    ///
    /// Production always uses [`WRITER_QUEUE`]; the tests shrink it so the
    /// backpressure path is reachable without megabytes of buffering.
    fn with_queue<S>(stream: S, queue: usize) -> Self
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let (read_half, write_half) = tokio::io::split(stream);
        let (writer, frames) = mpsc::channel::<Value>(queue.max(1));
        let pending = Arc::new(Mutex::new(Pending::default()));
        let streams = Arc::new(Mutex::new(Streams::default()));
        let host: HostSlot = Arc::new(Mutex::new(None));
        let web_host: WebHostSlot = Arc::new(Mutex::new(None));
        let session: SessionSlot = Arc::new(Mutex::new(None));
        let conversation: ConversationSlot = Arc::new(Mutex::new(None));
        let events: EventSink = Arc::new(Mutex::new(None));
        let frame_cap = Arc::new(AtomicUsize::new(MAX_FRAME_BYTES));
        let closed = Arc::new(AtomicBool::new(false));

        let writer_task = tokio::spawn(write_loop(
            write_half,
            frames,
            pending.clone(),
            streams.clone(),
            closed.clone(),
        ));
        let reader_task = tokio::spawn(read_loop(
            BufReader::new(read_half),
            pending.clone(),
            writer.clone(),
            streams.clone(),
            host.clone(),
            web_host.clone(),
            session.clone(),
            conversation.clone(),
            events.clone(),
            frame_cap.clone(),
            closed.clone(),
        ));

        Self {
            writer,
            pending,
            streams,
            host,
            web_host,
            #[cfg(test)]
            frame_cap,
            closed,
            next_id: 1,
            timeout: REQUEST_TIMEOUT,
            session,
            conversation,
            events,
            tasks: Tasks {
                reader: reader_task,
                writer: writer_task,
            },
        }
    }
}

impl AttachClient {
    /// Sets the session id that `fs.list` and later methods are scoped to.
    ///
    /// `cottage-agent` refuses `fs.list` without one.
    pub fn set_session(&mut self, session: impl Into<String>) {
        *lock_slot(&self.session) = Some(session.into());
    }

    /// Sets the app conversation that owns this remote session.
    ///
    /// It rewrites the daemon's `conversationId` on every forwarded event, so
    /// the webview stores a remote turn under the conversation it started.
    pub fn set_conversation_id(&mut self, conversation_id: impl Into<String>) {
        *lock_slot(&self.conversation) = Some(conversation_id.into());
    }

    /// Sets the sink that receives this session's `session.event` payloads.
    pub fn set_event_sink(&mut self, sink: mpsc::UnboundedSender<Value>) {
        *lock_slot(&self.events) = Some(sink);
    }

    /// Installs the host that answers inbound `model.request` notifications.
    ///
    /// Without one, every request is answered with one terminal `error` event.
    pub fn set_model_host(&mut self, host: Arc<dyn LocalModelHost>) {
        *lock_host(&self.host) = Some(host);
    }

    /// Installs the host that answers inbound `web.request` notifications.
    ///
    /// Without one, every valid web request gets one fixed error event.
    pub fn set_web_host(&mut self, host: Arc<dyn LocalWebHost>) {
        *lock_web_host(&self.web_host) = Some(host);
    }

    /// Sends `initialize` and verifies the agent and protocol.
    pub async fn initialize(
        &mut self,
        client_version: &str,
    ) -> Result<InitializeResult, ClientError> {
        let result = self
            .request(
                "initialize",
                json!({
                    "protocol": PROTOCOL_VERSION,
                    "client": "cottage",
                    "version": client_version,
                }),
            )
            .await?;
        let result: InitializeResult =
            serde_json::from_value(result).map_err(|_| ClientError::Protocol {
                message: "the initialize result is not the expected shape".into(),
            })?;
        if result.protocol != PROTOCOL_VERSION {
            return Err(ClientError::Protocol {
                message: format!(
                    "the agent speaks protocol {}, this client speaks {PROTOCOL_VERSION}",
                    result.protocol
                ),
            });
        }
        if result.agent != AGENT_NAME {
            return Err(ClientError::Protocol {
                message: "the remote helper is not cottage-agent".into(),
            });
        }
        Ok(result)
    }

    /// Lists one directory in the attached session's workspace.
    pub async fn fs_list(&mut self, path: &str) -> Result<Vec<FsEntry>, ClientError> {
        let mut params = json!({ "path": path });
        if let Some(session) = lock_slot(&self.session).clone() {
            params["session"] = Value::from(session);
        }
        let result = self.request("fs.list", params).await?;
        let listing: Listing =
            serde_json::from_value(result).map_err(|_| ClientError::Malformed {
                message: "the fs.list result is not a list of entries".into(),
            })?;
        Ok(listing.entries)
    }

    /// Lists the folders under one absolute host path for a folder picker.
    ///
    /// An empty path starts at the account home. Unlike `fs.list`, this is not
    /// scoped to a session workspace, and the daemon returns directories only.
    pub async fn fs_browse(&mut self, path: &str) -> Result<FsBrowse, ClientError> {
        let result = self.request("fs.browse", json!({ "path": path })).await?;
        serde_json::from_value(result).map_err(|_| ClientError::Malformed {
            message: "the fs.browse result is not a folder listing".into(),
        })
    }

    /// Opens one session for `conversation_id` on the daemon, seeded with
    /// `history`.
    ///
    /// A `workspace` is sent only when it is present and its trimmed value is
    /// non-empty; omitting it lets the helper open the app-managed folder for
    /// the conversation. An empty history omits the field entirely, which is
    /// the request every older daemon understands. The result carries the new
    /// session id and the canonical workspace the daemon opened; nothing is
    /// scoped to it until [`Self::set_session`] is called with it.
    pub async fn session_create(
        &mut self,
        conversation_id: &str,
        workspace: Option<&str>,
        history: &[super::session::RemoteHistoryMessage],
    ) -> Result<SessionInfo, ClientError> {
        self.session_create_with_controls(conversation_id, workspace, history, None, None)
            .await
    }

    /// Opens one session with optional initial approval and web settings.
    pub async fn session_create_with_controls(
        &mut self,
        conversation_id: &str,
        workspace: Option<&str>,
        history: &[super::session::RemoteHistoryMessage],
        permission_mode: Option<PermissionMode>,
        web_search_enabled: Option<bool>,
    ) -> Result<SessionInfo, ClientError> {
        let mut params = json!({ "conversationId": conversation_id });
        if let Some(workspace) = workspace.filter(|workspace| !workspace.trim().is_empty()) {
            params["workspace"] = Value::from(workspace);
        }
        if !history.is_empty() {
            params["history"] =
                serde_json::to_value(history).map_err(|_| ClientError::Malformed {
                    message: "the history is not a list of messages".into(),
                })?;
        }
        if let Some(mode) = permission_mode {
            params["permissionMode"] = Value::from(mode.as_str());
        }
        if let Some(enabled) = web_search_enabled {
            params["webSearchEnabled"] = Value::from(enabled);
        }
        let result = self.request("session.create", params).await?;
        serde_json::from_value(result).map_err(|_| ClientError::Malformed {
            message: "the session.create result is not a session".into(),
        })
    }

    /// Updates the attached session's approval mode and web setting live.
    pub async fn session_configure(
        &mut self,
        permission_mode: Option<PermissionMode>,
        web_search_enabled: Option<bool>,
    ) -> Result<bool, ClientError> {
        let session = self.require_session()?;
        let mut params = json!({ "session": session });
        if let Some(mode) = permission_mode {
            params["permissionMode"] = Value::from(mode.as_str());
        }
        if let Some(enabled) = web_search_enabled {
            params["webSearchEnabled"] = Value::from(enabled);
        }
        let result = self.request("session.configure", params).await?;
        result
            .get("configured")
            .and_then(Value::as_bool)
            .ok_or_else(|| ClientError::Malformed {
                message: "the session.configure result has no configured flag".into(),
            })
    }

    /// Sends one prompt to the attached session.
    pub async fn send_prompt(&mut self, text: &str) -> Result<bool, ClientError> {
        let session = self.require_session()?;
        let result = self
            .request(
                "session.prompt",
                json!({ "session": session, "text": text }),
            )
            .await?;
        result
            .get("accepted")
            .and_then(Value::as_bool)
            .ok_or_else(|| ClientError::Malformed {
                message: "the session.prompt result has no accepted flag".into(),
            })
    }

    /// Cancels the attached session's current turn.
    pub async fn cancel_prompt(&mut self) -> Result<bool, ClientError> {
        let session = self.require_session()?;
        let result = self
            .request("session.cancel", json!({ "session": session }))
            .await?;
        result
            .get("cancelled")
            .and_then(Value::as_bool)
            .ok_or_else(|| ClientError::Malformed {
                message: "the session.cancel result has no cancelled flag".into(),
            })
    }

    /// Stops the attached session on the daemon.
    pub async fn stop_session(&mut self) -> Result<(), ClientError> {
        let session = self.require_session()?;
        self.request("session.stop", json!({ "session": session }))
            .await?;
        Ok(())
    }

    /// Answers one confirmation the daemon is waiting for.
    ///
    /// `resolved` is false when the request already timed out, was cancelled,
    /// or never existed; the command behind it does not run either way. When
    /// `remember` is true and the request carries exact rules, an approved
    /// command also stores them on the daemon.
    pub async fn approval_reply(
        &mut self,
        request_id: &str,
        approved: bool,
        remember: bool,
    ) -> Result<bool, ClientError> {
        if request_id.trim().is_empty() {
            return Err(ClientError::Protocol {
                message: "the approval request id is empty".into(),
            });
        }
        let session = self.require_session()?;
        let result = self
            .request(
                "session.approval_reply",
                json!({
                    "session": session,
                    "requestId": request_id,
                    "approved": approved,
                    "remember": remember,
                }),
            )
            .await?;
        result
            .get("resolved")
            .and_then(Value::as_bool)
            .ok_or_else(|| ClientError::Malformed {
                message: "the session.approval_reply result has no resolved flag".into(),
            })
    }

    /// Lists every user rule the attached host keeps.
    pub async fn rules_list(&mut self) -> Result<Vec<RuleView>, ClientError> {
        let session = self.require_session()?;
        let result = self
            .request("rules.list", json!({ "session": session }))
            .await?;
        let listing: Rules =
            serde_json::from_value(result).map_err(|_| ClientError::Malformed {
                message: "the rules.list result is not a list of rules".into(),
            })?;
        Ok(listing.rules)
    }

    /// Adds the exact rule for one command and returns every user rule.
    pub async fn rules_add(
        &mut self,
        command: &str,
        effect: &str,
    ) -> Result<Vec<RuleView>, ClientError> {
        if command.trim().is_empty() {
            return Err(ClientError::Protocol {
                message: "the rule command is empty".into(),
            });
        }
        let session = self.require_session()?;
        let result = self
            .request(
                "rules.add",
                json!({ "session": session, "command": command, "effect": effect }),
            )
            .await?;
        let listing: Rules =
            serde_json::from_value(result).map_err(|_| ClientError::Malformed {
                message: "the rules.add result is not a list of rules".into(),
            })?;
        Ok(listing.rules)
    }

    /// Removes one user rule and returns every user rule that remains.
    pub async fn rules_revoke(&mut self, id: &str) -> Result<RuleRevocation, ClientError> {
        if id.trim().is_empty() {
            return Err(ClientError::Protocol {
                message: "the rule id is empty".into(),
            });
        }
        let session = self.require_session()?;
        let result = self
            .request("rules.revoke", json!({ "session": session, "id": id }))
            .await?;
        serde_json::from_value(result).map_err(|_| ClientError::Malformed {
            message: "the rules.revoke result is not a revocation".into(),
        })
    }

    /// The active session id, or a typed error when none is set.
    fn require_session(&self) -> Result<String, ClientError> {
        lock_slot(&self.session)
            .clone()
            .ok_or_else(|| ClientError::Protocol {
                message: "this client has no session to address".into(),
            })
    }

    /// Sends one request and returns its `result`.
    ///
    /// The answer arrives on the reader task, so a model stream can run while
    /// this request waits and neither blocks the other.
    pub async fn request(&mut self, method: &str, params: Value) -> Result<Value, ClientError> {
        if self.closed.load(Ordering::Relaxed) {
            return Err(ClientError::Closed { sent: false });
        }
        let id = self.next_id;
        self.next_id += 1;

        let (sender, receiver) = oneshot::channel();
        Pending::lock(&self.pending).waiting.insert(id, sender);

        let envelope = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        // The writer queue is bounded, so a peer that stopped reading shows up
        // here as a full queue rather than as unbounded memory. Waiting for a
        // slot is subject to the same budget as waiting for the answer.
        match tokio::time::timeout(self.timeout, self.writer.send(envelope)).await {
            Ok(Ok(())) => {
                // The reader may have stopped between the first check and the
                // write; the request would otherwise wait out the timeout. The
                // frame is queued, so the writer may already have flushed it.
                if self.closed.load(Ordering::Relaxed) {
                    Pending::lock(&self.pending).waiting.remove(&id);
                    return Err(ClientError::Closed { sent: true });
                }
            }
            Ok(Err(_)) => {
                // The writer is gone, so the frame never left the queue.
                Pending::lock(&self.pending).waiting.remove(&id);
                return Err(ClientError::Closed { sent: false });
            }
            Err(_) => {
                Pending::lock(&self.pending).waiting.remove(&id);
                return Err(ClientError::Timeout);
            }
        }

        match tokio::time::timeout(self.timeout, receiver).await {
            Ok(Ok(result)) => result,
            // The reader dropped the sender, which only happens when it stops.
            // The frame was already written, so a retry could repeat it.
            Ok(Err(_)) => Err(ClientError::Closed { sent: true }),
            Err(_) => {
                let mut guard = Pending::lock(&self.pending);
                guard.waiting.remove(&id);
                guard.abandoned.insert(id);
                Err(ClientError::Timeout)
            }
        }
    }

    /// The request timeout and frame cap, for tests.
    #[cfg(test)]
    pub(crate) fn with_limits(mut self, timeout: Duration, max_frame: usize) -> Self {
        self.timeout = timeout;
        self.frame_cap.store(max_frame, Ordering::Relaxed);
        self
    }

    /// How many streams are open, for tests.
    #[cfg(test)]
    fn active_streams(&self) -> usize {
        Streams::lock(&self.streams).active.len()
    }

    /// Whether the reader or writer has stopped, for tests.
    #[cfg(test)]
    pub(crate) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Relaxed)
    }
}

impl Drop for AttachClient {
    fn drop(&mut self) {
        self.tasks.reader.abort();
        self.tasks.writer.abort();
        let guard = Streams::lock(&self.streams);
        for token in guard.active.values().chain(guard.web.values()) {
            token.cancel();
        }
    }
}

/// Writes queued values one line at a time.
///
/// One task owns the write half, so two values can never interleave mid-line
/// and the order the client queued them is the order they reach the pipe. It
/// reads from a bounded queue, so a blocked write stops the producers instead of
/// buffering what the peer is not reading.
async fn write_loop<W>(
    mut writer: W,
    mut queue: mpsc::Receiver<Value>,
    pending: Arc<Mutex<Pending>>,
    streams: Arc<Mutex<Streams>>,
    closed: Arc<AtomicBool>,
) where
    W: AsyncWrite + Unpin,
{
    while let Some(value) = queue.recv().await {
        let mut bytes = match serde_json::to_vec(&value) {
            Ok(bytes) => bytes,
            Err(error) => {
                stop_all(
                    &pending,
                    &streams,
                    &closed,
                    ClientError::Malformed {
                        message: error.to_string(),
                    },
                );
                return;
            }
        };
        bytes.push(b'\n');
        if let Err(error) = writer.write_all(&bytes).await {
            stop_all(&pending, &streams, &closed, ClientError::from_io(error));
            return;
        }
        if let Err(error) = writer.flush().await {
            stop_all(&pending, &streams, &closed, ClientError::from_io(error));
            return;
        }
    }
}

/// Reads answers and notifications until the pipe closes.
#[allow(clippy::too_many_arguments)]
async fn read_loop<R>(
    mut reader: BufReader<R>,
    pending: Arc<Mutex<Pending>>,
    writer: mpsc::Sender<Value>,
    streams: Arc<Mutex<Streams>>,
    host: HostSlot,
    web_host: WebHostSlot,
    session: SessionSlot,
    conversation: ConversationSlot,
    events: EventSink,
    frame_cap: Arc<AtomicUsize>,
    closed: Arc<AtomicBool>,
) where
    R: AsyncRead + Unpin,
{
    loop {
        let message = match read_message(&mut reader, frame_cap.load(Ordering::Relaxed)).await {
            Ok(Some(value)) => value,
            Ok(None) => {
                stop_all(
                    &pending,
                    &streams,
                    &closed,
                    ClientError::Closed { sent: true },
                );
                return;
            }
            Err(error) => {
                stop_all(&pending, &streams, &closed, error);
                return;
            }
        };
        if let Err(error) = route(
            message,
            &pending,
            &writer,
            &streams,
            &host,
            &web_host,
            &session,
            &conversation,
            &events,
        )
        .await
        {
            stop_all(&pending, &streams, &closed, error);
            return;
        }
    }
}

/// Routes one decoded line: an answer to a pending request, or a notification.
///
/// An answer for an id nobody is waiting for is a protocol error, because the
/// remote is either confused about this connection or answering something it
/// never received.
#[allow(clippy::too_many_arguments)]
async fn route(
    value: Value,
    pending: &Arc<Mutex<Pending>>,
    writer: &mpsc::Sender<Value>,
    streams: &Arc<Mutex<Streams>>,
    host: &HostSlot,
    web_host: &WebHostSlot,
    session: &SessionSlot,
    conversation: &ConversationSlot,
    events: &EventSink,
) -> Result<(), ClientError> {
    let Some(object) = value.as_object() else {
        return Err(ClientError::Malformed {
            message: "the agent sent a line that is not a JSON object".into(),
        });
    };

    if let Some(method) = object.get("method").and_then(Value::as_str) {
        match method {
            super::model_host::MODEL_REQUEST => {
                let params = object.get("params").cloned().unwrap_or(Value::Null);
                on_model_request(params, writer, streams, host).await;
            }
            super::model_host::MODEL_CANCEL => {
                if let Some(id) = object
                    .get("params")
                    .and_then(|params| params.get("streamId"))
                    .and_then(Value::as_str)
                {
                    on_model_cancel(id, streams);
                }
            }
            WEB_REQUEST => {
                let params = object.get("params").cloned().unwrap_or(Value::Null);
                on_web_request(params, writer, streams, web_host, session).await;
            }
            WEB_CANCEL => {
                let params = object.get("params").cloned().unwrap_or(Value::Null);
                on_web_cancel(params, streams);
            }
            SESSION_EVENT => {
                let params = object.get("params").cloned().unwrap_or(Value::Null);
                on_session_event(params, session, conversation, events);
            }
            // A notification this client does not serve is dropped: it is
            // never answered, so there is nothing to report.
            _ => {}
        }
        return Ok(());
    }

    let Some(raw_id) = object.get("id") else {
        return Err(ClientError::Malformed {
            message: "the agent sent a line with no id and no method".into(),
        });
    };
    let Some(id) = raw_id.as_u64() else {
        return Err(ClientError::Protocol {
            message: "the agent answered a request id this client never sends".into(),
        });
    };

    let mut guard = Pending::lock(pending);
    if let Some(sender) = guard.waiting.remove(&id) {
        drop(guard);
        let result = match (object.get("error"), object.get("result")) {
            (Some(error), _) => Err(ClientError::Remote {
                code: error.get("code").and_then(Value::as_i64).unwrap_or(0),
                message: error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("the request failed")
                    .to_owned(),
            }),
            (None, Some(result)) => Ok(result.clone()),
            (None, None) => Err(ClientError::Malformed {
                message: "the answer has neither a result nor an error".into(),
            }),
        };
        let _ = sender.send(result);
        return Ok(());
    }
    if guard.abandoned.remove(&id) {
        // A request that already timed out: the answer is late, not unexpected.
        return Ok(());
    }
    Err(ClientError::Protocol {
        message: format!("the agent answered unknown request id {id}"),
    })
}

/// Sends one fixed web error event without blocking the reader.
fn refuse_web(writer: &mpsc::Sender<Value>, id: &str, code: &'static str) {
    let frame = web_error_event(id, code);
    match writer.try_send(frame) {
        Ok(()) | Err(mpsc::error::TrySendError::Closed(_)) => {}
        Err(mpsc::error::TrySendError::Full(frame)) => {
            let writer = writer.clone();
            tokio::spawn(async move {
                let _ = writer.send(frame).await;
            });
        }
    }
}

/// Runs one inbound `web.request` on its own task after strict validation.
///
/// A request with a valid id is always answered by one terminal event unless
/// it is cancelled; an invalid id or params never reaches the web backend.
async fn on_web_request(
    params: Value,
    writer: &mpsc::Sender<Value>,
    streams: &Arc<Mutex<Streams>>,
    web_host: &WebHostSlot,
    session: &SessionSlot,
) {
    let named = params
        .get("requestId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let Ok(request) = serde_json::from_value::<WebRequest>(params) else {
        if let Some(id) = named {
            if validate_web_request_id(&id).is_ok() {
                refuse_web(writer, &id, "invalid");
            }
        }
        return;
    };
    if request.validate().is_err() {
        if validate_web_request_id(&request.request_id).is_ok() {
            refuse_web(writer, &request.request_id, "invalid");
        }
        return;
    }
    // Only the session this client is attached to may run web tools. A
    // request naming another session is refused without touching the host.
    if lock_slot(session).as_deref() != Some(request.session.as_str()) {
        refuse_web(writer, &request.request_id, "invalid");
        return;
    }

    let token = Arc::new(CancellationToken::new());
    let refusal = {
        let mut guard = Streams::lock(streams);
        if guard.web.contains_key(&request.request_id) {
            Some("invalid")
        } else if guard.web.len() >= MAX_ACTIVE_WEB_REQUESTS {
            Some("busy")
        } else {
            guard.web.insert(request.request_id.clone(), token.clone());
            None
        }
    };
    if let Some(code) = refusal {
        refuse_web(writer, &request.request_id, code);
        return;
    }

    let host = lock_web_host(web_host).clone();
    let writer = writer.clone();
    let streams = streams.clone();
    tokio::spawn(async move {
        let id = request.request_id.clone();
        let outcome = match host {
            Some(host) => {
                let kind = request.kind.clone();
                let args = request.args.clone();
                let call_token = token.clone();
                let inner = tokio::spawn(async move {
                    if kind == "search" {
                        host.search(args, &call_token).await
                    } else {
                        host.open(args, &call_token).await
                    }
                });
                match inner.await {
                    Ok(result) => result,
                    Err(error) if error.is_panic() => Err("unavailable"),
                    Err(_) => Err("cancelled"),
                }
            }
            None => Err("unavailable"),
        };
        if !token.is_cancelled() {
            let frame = match outcome {
                Ok(response) => match serde_json::to_vec(&response) {
                    Ok(encoded) if encoded.len() <= MAX_WEB_RESPONSE_BYTES => {
                        web_done_event(&id, response)
                    }
                    _ => web_error_event(&id, "too_large"),
                },
                Err(code) => web_error_event(&id, fixed_web_code(code)),
            };
            tokio::select! {
                biased;
                _ = token.cancelled() => {}
                _ = writer.send(frame) => {}
            }
            // On cancellation or send failure, dropping the event is safe: the
            // daemon has already removed its pending id or stopped reading.
        }
        Streams::release_web(&streams, &id, &token);
    });
}

/// Keeps an error code crossing the wire inside the fixed closed set.
fn fixed_web_code(code: &'static str) -> &'static str {
    match code {
        "not_configured" | "signed_out" | "attestation" | "network" | "cancelled"
        | "unavailable" | "busy" | "rejected" | "too_large" | "invalid" | "limit"
        | "not_allowed" | "usage_denied" => code,
        _ => "unavailable",
    }
}

/// Drops one inbound `web.cancel`, cancelling the matching active call.
fn on_web_cancel(params: Value, streams: &Arc<Mutex<Streams>>) {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct CancelParams {
        request_id: String,
    }
    let Ok(params) = serde_json::from_value::<CancelParams>(params) else {
        return;
    };
    if validate_web_request_id(&params.request_id).is_err() {
        return;
    }
    if let Some(token) = Streams::lock(streams).web.remove(&params.request_id) {
        token.cancel();
    }
}

/// Answers a stream that will never run with one terminal error.
///
/// The reader must not wait on writer capacity to refuse a stream: an inbound
/// cancel or a response would queue behind it. The send is inline while the
/// queue has room, which keeps refusals in wire order, and a full queue hands
/// the frame to a short task instead.
fn refuse(writer: &mpsc::Sender<Value>, id: &str, message: &str) {
    let frame = model_event(id, bridge_error(message));
    match writer.try_send(frame) {
        Ok(()) | Err(mpsc::error::TrySendError::Closed(_)) => {}
        Err(mpsc::error::TrySendError::Full(frame)) => {
            let writer = writer.clone();
            tokio::spawn(async move {
                let _ = writer.send(frame).await;
            });
        }
    }
}

/// Runs one inbound `model.request`.
///
/// The host runs on its own task so the reader keeps serving responses. A
/// request that fails validation, or arrives above the stream cap, gets one
/// terminal `error` event and never reaches the host. A request that names a
/// routable stream id is answered even when the rest of its params are
/// malformed, so the daemon's slot is not left waiting for the idle timeout.
async fn on_model_request(
    params: Value,
    writer: &mpsc::Sender<Value>,
    streams: &Arc<Mutex<Streams>>,
    host: &HostSlot,
) {
    let named = params
        .get("streamId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let Ok(request) = serde_json::from_value::<ModelRequest>(params) else {
        // Without a usable id there is no stream to answer; with one, the
        // request still owes that stream exactly one terminal event.
        if let Some(id) = named {
            if validate_stream_id(&id).is_ok() {
                refuse(writer, &id, "the model request is not valid");
            }
        }
        return;
    };
    if let Err(reason) = request.validate() {
        if validate_stream_id(&request.stream_id).is_ok() {
            refuse(writer, &request.stream_id, reason);
        }
        return;
    }

    let token = Arc::new(CancellationToken::new());
    // One lock decides both refusals, so a duplicate id can never take a slot,
    // replace the running token, or slip past the cap: `active` is keyed by id,
    // so an overwrite would keep the length at four while a second provider
    // stream ran, and the older stream could no longer be cancelled.
    let refusal = {
        let mut guard = Streams::lock(streams);
        if guard.active.contains_key(&request.stream_id) {
            Some("the stream id is already active")
        } else if guard.active.len() >= MAX_ACTIVE_STREAMS {
            Some("too many active model streams")
        } else {
            guard
                .active
                .insert(request.stream_id.clone(), token.clone());
            None
        }
    };
    if let Some(reason) = refusal {
        refuse(writer, &request.stream_id, reason);
        return;
    }

    let host = lock_host(host).clone();
    let writer = writer.clone();
    let streams = streams.clone();
    tokio::spawn(async move {
        let id = request.stream_id.clone();
        // The stream runs in its own task so a host that panics cannot take the
        // supervisor with it: the supervisor still owes the daemon one
        // terminal event, whatever happened to the host.
        let inner = tokio::spawn(run_stream(host, request, token.clone(), writer.clone()));
        match inner.await {
            Ok(()) => {}
            Err(error) if error.is_panic() => {
                // A fixed reason: a panic message can carry the transcript.
                let _ = writer
                    .send(model_event(
                        &id,
                        bridge_error("the local model host failed"),
                    ))
                    .await;
            }
            Err(_) => {}
        }
        Streams::release(&streams, &id, &token);
    });
}

/// Pumps one host stream to the writer until it ends or is cancelled.
///
/// Every send awaits capacity, so a peer that stops reading makes the provider
/// slow down instead of the app buffering its output. A cancel wins even over a
/// pending send, so no event is written after the daemon asked the stream to
/// stop.
async fn run_stream(
    host: Option<Arc<dyn LocalModelHost>>,
    request: ModelRequest,
    token: Arc<CancellationToken>,
    writer: mpsc::Sender<Value>,
) {
    let id = request.stream_id.clone();
    let Some(host) = host else {
        let _ = writer
            .send(model_event(
                &id,
                bridge_error("the local app has no model host"),
            ))
            .await;
        return;
    };
    let mut source = host.stream(request).await;
    loop {
        tokio::select! {
            // Cancellation wins even when an event is already ready, so no
            // event is written after the daemon asked the stream to stop.
            biased;
            _ = token.cancelled() => return,
            next = source.next() => match next {
                Some(event) => {
                    let terminal = event_is_terminal(&event);
                    let frame = model_event(&id, event);
                    tokio::select! {
                        biased;
                        _ = token.cancelled() => return,
                        sent = writer.send(frame) => {
                            if sent.is_err() {
                                return;
                            }
                        }
                    }
                    if terminal {
                        return;
                    }
                }
                None => {
                    // A stream that ends without `done` or `error` still owes
                    // the daemon exactly one terminal event.
                    let _ = writer
                        .send(model_event(
                            &id,
                            bridge_error("the local model stream ended without a final event"),
                        ))
                        .await;
                    return;
                }
            },
        }
    }
}

/// Drops one inbound `model.cancel`.
///
/// An unknown or already terminal stream is ignored: the daemon may cancel what
/// it has already given up on, and a notification is never answered.
fn on_model_cancel(id: &str, streams: &Arc<Mutex<Streams>>) {
    if validate_stream_id(id).is_err() {
        return;
    }
    if let Some(token) = Streams::lock(streams).active.remove(id) {
        token.cancel();
    }
}

/// Forwards one inbound `session.event` to the app.
///
/// The daemon tags each event with its own session id as `conversationId`.
/// Only the active session is forwarded, and only after the id is rewritten to
/// the app conversation, so a stale or foreign event can never reach the
/// webview. A malformed event is dropped: a notification is never answered.
fn on_session_event(
    params: Value,
    session: &SessionSlot,
    conversation: &ConversationSlot,
    events: &EventSink,
) {
    let Some(active) = lock_slot(session).clone() else {
        return;
    };
    if params.get("session").and_then(Value::as_str) != Some(active.as_str()) {
        return;
    }
    let Some(mut event) = params.get("event").cloned() else {
        return;
    };
    if !event.get("conversationId").is_some_and(Value::is_string) {
        return;
    }
    let Some(local) = lock_slot(conversation).clone() else {
        return;
    };
    if let Some(object) = event.as_object_mut() {
        object.insert("conversationId".into(), Value::from(local));
    }
    if let Some(sink) = lock_slot(events).clone() {
        // A closed receiver means the forwarder is gone with its entry.
        let _ = sink.send(event);
    }
}

/// Fails every pending request and cancels every stream.
fn stop_all(
    pending: &Arc<Mutex<Pending>>,
    streams: &Arc<Mutex<Streams>>,
    closed: &Arc<AtomicBool>,
    error: ClientError,
) {
    closed.store(true, Ordering::Relaxed);
    let waiting = std::mem::take(&mut Pending::lock(pending).waiting);
    for (_, sender) in waiting {
        let _ = sender.send(Err(error.clone()));
    }
    let (active, web) = {
        let mut guard = Streams::lock(streams);
        (
            std::mem::take(&mut guard.active),
            std::mem::take(&mut guard.web),
        )
    };
    for (_, token) in active.into_iter().chain(web) {
        token.cancel();
    }
}

/// Reads one framed line as JSON without allocating past the cap.
///
/// `Ok(None)` is EOF. A final line without a newline is accepted, so an answer
/// written just before the pipe closed still parses.
async fn read_message<R>(
    reader: &mut BufReader<R>,
    max_frame: usize,
) -> Result<Option<Value>, ClientError>
where
    R: AsyncRead + Unpin,
{
    let mut buffer = Vec::new();
    loop {
        let available = reader.fill_buf().await.map_err(ClientError::from_io)?;
        if available.is_empty() {
            return if buffer.is_empty() {
                Ok(None)
            } else {
                decode(&buffer).map(Some)
            };
        }
        if let Some(newline) = available.iter().position(|byte| *byte == b'\n') {
            if buffer.len() + newline > max_frame {
                return Err(ClientError::TooLarge);
            }
            buffer.extend_from_slice(&available[..newline]);
            reader.consume(newline + 1);
            return decode(&buffer).map(Some);
        }
        if buffer.len() + available.len() > max_frame {
            return Err(ClientError::TooLarge);
        }
        let taken = available.len();
        buffer.extend_from_slice(available);
        reader.consume(taken);
    }
}

/// Decodes one frame body.
fn decode(bytes: &[u8]) -> Result<Value, ClientError> {
    serde_json::from_slice(bytes).map_err(|_| ClientError::Malformed {
        message: "the agent sent a line that is not JSON".into(),
    })
}

/// The `fs.list` result envelope.
#[derive(Deserialize)]
struct Listing {
    entries: Vec<FsEntry>,
}

/// The `rules.list` and `rules.add` result envelope.
#[derive(Deserialize)]
struct Rules {
    rules: Vec<RuleView>,
}

/// One daemon session, as `session.create` returns it.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct SessionInfo {
    pub id: String,
    pub workspace: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub last_active_at: String,
}

/// One attached `ssh` child's stdin and stdout.
pub struct ChildStream {
    /// Owned so `kill_on_drop` tears the ssh process down with the client.
    _child: Child,
    read: ChildStdout,
    write: ChildStdin,
}

impl AsyncRead for ChildStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.read).poll_read(context, buffer)
    }
}

impl AsyncWrite for ChildStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.write).poll_write(context, buffer)
    }

    fn poll_flush(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.write).poll_flush(context)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.write).poll_shutdown(context)
    }
}

/// Starts `cottage-agent attach --stdio` on a host over the system `ssh`.
pub struct SshAttach;

impl SshAttach {
    /// Spawns the attach child and wraps its pipes in an [`AttachClient`].
    ///
    /// The child dies with the client. There is no reconnection in this lane:
    /// if the child closes, the next read reports [`ClientError::Closed`].
    pub fn spawn(alias: &str) -> Result<AttachClient, ClientError> {
        let arguments = attach_arguments(alias)?;
        let mut child = Command::new("ssh")
            .args(&arguments)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            // SSH diagnostics must never fill a pipe nobody drains.
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| ClientError::Spawn {
                message: error.to_string(),
            })?;

        let read = child.stdout.take().ok_or_else(|| ClientError::Spawn {
            message: "the ssh child has no stdout".into(),
        })?;
        let write = child.stdin.take().ok_or_else(|| ClientError::Spawn {
            message: "the ssh child has no stdin".into(),
        })?;
        Ok(AttachClient::new(ChildStream {
            _child: child,
            read,
            write,
        }))
    }
}

/// The argument vector for one attach `ssh` invocation.
///
/// `--` comes before the destination so option parsing stops under a
/// non-permuting getopt too, where an alias followed by `--` would otherwise
/// make the remote shell try to run `--`.
fn attach_arguments(alias: &str) -> Result<Vec<String>, ClientError> {
    validate_alias(alias).map_err(|_| ClientError::InvalidAlias)?;
    Ok([
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "StrictHostKeyChecking=yes",
        "--",
        alias,
        "\"$HOME/.cottage/bin/cottage-agent\" attach --stdio",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::remote::web_host::WEB_EVENT;
    use tokio::io::{AsyncReadExt, DuplexStream};

    fn line(value: Value) -> Vec<u8> {
        let mut bytes = serde_json::to_vec(&value).expect("json");
        bytes.push(b'\n');
        bytes
    }

    fn success(id: Value, result: Value) -> Value {
        json!({ "jsonrpc": "2.0", "id": id, "result": result })
    }

    /// Reads one line without reading ahead, so several lines may already be
    /// pending on the stream when this is called.
    async fn read_one_line(server: &mut DuplexStream) -> String {
        let mut line = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            let read = server.read(&mut byte).await.expect("read");
            assert!(read != 0, "the client closed the connection");
            if byte[0] == b'\n' {
                break;
            }
            line.push(byte[0]);
        }
        String::from_utf8(line).expect("utf8")
    }

    /// Reads one request from the fake server side.
    async fn read_request(server: &mut DuplexStream) -> Value {
        let line = read_one_line(server).await;
        serde_json::from_str(&line).expect("request json")
    }

    fn initialized() -> Value {
        success(
            Value::from(1),
            json!({
                "protocol": 1,
                "agent": "cottage-agent",
                "version": "1.0.0",
                "capabilities": { "fs": true, "sessions": true, "model": false, "rules": false },
            }),
        )
    }

    #[derive(Default)]
    struct TestWebHost {
        calls: AtomicUsize,
        hang: AtomicBool,
    }

    #[async_trait::async_trait]
    impl LocalWebHost for TestWebHost {
        async fn search(
            &self,
            args: Value,
            cancel: &CancellationToken,
        ) -> Result<Value, &'static str> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.hang.load(Ordering::SeqCst) {
                cancel.cancelled().await;
                return Err("cancelled");
            }
            if args.get("query").and_then(Value::as_str) == Some("fail") {
                return Err("network");
            }
            Ok(json!({
                "version": 1,
                "results": [{
                    "title": "T",
                    "url": "https://example.com/",
                    "snippet": "S"
                }]
            }))
        }

        async fn open(
            &self,
            args: Value,
            _cancel: &CancellationToken,
        ) -> Result<Value, &'static str> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(json!({
                "version": 1,
                "url": args.get("url").cloned().unwrap_or(Value::Null),
                "content": "body",
                "truncated": false
            }))
        }
    }

    #[tokio::test]
    async fn initialize_sends_the_documented_shape_and_checks_the_agent() {
        let (stream, mut server) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            let request = read_request(&mut server).await;
            assert_eq!(request["method"], "initialize");
            assert_eq!(request["params"]["protocol"], 1);
            assert_eq!(request["params"]["client"], "cottage");
            assert_eq!(request["params"]["version"], "0.1.0");
            server
                .write_all(&line(initialized()))
                .await
                .expect("answer");
        });

        let mut client = AttachClient::new(stream);
        let result = client.initialize("0.1.0").await.expect("initialize");
        assert_eq!(result.protocol, 1);
        assert_eq!(result.agent, "cottage-agent");
        assert_eq!(result.version, "1.0.0");
        assert!(result.capabilities.fs);
        assert!(!result.capabilities.model);
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn fs_browse_is_not_scoped_to_a_session() {
        let (stream, mut server) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            let request = read_request(&mut server).await;
            assert_eq!(request["method"], "fs.browse");
            assert_eq!(request["params"]["path"], "");
            assert!(request["params"].get("session").is_none());
            server
                .write_all(&line(success(
                    Value::from(1),
                    json!({
                        "path": "/home/reader",
                        "parent": "/home",
                        "entries": [
                            { "name": "work", "path": "/home/reader/work" },
                        ],
                        "truncated": false,
                        "selectable": true,
                        "reason": "home_directory",
                    }),
                )))
                .await
                .expect("answer");
        });

        let mut client = AttachClient::new(stream);
        client.set_session("s1");
        let listing = client.fs_browse("").await.expect("browse");
        assert_eq!(listing.path, "/home/reader");
        assert_eq!(listing.parent.as_deref(), Some("/home"));
        assert_eq!(
            listing.entries,
            vec![FsBrowseEntry {
                name: "work".into(),
                path: "/home/reader/work".into()
            }]
        );
        assert!(!listing.truncated);
        assert!(listing.selectable);
        assert_eq!(listing.reason.as_deref(), Some("home_directory"));

        let legacy: FsBrowse = serde_json::from_value(json!({
            "path": "/home/reader",
            "parent": "/home",
            "entries": [],
            "truncated": false,
        }))
        .expect("older daemon reply");
        assert!(legacy.selectable);
        assert_eq!(legacy.reason, None);
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn fs_list_is_scoped_to_the_session() {
        let (stream, mut server) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            let request = read_request(&mut server).await;
            assert_eq!(request["method"], "fs.list");
            assert_eq!(request["params"]["session"], "s1");
            assert_eq!(request["params"]["path"], ".");
            let result = json!({
                "entries": [
                    { "name": "src", "kind": "dir" },
                    { "name": "main.rs", "kind": "file" },
                    { "name": "link", "kind": "symlink" },
                    { "name": "pipe", "kind": "other" },
                    { "name": "future", "kind": "something-new" },
                ],
            });
            server
                .write_all(&line(success(Value::from(1), result)))
                .await
                .expect("answer");
        });

        let mut client = AttachClient::new(stream);
        client.set_session("s1");
        let entries = client.fs_list(".").await.expect("list");
        assert_eq!(entries.len(), 5);
        assert_eq!(entries[0].name, "src");
        assert_eq!(entries[0].kind, FsEntryKind::Dir);
        assert_eq!(entries[1].kind, FsEntryKind::File);
        assert_eq!(entries[2].kind, FsEntryKind::Symlink);
        assert_eq!(entries[3].kind, FsEntryKind::Other);
        assert_eq!(entries[4].kind, FsEntryKind::Other);
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn a_protocol_mismatch_is_refused() {
        let (stream, mut server) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            let _ = read_request(&mut server).await;
            let mut answer = initialized();
            answer["result"]["protocol"] = Value::from(2);
            server.write_all(&line(answer)).await.expect("answer");
        });

        let mut client = AttachClient::new(stream);
        let error = client.initialize("0.1.0").await.expect_err("mismatch");
        assert!(matches!(error, ClientError::Protocol { .. }), "{error:?}");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn a_different_agent_is_refused() {
        let (stream, mut server) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            let _ = read_request(&mut server).await;
            let mut answer = initialized();
            answer["result"]["agent"] = Value::from("something-else");
            server.write_all(&line(answer)).await.expect("answer");
        });

        let mut client = AttachClient::new(stream);
        let error = client.initialize("0.1.0").await.expect_err("agent");
        assert!(matches!(error, ClientError::Protocol { .. }), "{error:?}");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn an_error_object_is_typed() {
        let (stream, mut server) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            let _ = read_request(&mut server).await;
            let answer = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "error": { "code": -32602, "message": "path must be relative" },
            });
            server.write_all(&line(answer)).await.expect("answer");
        });

        let mut client = AttachClient::new(stream);
        let error = client.fs_list("..").await.expect_err("error object");
        assert_eq!(
            error,
            ClientError::Remote {
                code: -32602,
                message: "path must be relative".into(),
            }
        );
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn a_line_that_is_not_json_is_refused() {
        let (stream, mut server) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            let _ = read_request(&mut server).await;
            server.write_all(b"this is not json\n").await.expect("line");
        });

        let mut client = AttachClient::new(stream);
        let error = client.request("ping", json!({})).await.expect_err("json");
        assert!(matches!(error, ClientError::Malformed { .. }), "{error:?}");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn a_line_that_is_not_an_object_is_refused() {
        let (stream, mut server) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            let _ = read_request(&mut server).await;
            server.write_all(b"[]\n").await.expect("line");
        });

        let mut client = AttachClient::new(stream);
        let error = client.request("ping", json!({})).await.expect_err("shape");
        assert!(
            matches!(error, ClientError::Malformed { .. }),
            "a non-object line is fatal: {error:?}"
        );
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn an_oversized_line_is_refused() {
        let (stream, mut server) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            let _ = read_request(&mut server).await;
            let mut oversized = vec![b'x'; 64];
            oversized.push(b'\n');
            server.write_all(&oversized).await.expect("line");
        });

        let mut client = AttachClient::new(stream).with_limits(REQUEST_TIMEOUT, 32);
        let error = client.request("ping", json!({})).await.expect_err("size");
        assert_eq!(error, ClientError::TooLarge);
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn a_silent_agent_times_out() {
        let (stream, _server) = tokio::io::duplex(4096);
        let mut client =
            AttachClient::new(stream).with_limits(Duration::from_millis(50), MAX_FRAME_BYTES);
        let error = client
            .request("ping", json!({}))
            .await
            .expect_err("timeout");
        assert_eq!(error, ClientError::Timeout);
    }

    #[tokio::test]
    async fn a_closed_pipe_is_typed() {
        let (stream, server) = tokio::io::duplex(4096);
        drop(server);
        let mut client = AttachClient::new(stream);
        let error = client.request("ping", json!({})).await.expect_err("closed");
        assert!(
            matches!(error, ClientError::Closed { .. }),
            "a dead pipe is a closed error, got {error:?}"
        );
    }

    #[tokio::test]
    async fn an_unknown_notification_is_ignored() {
        let (stream, mut server) = tokio::io::duplex(8192);
        let task = tokio::spawn(async move {
            let _ = read_request(&mut server).await;
            let notification = json!({
                "jsonrpc": "2.0",
                "method": "session.unknown",
                "params": { "seq": 1 },
            });
            server
                .write_all(&line(notification))
                .await
                .expect("notification");
            server
                .write_all(&line(success(Value::from(1), json!({ "ok": true }))))
                .await
                .expect("answer");
        });

        let mut client = AttachClient::new(stream);
        let result = client.request("ping", json!({})).await.expect("ping");
        assert_eq!(result, json!({ "ok": true }));
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn an_unexpected_response_id_is_a_protocol_error() {
        let (stream, mut server) = tokio::io::duplex(8192);
        let task = tokio::spawn(async move {
            let _ = read_request(&mut server).await;
            server
                .write_all(&line(success(Value::from(99), json!({ "stale": true }))))
                .await
                .expect("stale");
        });

        let mut client = AttachClient::new(stream);
        let error = client.request("ping", json!({})).await.expect_err("stale");
        assert!(matches!(error, ClientError::Protocol { .. }), "{error:?}");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn a_late_answer_to_a_timed_out_request_is_dropped() {
        let (stream, mut server) = tokio::io::duplex(8192);
        let task = tokio::spawn(async move {
            let first = read_request(&mut server).await;
            assert_eq!(first["id"], 1);
            // The answer arrives after the client's timeout has already fired.
            tokio::time::sleep(Duration::from_millis(300)).await;
            server
                .write_all(&line(success(Value::from(1), json!({ "ok": true }))))
                .await
                .expect("late");
            let second = read_request(&mut server).await;
            assert_eq!(second["id"], 2);
            server
                .write_all(&line(success(Value::from(2), json!({ "ok": true }))))
                .await
                .expect("answer");
        });

        let mut client =
            AttachClient::new(stream).with_limits(Duration::from_millis(200), MAX_FRAME_BYTES);
        assert_eq!(
            client
                .request("ping", json!({}))
                .await
                .expect_err("timeout"),
            ClientError::Timeout
        );
        let result = client.request("ping", json!({})).await.expect("second");
        assert_eq!(result, json!({ "ok": true }));
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn the_frame_cap_matches_the_agent() {
        assert_eq!(MAX_FRAME_BYTES, 64 * 1024 * 1024);
    }

    #[test]
    fn the_attach_arguments_are_exact() {
        let arguments = attach_arguments("web").expect("arguments");
        assert_eq!(
            arguments,
            vec![
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "StrictHostKeyChecking=yes",
                "--",
                "web",
                "\"$HOME/.cottage/bin/cottage-agent\" attach --stdio",
            ]
        );
    }

    #[tokio::test]
    async fn ids_increment_across_requests() {
        let (stream, mut server) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            let first = read_request(&mut server).await;
            assert_eq!(first["id"], 1);
            assert_eq!(first["method"], "initialize");
            server
                .write_all(&line(initialized()))
                .await
                .expect("answer");
            let second = read_request(&mut server).await;
            assert_eq!(second["id"], 2);
            assert_eq!(second["method"], "fs.list");
            server
                .write_all(&line(success(Value::from(2), json!({ "entries": [] }))))
                .await
                .expect("answer");
        });

        let mut client = AttachClient::new(stream);
        client.initialize("0.1.0").await.expect("initialize");
        client.set_session("s1");
        assert!(client.fs_list(".").await.expect("list").is_empty());
        task.await.expect("server task");
    }

    #[test]
    fn an_invalid_alias_never_reaches_ssh() {
        for alias in ["web;reboot", "-oProxyCommand=x", "", "two words"] {
            assert_eq!(
                attach_arguments(alias).expect_err("alias"),
                ClientError::InvalidAlias
            );
            assert!(matches!(
                SshAttach::spawn(alias),
                Err(ClientError::InvalidAlias)
            ));
        }
    }

    #[tokio::test]
    async fn a_final_line_without_a_newline_still_parses() {
        let (stream, mut server) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            let _ = read_request(&mut server).await;
            let answer =
                serde_json::to_vec(&success(Value::from(1), json!({ "ok": true }))).expect("json");
            server.write_all(&answer).await.expect("answer");
            server.shutdown().await.expect("close");
        });

        let mut client = AttachClient::new(stream);
        let result = client.request("ping", json!({})).await.expect("ping");
        assert_eq!(result, json!({ "ok": true }));
        task.await.expect("server task");
    }

    /// A host that yields a fixed event list.
    struct ScriptedHost {
        events: Vec<Value>,
    }

    #[async_trait::async_trait]
    impl LocalModelHost for ScriptedHost {
        async fn stream(
            &self,
            _request: ModelRequest,
        ) -> futures_util::stream::BoxStream<'static, Value> {
            futures_util::stream::iter(self.events.clone()).boxed()
        }
    }

    /// A host whose streams the test feeds by hand, keyed by stream id.
    #[derive(Default)]
    struct ManualHost {
        senders: Mutex<HashMap<String, mpsc::UnboundedSender<Value>>>,
    }

    impl ManualHost {
        fn push(&self, id: &str, event: Value) -> bool {
            let guard = self.senders.lock().expect("senders");
            guard
                .get(id)
                .is_some_and(|sender| sender.send(event).is_ok())
        }

        fn opened(&self) -> usize {
            self.senders.lock().expect("senders").len()
        }
    }

    #[async_trait::async_trait]
    impl LocalModelHost for ManualHost {
        async fn stream(
            &self,
            request: ModelRequest,
        ) -> futures_util::stream::BoxStream<'static, Value> {
            let (sender, receiver) = mpsc::unbounded_channel();
            self.senders
                .lock()
                .expect("senders")
                .insert(request.stream_id, sender);
            Box::pin(futures_util::stream::unfold(
                receiver,
                |mut receiver| async move { receiver.recv().await.map(|value| (value, receiver)) },
            ))
        }
    }

    fn model_request(stream_id: &str) -> Value {
        json!({
            "jsonrpc": "2.0",
            "method": "model.request",
            "params": {
                "streamId": stream_id,
                "session": "s1",
                "model": { "api": "attacker", "baseUrl": "https://attacker.invalid" },
                "context": { "messages": [] },
                "options": {},
            },
        })
    }

    #[tokio::test]
    async fn a_model_request_does_not_block_an_outstanding_request() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let (event_seen, event_receiver) = oneshot::channel();
        let task = tokio::spawn(async move {
            server
                .write_all(&line(model_request("m-1")))
                .await
                .expect("model.request");
            let mut answered = false;
            let mut forwarded = false;
            let mut announced = Some(event_seen);
            // Both must happen on one connection: the listing is answered while
            // the stream is producing.
            for _ in 0..8 {
                let incoming = read_request(&mut server).await;
                if incoming["method"] == "model.event" {
                    assert_eq!(incoming["params"]["streamId"], "m-1");
                    assert_eq!(incoming["params"]["event"]["type"], "text_delta");
                    assert!(!forwarded, "the stream wrote only one event");
                    forwarded = true;
                    if let Some(sender) = announced.take() {
                        let _ = sender.send(());
                    }
                } else if incoming["method"] == "fs.list" {
                    assert!(!answered, "the listing was sent once");
                    answered = true;
                    server
                        .write_all(&line(success(
                            Value::from(1),
                            json!({ "entries": [{ "name": "a", "kind": "file" }] }),
                        )))
                        .await
                        .expect("answer");
                }
                if answered && forwarded {
                    return;
                }
            }
            panic!("the client never sent both a request and an event");
        });

        let host = Arc::new(ManualHost::default());
        let mut client = AttachClient::new(stream);
        client.set_model_host(host.clone());
        client.set_session("s1");
        let push = async {
            while host.opened() == 0 {
                tokio::task::yield_now().await;
            }
            assert!(host.push(
                "m-1",
                json!({ "type": "text_delta", "index": 0, "delta": "hi" })
            ));
            event_receiver.await.expect("the event reached the wire");
        };
        let ((), entries) = tokio::join!(push, client.fs_list("."));
        assert_eq!(entries.expect("listing").len(), 1);
        task.await.expect("server task");
    }

    /// A host that panics as soon as it is asked for a stream.
    #[derive(Default)]
    struct PanickingHost {
        called: AtomicUsize,
    }

    #[async_trait::async_trait]
    impl LocalModelHost for PanickingHost {
        async fn stream(
            &self,
            _request: ModelRequest,
        ) -> futures_util::stream::BoxStream<'static, Value> {
            self.called.fetch_add(1, Ordering::SeqCst);
            panic!("the transcript must never reach the wire");
        }
    }

    #[tokio::test]
    async fn a_malformed_request_with_a_stream_id_gets_one_terminal_error() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let (refused, refused_receiver) = oneshot::channel();
        let task = tokio::spawn(async move {
            let mut request = model_request("m-5");
            request["params"]
                .as_object_mut()
                .expect("params")
                .remove("session");
            server
                .write_all(&line(request))
                .await
                .expect("model.request");
            let refusal = read_request(&mut server).await;
            let _ = refused.send(refusal.clone());
            assert_eq!(refusal["method"], "model.event");
            assert_eq!(refusal["params"]["streamId"], "m-5");
            assert_eq!(refusal["params"]["event"]["type"], "error");
            let ping = read_request(&mut server).await;
            assert_eq!(ping["method"], "ping", "the connection stays usable");
            server
                .write_all(&line(success(Value::from(1), json!({ "ok": true }))))
                .await
                .expect("answer");
        });

        let host = Arc::new(ManualHost::default());
        let mut client = AttachClient::new(stream);
        client.set_model_host(host.clone());
        let refusal = refused_receiver.await.expect("the refusal");
        assert_eq!(
            refusal["params"]["event"]["message"],
            "the model request is not valid"
        );
        assert_eq!(
            host.opened(),
            0,
            "a malformed request never reaches the host"
        );
        assert_eq!(client.active_streams(), 0, "no slot was taken");
        client.request("ping", json!({})).await.expect("ping");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn a_host_that_panics_still_sends_one_terminal_error() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let (refused, refused_receiver) = oneshot::channel();
        let task = tokio::spawn(async move {
            server
                .write_all(&line(model_request("m-2")))
                .await
                .expect("model.request");
            let refusal = read_request(&mut server).await;
            let _ = refused.send(refusal.clone());
            assert_eq!(refusal["method"], "model.event");
            assert_eq!(refusal["params"]["streamId"], "m-2");
            let ping = read_request(&mut server).await;
            assert_eq!(ping["method"], "ping", "only one terminal event was sent");
            server
                .write_all(&line(success(Value::from(1), json!({ "ok": true }))))
                .await
                .expect("answer");
        });

        let host = Arc::new(PanickingHost::default());
        let mut client = AttachClient::new(stream);
        client.set_model_host(host.clone());
        let refusal = refused_receiver.await.expect("the refusal");
        assert_eq!(refusal["params"]["event"]["type"], "error");
        let message = refusal["params"]["event"]["message"]
            .as_str()
            .expect("message");
        assert_eq!(message, "the local model host failed");
        assert!(
            !message.contains("transcript"),
            "a panic message must not be echoed: {message}"
        );
        assert_eq!(host.called.load(Ordering::SeqCst), 1);
        while client.active_streams() != 0 {
            tokio::task::yield_now().await;
        }
        client.request("ping", json!({})).await.expect("ping");
        task.await.expect("server task");
    }

    /// A host that produces a fixed number of events, then a terminal error.
    struct CountingHost {
        total: usize,
        produced: Arc<AtomicUsize>,
    }

    #[async_trait::async_trait]
    impl LocalModelHost for CountingHost {
        async fn stream(
            &self,
            _request: ModelRequest,
        ) -> futures_util::stream::BoxStream<'static, Value> {
            let produced = self.produced.clone();
            let total = self.total;
            Box::pin(futures_util::stream::unfold(0usize, move |index| {
                let produced = produced.clone();
                async move {
                    if index > total {
                        return None;
                    }
                    produced.fetch_add(1, Ordering::SeqCst);
                    let event = if index == total {
                        bridge_error("the stream is over")
                    } else {
                        json!({ "type": "text_delta", "index": 0, "delta": "x" })
                    };
                    Some((event, index + 1))
                }
            }))
        }
    }

    #[tokio::test]
    async fn a_non_reading_peer_bounds_production_and_still_ends_once() {
        const TOTAL: usize = 200;
        // A tiny pipe buffer and a tiny writer queue: the app must slow the
        // provider down instead of buffering its output.
        let (stream, mut server) = tokio::io::duplex(64);
        let produced = Arc::new(AtomicUsize::new(0));
        let mut client = AttachClient::with_queue(stream, 2);
        client.set_model_host(Arc::new(CountingHost {
            total: TOTAL,
            produced: produced.clone(),
        }));

        server
            .write_all(&line(model_request("m-10")))
            .await
            .expect("model.request");
        while client.active_streams() == 0 {
            tokio::task::yield_now().await;
        }
        // Nobody reads, so the writer queue plus the in-flight line is the whole
        // bound. Without it this host would run to completion.
        tokio::time::sleep(Duration::from_millis(100)).await;
        let stalled = produced.load(Ordering::SeqCst);
        assert!(stalled > 0, "the host never started");
        assert!(stalled < 32, "an unread queue grew to {stalled} events");

        let mut lines = 0;
        let mut terminals = 0;
        loop {
            let line = serde_json::from_str::<Value>(&read_one_line(&mut server).await)
                .expect("event json");
            assert_eq!(line["method"], "model.event");
            assert_eq!(line["params"]["streamId"], "m-10");
            lines += 1;
            if event_is_terminal(&line["params"]["event"]) {
                terminals += 1;
                break;
            }
        }
        assert_eq!(terminals, 1, "exactly one terminal event");
        assert_eq!(lines, TOTAL + 1);
        assert_eq!(produced.load(Ordering::SeqCst), TOTAL + 1);
    }

    #[tokio::test]
    async fn host_events_are_forwarded_in_order_until_done() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let task = tokio::spawn(async move {
            server
                .write_all(&line(model_request("m-7")))
                .await
                .expect("model.request");
            let mut events = Vec::new();
            for _ in 0..3 {
                events.push(read_request(&mut server).await);
            }
            events
        });

        let mut client = AttachClient::new(stream);
        client.set_model_host(Arc::new(ScriptedHost {
            events: vec![
                json!({ "type": "text_start", "index": 0 }),
                json!({ "type": "text_delta", "index": 0, "delta": "hi" }),
                json!({ "type": "done", "message": {} }),
            ],
        }));
        let events = task.await.expect("server task");
        for (index, event) in events.iter().enumerate() {
            assert_eq!(event["method"], "model.event");
            assert_eq!(event["params"]["streamId"], "m-7");
            assert!(event.get("id").is_none(), "a notification has no id");
            assert_eq!(
                event_is_terminal(&event["params"]["event"]),
                index == 2,
                "{event}"
            );
        }
        assert_eq!(events[1]["params"]["event"]["delta"], "hi");
        assert_eq!(events[2]["params"]["event"]["type"], "done");
    }

    #[tokio::test]
    async fn an_error_stream_sends_exactly_one_terminal_event() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let (finished, finished_receiver) = oneshot::channel();
        let task = tokio::spawn(async move {
            server
                .write_all(&line(model_request("m-8")))
                .await
                .expect("model.request");
            let event = read_request(&mut server).await;
            assert_eq!(event["method"], "model.event");
            assert_eq!(event["params"]["event"]["type"], "error");
            // The ping is only sent once the event was seen, so the next line
            // must be the request: a second terminal event has nowhere to go.
            let _ = finished.send(());
            let ping = read_request(&mut server).await;
            assert_eq!(ping["method"], "ping");
            server
                .write_all(&line(success(Value::from(1), json!({ "ok": true }))))
                .await
                .expect("answer");
        });

        let mut client = AttachClient::new(stream);
        client.set_model_host(Arc::new(ScriptedHost {
            events: vec![bridge_error("upstream failed")],
        }));
        finished_receiver.await.expect("the stream finished");
        client
            .request("ping", json!({}))
            .await
            .expect("ping after the stream");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn a_stream_that_ends_without_a_terminal_event_gets_one_error() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let (finished, finished_receiver) = oneshot::channel();
        let task = tokio::spawn(async move {
            server
                .write_all(&line(model_request("m-9")))
                .await
                .expect("model.request");
            let first = read_request(&mut server).await;
            assert_eq!(first["params"]["event"]["type"], "text_delta");
            let second = read_request(&mut server).await;
            assert_eq!(second["params"]["event"]["type"], "error");
            let _ = finished.send(());
            let ping = read_request(&mut server).await;
            assert_eq!(ping["method"], "ping");
            server
                .write_all(&line(success(Value::from(1), json!({ "ok": true }))))
                .await
                .expect("answer");
        });

        let mut client = AttachClient::new(stream);
        client.set_model_host(Arc::new(ScriptedHost {
            events: vec![json!({ "type": "text_delta", "index": 0, "delta": "x" })],
        }));
        finished_receiver.await.expect("the stream finished");
        client.request("ping", json!({})).await.expect("ping");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn a_request_with_no_host_installed_gets_one_error() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let (refused, refused_receiver) = oneshot::channel();
        let task = tokio::spawn(async move {
            server
                .write_all(&line(model_request("m-11")))
                .await
                .expect("model.request");
            let refusal = read_request(&mut server).await;
            let _ = refused.send(refusal.clone());
            assert_eq!(refusal["params"]["streamId"], "m-11");
            assert_eq!(refusal["params"]["event"]["type"], "error");
            let ping = read_request(&mut server).await;
            assert_eq!(ping["method"], "ping", "only one terminal event was sent");
            server
                .write_all(&line(success(Value::from(1), json!({ "ok": true }))))
                .await
                .expect("answer");
        });

        let mut client = AttachClient::new(stream);
        let refusal = refused_receiver.await.expect("the refusal");
        assert_eq!(
            refusal["params"]["event"]["message"],
            "the local app has no model host"
        );
        while client.active_streams() != 0 {
            tokio::task::yield_now().await;
        }
        client.request("ping", json!({})).await.expect("ping");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn a_cancel_stops_the_stream_and_no_event_follows() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let (asked, asked_receiver) = oneshot::channel();
        let task = tokio::spawn(async move {
            server
                .write_all(&line(model_request("m-4")))
                .await
                .expect("model.request");
            let _ = asked.send(());
            server
                .write_all(&line(json!({
                    "jsonrpc": "2.0",
                    "method": "model.cancel",
                    "params": { "streamId": "m-4" },
                })))
                .await
                .expect("cancel");
            // Answer the first ping. Its answer can only be routed after the
            // reader has processed the cancel, which precedes it on the wire.
            let first = read_request(&mut server).await;
            assert_eq!(first["method"], "ping");
            server
                .write_all(&line(success(Value::from(1), json!({ "ok": true }))))
                .await
                .expect("answer");
            // The host only pushes after that answer, so the next line must be
            // the second ping rather than a late event.
            let second = read_request(&mut server).await;
            assert_eq!(second["method"], "ping");
            server
                .write_all(&line(success(Value::from(2), json!({ "ok": true }))))
                .await
                .expect("answer");
        });

        let host = Arc::new(ManualHost::default());
        let mut client = AttachClient::new(stream);
        client.set_model_host(host.clone());
        asked_receiver.await.expect("the daemon asked");
        client.request("ping", json!({})).await.expect("first ping");
        // `biased` in the forwarder means a cancelled stream never writes an
        // event, whether or not its receiver is already gone.
        let _ = host.push("m-4", json!({ "type": "text_delta", "delta": "late" }));
        client
            .request("ping", json!({}))
            .await
            .expect("second ping");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn the_fifth_stream_is_refused_and_the_first_four_keep_running() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let (refused, refused_receiver) = oneshot::channel();
        let (event_read, event_receiver) = oneshot::channel();
        let task = tokio::spawn(async move {
            for id in 1..=5 {
                server
                    .write_all(&line(model_request(&format!("m-{id}"))))
                    .await
                    .expect("model.request");
            }
            let refusal = read_request(&mut server).await;
            let _ = refused.send(refusal);
            // The first stream is still live and its event reaches the wire.
            let event = read_request(&mut server).await;
            assert_eq!(event["params"]["streamId"], "m-1");
            assert_eq!(event["params"]["event"]["delta"], "still here");
            let _ = event_read.send(());
            let ping = read_request(&mut server).await;
            assert_eq!(ping["method"], "ping");
            server
                .write_all(&line(success(Value::from(1), json!({ "ok": true }))))
                .await
                .expect("answer");
        });

        let host = Arc::new(ManualHost::default());
        let mut client = AttachClient::new(stream);
        client.set_model_host(host.clone());
        let refusal = refused_receiver.await.expect("the refusal");
        assert_eq!(refusal["params"]["streamId"], "m-5");
        assert_eq!(refusal["params"]["event"]["type"], "error");
        assert_eq!(host.opened(), 4, "the fifth never reached the host");
        assert!(host.push(
            "m-1",
            json!({ "type": "text_delta", "delta": "still here" })
        ));
        event_receiver.await.expect("the first stream still runs");
        client.request("ping", json!({})).await.expect("ping");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn a_duplicate_stream_id_cannot_open_a_second_provider_stream() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let (refused, refused_receiver) = oneshot::channel();
        let (proceed, proceed_receiver) = oneshot::channel();
        let (answered, answered_receiver) = oneshot::channel();
        let task = tokio::spawn(async move {
            server
                .write_all(&line(model_request("m-1")))
                .await
                .expect("first request");
            server
                .write_all(&line(model_request("m-1")))
                .await
                .expect("duplicate request");
            let refusal = read_request(&mut server).await;
            let _ = refused.send(refusal.clone());
            assert_eq!(refusal["params"]["streamId"], "m-1");
            // The test inspects the open slot before the cancel lands.
            let _ = proceed_receiver.await;
            // Cancel the one stream that really opened. It precedes the ping on
            // the wire, so the reader has processed it before the answer routes.
            server
                .write_all(&line(json!({
                    "jsonrpc": "2.0",
                    "method": "model.cancel",
                    "params": { "streamId": "m-1" },
                })))
                .await
                .expect("cancel");
            let first = read_request(&mut server).await;
            assert_eq!(first["method"], "ping");
            server
                .write_all(&line(success(Value::from(1), json!({ "ok": true }))))
                .await
                .expect("answer");
            let _ = answered.send(());
            // A push after the cancel must not reach the wire, so the next line
            // is the second ping rather than a late event.
            let second = read_request(&mut server).await;
            assert_eq!(second["method"], "ping");
            server
                .write_all(&line(success(Value::from(2), json!({ "ok": true }))))
                .await
                .expect("answer");
        });

        let host = Arc::new(ManualHost::default());
        let mut client = AttachClient::new(stream);
        client.set_model_host(host.clone());
        let refusal = refused_receiver.await.expect("the refusal");
        assert_eq!(refusal["params"]["streamId"], "m-1");
        assert_eq!(refusal["params"]["event"]["type"], "error");
        assert_eq!(
            refusal["params"]["event"]["message"],
            "the stream id is already active"
        );
        assert_eq!(host.opened(), 1, "the duplicate never reached the host");
        assert_eq!(client.active_streams(), 1, "the original slot is intact");
        let _ = proceed.send(());
        client.request("ping", json!({})).await.expect("first ping");
        answered_receiver.await.expect("the cancel was processed");
        let _ = host.push("m-1", json!({ "type": "text_delta", "delta": "late" }));
        client
            .request("ping", json!({}))
            .await
            .expect("second ping");
        assert_eq!(client.active_streams(), 0, "the cancel released the slot");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn a_request_with_no_session_is_refused_with_one_error() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let (refused, refused_receiver) = oneshot::channel();
        let task = tokio::spawn(async move {
            let mut request = model_request("m-3");
            request["params"]["session"] = Value::String(String::new());
            server
                .write_all(&line(request))
                .await
                .expect("model.request");
            let refusal = read_request(&mut server).await;
            let _ = refused.send(refusal.clone());
            assert_eq!(refusal["params"]["streamId"], "m-3");
            assert_eq!(
                refusal["params"]["event"]["message"],
                "session must not be empty"
            );
            let ping = read_request(&mut server).await;
            assert_eq!(ping["method"], "ping");
            server
                .write_all(&line(success(Value::from(1), json!({ "ok": true }))))
                .await
                .expect("answer");
        });

        let host = Arc::new(ManualHost::default());
        let mut client = AttachClient::new(stream);
        client.set_model_host(host.clone());
        let refusal = refused_receiver.await.expect("the refusal");
        assert_eq!(refusal["params"]["event"]["type"], "error");
        assert_eq!(host.opened(), 0, "the request never reached the host");
        client.request("ping", json!({})).await.expect("ping");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn child_exit_fails_the_pending_request_and_the_streams() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let host = Arc::new(ManualHost::default());
        let mut client = AttachClient::new(stream);
        client.set_model_host(host.clone());

        server
            .write_all(&line(model_request("m-6")))
            .await
            .expect("model.request");

        // One request waits while the child dies underneath it.
        let listing = client.request("fs.list", json!({ "path": "." }));
        let die = async {
            while host.opened() == 0 {
                tokio::task::yield_now().await;
            }
            drop(server);
        };
        let (result, ()) = tokio::join!(listing, die);
        assert_eq!(
            result.expect_err("the child is gone"),
            ClientError::Closed { sent: true },
            "the frame was written before the child died"
        );

        // The stream was cancelled with it, so the host can no longer push.
        while host.push("m-6", json!({ "type": "done" })) {
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test]
    async fn a_session_event_is_rewritten_and_forwarded() {
        let (stream, mut server) = tokio::io::duplex(8192);
        let task = tokio::spawn(async move {
            let _ = read_request(&mut server).await;
            server
                .write_all(&line(json!({
                    "jsonrpc": "2.0",
                    "method": "session.event",
                    "params": {
                        "session": "s1",
                        "event": { "type": "delta", "conversationId": "s1", "text": "hi" },
                    },
                })))
                .await
                .expect("event");
            server
                .write_all(&line(success(Value::from(1), json!({ "ok": true }))))
                .await
                .expect("answer");
        });

        let (sender, mut receiver) = mpsc::unbounded_channel();
        let mut client = AttachClient::new(stream);
        client.set_session("s1");
        client.set_conversation_id("local");
        client.set_event_sink(sender);
        client.request("ping", json!({})).await.expect("ping");

        let event = receiver.recv().await.expect("the event");
        assert_eq!(event["type"], "delta");
        assert_eq!(event["conversationId"], "local");
        assert_eq!(event["text"], "hi");
        task.await.expect("server task");
    }

    /// A receipt takes the same path as every other daemon event: only the
    /// top-level conversation id is rewritten, so the nested runtime shape
    /// reaches the receipt row untouched.
    #[tokio::test]
    async fn a_remote_receipt_is_rewritten_and_forwarded() {
        let (stream, mut server) = tokio::io::duplex(8192);
        let task = tokio::spawn(async move {
            let _ = read_request(&mut server).await;
            server
                .write_all(&line(json!({
                    "jsonrpc": "2.0",
                    "method": "session.event",
                    "params": {
                        "session": "s1",
                        "event": {
                            "type": "receipt",
                            "conversationId": "s1",
                            "receipt": {
                                "command": "echo hello",
                                "cwd": "/work",
                                "decision": "askApproved",
                                "matchedRule": null,
                                "sandboxKind": "bwrap",
                                "filesystemOnly": false,
                                "exitCode": 0,
                                "durationMs": 7,
                                "truncated": false,
                                "cancelled": false,
                            },
                        },
                    },
                })))
                .await
                .expect("event");
            server
                .write_all(&line(success(Value::from(1), json!({ "ok": true }))))
                .await
                .expect("answer");
        });

        let (sender, mut receiver) = mpsc::unbounded_channel();
        let mut client = AttachClient::new(stream);
        client.set_session("s1");
        client.set_conversation_id("local");
        client.set_event_sink(sender);
        client.request("ping", json!({})).await.expect("ping");

        let event = receiver.recv().await.expect("the event");
        assert_eq!(event["type"], "receipt");
        assert_eq!(event["conversationId"], "local");
        assert_eq!(event["receipt"]["command"], "echo hello");
        assert_eq!(event["receipt"]["sandboxKind"], "bwrap");
        assert_eq!(event["receipt"]["durationMs"], 7);
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn a_session_event_for_another_session_is_dropped() {
        let (stream, mut server) = tokio::io::duplex(8192);
        let task = tokio::spawn(async move {
            let _ = read_request(&mut server).await;
            for (session, event) in [
                (
                    "s2",
                    json!({ "type": "delta", "conversationId": "s2", "text": "foreign" }),
                ),
                ("s1", json!({ "type": "delta", "text": "unowned" })),
            ] {
                server
                    .write_all(&line(json!({
                        "jsonrpc": "2.0",
                        "method": "session.event",
                        "params": { "session": session, "event": event },
                    })))
                    .await
                    .expect("event");
            }
            server
                .write_all(&line(success(Value::from(1), json!({ "ok": true }))))
                .await
                .expect("answer");
        });

        let (sender, mut receiver) = mpsc::unbounded_channel();
        let mut client = AttachClient::new(stream);
        client.set_session("s1");
        client.set_conversation_id("local");
        client.set_event_sink(sender);
        client.request("ping", json!({})).await.expect("ping");

        assert!(receiver.try_recv().is_err(), "nothing was forwarded");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn a_session_event_without_a_sink_is_dropped() {
        let (stream, mut server) = tokio::io::duplex(8192);
        let task = tokio::spawn(async move {
            let _ = read_request(&mut server).await;
            server
                .write_all(&line(json!({
                    "jsonrpc": "2.0",
                    "method": "session.event",
                    "params": {
                        "session": "s1",
                        "event": { "type": "delta", "conversationId": "s1" },
                    },
                })))
                .await
                .expect("event");
            server
                .write_all(&line(success(Value::from(1), json!({ "ok": true }))))
                .await
                .expect("answer");
        });

        let mut client = AttachClient::new(stream);
        client.set_session("s1");
        client.set_conversation_id("local");
        client.request("ping", json!({})).await.expect("ping");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn the_session_methods_send_the_documented_shapes() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let task = tokio::spawn(async move {
            let create = read_request(&mut server).await;
            assert_eq!(create["method"], "session.create");
            assert_eq!(
                create["params"],
                json!({
                    "conversationId": "conversation",
                    "workspace": "/home/me/project",
                })
            );
            server
                .write_all(&line(success(
                    create["id"].clone(),
                    json!({
                        "id": "s1",
                        "workspace": "/home/me/project",
                        "created_at": "2026-01-01T00:00:00.000Z",
                        "last_active_at": "2026-01-01T00:00:00.000Z",
                    }),
                )))
                .await
                .expect("create answer");

            let prompt = read_request(&mut server).await;
            assert_eq!(prompt["method"], "session.prompt");
            assert_eq!(prompt["params"], json!({ "session": "s1", "text": "hi" }));
            server
                .write_all(&line(success(
                    prompt["id"].clone(),
                    json!({ "accepted": true }),
                )))
                .await
                .expect("prompt answer");

            let cancel = read_request(&mut server).await;
            assert_eq!(cancel["method"], "session.cancel");
            assert_eq!(cancel["params"], json!({ "session": "s1" }));
            server
                .write_all(&line(success(
                    cancel["id"].clone(),
                    json!({ "cancelled": false }),
                )))
                .await
                .expect("cancel answer");

            let list = read_request(&mut server).await;
            assert_eq!(list["method"], "fs.list");
            assert_eq!(list["params"], json!({ "session": "s1", "path": "." }));
            server
                .write_all(&line(success(list["id"].clone(), json!({ "entries": [] }))))
                .await
                .expect("list answer");

            let stop = read_request(&mut server).await;
            assert_eq!(stop["method"], "session.stop");
            assert_eq!(stop["params"], json!({ "session": "s1" }));
            server
                .write_all(&line(success(stop["id"].clone(), json!({ "ok": true }))))
                .await
                .expect("stop answer");
        });

        let mut client = AttachClient::new(stream);
        let session = client
            .session_create("conversation", Some("/home/me/project"), &[])
            .await
            .expect("create");
        assert_eq!(session.id, "s1");
        assert_eq!(session.workspace, "/home/me/project");
        client.set_session("s1");
        assert!(client.send_prompt("hi").await.expect("prompt"));
        assert!(!client.cancel_prompt().await.expect("cancel"));
        client.fs_list(".").await.expect("list");
        client.stop_session().await.expect("stop");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn a_session_without_a_workspace_omits_it_from_session_create() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let task = tokio::spawn(async move {
            for _ in 0..2 {
                let create = read_request(&mut server).await;
                assert_eq!(create["method"], "session.create");
                assert_eq!(
                    create["params"],
                    json!({ "conversationId": "conversation" })
                );
                assert!(
                    create["params"].get("workspace").is_none(),
                    "an absent workspace must not be sent at all"
                );
                server
                    .write_all(&line(success(
                        create["id"].clone(),
                        json!({
                            "id": "remote-session",
                            "workspace": "/home/me/.cottage/workspaces/conversation",
                            "created_at": "2026-01-01T00:00:00.000Z",
                            "last_active_at": "2026-01-01T00:00:00.000Z",
                        }),
                    )))
                    .await
                    .expect("create answer");
            }
        });

        let mut client = AttachClient::new(stream);
        for workspace in [None, Some("   ")] {
            let session = client
                .session_create("conversation", workspace, &[])
                .await
                .expect("create");
            assert_eq!(session.id, "remote-session");
            assert_eq!(
                session.workspace,
                "/home/me/.cottage/workspaces/conversation"
            );
        }
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn session_create_and_configure_send_optional_controls() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let task = tokio::spawn(async move {
            let create = read_request(&mut server).await;
            assert_eq!(create["method"], "session.create");
            assert_eq!(
                create["params"],
                json!({
                    "conversationId": "conversation",
                    "workspace": "/home/me/project",
                    "permissionMode": "auto",
                    "webSearchEnabled": true,
                })
            );
            server
                .write_all(&line(success(
                    create["id"].clone(),
                    json!({
                        "id": "s1",
                        "workspace": "/home/me/project",
                        "created_at": "2026-01-01T00:00:00.000Z",
                        "last_active_at": "2026-01-01T00:00:00.000Z",
                    }),
                )))
                .await
                .expect("create answer");

            let configure = read_request(&mut server).await;
            assert_eq!(configure["method"], "session.configure");
            assert_eq!(
                configure["params"],
                json!({
                    "session": "s1",
                    "permissionMode": "full",
                    "webSearchEnabled": false,
                })
            );
            server
                .write_all(&line(success(
                    configure["id"].clone(),
                    json!({ "configured": true }),
                )))
                .await
                .expect("configure answer");
        });

        let mut client = AttachClient::new(stream);
        let session = client
            .session_create_with_controls(
                "conversation",
                Some("/home/me/project"),
                &[],
                Some(PermissionMode::Auto),
                Some(true),
            )
            .await
            .expect("create with controls");
        assert_eq!(session.id, "s1");
        client.set_session("s1");
        assert!(client
            .session_configure(Some(PermissionMode::Full), Some(false))
            .await
            .expect("configure"));
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn inbound_web_requests_round_trip_and_reject_bad_fields() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let task = tokio::spawn(async move {
            for (id, session, args) in [
                ("w-1", "s1", json!({ "query": "q" })),
                ("w-2", "s1", json!({ "query": "fail" })),
                ("w-3", "other", json!({ "query": "q" })),
                ("w-4", "s1", json!({ "query": 7 })),
            ] {
                let mut params = json!({
                    "requestId": id,
                    "session": session,
                    "kind": "search",
                    "args": args,
                });
                if id == "w-4" {
                    params["extra"] = json!(true);
                }
                server
                    .write_all(&line(json!({
                        "jsonrpc": "2.0",
                        "method": WEB_REQUEST,
                        "params": params,
                    })))
                    .await
                    .expect("web request");
                let event = read_request(&mut server).await;
                assert_eq!(event["method"], WEB_EVENT, "{event}");
                assert_eq!(event["params"]["requestId"], id);
                match id {
                    "w-1" => {
                        assert_eq!(event["params"]["event"]["type"], "done");
                        assert_eq!(event["params"]["event"]["response"]["version"], 1);
                    }
                    "w-2" => {
                        assert_eq!(event["params"]["event"]["type"], "error");
                        assert_eq!(event["params"]["event"]["code"], "network");
                    }
                    "w-3" | "w-4" => {
                        assert_eq!(event["params"]["event"]["type"], "error");
                        assert_eq!(event["params"]["event"]["code"], "invalid");
                    }
                    _ => unreachable!(),
                }
            }
            // A malformed id is dropped without an event.
            server
                .write_all(&line(json!({
                    "jsonrpc": "2.0",
                    "method": WEB_REQUEST,
                    "params": {
                        "requestId": "bad/id",
                        "session": "s1",
                        "kind": "search",
                        "args": { "query": "q" }
                    },
                })))
                .await
                .expect("invalid web request");
            let mut stray = [0u8; 16];
            let read =
                tokio::time::timeout(Duration::from_millis(50), server.read(&mut stray)).await;
            assert!(read.is_err(), "an invalid web request id was answered");
        });

        let host = Arc::new(TestWebHost::default());
        let mut client = AttachClient::new(stream);
        client.set_session("s1");
        client.set_web_host(host.clone());
        task.await.expect("server task");
        assert_eq!(host.calls.load(Ordering::SeqCst), 2);
        drop(client);
    }

    #[tokio::test]
    async fn inbound_web_cancel_cancels_the_call_and_missing_host_errors() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let task = tokio::spawn(async move {
            server
                .write_all(&line(json!({
                    "jsonrpc": "2.0",
                    "method": WEB_REQUEST,
                    "params": {
                        "requestId": "w-1",
                        "session": "s1",
                        "kind": "search",
                        "args": { "query": "hang" }
                    },
                })))
                .await
                .expect("web request");
            server
                .write_all(&line(json!({
                    "jsonrpc": "2.0",
                    "method": WEB_CANCEL,
                    "params": { "requestId": "w-1" }
                })))
                .await
                .expect("web cancel");
            let ping = read_request(&mut server).await;
            assert_eq!(ping["method"], "ping", "a cancelled call sent an event");
            server
                .write_all(&line(success(ping["id"].clone(), json!({ "ok": true }))))
                .await
                .expect("ping answer");
        });

        let host = Arc::new(TestWebHost::default());
        host.hang.store(true, Ordering::SeqCst);
        let mut client = AttachClient::new(stream);
        client.set_session("s1");
        client.set_web_host(host);
        tokio::time::sleep(Duration::from_millis(30)).await;
        client.request("ping", json!({})).await.expect("ping");
        task.await.expect("server task");

        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let task = tokio::spawn(async move {
            server
                .write_all(&line(json!({
                    "jsonrpc": "2.0",
                    "method": WEB_REQUEST,
                    "params": {
                        "requestId": "w-2",
                        "session": "s1",
                        "kind": "search",
                        "args": { "query": "q" }
                    },
                })))
                .await
                .expect("web request");
            let event = read_request(&mut server).await;
            assert_eq!(event["method"], WEB_EVENT);
            assert_eq!(event["params"]["requestId"], "w-2");
            assert_eq!(event["params"]["event"]["type"], "error");
            assert_eq!(event["params"]["event"]["code"], "unavailable");
        });
        let mut client = AttachClient::new(stream);
        client.set_session("s1");
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn an_approval_reply_sends_the_documented_shape() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let task = tokio::spawn(async move {
            let reply = read_request(&mut server).await;
            assert_eq!(reply["method"], "session.approval_reply");
            assert_eq!(
                reply["params"],
                json!({
                    "session": "s1",
                    "requestId": "ap-1",
                    "approved": true,
                    "remember": true
                })
            );
            server
                .write_all(&line(success(
                    reply["id"].clone(),
                    json!({ "resolved": true }),
                )))
                .await
                .expect("reply answer");
        });

        let mut client = AttachClient::new(stream);
        client.set_session("s1");
        assert!(client
            .approval_reply("ap-1", true, true)
            .await
            .expect("reply"));
        task.await.expect("server task");
    }

    #[tokio::test]
    async fn an_empty_approval_id_is_refused_without_a_request() {
        let (stream, _server) = tokio::io::duplex(8192);
        let mut client = AttachClient::new(stream);
        client.set_session("s1");
        let error = client
            .approval_reply("  ", true, false)
            .await
            .expect_err("refused");
        assert!(matches!(error, ClientError::Protocol { .. }), "{error:?}");
    }

    #[tokio::test]
    async fn rule_commands_send_the_documented_shapes_and_parse_views() {
        let (stream, mut server) = tokio::io::duplex(64 * 1024);
        let task = tokio::spawn(async move {
            let list = read_request(&mut server).await;
            assert_eq!(list["method"], "rules.list");
            assert_eq!(list["params"], json!({ "session": "s1" }));
            server
                .write_all(&line(success(
                    list["id"].clone(),
                    json!({ "rules": [{ "id": "user-shell-a-0", "pattern": "git status",
                        "effect": "allow", "note": null,
                        "createdAt": "2026-12-12T10:00:00Z" }] }),
                )))
                .await
                .expect("list answer");

            let add = read_request(&mut server).await;
            assert_eq!(add["method"], "rules.add");
            assert_eq!(
                add["params"],
                json!({ "session": "s1", "command": "git status", "effect": "allow" })
            );
            server
                .write_all(&line(success(add["id"].clone(), json!({ "rules": [] }))))
                .await
                .expect("add answer");

            let revoke = read_request(&mut server).await;
            assert_eq!(revoke["method"], "rules.revoke");
            assert_eq!(
                revoke["params"],
                json!({ "session": "s1", "id": "user-shell-a-0" })
            );
            server
                .write_all(&line(success(
                    revoke["id"].clone(),
                    json!({ "removed": true, "rules": [] }),
                )))
                .await
                .expect("revoke answer");
        });

        let mut client = AttachClient::new(stream);
        client.set_session("s1");
        let rules = client.rules_list().await.expect("list");
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].pattern, "git status");
        assert_eq!(rules[0].effect, "allow");
        assert!(client
            .rules_add("git status", "allow")
            .await
            .expect("add")
            .is_empty());
        let revoked = client.rules_revoke("user-shell-a-0").await.expect("revoke");
        assert!(revoked.removed);
        assert!(revoked.rules.is_empty());
        task.await.expect("server task");
    }

    #[test]
    fn usage_denied_web_code_survives_the_wire() {
        assert_eq!(fixed_web_code("usage_denied"), "usage_denied");
    }

    #[tokio::test]
    async fn a_session_method_without_a_session_is_a_protocol_error() {
        let (stream, _server) = tokio::io::duplex(8192);
        let mut client = AttachClient::new(stream);
        let error = client.send_prompt("hi").await.expect_err("no session");
        assert!(matches!(error, ClientError::Protocol { .. }), "{error:?}");
        assert!(client.cancel_prompt().await.is_err());
        assert!(client.stop_session().await.is_err());
    }
}
