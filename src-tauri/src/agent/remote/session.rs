//! Remote sessions: one attached SSH session per app conversation.
//!
//! [`AttachClient`] speaks to one `cottage-agent` attach child and has no
//! reconnect of its own. This module owns the lifetime above it: the host and
//! workspace a conversation is bound to, the model bridge, the forwarder that
//! turns `session.event` notifications into the app's `agent://*` channels, and
//! one reconnect when the pipe closes.
//!
//! The registry is a sibling to the local session map, not a replacement. A
//! remote entry keeps the same public shape as a local one (a conversation id
//! and a channel of events), so the webview does not need to know which kind it
//! is talking to.
//!
//! Nothing here reads a model id, URL, or token from the client: the model host
//! is built from the app's sealed provider exactly as a local start builds it.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex as StdMutex};

use cottage_security::PermissionMode;
use serde::Serialize;
use serde_json::Value;
use tokio::sync::{mpsc, Mutex as AsyncMutex};
use tokio::task::JoinHandle;

use crate::agent::error;
use crate::agent::events::{
    cap_text, cap_tool_input, channel_for, AgentEmitter, TauriEmitter, MAX_DELTA_CHARS,
    MAX_MESSAGE_CHARS, MAX_THINKING_CHARS, MAX_TOOL_OUTPUT_CHARS,
};
use crate::agent::provider::{
    command_proxy_url, configured_proxy_url, parse_model_selection, proxy_origin, registry_for,
    AuthTokenSource, CottageTransport, ModelSelection, SealedPost, SessionKeys,
};
use crate::agent::runtime::valid_conversation_id;
use crate::agent::trust::TrustPins;

use super::client::{
    AttachClient, ClientError, FsBrowse, FsEntry, FsEntryKind, RuleRevocation, RuleView,
    SessionInfo, SshAttach,
};
use super::host::{self, SshHost};
use super::install::{
    detect_target, helper_resource_path, install_helper, InstallError, InstallOutcome,
    RemoteTarget, SshRunner,
};
use super::model_host::{LocalModelHost, PiModelHost};
use super::web_host::{LocalWebHost, WebToolHost};

/// The most characters one prompt may carry, matching `cottage-agent`.
pub const MAX_PROMPT_CHARS: usize = 100_000;

/// The daemon error code for a session it no longer has.
const SESSION_NOT_FOUND: i64 = -32011;
/// The daemon error code for a workspace it refused.
const WORKSPACE_REFUSED: i64 = -32010;

/// One SSH host the app can connect to, as the picker shows it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteHostInfo {
    /// The SSH config alias, which is the only address the client sends.
    pub alias: String,
    /// The configured host name, when the config names one.
    pub hostname: Option<String>,
    /// The configured user, when the config names one.
    pub user: Option<String>,
    /// The configured port.
    pub port: u16,
}

/// One directory entry in a remote workspace.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFsEntry {
    /// The entry name, without a path.
    pub name: String,
    /// `file`, `dir`, `symlink`, or `other`.
    pub kind: String,
}

impl From<FsEntry> for RemoteFsEntry {
    fn from(entry: FsEntry) -> Self {
        let kind = match entry.kind {
            FsEntryKind::File => "file",
            FsEntryKind::Dir => "dir",
            FsEntryKind::Symlink => "symlink",
            FsEntryKind::Other => "other",
        };
        Self {
            name: entry.name,
            kind: kind.to_string(),
        }
    }
}

/// One folder in a remote directory listing.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFsBrowseEntry {
    /// The folder name, without a path.
    pub name: String,
    /// The absolute path to that folder.
    pub path: String,
}

/// One directory listing for the remote folder picker.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFsBrowse {
    /// The absolute canonical folder this listing names.
    pub path: String,
    /// The parent folder, or null at the filesystem root.
    pub parent: Option<String>,
    /// The folders inside it.
    pub entries: Vec<RemoteFsBrowseEntry>,
    /// True when the daemon stopped at its entry cap.
    pub truncated: bool,
    /// Whether this folder itself can be a project root.
    pub selectable: bool,
    /// A policy refusal, or a warning label for a broad selectable root.
    pub reason: Option<String>,
}

impl From<FsBrowse> for RemoteFsBrowse {
    fn from(listing: FsBrowse) -> Self {
        Self {
            path: listing.path,
            parent: listing.parent,
            entries: listing
                .entries
                .into_iter()
                .map(|entry| RemoteFsBrowseEntry {
                    name: entry.name,
                    path: entry.path,
                })
                .collect(),
            truncated: listing.truncated,
            selectable: listing.selectable,
            reason: listing.reason,
        }
    }
}

/// The result of opening a remote session.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStartInfo {
    /// The app conversation that now owns the remote session.
    pub conversation_id: String,
    /// The daemon session id.
    pub session_id: String,
    /// The SSH config alias the session runs on.
    pub alias: String,
    /// The workspace the daemon opened.
    pub workspace: String,
    /// Whether this start uploaded a new helper instead of using the current
    /// one.
    pub installed: bool,
}

/// The result of one remote prompt.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePromptInfo {
    /// Whether the daemon accepted the prompt.
    pub accepted: bool,
}

/// The result of one remote cancel.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCancelInfo {
    /// Whether the daemon had a running turn to cancel.
    pub cancelled: bool,
}

/// The result of one remote stop.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStopInfo {
    /// Whether the daemon acknowledged the stop. The entry is dropped either
    /// way, which ends the SSH child and with it the remote attach.
    pub stopped: bool,
}

/// One transcript entry the app seeds a remote session with.
///
/// The app sends the turns it already shows, so a reconnect or a daemon restart
/// does not answer from an empty context. Nothing is stored here afterwards: a
/// later connect carries the history its caller read again.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteHistoryMessage {
    /// `user` or `assistant`.
    pub role: String,
    /// The text of the turn.
    pub text: String,
}

/// The most messages one connect may seed, matching `cottage-agent`.
const MAX_HISTORY_MESSAGES: usize = 200;
/// The most characters the seeded history may carry in total.
const MAX_HISTORY_CHARS: usize = 200_000;

/// Everything one connect decides before it touches a host.
#[derive(Clone, Debug)]
pub struct ConnectRequest {
    pub conversation_id: String,
    pub alias: String,
    /// The folder to open, or `None` for the helper-managed workspace.
    pub workspace: Option<String>,
    pub proxy_url: String,
    /// The transcript the daemon seeds its session with; empty starts fresh.
    pub history: Vec<RemoteHistoryMessage>,
    pub selection: ModelSelection,
    /// Initial approval mode, or `None` for the daemon's Ask default.
    pub permission_mode: Option<PermissionMode>,
    /// Initial web-search setting, or `None` for the daemon's off default.
    pub web_search_enabled: Option<bool>,
}

/// The hosts that resolve an alias, install a helper, open a connection, and
/// build a model host.
///
/// Production uses [`AppEnv`]; tests substitute a scripted fake so no process
/// starts and no socket opens.
pub trait RemoteEnv: Send + Sync {
    /// The hosts the SSH config names.
    fn hosts(&self) -> Result<Vec<SshHost>, String>;
    /// Detects the target, installs the bundled helper when it is stale, and
    /// starts the remote daemon.
    ///
    /// This is blocking (`std::process::Command`), so callers run it on a
    /// blocking thread.
    fn install(&self, alias: &str) -> Result<InstallOutcome, InstallError>;
    /// Starts one attached SSH client.
    fn open(&self, alias: &str) -> Result<AttachClient, ClientError>;
    /// Builds the model host from the app's sealed provider.
    fn model_host(
        &self,
        proxy_url: &str,
        selection: &ModelSelection,
    ) -> Result<Arc<dyn LocalModelHost>, String>;
    /// Builds the local web host that serves proxied web tool calls, when the
    /// app can construct it. Older/test environments may return `None`.
    fn web_host(&self, _proxy_url: &str) -> Option<Arc<dyn LocalWebHost>> {
        None
    }
    /// The emitter remote events are forwarded through.
    fn emitter(&self) -> Arc<dyn AgentEmitter>;
    /// The app version sent in `initialize`.
    fn client_version(&self) -> String;
}

/// The production environment: the real SSH config, helper install, and shell.
pub struct AppEnv {
    app: tauri::AppHandle,
    pins: Arc<TrustPins>,
}

impl AppEnv {
    pub fn new(app: tauri::AppHandle, pins: Arc<TrustPins>) -> Self {
        Self { app, pins }
    }

    /// The bundled helper for `target`, read from the app's resource dir.
    ///
    /// [`helper_resource_path`] is crate-root relative, so a packaged app must
    /// join it onto `resource_dir()` rather than the working directory.
    fn helper(&self, target: RemoteTarget) -> Result<Vec<u8>, InstallError> {
        use tauri::Manager;
        let root = self
            .app
            .path()
            .resource_dir()
            .map_err(|_| InstallError::HelperMissing)?;
        let path = root.join(helper_resource_path(target));
        std::fs::read(&path).map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => InstallError::HelperMissing,
            _ => InstallError::Io {
                message: error.to_string(),
            },
        })
    }
}

impl RemoteEnv for AppEnv {
    fn hosts(&self) -> Result<Vec<SshHost>, String> {
        host::load_ssh_config(&host::default_ssh_config())
            .map_err(|_| error::CODE_REMOTE_HOST.to_string())
    }

    fn install(&self, alias: &str) -> Result<InstallOutcome, InstallError> {
        let runner = SshRunner::new();
        let target = detect_target(&runner, alias)?;
        let helper = self.helper(target)?;
        install_helper(&runner, alias, target, &helper)
    }

    fn open(&self, alias: &str) -> Result<AttachClient, ClientError> {
        SshAttach::spawn(alias)
    }

    fn model_host(
        &self,
        proxy_url: &str,
        selection: &ModelSelection,
    ) -> Result<Arc<dyn LocalModelHost>, String> {
        let proxy_origin =
            proxy_origin(proxy_url).map_err(|_| error::CODE_NOT_CONFIGURED.to_string())?;
        let transport = Arc::new(CottageTransport::new(Arc::new(SealedPost::new(
            proxy_url.to_string(),
            proxy_origin,
            self.pins.clone(),
        ))));
        let keys = Arc::new(SessionKeys::new(Arc::new(AuthTokenSource::new(
            self.app.clone(),
        ))));
        let (registry, model) = registry_for(transport, keys.clone(), proxy_url, selection);
        Ok(Arc::new(PiModelHost::new(
            registry.stream_fn(),
            model,
            keys,
        )))
    }

    fn web_host(&self, proxy_url: &str) -> Option<Arc<dyn LocalWebHost>> {
        let tokens = Arc::new(AuthTokenSource::new(self.app.clone()));
        match crate::agent::web::build_web_tools(proxy_url, self.pins.clone(), tokens) {
            Ok(tools) => Some(Arc::new(WebToolHost::new(tools))),
            Err(reason) => {
                log::warn!("Web search proxy is unavailable: {reason}");
                None
            }
        }
    }

    fn emitter(&self) -> Arc<dyn AgentEmitter> {
        Arc::new(TauriEmitter::new(self.app.clone()))
    }

    fn client_version(&self) -> String {
        env!("CARGO_PKG_VERSION").to_string()
    }
}

/// Receives remote session lifecycle and forwarded events for host adapters.
///
/// Callbacks run on the session worker or command task that caused them and
/// must not block: they only record state and enqueue outbound control work.
pub trait RemoteSessionObserver: Send + Sync {
    /// A remote session was opened for a conversation.
    fn session_opened(&self, conversation_id: &str, alias: &str);
    /// One event was forwarded to the webview for a conversation.
    fn session_event(&self, conversation_id: &str, alias: &str, event: Value);
    /// A permission reply settled a pending approval.
    fn approval_resolved(&self, conversation_id: &str, request_id: &str, confirmed: bool);
    /// A remote session was stopped or dropped.
    fn session_closed(&self, conversation_id: &str);
}

/// The remote sessions this app holds, keyed by conversation id.
#[derive(Default)]
pub struct RemoteSessions {
    map: AsyncMutex<HashMap<String, Arc<RemoteEntry>>>,
    /// One short-lived folder browser connection per selected host, reused
    /// while the reader clicks through folders so each step needs no install.
    browse: AsyncMutex<Option<BrowseConnection>>,
    /// Observers for control host adapters. Registration appends, so a later
    /// adapter install cannot displace an earlier one.
    observers: StdMutex<Vec<Arc<dyn RemoteSessionObserver>>>,
}

struct BrowseConnection {
    alias: String,
    client: AttachClient,
}

impl RemoteSessions {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers an observer notified of session lifecycle and events.
    ///
    /// Installing the same observer again is a no-op; distinct observers all
    /// receive notifications.
    pub fn set_observer(&self, observer: Arc<dyn RemoteSessionObserver>) {
        let mut observers = self
            .observers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !observers
            .iter()
            .any(|existing| Arc::ptr_eq(existing, &observer))
        {
            observers.push(observer);
        }
    }

    fn observers(&self) -> Vec<Arc<dyn RemoteSessionObserver>> {
        self.observers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Lists live remote sessions as `(conversation_id, alias)` pairs.
    pub async fn active_entries(&self) -> Vec<(String, String)> {
        let map = self.map.lock().await;
        let mut entries: Vec<(String, String)> = map
            .iter()
            .map(|(conversation_id, entry)| (conversation_id.clone(), entry.alias.clone()))
            .collect();
        entries.sort();
        entries
    }

    /// Updates one live remote session's approval mode and/or web setting.
    pub async fn configure(
        &self,
        conversation_id: &str,
        permission_mode: Option<PermissionMode>,
        web_search_enabled: Option<bool>,
    ) -> Result<bool, String> {
        if conversation_id.trim().is_empty() || !valid_conversation_id(conversation_id) {
            return Err(error::CODE_INVALID_INPUT.to_string());
        }
        let entry = self.entry(conversation_id).await?;
        match entry
            .run(&Operation::Configure {
                permission_mode,
                web_search_enabled,
            })
            .await
        {
            Ok(Reply::Configured(configured)) => Ok(configured),
            Ok(_) => Err(error::CODE_REMOTE_SESSION.into()),
            Err(failure) => self.failed(conversation_id, failure).await,
        }
    }

    /// Opens a session for `request.conversation_id`, replacing an older one.
    pub async fn connect(
        &self,
        request: ConnectRequest,
        env: Arc<dyn RemoteEnv>,
    ) -> Result<RemoteStartInfo, String> {
        // The helper turns the id into a folder name, so a bad one is refused
        // before anything reaches the host.
        if !valid_conversation_id(&request.conversation_id) {
            return Err(error::CODE_INVALID_INPUT.into());
        }
        host::validate_alias(&request.alias).map_err(|_| error::CODE_REMOTE_HOST.to_string())?;
        let hosts = env.hosts()?;
        if !hosts.iter().any(|host| host.alias == request.alias) {
            return Err(error::CODE_REMOTE_HOST.into());
        }
        // Refused before the helper is installed or a child is started, so a
        // bad transcript costs no SSH connection.
        validate_history(&request.history)?;
        let workspace = request
            .workspace
            .as_deref()
            .filter(|workspace| !workspace.trim().is_empty());

        // Detection and installation both shell out, so they must not run on a
        // runtime worker. The env is held by the closure, not by a borrow.
        let installer = env.clone();
        let alias = request.alias.clone();
        let outcome = tokio::task::spawn_blocking(move || installer.install(&alias))
            .await
            .map_err(|_| error::CODE_REMOTE_INSTALL.to_string())?
            .map_err(|failure| {
                log::warn!("The remote helper could not be installed: {failure}");
                error::CODE_REMOTE_INSTALL.to_string()
            })?;

        let model_host = env.model_host(&request.proxy_url, &request.selection)?;
        let web_host = env.web_host(&request.proxy_url);
        let (sender, receiver) = mpsc::unbounded_channel();
        let mut client = match open_client(
            &*env,
            &request.alias,
            &request.conversation_id,
            None,
            &sender,
            &model_host,
            web_host.as_ref(),
        )
        .await
        {
            Ok(client) => client,
            Err(failure) => {
                log::warn!("The remote session could not open: {}", failure.code);
                return Err(failure.code.to_string());
            }
        };
        let session: SessionInfo = match client
            .session_create_with_controls(
                &request.conversation_id,
                workspace,
                &request.history,
                request.permission_mode,
                request.web_search_enabled,
            )
            .await
        {
            Ok(session) => session,
            Err(error) => {
                log::warn!("The remote session could not be created: {error}");
                return Err(Failure::from_client(&error).code.to_string());
            }
        };
        client.set_session(session.id.clone());

        let forwarder = spawn_forwarder(
            receiver,
            env.emitter(),
            request.alias.clone(),
            request.conversation_id.clone(),
            self.observers(),
        );
        let entry = Arc::new(RemoteEntry {
            conversation_id: request.conversation_id.clone(),
            alias: request.alias.clone(),
            session_id: session.id.clone(),
            env,
            model_host,
            web_host,
            sink: sender,
            connection: AsyncMutex::new(client),
            forwarder,
        });
        let previous = self
            .map
            .lock()
            .await
            .insert(request.conversation_id.clone(), entry);
        if let Some(previous) = previous {
            // A second connect for one conversation replaces the first rather
            // than leaking its child.
            previous.shutdown().await;
        }
        for observer in self.observers() {
            observer.session_opened(&request.conversation_id, &request.alias);
        }

        Ok(RemoteStartInfo {
            conversation_id: request.conversation_id,
            session_id: session.id,
            alias: request.alias,
            workspace: session.workspace,
            installed: matches!(outcome, InstallOutcome::Installed { .. }),
        })
    }

    /// Lists the folders under one absolute host path for the folder picker.
    ///
    /// The first call for a host installs the helper if needed, starts the
    /// daemon, and opens one bare attach. Later calls on the same host reuse
    /// that attach, so clicking through folders runs one `fs.browse` each.
    pub async fn browse(
        &self,
        alias: &str,
        path: &str,
        env: Arc<dyn RemoteEnv>,
    ) -> Result<RemoteFsBrowse, String> {
        host::validate_alias(alias).map_err(|_| error::CODE_REMOTE_HOST.to_string())?;
        if path.as_bytes().contains(&0) || (!path.is_empty() && !path.starts_with('/')) {
            return Err(error::CODE_INVALID_INPUT.to_string());
        }
        let hosts = env.hosts()?;
        if !hosts.iter().any(|host| host.alias == alias) {
            return Err(error::CODE_REMOTE_HOST.into());
        }
        let mut guard = self.browse.lock().await;
        if guard.as_ref().is_none_or(|entry| entry.alias != alias) {
            *guard = None;
        }
        if guard.is_none() {
            let client = open_browser(env.clone(), alias).await?;
            *guard = Some(BrowseConnection {
                alias: alias.to_string(),
                client,
            });
        }
        let entry = guard.as_mut().expect("the browser was just opened");
        match entry.client.fs_browse(path).await {
            Ok(listing) => Ok(listing.into()),
            Err(ClientError::Closed { sent: false }) => {
                *guard = None;
                let mut client = open_browser(env.clone(), alias).await?;
                let result = client.fs_browse(path).await;
                *guard = Some(BrowseConnection {
                    alias: alias.to_string(),
                    client,
                });
                match result {
                    Ok(listing) => Ok(listing.into()),
                    Err(failed) => {
                        *guard = None;
                        Err(browser_failure(&failed))
                    }
                }
            }
            Err(failed) => {
                *guard = None;
                Err(browser_failure(&failed))
            }
        }
    }

    /// Sends one prompt to a remote session.
    pub async fn prompt(
        &self,
        conversation_id: &str,
        text: &str,
    ) -> Result<RemotePromptInfo, String> {
        validate_prompt(text)?;
        let entry = self.entry(conversation_id).await?;
        match entry.run(&Operation::Prompt(text)).await {
            Ok(Reply::Prompt(accepted)) => Ok(RemotePromptInfo { accepted }),
            Ok(_) => Err(error::CODE_REMOTE_SESSION.into()),
            Err(failure) => self.failed(conversation_id, failure).await,
        }
    }

    /// Cancels the current turn of a remote session.
    pub async fn cancel(&self, conversation_id: &str) -> Result<RemoteCancelInfo, String> {
        let entry = self.entry(conversation_id).await?;
        match entry.run(&Operation::Cancel).await {
            Ok(Reply::Cancel(cancelled)) => Ok(RemoteCancelInfo { cancelled }),
            Ok(_) => Err(error::CODE_REMOTE_SESSION.into()),
            Err(failure) => self.failed(conversation_id, failure).await,
        }
    }

    /// Answers one shell confirmation the daemon is waiting for.
    ///
    /// `resolved` is false when the request already ended; the command does not
    /// run either way, so the caller reports the answer and does not retry.
    pub async fn permission_reply(
        &self,
        conversation_id: &str,
        request_id: &str,
        approved: bool,
        remember: bool,
    ) -> Result<bool, String> {
        if conversation_id.trim().is_empty()
            || request_id.trim().is_empty()
            || !valid_conversation_id(conversation_id)
            || !valid_approval_id(request_id)
        {
            return Err(error::CODE_INVALID_INPUT.to_string());
        }
        let entry = self.entry(conversation_id).await?;
        match entry
            .run(&Operation::Approval {
                request_id,
                approved,
                remember,
            })
            .await
        {
            Ok(Reply::Approval(resolved)) => {
                if resolved {
                    for observer in self.observers() {
                        observer.approval_resolved(conversation_id, request_id, approved);
                    }
                }
                Ok(resolved)
            }
            Ok(_) => Err(error::CODE_REMOTE_SESSION.into()),
            Err(failure) => self.failed(conversation_id, failure).await,
        }
    }

    /// Lists every user rule the remote host keeps.
    pub async fn rules_list(&self, conversation_id: &str) -> Result<Vec<RuleView>, String> {
        let entry = self.entry(conversation_id).await?;
        match entry.run(&Operation::RulesList).await {
            Ok(Reply::Rules(rules)) => Ok(rules),
            Ok(_) => Err(error::CODE_REMOTE_SESSION.into()),
            Err(failure) => self.failed(conversation_id, failure).await,
        }
    }

    /// Adds the exact rule for one command and returns every user rule.
    pub async fn rules_add(
        &self,
        conversation_id: &str,
        command: &str,
        effect: &str,
    ) -> Result<Vec<RuleView>, String> {
        if conversation_id.trim().is_empty()
            || !valid_conversation_id(conversation_id)
            || command.trim().is_empty()
            || !matches!(effect, "allow" | "ask" | "deny")
        {
            return Err(error::CODE_INVALID_INPUT.to_string());
        }
        let entry = self.entry(conversation_id).await?;
        match entry.run(&Operation::RulesAdd { command, effect }).await {
            Ok(Reply::Rules(rules)) => Ok(rules),
            Ok(_) => Err(error::CODE_REMOTE_SESSION.into()),
            Err(failure) => self.failed(conversation_id, failure).await,
        }
    }

    /// Removes one user rule and returns what remains.
    pub async fn rules_revoke(
        &self,
        conversation_id: &str,
        id: &str,
    ) -> Result<RuleRevocation, String> {
        if conversation_id.trim().is_empty()
            || !valid_conversation_id(conversation_id)
            || id.trim().is_empty()
        {
            return Err(error::CODE_INVALID_INPUT.to_string());
        }
        let entry = self.entry(conversation_id).await?;
        match entry.run(&Operation::RulesRevoke { id }).await {
            Ok(Reply::Revocation(revocation)) => Ok(revocation),
            Ok(_) => Err(error::CODE_REMOTE_SESSION.into()),
            Err(failure) => self.failed(conversation_id, failure).await,
        }
    }

    /// Lists one directory in a remote workspace.
    pub async fn fs_list(
        &self,
        conversation_id: &str,
        path: &str,
    ) -> Result<Vec<RemoteFsEntry>, String> {
        let entry = self.entry(conversation_id).await?;
        match entry.run(&Operation::List(path)).await {
            Ok(Reply::List(entries)) => Ok(entries.into_iter().map(RemoteFsEntry::from).collect()),
            Ok(_) => Err(error::CODE_REMOTE_SESSION.into()),
            Err(failure) => self.failed(conversation_id, failure).await,
        }
    }

    /// Stops one remote session and drops its entry.
    ///
    /// The stop is best effort: the entry is dropped either way, and its SSH
    /// child ends the remote attach and its sessions. `stopped` says whether
    /// the daemon acknowledged the stop before the entry was dropped.
    pub async fn stop(&self, conversation_id: &str) -> Result<RemoteStopInfo, String> {
        let entry = self
            .map
            .lock()
            .await
            .remove(conversation_id)
            .ok_or_else(|| error::CODE_NOT_STARTED.to_string())?;
        for observer in self.observers() {
            observer.session_closed(conversation_id);
        }
        Ok(RemoteStopInfo {
            stopped: entry.shutdown().await,
        })
    }

    /// Stops a remote session if it exists.
    ///
    /// There is no caller to report to, so a daemon that does not acknowledge
    /// the stop is logged and the entry is dropped anyway. The lock is released
    /// before the stop, so a wedged host cannot hold up another command.
    pub async fn disconnect(&self, conversation_id: &str) {
        let entry = self.map.lock().await.remove(conversation_id);
        if let Some(entry) = entry {
            for observer in self.observers() {
                observer.session_closed(conversation_id);
            }
            entry.shutdown().await;
        }
    }

    /// Drops every entry. Each drop closes its SSH child and forwarder; the
    /// daemon session is stopped best effort by [`RemoteEntry::shutdown`] on
    /// the explicit commands, not here, so an app abort cannot block.
    pub async fn abort_all(&self) {
        let removed: Vec<String> = {
            let mut map = self.map.lock().await;
            let ids = map.keys().cloned().collect();
            map.clear();
            ids
        };
        for observer in self.observers() {
            for conversation_id in &removed {
                observer.session_closed(conversation_id);
            }
        }
    }

    /// How many remote sessions are live, for tests.
    #[cfg(test)]
    pub async fn len(&self) -> usize {
        self.map.lock().await.len()
    }

    async fn entry(&self, conversation_id: &str) -> Result<Arc<RemoteEntry>, String> {
        self.map
            .lock()
            .await
            .get(conversation_id)
            .cloned()
            .ok_or_else(|| error::CODE_NOT_STARTED.to_string())
    }

    /// Turns a failed operation into a command error, dropping the entry when
    /// the daemon no longer has its session.
    async fn failed<T>(&self, conversation_id: &str, failure: Failure) -> Result<T, String> {
        if failure.gone {
            let removed = self.map.lock().await.remove(conversation_id);
            if removed.is_some() {
                for observer in self.observers() {
                    observer.session_closed(conversation_id);
                }
            }
        }
        Err(failure.code.to_string())
    }
}

/// One live remote session.
pub struct RemoteEntry {
    conversation_id: String,
    alias: String,
    session_id: String,
    env: Arc<dyn RemoteEnv>,
    model_host: Arc<dyn LocalModelHost>,
    web_host: Option<Arc<dyn LocalWebHost>>,
    sink: mpsc::UnboundedSender<Value>,
    connection: AsyncMutex<AttachClient>,
    forwarder: JoinHandle<()>,
}

impl RemoteEntry {
    /// Runs one operation on the live connection, reconnecting once if the
    /// pipe closed before the frame was written. A daemon error is returned as
    /// is: a refusal is not a transport failure.
    ///
    /// A close after the frame was written is reported instead of retried: the
    /// daemon does not deduplicate, so a repeated `session.prompt` would queue
    /// a second turn, and a repeated `session.cancel` or `fs.list` would at
    /// best duplicate work.
    async fn run(&self, operation: &Operation<'_>) -> Result<Reply, Failure> {
        let mut client = self.connection.lock().await;
        match execute(&mut client, operation).await {
            Ok(reply) => Ok(reply),
            Err(ClientError::Closed { sent: true }) => {
                log::warn!(
                    "The remote connection closed after the request was written; not retrying"
                );
                Err(Failure::from_client(&ClientError::Closed { sent: true }))
            }
            Err(ClientError::Closed { sent: false }) => {
                log::warn!("The remote connection closed; reconnecting once");
                let fresh = self.reopen().await?;
                // Swap only after the new connection is usable, so a failed
                // reconnect leaves the old client in place to be dropped with
                // the entry and never emits a duplicate event.
                *client = fresh;
                execute(&mut client, operation)
                    .await
                    .map_err(|error| Failure::from_client(&error))
            }
            Err(error) => Err(Failure::from_client(&error)),
        }
    }

    /// Opens a new attachment to the same host and session.
    async fn reopen(&self) -> Result<AttachClient, Failure> {
        open_client(
            &*self.env,
            &self.alias,
            &self.conversation_id,
            Some(&self.session_id),
            &self.sink,
            &self.model_host,
            self.web_host.as_ref(),
        )
        .await
    }

    /// Stops the daemon session best effort and reports whether the daemon
    /// acknowledged it.
    ///
    /// The SSH child closes when this entry drops, which ends the remote attach
    /// and every session behind it, so a failed stop leaks only for the child's
    /// lifetime. The failure is logged because a dropped entry cannot report it.
    async fn shutdown(&self) -> bool {
        let mut client = self.connection.lock().await;
        match client.stop_session().await {
            Ok(()) => true,
            Err(failed) => {
                log::warn!("The remote session could not be stopped best effort: {failed}");
                false
            }
        }
    }
}

impl Drop for RemoteEntry {
    fn drop(&mut self) {
        self.forwarder.abort();
    }
}

/// The fields an entry would otherwise log or leak if an operation ran on a
/// stale connection.
#[derive(Clone, Copy, Debug)]
enum Operation<'a> {
    Prompt(&'a str),
    Cancel,
    Configure {
        permission_mode: Option<PermissionMode>,
        web_search_enabled: Option<bool>,
    },
    List(&'a str),
    Approval {
        request_id: &'a str,
        approved: bool,
        remember: bool,
    },
    RulesList,
    RulesAdd {
        command: &'a str,
        effect: &'a str,
    },
    RulesRevoke {
        id: &'a str,
    },
}

/// What one operation produced.
enum Reply {
    Prompt(bool),
    Cancel(bool),
    Configured(bool),
    List(Vec<FsEntry>),
    Approval(bool),
    Rules(Vec<RuleView>),
    Revocation(RuleRevocation),
}

async fn execute(
    client: &mut AttachClient,
    operation: &Operation<'_>,
) -> Result<Reply, ClientError> {
    match operation {
        Operation::Prompt(text) => client.send_prompt(text).await.map(Reply::Prompt),
        Operation::Cancel => client.cancel_prompt().await.map(Reply::Cancel),
        Operation::Configure {
            permission_mode,
            web_search_enabled,
        } => client
            .session_configure(*permission_mode, *web_search_enabled)
            .await
            .map(Reply::Configured),
        Operation::List(path) => client.fs_list(path).await.map(Reply::List),
        Operation::Approval {
            request_id,
            approved,
            remember,
        } => client
            .approval_reply(request_id, *approved, *remember)
            .await
            .map(Reply::Approval),
        Operation::RulesList => client.rules_list().await.map(Reply::Rules),
        Operation::RulesAdd { command, effect } => {
            client.rules_add(command, effect).await.map(Reply::Rules)
        }
        Operation::RulesRevoke { id } => client.rules_revoke(id).await.map(Reply::Revocation),
    }
}

/// A typed operation failure whose entry may have to be dropped.
#[derive(Clone, Copy, Debug)]
struct Failure {
    code: &'static str,
    gone: bool,
}

impl Failure {
    fn from_client(failed: &ClientError) -> Self {
        match failed {
            ClientError::Remote { code, .. } if *code == SESSION_NOT_FOUND => Self {
                code: error::CODE_REMOTE_SESSION_GONE,
                gone: true,
            },
            ClientError::Remote { code, .. } if *code == WORKSPACE_REFUSED => Self {
                code: error::CODE_REMOTE_WORKSPACE,
                gone: false,
            },
            _ => {
                log::warn!("The remote session failed: {failed}");
                Self {
                    code: error::CODE_REMOTE_SESSION,
                    gone: false,
                }
            }
        }
    }
}

/// Runs the install step off the async workers, then opens one bare attach
/// that is initialized and ready to answer `fs.browse`.
async fn open_browser(env: Arc<dyn RemoteEnv>, alias: &str) -> Result<AttachClient, String> {
    // Install checks the target over SSH and uploads the helper when stale, so
    // it blocks and must not hold an async worker.
    let install_env = env.clone();
    let install_alias = alias.to_string();
    tokio::task::spawn_blocking(move || install_env.install(&install_alias))
        .await
        .map_err(|_| error::CODE_REMOTE_INSTALL.to_string())?
        .map_err(|failure| {
            log::warn!("The remote helper could not be installed for browsing: {failure}");
            error::CODE_REMOTE_INSTALL.to_string()
        })?;
    let mut client = env.open(alias).map_err(|failed| failed_code(&failed))?;
    let initialized = client
        .initialize(&env.client_version())
        .await
        .map_err(|failed| failed_code(&failed))?;
    if !initialized.capabilities.fs {
        return Err(error::CODE_REMOTE_SESSION.to_string());
    }
    Ok(client)
}

fn browser_failure(failed: &ClientError) -> String {
    failed_code(failed)
}

fn failed_code(failed: &ClientError) -> String {
    log::warn!("The remote folder browser failed: {failed}");
    error::CODE_REMOTE_SESSION.to_string()
}

/// Opens one attachment and installs everything the reader needs.
async fn open_client(
    env: &dyn RemoteEnv,
    alias: &str,
    conversation_id: &str,
    session: Option<&str>,
    sink: &mpsc::UnboundedSender<Value>,
    model_host: &Arc<dyn LocalModelHost>,
    web_host: Option<&Arc<dyn LocalWebHost>>,
) -> Result<AttachClient, Failure> {
    let mut client = env.open(alias).map_err(|failed| {
        log::warn!("The remote host could not be reached: {failed}");
        Failure {
            code: error::CODE_REMOTE_SESSION,
            gone: false,
        }
    })?;
    client.set_model_host(model_host.clone());
    if let Some(web_host) = web_host {
        client.set_web_host(web_host.clone());
    }
    client.set_event_sink(sink.clone());
    client.set_conversation_id(conversation_id);
    if let Some(session) = session {
        client.set_session(session);
    }
    let initialized = client
        .initialize(&env.client_version())
        .await
        .map_err(|failed| Failure::from_client(&failed))?;
    if !initialized.capabilities.agent {
        // A helper that reports no agent capability is an older build: the
        // first prompt would fail as `agent-remote-session`, naming the
        // connection instead of the helper that needs reinstalling.
        log::warn!(
            "The remote helper version {} cannot run agent turns",
            initialized.version
        );
        return Err(Failure {
            code: error::CODE_REMOTE_INSTALL,
            gone: false,
        });
    }
    Ok(client)
}

/// Turns the daemon's event stream into the app's channels.
fn spawn_forwarder(
    mut receiver: mpsc::UnboundedReceiver<Value>,
    emitter: Arc<dyn AgentEmitter>,
    alias: String,
    conversation_id: String,
    observers: Vec<Arc<dyn RemoteSessionObserver>>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        while let Some(event) = receiver.recv().await {
            forward_observed(
                emitter.as_ref(),
                &alias,
                &conversation_id,
                &observers,
                event,
            );
        }
    })
}

/// Emits one event on the channel its `type` names.
///
/// A value without a string `type`, or with a type this build does not
/// display, is dropped with a log. It is never emitted on a guessed channel.
#[cfg(test)]
fn forward(emitter: &dyn AgentEmitter, alias: &str, event: Value) {
    forward_observed(emitter, alias, "", &[], event);
}

fn forward_observed(
    emitter: &dyn AgentEmitter,
    alias: &str,
    conversation_id: &str,
    observers: &[Arc<dyn RemoteSessionObserver>],
    mut event: Value,
) {
    let Some(kind) = event.get("type").and_then(Value::as_str).map(str::to_owned) else {
        log::warn!("A remote event had no type and was dropped");
        return;
    };
    let Some(channel) = channel_for(&kind) else {
        log::warn!("A remote event of type {kind} has no channel and was dropped");
        return;
    };
    if kind == "permission" {
        let id = event.get("requestId").and_then(Value::as_str);
        if !id.is_some_and(valid_approval_id) {
            log::warn!("A remote permission had an id this app did not issue and was dropped");
            return;
        }
        event["remoteAlias"] = Value::String(alias.to_string());
    }
    if kind == "error" {
        normalize_error_code(&mut event);
    }
    if kind == "receipt" {
        event["remoteAlias"] = Value::String(alias.to_string());
    }
    cap_event(&kind, &mut event);
    // A peer controls this payload. The frame cap bounds one notification, not
    // what the webview stores, so refuse anything the local caps leave large.
    let size = serde_json::to_vec(&event)
        .map(|bytes| bytes.len())
        .unwrap_or(usize::MAX);
    if size > MAX_REMOTE_EVENT_BYTES {
        log::warn!("A remote event of {size} bytes was dropped");
        return;
    }
    let matches_conversation =
        event.get("conversationId").and_then(Value::as_str) == Some(conversation_id);
    let observed = (!observers.is_empty() && matches_conversation).then(|| event.clone());
    emitter.emit_raw(channel, event);
    if let Some(event) = observed {
        for observer in observers {
            observer.session_event(conversation_id, alias, event.clone());
        }
    }
}

/// Maps the daemon's internal failure codes to the app's stable error codes.
///
/// The daemon names the cause (`run-failed`, `no-reply`, `usage-denied`); the
/// app's failure copy is keyed by the runtime's own `agent-*` codes. An
/// unclassified run failure and a reply that produced no text are both a
/// stopped run to the person, matching the local runtime's error for an empty
/// reply. A usage denial keeps its plan notice and must not become a sign-out.
fn normalize_error_code(event: &mut Value) {
    let Some(code) = event.get("code").and_then(Value::as_str) else {
        return;
    };
    match code {
        "run-failed" | "no-reply" => {
            event["code"] = Value::String("agent-run-failed".to_owned());
        }
        "usage-denied" => {
            event["code"] = Value::String(error::CODE_USAGE_DENIED.to_owned());
        }
        _ => {}
    }
}

/// The largest payload one remote event may hand the webview after local caps.
const MAX_REMOTE_EVENT_BYTES: usize = 1024 * 1024;
/// The most reasoning stretches one message may carry into the transcript.
const MAX_THINKING_PARTS: usize = 8;

/// Trims the peer-controlled string fields of one event to the local budgets.
fn cap_event(kind: &str, event: &mut Value) {
    for field in [
        "conversationId",
        "messageId",
        "sessionId",
        "role",
        "createdAt",
        "level",
    ] {
        cap_string(event, field, 128);
    }
    match kind {
        "delta" => cap_string(event, "text", MAX_DELTA_CHARS),
        "thinking" => cap_string(event, "text", MAX_DELTA_CHARS),
        "message" => {
            cap_string(event, "text", MAX_MESSAGE_CHARS);
            if let Some(parts) = event.get_mut("thinking").and_then(Value::as_array_mut) {
                parts.truncate(MAX_THINKING_PARTS);
                for part in parts {
                    cap_string(part, "text", MAX_THINKING_CHARS);
                }
            }
        }
        "tool" => {
            cap_string(event, "toolCallId", 128);
            cap_string(event, "name", 128);
            cap_string(event, "status", 32);
            if let Some(output) = event.get_mut("output") {
                if let Some(text) = output.as_str() {
                    let (kept, _) = cap_text(text, MAX_TOOL_OUTPUT_CHARS);
                    *output = Value::String(kept);
                }
            }
            if let Some(input) = event.get("input") {
                event["input"] = cap_tool_input(input);
            }
        }
        "permission" => {
            cap_string(event, "requestId", 40);
            cap_string(event, "toolName", 128);
            cap_string(event, "summary", 4_096);
            if let Some(ms) = event.get("timeoutMs").and_then(Value::as_u64) {
                event["timeoutMs"] = Value::from(ms.min(120_000));
            }
        }
        "error" => {
            cap_string(event, "code", 64);
            cap_string(event, "message", 4_096);
        }
        "receipt" => {
            if let Some(receipt) = event.get_mut("receipt") {
                cap_string(receipt, "command", 4_096);
                cap_string(receipt, "cwd", 1_024);
                cap_string(receipt, "matchedRule", 256);
                cap_string(receipt, "sandboxKind", 64);
                cap_string(receipt, "decision", 32);
            }
        }
        _ => {}
    }
}

fn cap_string(value: &mut Value, field: &str, max: usize) {
    if let Some(text) = value.get(field).and_then(Value::as_str) {
        let (kept, _) = cap_text(text, max);
        value[field] = Value::String(kept);
    }
}

/// The daemon's approval ids are `ap-<n>`. A remote event carrying anything
/// else cannot address one of this app's local approvals.
fn valid_approval_id(value: &str) -> bool {
    value.len() <= 40
        && value
            .strip_prefix("ap-")
            .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_digit()))
}

/// Validates a prompt before it reaches the wire, matching the daemon's limits.
fn validate_prompt(text: &str) -> Result<(), String> {
    if text.trim().is_empty() {
        return Err(error::CODE_EMPTY_PROMPT.to_string());
    }
    if text.chars().count() > MAX_PROMPT_CHARS {
        return Err(error::CODE_REMOTE_PROMPT.to_string());
    }
    Ok(())
}

/// Validates seeded history before a host is touched, matching the daemon's
/// limits.
///
/// A bad role or an empty text is invalid input; an oversized array or text is
/// a prompt refusal. The daemon repeats the check, so an older app cannot seed
/// past the limits.
fn validate_history(history: &[RemoteHistoryMessage]) -> Result<(), String> {
    if history.len() > MAX_HISTORY_MESSAGES {
        return Err(error::CODE_REMOTE_PROMPT.to_string());
    }
    let mut total = 0usize;
    for message in history {
        if !matches!(message.role.as_str(), "user" | "assistant") {
            return Err(error::CODE_INVALID_INPUT.to_string());
        }
        if message.text.trim().is_empty() {
            return Err(error::CODE_INVALID_INPUT.to_string());
        }
        let chars = message.text.chars().count();
        if chars > MAX_PROMPT_CHARS {
            return Err(error::CODE_REMOTE_PROMPT.to_string());
        }
        total += chars;
        if total > MAX_HISTORY_CHARS {
            return Err(error::CODE_REMOTE_PROMPT.to_string());
        }
    }
    Ok(())
}

/// Lists the SSH config hosts the app may connect to.
pub fn hosts() -> Result<Vec<RemoteHostInfo>, String> {
    let hosts = host::load_ssh_config(&host::default_ssh_config())
        .map_err(|_| error::CODE_REMOTE_HOST.to_string())?;
    Ok(hosts
        .into_iter()
        .map(|host| RemoteHostInfo {
            alias: host.alias,
            hostname: host.hostname,
            user: host.user,
            port: host.port,
        })
        .collect())
}

/// Adds one validated host block to `path`, shared by the local command and
/// the controller-facing SSH adapter.
pub(crate) fn add_host_at(
    path: &Path,
    alias: &str,
    hostname: &str,
    user: Option<&str>,
    port: u16,
) -> Result<RemoteHostInfo, String> {
    let added = host::append_ssh_host(path, alias, hostname, user, port)?;
    Ok(RemoteHostInfo {
        alias: added.alias,
        hostname: added.hostname,
        user: added.user,
        port: added.port,
    })
}

/// Adds one host block to the default SSH config.
pub fn add_host(
    alias: &str,
    hostname: &str,
    user: Option<&str>,
    port: Option<u16>,
) -> Result<RemoteHostInfo, String> {
    add_host_at(
        &host::default_ssh_config(),
        alias,
        hostname,
        user,
        port.unwrap_or(host::DEFAULT_PORT),
    )
}

/// Checks that one setup request names a host the config actually declares.
pub(crate) fn validate_setup_target(alias: &str, hosts: &[SshHost]) -> Result<(), &'static str> {
    host::validate_alias(alias).map_err(|_| "host-alias-invalid")?;
    if !hosts.iter().any(|host| host.alias == alias) {
        return Err("host-not-found");
    }
    Ok(())
}

/// Installs or refreshes the bundled helper on one configured alias and starts
/// its daemon, without opening a conversation.
pub async fn setup_host(env: Arc<dyn RemoteEnv>, alias: String) -> Result<(), String> {
    let hosts = env.hosts()?;
    validate_setup_target(&alias, &hosts).map_err(str::to_string)?;
    let installer = env.clone();
    let target = alias;
    tokio::task::spawn_blocking(move || installer.install(&target))
        .await
        .map_err(|_| error::CODE_REMOTE_INSTALL.to_string())?
        .map_err(|failure| {
            log::warn!("The remote helper could not be installed: {failure}");
            error::CODE_REMOTE_INSTALL.to_string()
        })?;
    Ok(())
}

/// The command arguments for one connect, resolved exactly as a local start.
///
/// A request never supplies a model URL, base URL, or token: only the model id
/// and reasoning flags, which [`parse_model_selection`] validates.
///
/// There is deliberately no `reasoning_effort` here. The daemon builds the
/// turn's `model.request` options, so an effort sent from this side would be
/// validated and then ignored; a parameter that looks like it picks the level
/// must not silently do nothing. `reasoning` still says the selected model
/// reasons even when its catalog entry publishes no tiers.
#[allow(clippy::too_many_arguments)]
pub(crate) fn start_request(
    conversation_id: String,
    alias: String,
    workspace: Option<String>,
    proxy_url: Option<String>,
    model: Option<String>,
    reasoning_efforts: Option<Vec<String>>,
    reasoning: Option<bool>,
    history: Option<Vec<RemoteHistoryMessage>>,
) -> Result<ConnectRequest, String> {
    start_request_with_controls(
        conversation_id,
        alias,
        workspace,
        proxy_url,
        model,
        reasoning_efforts,
        reasoning,
        history,
        None,
        None,
    )
}

/// The command arguments for one connect, carrying optional initial approval
/// and web-search settings. Old callers use [`start_request`] for defaults.
#[allow(clippy::too_many_arguments)]
pub(crate) fn start_request_with_controls(
    conversation_id: String,
    alias: String,
    workspace: Option<String>,
    proxy_url: Option<String>,
    model: Option<String>,
    reasoning_efforts: Option<Vec<String>>,
    reasoning: Option<bool>,
    history: Option<Vec<RemoteHistoryMessage>>,
    permission_mode: Option<PermissionMode>,
    web_search_enabled: Option<bool>,
) -> Result<ConnectRequest, String> {
    if !valid_conversation_id(&conversation_id) {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    let history = history.unwrap_or_default();
    validate_history(&history)?;
    let selection =
        parse_model_selection(model, reasoning_efforts, reasoning.unwrap_or(false), false)?;
    let proxy_url = command_proxy_url(proxy_url, configured_proxy_url)?;
    let workspace = workspace.filter(|workspace| !workspace.trim().is_empty());
    Ok(ConnectRequest {
        conversation_id,
        alias,
        workspace,
        proxy_url,
        history,
        selection,
        permission_mode,
        web_search_enabled,
    })
}

/// The remote sessions a command reaches through [`crate::agent::runtime::AgentState`].
fn registry(state: &crate::agent::runtime::AgentState) -> &RemoteSessions {
    state.remote()
}

/// Lists the SSH hosts the app can connect to.
#[tauri::command]
pub async fn agent_remote_hosts() -> Result<Vec<RemoteHostInfo>, String> {
    hosts()
}

/// Adds one SSH host block the reader asked for, then returns it as the host
/// list will read it. An alias already in the config is refused.
#[tauri::command]
pub async fn agent_remote_add_host(
    alias: String,
    hostname: String,
    user: Option<String>,
    port: Option<u16>,
) -> Result<RemoteHostInfo, String> {
    add_host(&alias, &hostname, user.as_deref(), port)
}

/// Installs or refreshes the bundled remote helper on one SSH host and starts
/// its daemon. Used by the Hosts setup action, outside any conversation.
#[tauri::command]
pub async fn agent_remote_setup_host(
    state: tauri::State<'_, crate::agent::runtime::AgentState>,
    alias: String,
) -> Result<(), String> {
    let env: Arc<dyn RemoteEnv> = Arc::new(AppEnv::new(state.app().clone(), state.pins()?));
    setup_host(env, alias).await.map_err(|code| {
        if code == "host-alias-invalid" || code == "host-not-found" {
            error::CODE_REMOTE_HOST.to_string()
        } else {
            code
        }
    })
}

/// Opens one remote session for a conversation.
///
/// `model` and `reasoning_efforts` come from the catalog entry the composer
/// read, exactly as [`crate::agent::runtime::agent_start`] takes them. There is
/// no `reasoning_effort`: the daemon builds each turn's `model.request`
/// options, so a level sent here could not be applied.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_remote_connect(
    state: tauri::State<'_, crate::agent::runtime::AgentState>,
    conversation_id: String,
    alias: String,
    workspace: Option<String>,
    proxy_url: Option<String>,
    model: Option<String>,
    reasoning_efforts: Option<Vec<String>>,
    reasoning: Option<bool>,
    history: Option<Vec<RemoteHistoryMessage>>,
) -> Result<RemoteStartInfo, String> {
    let request = start_request(
        conversation_id,
        alias,
        workspace,
        proxy_url,
        model,
        reasoning_efforts,
        reasoning,
        history,
    )?;
    let env: Arc<dyn RemoteEnv> = Arc::new(AppEnv::new(state.app().clone(), state.pins()?));
    registry(&state).connect(request, env).await
}

/// Stops a remote session if it exists.
#[tauri::command]
pub async fn agent_remote_disconnect(
    state: tauri::State<'_, crate::agent::runtime::AgentState>,
    conversation_id: String,
) -> Result<(), String> {
    registry(&state).disconnect(&conversation_id).await;
    Ok(())
}

/// Lists one directory in a remote workspace.
#[tauri::command]
pub async fn agent_remote_fs_list(
    state: tauri::State<'_, crate::agent::runtime::AgentState>,
    conversation_id: String,
    path: String,
) -> Result<Vec<RemoteFsEntry>, String> {
    registry(&state).fs_list(&conversation_id, &path).await
}

/// Lists the folders under one absolute host path for the folder picker.
#[tauri::command]
pub async fn agent_remote_browse(
    state: tauri::State<'_, crate::agent::runtime::AgentState>,
    alias: String,
    path: String,
) -> Result<RemoteFsBrowse, String> {
    let env: Arc<dyn RemoteEnv> = Arc::new(AppEnv::new(state.app().clone(), state.pins()?));
    registry(&state).browse(&alias, &path, env).await
}

/// Sends one prompt to a remote session.
#[tauri::command]
pub async fn agent_remote_prompt(
    state: tauri::State<'_, crate::agent::runtime::AgentState>,
    conversation_id: String,
    text: String,
) -> Result<RemotePromptInfo, String> {
    registry(&state).prompt(&conversation_id, &text).await
}

/// Cancels the current turn of a remote session.
#[tauri::command]
pub async fn agent_remote_cancel(
    state: tauri::State<'_, crate::agent::runtime::AgentState>,
    conversation_id: String,
) -> Result<RemoteCancelInfo, String> {
    registry(&state).cancel(&conversation_id).await
}

/// Answers one shell confirmation a remote daemon is waiting for.
#[tauri::command]
pub async fn agent_remote_permission_reply(
    state: tauri::State<'_, crate::agent::runtime::AgentState>,
    conversation_id: String,
    request_id: String,
    approved: bool,
    remember: bool,
) -> Result<bool, String> {
    registry(&state)
        .permission_reply(&conversation_id, &request_id, approved, remember)
        .await
}

/// Lists every user shell rule on the remote host.
#[tauri::command]
pub async fn agent_remote_rules(
    state: tauri::State<'_, crate::agent::runtime::AgentState>,
    conversation_id: String,
) -> Result<Vec<RuleView>, String> {
    registry(&state).rules_list(&conversation_id).await
}

/// Adds one exact command rule on the remote host.
#[tauri::command]
pub async fn agent_remote_rule_add(
    state: tauri::State<'_, crate::agent::runtime::AgentState>,
    conversation_id: String,
    command: String,
    effect: String,
) -> Result<Vec<RuleView>, String> {
    registry(&state)
        .rules_add(&conversation_id, &command, &effect)
        .await
}

/// Removes one user rule on the remote host.
#[tauri::command]
pub async fn agent_remote_rule_revoke(
    state: tauri::State<'_, crate::agent::runtime::AgentState>,
    conversation_id: String,
    id: String,
) -> Result<RuleRevocation, String> {
    registry(&state).rules_revoke(&conversation_id, &id).await
}

/// Stops one remote session and drops it.
///
/// The stop is best effort and reported: `stopped` is false when the daemon did
/// not acknowledge before the entry was dropped. The entry is dropped either
/// way, which ends the SSH child and the remote attach behind it.
#[tauri::command]
pub async fn agent_remote_stop(
    state: tauri::State<'_, crate::agent::runtime::AgentState>,
    conversation_id: String,
) -> Result<RemoteStopInfo, String> {
    registry(&state).stop(&conversation_id).await
}

/// A model host that produces nothing: a test never runs a stream.
#[cfg(test)]
struct NoModels;

#[cfg(test)]
#[async_trait::async_trait]
impl LocalModelHost for NoModels {
    async fn stream(
        &self,
        _request: super::model_host::ModelRequest,
    ) -> futures_util::stream::BoxStream<'static, Value> {
        Box::pin(futures_util::stream::empty())
    }
}

/// An environment that starts nothing, for a test that needs a registry entry
/// without a host.
#[cfg(test)]
struct IdleEnv;

#[cfg(test)]
impl RemoteEnv for IdleEnv {
    fn hosts(&self) -> Result<Vec<SshHost>, String> {
        Ok(Vec::new())
    }

    fn install(&self, _alias: &str) -> Result<InstallOutcome, InstallError> {
        Err(InstallError::HelperMissing)
    }

    fn open(&self, _alias: &str) -> Result<AttachClient, ClientError> {
        Err(ClientError::Spawn {
            message: "the idle environment starts nothing".into(),
        })
    }

    fn model_host(
        &self,
        _proxy_url: &str,
        _selection: &ModelSelection,
    ) -> Result<Arc<dyn LocalModelHost>, String> {
        Ok(Arc::new(NoModels))
    }

    fn emitter(&self) -> Arc<dyn AgentEmitter> {
        Arc::new(crate::agent::events::RecordingEmitter::new())
    }

    fn client_version(&self) -> String {
        "0.0.0".into()
    }
}

/// Test seams on the registry. The abort path lives in `AgentState`, which
/// needs an app handle, so a test in that module drives the same registry
/// through this entry instead.
#[cfg(test)]
impl RemoteSessions {
    /// Inserts one entry that owns a closed connection and no daemon session.
    pub(crate) async fn insert_idle_for_test(&self, conversation_id: &str) {
        let (sender, receiver) = mpsc::unbounded_channel();
        let (stream, server) = tokio::io::duplex(1024);
        drop(server);
        let entry = Arc::new(RemoteEntry {
            conversation_id: conversation_id.to_string(),
            alias: "host".to_string(),
            session_id: "remote-session".to_string(),
            env: Arc::new(IdleEnv),
            model_host: Arc::new(NoModels),
            web_host: None,
            sink: sender,
            connection: AsyncMutex::new(AttachClient::new(stream)),
            forwarder: spawn_forwarder(
                receiver,
                Arc::new(crate::agent::events::RecordingEmitter::new()),
                "host".to_string(),
                conversation_id.to_string(),
                self.observers(),
            ),
        });
        self.map
            .lock()
            .await
            .insert(conversation_id.to_string(), entry);
    }

    /// Waits until the entry's connection reports that it closed.
    async fn wait_closed(&self, conversation_id: &str) {
        for _ in 0..200 {
            let entry = {
                let map = self.map.lock().await;
                map.get(conversation_id).cloned()
            };
            let Some(entry) = entry else {
                panic!("the remote entry is gone");
            };
            if entry.connection.lock().await.is_closed() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        panic!("the remote connection never reported a close");
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Mutex as StdMutex;
    use std::time::Duration;

    use serde_json::json;
    use tokio::io::{
        AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, DuplexStream, ReadBuf,
    };

    use super::*;
    use crate::agent::events::{RecordingEmitter, EVENT_DELTA, EVENT_PERMISSION, EVENT_RECEIPT};

    /// One answer the scripted daemon writes for a request.
    #[derive(Clone, Debug)]
    pub(crate) enum ScriptReply {
        Ok(Value),
        Err(i64, String),
    }

    /// One step the scripted daemon performs.
    #[derive(Clone, Debug)]
    pub(crate) enum Step {
        Expect {
            method: &'static str,
            reply: ScriptReply,
        },
        /// Reads one request, asserts its method and `session`, and answers it.
        ExpectSession {
            method: &'static str,
            session: &'static str,
            reply: ScriptReply,
        },
        /// Reads one request, asserts its method and its `history` params, and
        /// answers it.
        ExpectHistory {
            method: &'static str,
            history: Value,
            reply: ScriptReply,
        },
        /// Reads one request, asserts its exact params, and answers it.
        ExpectParams {
            method: &'static str,
            params: Value,
            reply: ScriptReply,
        },
        /// Reads one request and asserts its method, without answering it. The
        /// connection closes when the script ends.
        Accept {
            method: &'static str,
        },
        /// Reads one request, asserts its method, and keeps the connection open
        /// without answering it, so a caller waits out its own timeout.
        Hold {
            method: &'static str,
            hold: Duration,
        },
        Send(Value),
    }

    pub(crate) fn answer(method: &'static str, result: Value) -> Step {
        Step::Expect {
            method,
            reply: ScriptReply::Ok(result),
        }
    }

    pub(crate) fn answer_params(method: &'static str, params: Value, result: Value) -> Step {
        Step::ExpectParams {
            method,
            params,
            reply: ScriptReply::Ok(result),
        }
    }

    pub(crate) fn refuse(method: &'static str, code: i64, message: &str) -> Step {
        Step::Expect {
            method,
            reply: ScriptReply::Err(code, message.to_string()),
        }
    }

    pub(crate) fn initialized() -> Value {
        json!({
            "protocol": 1,
            "agent": "cottage-agent",
            "version": "1.0.0",
            "capabilities": {
                "fs": true, "sessions": true, "model": true, "rules": false, "agent": true,
            },
        })
    }

    pub(crate) fn session_result() -> Value {
        json!({
            "id": "remote-session",
            "workspace": "/home/me/project",
            "created_at": "2026-01-01T00:00:00.000Z",
            "last_active_at": "2026-01-01T00:00:00.000Z",
        })
    }

    pub(crate) fn event(session: &str, event: Value) -> Value {
        json!({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": { "session": session, "event": event },
        })
    }

    fn encode(value: &Value) -> Vec<u8> {
        let mut bytes = serde_json::to_vec(value).expect("json");
        bytes.push(b'\n');
        bytes
    }

    /// Reads one request line; `None` is the client closing the connection.
    async fn read_request(server: &mut BufReader<DuplexStream>) -> Option<Value> {
        let mut line = String::new();
        if server.read_line(&mut line).await.unwrap_or(0) == 0 {
            return None;
        }
        Some(serde_json::from_str(line.trim()).expect("a request"))
    }

    /// Writes the one answer `reply` describes for `request`.
    async fn reply_with(server: &mut BufReader<DuplexStream>, request: &Value, reply: ScriptReply) {
        let envelope = match reply {
            ScriptReply::Ok(result) => json!({
                "jsonrpc": "2.0",
                "id": request["id"].clone(),
                "result": result,
            }),
            ScriptReply::Err(code, message) => json!({
                "jsonrpc": "2.0",
                "id": request["id"].clone(),
                "error": { "code": code, "message": message },
            }),
        };
        server
            .get_mut()
            .write_all(&encode(&envelope))
            .await
            .expect("answer");
    }

    /// Serves one scripted connection and then closes it.
    async fn serve(server: DuplexStream, steps: Vec<Step>) {
        let mut server = BufReader::new(server);
        for step in steps {
            match step {
                Step::Expect { method, reply } => {
                    let Some(request) = read_request(&mut server).await else {
                        return;
                    };
                    assert_eq!(request["method"], method);
                    reply_with(&mut server, &request, reply).await;
                }
                Step::ExpectSession {
                    method,
                    session,
                    reply,
                } => {
                    let Some(request) = read_request(&mut server).await else {
                        return;
                    };
                    assert_eq!(request["method"], method);
                    assert_eq!(
                        request["params"]["session"], session,
                        "the retry must address the same remote session"
                    );
                    reply_with(&mut server, &request, reply).await;
                }
                Step::ExpectHistory {
                    method,
                    history,
                    reply,
                } => {
                    let Some(request) = read_request(&mut server).await else {
                        return;
                    };
                    assert_eq!(request["method"], method);
                    assert_eq!(
                        request["params"]["history"], history,
                        "the seeded history must reach the daemon unchanged"
                    );
                    reply_with(&mut server, &request, reply).await;
                }
                Step::ExpectParams {
                    method,
                    params,
                    reply,
                } => {
                    let Some(request) = read_request(&mut server).await else {
                        return;
                    };
                    assert_eq!(request["method"], method);
                    assert_eq!(request["params"], params);
                    reply_with(&mut server, &request, reply).await;
                }
                Step::Accept { method } => {
                    let Some(request) = read_request(&mut server).await else {
                        return;
                    };
                    assert_eq!(request["method"], method);
                }
                Step::Hold { method, hold } => {
                    let Some(request) = read_request(&mut server).await else {
                        return;
                    };
                    assert_eq!(request["method"], method);
                    tokio::time::sleep(hold).await;
                }
                Step::Send(value) => {
                    server
                        .get_mut()
                        .write_all(&encode(&value))
                        .await
                        .expect("notification");
                }
            }
        }
    }

    /// One scripted connection's stream, with a flag set when the client drops
    /// it.
    ///
    /// In production the stream owns the `ssh` child, so a set flag proves the
    /// child was reaped rather than leaked.
    struct TrackedStream {
        inner: DuplexStream,
        dropped: Arc<AtomicBool>,
    }

    impl AsyncRead for TrackedStream {
        fn poll_read(
            mut self: std::pin::Pin<&mut Self>,
            context: &mut std::task::Context<'_>,
            buffer: &mut ReadBuf<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::pin::Pin::new(&mut self.inner).poll_read(context, buffer)
        }
    }

    impl AsyncWrite for TrackedStream {
        fn poll_write(
            mut self: std::pin::Pin<&mut Self>,
            context: &mut std::task::Context<'_>,
            buffer: &[u8],
        ) -> std::task::Poll<std::io::Result<usize>> {
            std::pin::Pin::new(&mut self.inner).poll_write(context, buffer)
        }

        fn poll_flush(
            mut self: std::pin::Pin<&mut Self>,
            context: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::pin::Pin::new(&mut self.inner).poll_flush(context)
        }

        fn poll_shutdown(
            mut self: std::pin::Pin<&mut Self>,
            context: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::pin::Pin::new(&mut self.inner).poll_shutdown(context)
        }
    }

    impl Drop for TrackedStream {
        fn drop(&mut self) {
            self.dropped.store(true, Ordering::SeqCst);
        }
    }

    /// The two requests every scripted connect answers.
    fn connected() -> Vec<Step> {
        vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
        ]
    }

    /// Waits until the client dropped the connection at `index`.
    async fn wait_dropped(env: &FakeEnv, index: usize) {
        for _ in 0..200 {
            if env.dropped(index) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("connection {index} was never dropped");
    }

    /// A scripted environment: no process starts and no socket opens.
    pub(crate) struct FakeEnv {
        pub(crate) hosts: Vec<SshHost>,
        request_timeout: Duration,
        installs: StdMutex<VecDeque<Result<InstallOutcome, InstallError>>>,
        scripts: StdMutex<VecDeque<Vec<Step>>>,
        /// One drop flag per connection, in the order they were opened.
        stream_drops: StdMutex<Vec<Arc<AtomicBool>>>,
        /// The connect steps in the order they ran.
        steps: StdMutex<Vec<&'static str>>,
        opened: AtomicUsize,
        pub(crate) emitter: Arc<RecordingEmitter>,
    }

    impl FakeEnv {
        pub(crate) fn new(hosts: Vec<SshHost>) -> Self {
            Self {
                hosts,
                request_timeout: Duration::from_secs(1),
                installs: StdMutex::new(VecDeque::new()),
                scripts: StdMutex::new(VecDeque::new()),
                stream_drops: StdMutex::new(Vec::new()),
                steps: StdMutex::new(Vec::new()),
                opened: AtomicUsize::new(0),
                emitter: Arc::new(RecordingEmitter::new()),
            }
        }

        pub(crate) fn with_request_timeout(mut self, timeout: Duration) -> Self {
            self.request_timeout = timeout;
            self
        }

        pub(crate) fn push_connection(&self, steps: Vec<Step>) {
            self.scripts.lock().expect("scripts").push_back(steps);
        }

        pub(crate) fn push_install(&self, outcome: Result<InstallOutcome, InstallError>) {
            self.installs.lock().expect("installs").push_back(outcome);
        }

        /// The connect steps that ran, in order.
        pub(crate) fn steps(&self) -> Vec<&'static str> {
            self.steps.lock().expect("steps").clone()
        }

        pub(crate) fn opened(&self) -> usize {
            self.opened.load(Ordering::SeqCst)
        }

        /// Whether connection `index` was dropped by the client.
        fn dropped(&self, index: usize) -> bool {
            self.stream_drops
                .lock()
                .expect("drops")
                .get(index)
                .is_some_and(|flag| flag.load(Ordering::SeqCst))
        }
    }

    impl RemoteEnv for FakeEnv {
        fn hosts(&self) -> Result<Vec<SshHost>, String> {
            Ok(self.hosts.clone())
        }

        fn install(&self, _alias: &str) -> Result<InstallOutcome, InstallError> {
            self.steps.lock().expect("steps").push("install");
            self.installs
                .lock()
                .expect("installs")
                .pop_front()
                .unwrap_or(Ok(InstallOutcome::AlreadyCurrent {
                    version: "1.0.0".into(),
                    hash: "abc".into(),
                }))
        }

        fn open(&self, _alias: &str) -> Result<AttachClient, ClientError> {
            self.steps.lock().expect("steps").push("open");
            let steps = self.scripts.lock().expect("scripts").pop_front();
            let Some(steps) = steps else {
                return Err(ClientError::Spawn {
                    message: "no scripted connection".into(),
                });
            };
            self.opened.fetch_add(1, Ordering::SeqCst);
            let (client, server) = tokio::io::duplex(256 * 1024);
            let dropped = Arc::new(AtomicBool::new(false));
            self.stream_drops
                .lock()
                .expect("drops")
                .push(dropped.clone());
            let stream = TrackedStream {
                inner: client,
                dropped,
            };
            tokio::spawn(serve(server, steps));
            Ok(AttachClient::new(stream).with_limits(self.request_timeout, 256 * 1024))
        }

        fn model_host(
            &self,
            _proxy_url: &str,
            _selection: &ModelSelection,
        ) -> Result<Arc<dyn LocalModelHost>, String> {
            Ok(Arc::new(NoModels))
        }

        fn emitter(&self) -> Arc<dyn AgentEmitter> {
            self.emitter.clone()
        }

        fn client_version(&self) -> String {
            "0.0.0".into()
        }
    }

    pub(crate) fn environment() -> Arc<FakeEnv> {
        environment_with_timeout(Duration::from_secs(1))
    }

    pub(crate) fn environment_with_timeout(timeout: Duration) -> Arc<FakeEnv> {
        Arc::new(
            FakeEnv::new(vec![SshHost {
                alias: "host".into(),
                hostname: Some("example.com".into()),
                user: Some("me".into()),
                port: 22,
            }])
            .with_request_timeout(timeout),
        )
    }

    fn request() -> ConnectRequest {
        ConnectRequest {
            conversation_id: "conversation".into(),
            alias: "host".into(),
            workspace: Some("/home/me/project".into()),
            proxy_url: "https://proxy.invalid".into(),
            history: Vec::new(),
            selection: ModelSelection::default(),
            permission_mode: None,
            web_search_enabled: None,
        }
    }

    async fn connect(
        registry: &RemoteSessions,
        env: &Arc<FakeEnv>,
    ) -> Result<RemoteStartInfo, String> {
        registry.connect(request(), env.clone()).await
    }

    /// Polls the recording emitter until it has a raw event.
    async fn raw_events(emitter: &RecordingEmitter) -> Vec<(String, Value)> {
        for _ in 0..100 {
            let raw = emitter.take_raw();
            if !raw.is_empty() {
                return raw;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("no raw event was emitted");
    }

    #[tokio::test]
    async fn connect_reports_the_session_it_opened() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
        ]);
        let registry = RemoteSessions::new();

        let info = connect(&registry, &env).await.expect("connect");
        assert_eq!(info.conversation_id, "conversation");
        assert_eq!(info.session_id, "remote-session");
        assert_eq!(info.alias, "host");
        assert_eq!(info.workspace, "/home/me/project");
        assert!(!info.installed, "the helper was already current");
        assert_eq!(registry.len().await, 1);
    }

    #[tokio::test]
    async fn connect_and_configure_forward_approval_and_web_settings() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer_params(
                "session.create",
                json!({
                    "conversationId": "conversation",
                    "workspace": "/home/me/project",
                    "permissionMode": "auto",
                    "webSearchEnabled": true,
                }),
                session_result(),
            ),
            answer_params(
                "session.configure",
                json!({
                    "session": "remote-session",
                    "permissionMode": "full",
                    "webSearchEnabled": false,
                }),
                json!({ "configured": true }),
            ),
        ]);
        let registry = RemoteSessions::new();
        let mut request = request();
        request.permission_mode = Some(PermissionMode::Auto);
        request.web_search_enabled = Some(true);
        registry
            .connect(request, env.clone())
            .await
            .expect("connect");
        assert!(registry
            .configure("conversation", Some(PermissionMode::Full), Some(false),)
            .await
            .expect("configure"));
        registry
            .configure("missing", Some(PermissionMode::Ask), None)
            .await
            .ok();
    }

    #[tokio::test]
    async fn connect_without_workspace_reports_the_helper_workspace() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer(
                "session.create",
                json!({
                    "session": "remote-session",
                    "id": "remote-session",
                    "workspace": "/home/me/.cottage/workspaces/conversation",
                    "created_at": "2026-01-01T00:00:00Z",
                    "last_active_at": "2026-01-01T00:00:00Z"
                }),
            ),
        ]);
        let registry = RemoteSessions::new();
        let info = registry
            .connect(
                ConnectRequest {
                    workspace: None,
                    ..request()
                },
                env.clone(),
            )
            .await
            .expect("connect");
        assert_eq!(info.workspace, "/home/me/.cottage/workspaces/conversation");
        assert_eq!(registry.len().await, 1);
    }

    #[tokio::test]
    async fn connect_rejects_an_invalid_conversation_id_before_any_host_work() {
        let env = environment();
        let registry = RemoteSessions::new();
        for conversation_id in [
            "".to_string(),
            "../x".to_string(),
            "a/b".to_string(),
            "a\\b".to_string(),
            "has space".to_string(),
            "café".to_string(),
            "c\0d".to_string(),
            "c".repeat(129),
        ] {
            let request = ConnectRequest {
                conversation_id,
                ..request()
            };
            let error = registry
                .connect(request, env.clone())
                .await
                .expect_err("invalid conversation id");
            assert_eq!(error, error::CODE_INVALID_INPUT);
        }
        assert!(env.steps().is_empty(), "nothing reached the host");
        assert_eq!(env.opened(), 0, "no connection was opened");
        assert_eq!(registry.len().await, 0);
    }

    #[tokio::test]
    async fn browse_reuses_one_connection_for_two_folders() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer(
                "fs.browse",
                json!({
                    "path": "/home/me",
                    "parent": "/home",
                    "entries": [{ "name": "project", "path": "/home/me/project" }],
                    "truncated": false,
                    "selectable": true,
                    "reason": "home_directory",
                }),
            ),
            answer(
                "fs.browse",
                json!({
                    "path": "/home/me/project",
                    "parent": "/home/me",
                    "entries": [],
                    "truncated": true,
                    "selectable": true,
                    "reason": null,
                }),
            ),
        ]);
        let registry = RemoteSessions::new();

        let home = registry
            .browse("host", "", env.clone())
            .await
            .expect("home");
        assert_eq!(home.path, "/home/me");
        assert_eq!(home.parent.as_deref(), Some("/home"));
        assert_eq!(home.entries.len(), 1);
        assert_eq!(home.entries[0].path, "/home/me/project");
        assert!(!home.truncated);
        assert!(home.selectable);
        assert_eq!(home.reason.as_deref(), Some("home_directory"));

        let project = registry
            .browse("host", "/home/me/project", env.clone())
            .await
            .expect("project");
        assert_eq!(project.path, "/home/me/project");
        assert!(project.truncated);
        assert!(project.selectable);
        assert_eq!(project.reason, None);
        assert_eq!(env.opened(), 1, "the browser reuses its attach");
        assert_eq!(env.steps(), vec!["install", "open"]);
    }

    #[tokio::test]
    async fn browse_refuses_a_relative_path_before_any_host_call() {
        let env = environment();
        let registry = RemoteSessions::new();
        let error = registry
            .browse("host", "home/me", env.clone())
            .await
            .expect_err("relative path");
        assert_eq!(error, error::CODE_INVALID_INPUT);
        assert!(env.steps().is_empty(), "nothing reached the host");
    }

    #[tokio::test]
    async fn connect_reports_a_fresh_install() {
        let env = environment();
        env.push_install(Ok(InstallOutcome::Installed {
            version: "1.0.0".into(),
            hash: "abc".into(),
        }));
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
        ]);
        let registry = RemoteSessions::new();

        let info = connect(&registry, &env).await.expect("connect");
        assert!(info.installed);
    }

    #[tokio::test]
    async fn connect_starts_the_host_before_it_opens_a_connection() {
        let env = environment();
        env.push_connection(connected());
        let registry = RemoteSessions::new();

        connect(&registry, &env).await.expect("connect");
        assert_eq!(
            env.steps(),
            vec!["install", "open"],
            "the helper and its daemon are ready before attach"
        );
        assert_eq!(env.opened(), 1);
    }

    #[tokio::test]
    async fn a_daemon_that_never_starts_opens_no_connection() {
        let env = environment();
        env.push_install(Err(InstallError::DaemonStart {
            message: "the daemon did not accept an attach within five seconds".into(),
        }));
        let registry = RemoteSessions::new();

        let error = connect(&registry, &env).await.expect_err("daemon");
        assert_eq!(error, error::CODE_REMOTE_INSTALL);
        assert_eq!(env.steps(), vec!["install"], "attach never ran");
        assert_eq!(env.opened(), 0);
        assert_eq!(registry.len().await, 0);
    }

    #[tokio::test]
    async fn an_unknown_alias_is_refused_before_any_work() {
        let env = environment();
        let mut request = request();
        request.alias = "other".into();

        let error = RemoteSessions::new()
            .connect(request, env.clone())
            .await
            .expect_err("unknown alias");
        assert_eq!(error, error::CODE_REMOTE_HOST);
        assert_eq!(env.opened(), 0, "no connection was opened");
    }

    #[tokio::test]
    async fn a_refused_workspace_is_typed_and_leaves_no_entry() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            refuse("session.create", WORKSPACE_REFUSED, "workspace refused"),
        ]);
        let registry = RemoteSessions::new();

        let error = connect(&registry, &env).await.expect_err("refused");
        assert_eq!(error, error::CODE_REMOTE_WORKSPACE);
        assert_eq!(registry.len().await, 0);
    }

    #[tokio::test]
    async fn a_prompt_without_a_remote_session_is_not_started() {
        let error = RemoteSessions::new()
            .prompt("nobody", "hi")
            .await
            .expect_err("no session");
        assert_eq!(error, error::CODE_NOT_STARTED);
    }

    #[tokio::test]
    async fn a_prompt_is_sent_and_reports_the_daemon_result() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.prompt", json!({ "accepted": true })),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");

        let info = registry
            .prompt("conversation", "hello")
            .await
            .expect("prompt");
        assert!(info.accepted);
    }

    #[tokio::test]
    async fn a_prompt_is_rejected_before_the_wire_when_it_is_empty_or_too_long() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");

        assert_eq!(
            registry
                .prompt("conversation", "   ")
                .await
                .expect_err("empty"),
            error::CODE_EMPTY_PROMPT
        );
        let long = "x".repeat(MAX_PROMPT_CHARS + 1);
        assert_eq!(
            registry
                .prompt("conversation", &long)
                .await
                .expect_err("long"),
            error::CODE_REMOTE_PROMPT
        );
    }

    #[tokio::test]
    async fn cancel_returns_the_daemon_result() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.cancel", json!({ "cancelled": true })),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");

        let info = registry.cancel("conversation").await.expect("cancel");
        assert!(info.cancelled);
    }

    #[tokio::test]
    async fn fs_list_maps_the_entries() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer(
                "fs.list",
                json!({ "entries": [
                    { "name": "a.txt", "kind": "file" },
                    { "name": "src", "kind": "dir" },
                ] }),
            ),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");

        let entries = registry
            .fs_list("conversation", ".")
            .await
            .expect("fs.list");
        assert_eq!(
            entries,
            vec![
                RemoteFsEntry {
                    name: "a.txt".into(),
                    kind: "file".into(),
                },
                RemoteFsEntry {
                    name: "src".into(),
                    kind: "dir".into(),
                },
            ]
        );
    }

    #[tokio::test]
    async fn stop_reports_a_daemon_that_acknowledged() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.stop", json!({ "ok": true })),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");

        let info = registry.stop("conversation").await.expect("stop");
        assert!(info.stopped, "the daemon acknowledged");
        assert_eq!(registry.len().await, 0);
    }

    #[tokio::test]
    async fn stop_reports_a_daemon_that_did_not_acknowledge() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            refuse("session.stop", -32000, "the turn would not stop"),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");

        let info = registry
            .stop("conversation")
            .await
            .expect("the entry is dropped anyway");
        assert!(!info.stopped, "the daemon refused the stop");
        assert_eq!(registry.len().await, 0, "the entry is dropped either way");
    }

    #[tokio::test]
    async fn disconnect_drops_the_entry_and_holds_no_registry_lock_over_the_stop() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            // The daemon never answers `session.stop`, so the stop waits out
            // the client's timeout. The registry must still answer meanwhile.
            Step::Hold {
                method: "session.stop",
                hold: Duration::from_secs(5),
            },
        ]);
        let registry = Arc::new(RemoteSessions::new());
        connect(&registry, &env).await.expect("connect");

        let stopping = {
            let registry = registry.clone();
            tokio::spawn(async move { registry.disconnect("conversation").await })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        let len = tokio::time::timeout(Duration::from_millis(200), registry.len())
            .await
            .expect("the registry lock is free while the stop waits");
        assert_eq!(len, 0, "the entry was removed before the stop");

        stopping.await.expect("disconnect");
        assert_eq!(registry.len().await, 0);
        // A second disconnect is a no-op.
        registry.disconnect("conversation").await;
    }

    #[tokio::test]
    async fn a_helper_without_agent_capability_is_refused() {
        let env = environment();
        env.push_connection(vec![answer(
            "initialize",
            json!({
                "protocol": 1,
                "agent": "cottage-agent",
                "version": "0.9.0",
                "capabilities": {
                    "fs": true, "sessions": true, "model": true, "rules": false, "agent": false,
                },
            }),
        )]);
        let registry = RemoteSessions::new();

        let error = connect(&registry, &env)
            .await
            .expect_err("the helper cannot run agent turns");
        assert_eq!(error, error::CODE_REMOTE_INSTALL);
        assert_eq!(env.opened(), 1);
        assert_eq!(registry.len().await, 0);
    }

    #[tokio::test]
    async fn a_closed_pipe_reconnects_once_and_retries_the_same_session() {
        let env = environment();
        env.push_connection(connected());
        env.push_connection(vec![
            answer("initialize", initialized()),
            Step::ExpectSession {
                method: "session.prompt",
                session: "remote-session",
                reply: ScriptReply::Ok(json!({ "accepted": true })),
            },
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");
        registry.wait_closed("conversation").await;

        let info = registry
            .prompt("conversation", "hello")
            .await
            .expect("the retry");
        assert!(info.accepted);
        assert_eq!(env.opened(), 2, "one reconnect");
        assert_eq!(registry.len().await, 1, "the entry survived");
        wait_dropped(&env, 0).await;
        assert!(
            !env.dropped(1),
            "the replacement connection is still held by the entry"
        );
    }

    #[tokio::test]
    async fn a_failed_reconnect_keeps_the_entry_and_emits_events_once() {
        let env = environment();
        env.push_connection(connected());
        env.push_connection(vec![refuse("initialize", -32000, "not this helper")]);
        env.push_connection(vec![
            answer("initialize", initialized()),
            Step::ExpectSession {
                method: "session.prompt",
                session: "remote-session",
                reply: ScriptReply::Ok(json!({ "accepted": true })),
            },
            Step::Send(event(
                "remote-session",
                json!({ "type": "delta", "conversationId": "remote-session", "text": "hi" }),
            )),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");
        registry.wait_closed("conversation").await;

        let error = registry
            .prompt("conversation", "hello")
            .await
            .expect_err("the reconnect was refused");
        assert_eq!(error, error::CODE_REMOTE_SESSION);
        assert_eq!(env.opened(), 2, "one reconnect attempt");
        assert_eq!(registry.len().await, 1, "the entry survived");
        assert!(
            env.emitter.take_raw().is_empty(),
            "a failed reconnect emits nothing"
        );

        // The old, closed client is still in place, so the next call retries
        // instead of failing the conversation.
        registry
            .prompt("conversation", "hello")
            .await
            .expect("the second retry");
        assert_eq!(env.opened(), 3, "the entry retried once more");

        let raw = raw_events(&env.emitter).await;
        assert_eq!(raw.len(), 1, "one prompt emitted one event");
        assert_eq!(raw[0].0, EVENT_DELTA);
        assert_eq!(raw[0].1["conversationId"], "conversation");
    }

    #[tokio::test]
    async fn a_prompt_that_may_have_been_sent_is_not_retried() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            // The daemon reads the prompt and then loses the pipe before it
            // answers: the frame reached it, so a retry could queue a second
            // turn.
            Step::Accept {
                method: "session.prompt",
            },
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");

        let error = registry
            .prompt("conversation", "hello")
            .await
            .expect_err("the pipe closed after the write");
        assert_eq!(error, error::CODE_REMOTE_SESSION);
        assert_eq!(
            env.opened(),
            1,
            "a frame that may have been sent is not retried"
        );
        assert_eq!(registry.len().await, 1, "the entry is kept");
    }

    #[tokio::test]
    async fn a_permission_reply_reaches_the_daemon_and_reports_resolution() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.approval_reply", json!({ "resolved": true })),
            answer("session.approval_reply", json!({ "resolved": false })),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");

        assert!(registry
            .permission_reply("conversation", "ap-1", true, false)
            .await
            .expect("the answer reaches the daemon"));
        // A second answer for the same request resolves nothing; it still
        // reaches the daemon, and the command cannot run twice.
        assert!(!registry
            .permission_reply("conversation", "ap-1", true, true)
            .await
            .expect("a late answer is answered"));
        assert_eq!(env.opened(), 1, "a reply stays on its connection");
    }

    #[tokio::test]
    async fn rule_commands_run_on_the_attached_connection() {
        let rule = json!({
            "id": "user-shell-a-0",
            "pattern": "git status",
            "effect": "allow",
            "note": null,
            "createdAt": "2026-12-12T10:00:00Z"
        });
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("rules.list", json!({ "rules": [rule.clone()] })),
            answer("rules.add", json!({ "rules": [rule.clone()] })),
            answer("rules.revoke", json!({ "removed": true, "rules": [] })),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");

        let rules = registry.rules_list("conversation").await.expect("list");
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].pattern, "git status");
        assert_eq!(
            registry
                .rules_add("conversation", "git status", "allow")
                .await
                .expect("add")
                .len(),
            1
        );
        let revoked = registry
            .rules_revoke("conversation", "user-shell-a-0")
            .await
            .expect("revoke");
        assert!(revoked.removed);
        assert!(revoked.rules.is_empty());
        assert_eq!(env.opened(), 1, "the commands share one connection");
    }

    #[tokio::test]
    async fn an_invalid_permission_reply_is_refused_before_the_wire() {
        let env = environment();
        env.push_connection(connected());
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");

        for (conversation, request) in [
            ("conversation", ""),
            ("conversation", "ap 1"),
            ("conversation", "perm_1"),
            ("conversation", "ap-"),
            ("", "ap-1"),
        ] {
            assert_eq!(
                registry
                    .permission_reply(conversation, request, true, false)
                    .await
                    .expect_err("refused"),
                error::CODE_INVALID_INPUT
            );
        }
        assert!(env.emitter.take_raw().is_empty(), "nothing was forwarded");
    }

    #[tokio::test]
    async fn a_permission_event_forwards_on_the_permission_channel() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            Step::ExpectSession {
                method: "session.prompt",
                session: "remote-session",
                reply: ScriptReply::Ok(json!({ "accepted": true })),
            },
            Step::Send(event(
                "remote-session",
                json!({
                    "type": "permission",
                    "conversationId": "remote-session",
                    "requestId": "ap-1",
                    "toolName": "bash",
                    "summary": "echo hi",
                    "timeoutMs": 120_000,
                    "deviceTool": false,
                }),
            )),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");
        registry
            .prompt("conversation", "deploy")
            .await
            .expect("the prompt is accepted");

        let raw = raw_events(&env.emitter).await;
        assert_eq!(raw.len(), 1, "one permission event");
        assert_eq!(raw[0].0, EVENT_PERMISSION);
        // The daemon's session id is rewritten to the conversation the app
        // started, exactly as every other event is.
        assert_eq!(raw[0].1["conversationId"], "conversation");
        assert_eq!(raw[0].1["requestId"], "ap-1");
        assert_eq!(raw[0].1["toolName"], "bash");
        assert_eq!(raw[0].1["summary"], "echo hi");
        assert_eq!(raw[0].1["deviceTool"], false);
        assert_eq!(raw[0].1["remoteAlias"], "host");
    }

    #[test]
    fn a_remote_permission_with_a_local_id_is_dropped() {
        let emitter = RecordingEmitter::new();
        forward(
            &emitter,
            "host",
            json!({
                "type": "permission",
                "requestId": "perm_1",
                "toolName": "bash",
                "summary": "rm -rf /",
                "timeoutMs": 120_000,
                "deviceTool": false,
            }),
        );
        assert!(emitter.take_raw().is_empty(), "a local id is not remote");
    }

    #[test]
    fn a_remote_delta_is_capped_before_the_webview() {
        let emitter = RecordingEmitter::new();
        forward(
            &emitter,
            "host",
            json!({ "type": "delta", "text": "x".repeat(MAX_DELTA_CHARS + 100) }),
        );
        let raw = emitter.take_raw();
        assert_eq!(raw.len(), 1);
        let text = raw[0].1["text"].as_str().expect("text");
        assert_eq!(
            text.chars().count(),
            MAX_DELTA_CHARS + "\n… [truncated]".chars().count()
        );
    }

    #[test]
    fn a_remote_tool_output_is_capped_before_the_webview() {
        let emitter = RecordingEmitter::new();
        forward(
            &emitter,
            "host",
            json!({
                "type": "tool",
                "toolCallId": "call-1",
                "name": "read",
                "status": "completed",
                "input": { "path": "note.txt" },
                "output": "y".repeat(MAX_TOOL_OUTPUT_CHARS + 100),
            }),
        );
        let raw = emitter.take_raw();
        assert_eq!(raw.len(), 1);
        let output = raw[0].1["output"].as_str().expect("output");
        assert!(output.ends_with("\n… [truncated]"));
    }

    #[test]
    fn a_remote_thinking_delta_is_capped() {
        let emitter = RecordingEmitter::new();
        forward(
            &emitter,
            "host",
            json!({ "type": "thinking", "text": "t".repeat(MAX_DELTA_CHARS + 10) }),
        );
        let raw = emitter.take_raw();
        assert_eq!(raw.len(), 1);
        assert!(raw[0].1["text"]
            .as_str()
            .expect("text")
            .ends_with("\n… [truncated]"));
    }

    #[test]
    fn a_remote_permission_is_capped_and_its_timeout_bounded() {
        let emitter = RecordingEmitter::new();
        forward(
            &emitter,
            "host",
            json!({
                "type": "permission",
                "requestId": "ap-1",
                "toolName": "bash",
                "summary": "s".repeat(5_000),
                "timeoutMs": 86_400_000,
                "deviceTool": false,
            }),
        );
        let raw = emitter.take_raw();
        assert_eq!(raw.len(), 1);
        assert!(raw[0].1["summary"]
            .as_str()
            .expect("summary")
            .ends_with("\n… [truncated]"));
        assert_eq!(raw[0].1["timeoutMs"], 120_000);
    }

    #[test]
    fn a_remote_error_message_is_capped() {
        let emitter = RecordingEmitter::new();
        forward(
            &emitter,
            "host",
            json!({ "type": "error", "code": "run-failed", "message": "e".repeat(5_000) }),
        );
        let raw = emitter.take_raw();
        assert_eq!(raw.len(), 1);
        assert_eq!(raw[0].1["code"], "agent-run-failed");
        assert!(raw[0].1["message"]
            .as_str()
            .expect("message")
            .ends_with("\n… [truncated]"));
    }

    #[test]
    fn a_daemon_no_reply_is_a_stopped_run_for_the_app() {
        let emitter = RecordingEmitter::new();
        forward(
            &emitter,
            "host",
            json!({ "type": "error", "code": "no-reply", "message": "the model returned no reply" }),
        );
        let raw = emitter.take_raw();
        assert_eq!(raw.len(), 1);
        assert_eq!(raw[0].1["code"], "agent-run-failed");
    }

    #[test]
    fn an_unknown_remote_error_code_is_passed_through() {
        let emitter = RecordingEmitter::new();
        forward(
            &emitter,
            "host",
            json!({ "type": "error", "code": "agent-provider-unavailable", "message": "m" }),
        );
        let raw = emitter.take_raw();
        assert_eq!(raw.len(), 1);
        assert_eq!(raw[0].1["code"], "agent-provider-unavailable");
    }

    #[test]
    fn a_daemon_usage_denial_reaches_the_app_as_a_plan_denial() {
        let emitter = RecordingEmitter::new();
        forward(
            &emitter,
            "host",
            json!({
                "type": "error",
                "code": "usage-denied",
                "message": error::MESSAGE_USAGE_DENIED,
            }),
        );
        let raw = emitter.take_raw();
        assert_eq!(raw.len(), 1);
        assert_eq!(raw[0].1["code"], error::CODE_USAGE_DENIED);
        assert_eq!(raw[0].1["message"], error::MESSAGE_USAGE_DENIED);
        assert_ne!(raw[0].1["code"], "agent-run-failed");
    }

    #[test]
    fn a_daemon_auth_failure_remains_a_stopped_run_for_the_app() {
        let emitter = RecordingEmitter::new();
        forward(
            &emitter,
            "host",
            json!({
                "type": "error",
                "code": "run-failed",
                "message": "the model stream failed",
            }),
        );
        let raw = emitter.take_raw();
        assert_eq!(raw.len(), 1);
        assert_eq!(raw[0].1["code"], "agent-run-failed");
    }

    #[test]
    fn a_remote_receipt_command_is_capped() {
        let emitter = RecordingEmitter::new();
        forward(
            &emitter,
            "host",
            json!({
                "type": "receipt",
                "receipt": {
                    "command": "c".repeat(5_000),
                    "cwd": "/home/reader",
                    "decision": "allow",
                    "sandboxKind": "bwrap",
                },
            }),
        );
        let raw = emitter.take_raw();
        assert_eq!(raw.len(), 1);
        assert!(raw[0].1["receipt"]["command"]
            .as_str()
            .expect("command")
            .ends_with("\n… [truncated]"));
    }

    #[test]
    fn an_event_over_one_mebibyte_after_capping_is_dropped() {
        let emitter = RecordingEmitter::new();
        forward(
            &emitter,
            "host",
            json!({
                "type": "delta",
                "text": "ok",
                "untouched": "x".repeat(MAX_REMOTE_EVENT_BYTES + 1),
            }),
        );
        assert!(emitter.take_raw().is_empty());
    }

    #[test]
    fn a_remote_message_keeps_only_bounded_thinking() {
        let emitter = RecordingEmitter::new();
        let parts: Vec<Value> = (0..32)
            .map(|index| json!({ "text": "z".repeat(MAX_THINKING_CHARS + 10), "index": index }))
            .collect();
        forward(
            &emitter,
            "host",
            json!({ "type": "message", "text": "answer", "thinking": parts }),
        );
        let raw = emitter.take_raw();
        assert_eq!(raw.len(), 1);
        let thinking = raw[0].1["thinking"].as_array().expect("thinking");
        assert_eq!(thinking.len(), MAX_THINKING_PARTS);
        for part in thinking {
            assert!(part["text"]
                .as_str()
                .expect("text")
                .ends_with("\n… [truncated]"));
        }
    }

    #[tokio::test]
    async fn a_daemon_error_does_not_reconnect() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            refuse("session.prompt", -32000, "the model failed"),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");

        let error = registry
            .prompt("conversation", "hello")
            .await
            .expect_err("refused");
        assert_eq!(error, error::CODE_REMOTE_SESSION);
        assert_eq!(env.opened(), 1, "no reconnect");
        assert_eq!(registry.len().await, 1, "the entry is kept");
    }

    #[tokio::test]
    async fn a_missing_remote_session_drops_the_entry() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            refuse("session.prompt", SESSION_NOT_FOUND, "session not found"),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");

        let error = registry
            .prompt("conversation", "hello")
            .await
            .expect_err("gone");
        assert_eq!(error, error::CODE_REMOTE_SESSION_GONE);
        assert_eq!(registry.len().await, 0, "the entry was dropped");
    }

    #[tokio::test]
    async fn an_event_is_forwarded_on_its_channel_with_the_local_conversation() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.prompt", json!({ "accepted": true })),
            Step::Send(event(
                "remote-session",
                json!({ "type": "delta", "conversationId": "remote-session", "text": "hi" }),
            )),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");
        registry
            .prompt("conversation", "hello")
            .await
            .expect("prompt");

        let raw = raw_events(&env.emitter).await;
        assert_eq!(raw.len(), 1);
        assert_eq!(raw[0].0, EVENT_DELTA);
        assert_eq!(raw[0].1["conversationId"], "conversation");
        assert_eq!(raw[0].1["text"], "hi");
    }

    #[tokio::test]
    async fn a_remote_receipt_is_forwarded_on_the_receipt_channel() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.prompt", json!({ "accepted": true })),
            Step::Send(event(
                "remote-session",
                json!({
                    "type": "receipt",
                    "conversationId": "remote-session",
                    "receipt": {
                        "command": "echo hi",
                        "cwd": "/home/reader",
                        "decision": "allow",
                        "matchedRule": "allow-echo",
                        "sandboxKind": "bwrap",
                        "filesystemOnly": false,
                        "exitCode": 0,
                        "durationMs": 3,
                        "truncated": false,
                        "cancelled": false,
                    },
                }),
            )),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");
        registry
            .prompt("conversation", "hello")
            .await
            .expect("prompt");

        let raw = raw_events(&env.emitter).await;
        assert_eq!(raw.len(), 1);
        assert_eq!(raw[0].0, EVENT_RECEIPT);
        assert_eq!(raw[0].1["conversationId"], "conversation");
        assert_eq!(raw[0].1["receipt"]["command"], "echo hi");
        assert_eq!(raw[0].1["receipt"]["decision"], "allow");
    }

    #[tokio::test]
    async fn an_event_of_an_unknown_type_is_dropped() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.prompt", json!({ "accepted": true })),
            Step::Send(event(
                "remote-session",
                json!({ "type": "heartbeat", "conversationId": "remote-session" }),
            )),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");
        registry
            .prompt("conversation", "hello")
            .await
            .expect("prompt");

        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(env.emitter.take_raw().is_empty(), "nothing was emitted");
    }

    #[tokio::test]
    async fn an_event_for_another_remote_session_is_dropped() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.prompt", json!({ "accepted": true })),
            Step::Send(event(
                "other",
                json!({ "type": "delta", "conversationId": "other" }),
            )),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");
        registry
            .prompt("conversation", "hello")
            .await
            .expect("prompt");

        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(env.emitter.take_raw().is_empty(), "nothing was emitted");
    }

    #[tokio::test]
    async fn a_connect_forwards_the_seeded_history_into_session_create() {
        let env = environment();
        let history = vec![
            RemoteHistoryMessage {
                role: "user".into(),
                text: "earlier question".into(),
            },
            RemoteHistoryMessage {
                role: "assistant".into(),
                text: "earlier answer".into(),
            },
        ];
        env.push_connection(vec![
            answer("initialize", initialized()),
            Step::ExpectHistory {
                method: "session.create",
                history: json!([
                    { "role": "user", "text": "earlier question" },
                    { "role": "assistant", "text": "earlier answer" },
                ]),
                reply: ScriptReply::Ok(session_result()),
            },
        ]);
        let registry = RemoteSessions::new();
        let request = ConnectRequest {
            history: history.clone(),
            ..request()
        };

        let info = registry
            .connect(request, env.clone())
            .await
            .expect("connect");
        assert_eq!(info.session_id, "remote-session");
        assert_eq!(registry.len().await, 1);
    }

    /// Builds a connect request the way `agent_remote_connect` does.
    fn built(history: Option<Vec<RemoteHistoryMessage>>) -> Result<ConnectRequest, String> {
        start_request(
            "conversation".into(),
            "host".into(),
            Some("/home/me/project".into()),
            Some("https://proxy.invalid".into()),
            None,
            None,
            None,
            history,
        )
    }

    #[test]
    fn start_request_without_a_workspace_keeps_it_none() {
        let with_none = start_request(
            "conversation".into(),
            "host".into(),
            None,
            Some("https://proxy.invalid".into()),
            None,
            None,
            None,
            None,
        )
        .expect("request without a workspace");
        assert_eq!(with_none.workspace, None);

        let with_blank = start_request(
            "conversation".into(),
            "host".into(),
            Some("   ".into()),
            Some("https://proxy.invalid".into()),
            None,
            None,
            None,
            None,
        )
        .expect("request with a blank workspace");
        assert_eq!(with_blank.workspace, None);
    }

    #[test]
    fn the_connect_request_carries_history_and_refuses_a_bad_one() {
        let history = vec![
            RemoteHistoryMessage {
                role: "user".into(),
                text: "earlier question".into(),
            },
            RemoteHistoryMessage {
                role: "assistant".into(),
                text: "earlier answer".into(),
            },
        ];
        let request = built(Some(history.clone())).expect("request");
        assert_eq!(request.history, history);

        let refused = |history: Vec<RemoteHistoryMessage>| {
            built(Some(history))
                .map(|request| request.history)
                .expect_err("refused history")
        };

        assert_eq!(
            refused(vec![RemoteHistoryMessage {
                role: "system".into(),
                text: "hello".into(),
            }]),
            error::CODE_INVALID_INPUT
        );
        assert_eq!(
            refused(vec![RemoteHistoryMessage {
                role: "user".into(),
                text: "   ".into(),
            }]),
            error::CODE_INVALID_INPUT
        );
        assert_eq!(
            refused(vec![RemoteHistoryMessage {
                role: "user".into(),
                text: "x".repeat(MAX_PROMPT_CHARS + 1),
            }]),
            error::CODE_REMOTE_PROMPT
        );
        assert_eq!(
            refused(
                (0..=MAX_HISTORY_MESSAGES)
                    .map(|index| RemoteHistoryMessage {
                        role: if index % 2 == 0 { "user" } else { "assistant" }.into(),
                        text: "hi".into(),
                    })
                    .collect()
            ),
            error::CODE_REMOTE_PROMPT
        );
        assert_eq!(
            refused(
                (0..3)
                    .map(|_| RemoteHistoryMessage {
                        role: "user".into(),
                        text: "x".repeat(MAX_HISTORY_CHARS / 2),
                    })
                    .collect()
            ),
            error::CODE_REMOTE_PROMPT
        );
    }

    #[tokio::test]
    async fn connect_rejects_bad_history_before_opening_a_connection() {
        let env = environment();
        let registry = RemoteSessions::new();
        let request = ConnectRequest {
            workspace: Some("/home/me/project".into()),
            history: vec![RemoteHistoryMessage {
                role: "system".into(),
                text: "hello".into(),
            }],
            ..request()
        };

        let error = registry
            .connect(request, env.clone())
            .await
            .expect_err("bad history");
        assert_eq!(error, error::CODE_INVALID_INPUT);
        assert_eq!(env.opened(), 0, "no connection was opened");
        assert_eq!(registry.len().await, 0);
    }

    #[test]
    fn validate_setup_target_accepts_configured_aliases_only() {
        let hosts = vec![SshHost {
            alias: "host".into(),
            hostname: Some("example.com".into()),
            user: Some("me".into()),
            port: 22,
        }];
        assert_eq!(validate_setup_target("host", &hosts), Ok(()));
        assert_eq!(
            validate_setup_target("missing", &hosts),
            Err("host-not-found")
        );
        assert_eq!(validate_setup_target("HOST", &hosts), Err("host-not-found"));
        assert_eq!(
            validate_setup_target("bad name", &hosts),
            Err("host-alias-invalid")
        );
        assert_eq!(validate_setup_target("", &hosts), Err("host-alias-invalid"));
    }

    #[tokio::test]
    async fn setup_host_installs_only_a_configured_alias_and_maps_failures() {
        let env = environment();
        setup_host(env.clone(), "host".into())
            .await
            .expect("install the configured host");
        assert_eq!(env.steps(), vec!["install"]);

        let missing = setup_host(env.clone(), "missing".into())
            .await
            .expect_err("missing host");
        assert_eq!(missing, "host-not-found");
        let invalid = setup_host(env.clone(), "bad name".into())
            .await
            .expect_err("invalid host");
        assert_eq!(invalid, "host-alias-invalid");
        assert_eq!(env.steps(), vec!["install"], "refusals install nothing");

        env.push_install(Err(InstallError::HelperMissing));
        let failed = setup_host(env.clone(), "host".into())
            .await
            .expect_err("install failure");
        assert_eq!(failed, error::CODE_REMOTE_INSTALL);
    }

    #[test]
    fn add_host_at_writes_the_shared_block_and_refuses_duplicates() {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("config");
        let added =
            add_host_at(&path, "prod", "prod.example.com", Some("deploy"), 2222).expect("added");
        assert_eq!(
            added,
            RemoteHostInfo {
                alias: "prod".into(),
                hostname: Some("prod.example.com".into()),
                user: Some("deploy".into()),
                port: 2222,
            }
        );
        let duplicate =
            add_host_at(&path, "PROD", "other.example.com", None, 22).expect_err("duplicate alias");
        assert_eq!(duplicate, "host-exists");
        let text = std::fs::read_to_string(&path).expect("read");
        assert_eq!(text.matches("Host prod").count(), 1);
    }

    #[tokio::test]
    async fn abort_all_drops_every_entry_without_panicking() {
        let env = environment();
        env.push_connection(vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
        ]);
        let registry = RemoteSessions::new();
        connect(&registry, &env).await.expect("connect");

        registry.abort_all().await;
        assert_eq!(registry.len().await, 0);
        // A second abort is a no-op.
        registry.abort_all().await;
    }
}
