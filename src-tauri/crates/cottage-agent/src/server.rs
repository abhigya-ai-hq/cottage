//! One connection: frame reading, dispatch, and ordered responses.
//!
//! Requests are queued to an executor that runs them in order, up to
//! [`protocol::MAX_IN_FLIGHT`] per connection, and a writer task emits the
//! responses in request order, so a slow early request never reorders the
//! stream. A request above the cap is answered `-32014`.
//!
//! Initialization state is per connection and handled in the read loop, before
//! any concurrent work starts, so a fresh SSH attach must initialize before it
//! can name a session. A notification is never answered.

use std::collections::BTreeMap;
use std::io;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, OwnedSemaphorePermit, Semaphore};

use cottage_security::{effect_name, parse_effect, Rule, RulesError};

use crate::fs;
use crate::model::{BridgeLimits, ModelBridge};
use crate::protocol::{
    self, Frame, Incoming, InitializeParams, Request, RpcError, AGENT_ERROR, AGENT_NAME,
    INVALID_PARAMS, PROTOCOL_VERSION, SESSION_LIMIT, SESSION_NOT_FOUND, TOO_LARGE,
    TOO_MANY_IN_FLIGHT, WORKSPACE_REFUSED,
};
use crate::rules::{fresh_origin, RuleAdmin};
use crate::session::{CreateError, Session, SessionRegistry, SetWorkspaceError};
use crate::web::{WebBridge, WebBridgeLimits};

/// The daemon state one connection shares with every other.
pub struct State {
    /// Every live session.
    pub sessions: SessionRegistry,
    /// Per-connection limits. Tests shrink them; production uses the defaults.
    pub limits: Limits,
    /// The host's live user-rule store, shared by every session.
    rules: Arc<RuleAdmin>,
    /// The root app-managed conversation workspaces are created under.
    app_workspaces: Option<PathBuf>,
}

impl State {
    /// Builds state around `sessions` with the default limits and an in-memory
    /// rule store. A test and a local caller use this; the daemon loads the
    /// file first and calls [`State::with_rules`].
    pub fn new(sessions: SessionRegistry) -> Self {
        Self::with_rules(sessions, Arc::new(RuleAdmin::in_memory()))
    }

    /// Builds state around `sessions` and the daemon's loaded rule store.
    pub fn with_rules(sessions: SessionRegistry, rules: Arc<RuleAdmin>) -> Self {
        Self {
            sessions,
            limits: Limits::default(),
            rules,
            app_workspaces: None,
        }
    }

    /// Enables app-managed workspaces under `root` for `session.create`
    /// requests that carry a conversation id instead of an explicit folder.
    pub fn with_app_workspaces(mut self, root: PathBuf) -> Self {
        self.sessions.set_app_workspaces(vec![root.clone()]);
        self.app_workspaces = Some(root);
        self
    }

    /// The live user-rule store.
    pub fn rules(&self) -> Arc<RuleAdmin> {
        Arc::clone(&self.rules)
    }
}

/// Connection limits.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Requests accepted but not yet answered.
    pub max_in_flight: usize,
    /// Wall-clock budget for one request, from admission to response.
    pub request_timeout: Duration,
    /// Summed frame bytes the queue may hold.
    pub max_queued_bytes: usize,
    /// Streams that may be open at once on this connection.
    pub max_active_streams: usize,
    /// Silence allowed between two events of one stream.
    pub model_idle_timeout: Duration,
    /// Events one stream may buffer before it is terminated.
    pub max_queued_stream_events: usize,
    /// Model notifications that may wait for the connection writer.
    pub max_queued_notifications: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_in_flight: protocol::MAX_IN_FLIGHT,
            request_timeout: protocol::REQUEST_TIMEOUT,
            max_queued_bytes: protocol::MAX_QUEUED_BYTES,
            max_active_streams: protocol::MAX_ACTIVE_STREAMS,
            model_idle_timeout: protocol::MODEL_STREAM_IDLE_TIMEOUT,
            max_queued_stream_events: protocol::MAX_QUEUED_STREAM_EVENTS,
            max_queued_notifications: protocol::MAX_QUEUED_NOTIFICATIONS,
        }
    }
}

/// Per-connection progress.
#[derive(Default)]
struct Connection {
    initialized: bool,
    /// Set when the response must be the last one on this connection.
    close: bool,
}

/// One session link a connection installed.
struct BoundSession {
    session: Arc<Session>,
    generation: u64,
}

/// The bridge one connection can route model streams and events through.
///
/// A connection attaches its bridge only to the sessions it addresses. Each
/// session owns its own link, so another connection (a folder browser, or a
/// second conversation) never replaces or clears the bridge of an active run.
#[derive(Clone)]
struct ConnectionBridge {
    bridge: ModelBridge,
    web: WebBridge,
    notifications: mpsc::Sender<Value>,
    /// The sessions this connection attached, with the generation it installed.
    bound: Arc<Mutex<BTreeMap<String, BoundSession>>>,
}

impl ConnectionBridge {
    fn new(bridge: ModelBridge, web: WebBridge, notifications: mpsc::Sender<Value>) -> Self {
        Self {
            bridge,
            web,
            notifications,
            bound: Arc::new(Mutex::new(BTreeMap::new())),
        }
    }

    /// Makes this connection the one that session's streams and events use.
    ///
    /// Repeating a request on the connection that already owns the session
    /// keeps the existing attachment: replacing it would notify a waiting
    /// approval that its connection changed and deny the call.
    fn bind(&self, session: &Arc<Session>) {
        let already_attached = {
            let bound = self.bound.lock().unwrap_or_else(|error| error.into_inner());
            bound
                .get(session.id())
                .is_some_and(|bound| session.link().current_generation() == Some(bound.generation))
        };
        if already_attached {
            return;
        }
        let generation = session.link().attach_with_web(
            self.bridge.clone(),
            self.web.clone(),
            self.notifications.clone(),
        );
        self.bound
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(
                session.id().to_owned(),
                BoundSession {
                    session: Arc::clone(session),
                    generation,
                },
            );
    }

    /// Clears every session link this connection still owns.
    fn clear(&self) {
        let bound =
            std::mem::take(&mut *self.bound.lock().unwrap_or_else(|error| error.into_inner()));
        for (_, bound) in bound {
            bound.session.link().clear(bound.generation);
        }
    }
}

/// One response waiting to be written, keyed by request order.
type Ordered = (u64, Value);

/// One accepted request waiting for the connection's executor.
///
/// A job holds one of the connection's in-flight permits and its share of the
/// queued-byte budget until it is dropped, so "accepted but unanswered" never
/// exceeds [`protocol::MAX_IN_FLIGHT`] or [`protocol::MAX_QUEUED_BYTES`].
struct Job {
    request: Request,
    state: Arc<State>,
    sequence: u64,
    responses: mpsc::Sender<Ordered>,
    timeout: Duration,
    /// When the request was admitted; the timeout clock starts here, not when
    /// the executor reaches it.
    accepted_at: Instant,
    queued_bytes: usize,
    budget: Arc<AtomicUsize>,
    connection: Option<ConnectionBridge>,
    _permit: OwnedSemaphorePermit,
}

impl Drop for Job {
    fn drop(&mut self) {
        self.budget.fetch_sub(self.queued_bytes, Ordering::AcqRel);
    }
}

/// Reserves `bytes` from `budget`, refusing when it would pass `cap`.
fn reserve_bytes(budget: &AtomicUsize, bytes: usize, cap: usize) -> bool {
    let mut current = budget.load(Ordering::Acquire);
    loop {
        if current.saturating_add(bytes) > cap {
            return false;
        }
        match budget.compare_exchange_weak(
            current,
            current + bytes,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => return true,
            Err(observed) => current = observed,
        }
    }
}

/// Serves one connection until the peer closes or a frame ends the session.
///
/// The read loop accepts up to [`protocol::MAX_IN_FLIGHT`] requests and queues
/// them to one executor task, which runs them in order. A request above the cap
/// is answered `-32014`, so the limit is real and a fast pipelining client
/// cannot grow the queue without bound. Execution stays ordered per connection,
/// so a `session.stop` never overtakes an earlier `fs.read`, while a rejection
/// that must wait for the queue is still delivered in request order.
///
/// The stream is generic so tests drive the same code over
/// [`tokio::io::duplex`] without a socket.
///
/// This form installs no model link, so a prompt on it is refused with the
/// fixed "agent bridge is not connected" error. The daemon's accept loop uses
/// [`serve_connection_observed`]; this form exists for the tests that prove
/// the refusal.
pub async fn serve_connection<S>(stream: S, state: Arc<State>) -> io::Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    serve_with(stream, state, None).await
}

/// Serves one connection and hands its [`ModelBridge`] to `on_bridge`.
///
/// This is the form a remote loop uses: the bridge opens model streams on the
/// same writer that carries the responses, so responses keep their order and a
/// notification never splits a line. Only a connection served through this
/// function installs the link a session's agent streams through, so a plain
/// [`serve_connection`] answers a prompt with the fixed "not connected"
/// failure.
pub async fn serve_connection_observed<S, F>(
    stream: S,
    state: Arc<State>,
    on_bridge: F,
) -> io::Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    F: FnOnce(ModelBridge) + Send + 'static,
{
    serve_with(stream, state, Some(Box::new(on_bridge))).await
}

async fn serve_with<S>(
    stream: S,
    state: Arc<State>,
    on_bridge: Option<Box<dyn FnOnce(ModelBridge) + Send + 'static>>,
) -> io::Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (read_half, write_half) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);
    let (responses, receiver) = mpsc::channel::<Ordered>(state.limits.max_in_flight.max(1));
    // One writer for responses and model notifications. A single task means a
    // partial line is never interleaved, whichever kind of message is next. The
    // notification queue is bounded, so a peer that stops reading cannot make
    // the daemon buffer without limit: a new stream is refused instead.
    let (notifications, notification_receiver) =
        mpsc::channel::<Value>(state.limits.max_queued_notifications.max(1));
    let bridge = ModelBridge::new(
        notifications.clone(),
        BridgeLimits {
            max_active: state.limits.max_active_streams,
            idle_timeout: state.limits.model_idle_timeout,
            stream_queue: state.limits.max_queued_stream_events,
        },
    );
    let web_bridge = WebBridge::new(notifications.clone(), WebBridgeLimits::default());
    let read_web = web_bridge.clone();
    let connection_bridge = if let Some(on_bridge) = on_bridge {
        on_bridge(bridge.clone());
        Some(ConnectionBridge::new(
            bridge.clone(),
            web_bridge.clone(),
            notifications.clone(),
        ))
    } else {
        None
    };
    let worker_connection = connection_bridge.clone();
    let mut writer = tokio::spawn(write_responses(write_half, receiver, notification_receiver));
    let mut connection = Connection::default();
    let (jobs, mut queue) = mpsc::channel::<Job>(state.limits.max_in_flight.max(1));
    let permits = Arc::new(Semaphore::new(state.limits.max_in_flight.max(1)));
    let budget = Arc::new(AtomicUsize::new(0));
    let worker = tokio::spawn(async move {
        while let Some(job) = queue.recv().await {
            let id = job.request.id.to_json();
            // The deadline covers queue wait as well as execution.
            let response = match job.timeout.checked_sub(job.accepted_at.elapsed()) {
                Some(remaining) if !remaining.is_zero() => {
                    let outcome = tokio::time::timeout(
                        remaining,
                        dispatch_method(&job.state, &job.request, job.connection.as_ref()),
                    )
                    .await;
                    match outcome {
                        Ok(Ok(result)) => protocol::success(&id, result),
                        Ok(Err(error)) => protocol::failure(&id, &error),
                        Err(_) => protocol::failure(
                            &id,
                            &RpcError::agent(format!("request timed out after {:?}", job.timeout)),
                        ),
                    }
                }
                _ => protocol::failure(
                    &id,
                    &RpcError::agent(format!(
                        "request timed out after {:?} in the queue",
                        job.timeout
                    )),
                ),
            };
            if job.responses.send((job.sequence, response)).await.is_err() {
                break;
            }
        }
    });
    let mut sequence: u64 = 0;
    let mut writer_result: Option<io::Result<()>> = None;
    let mut drain = false;

    loop {
        let frame = tokio::select! {
            frame = protocol::read_frame(&mut reader) => frame,
            result = &mut writer => {
                writer_result = Some(join_result(result));
                break;
            }
        };
        let bytes = match frame {
            Ok(Frame::Eof) => {
                // The peer half-closed but still reads: finish the work it
                // already sent before shutting the connection down.
                drain = true;
                break;
            }
            Err(error) => {
                tracing::debug!(error = %error, "connection read failed");
                break;
            }
            Ok(Frame::TooLarge) => {
                let error = RpcError::new(TOO_LARGE, "frame exceeds the 64 MiB cap");
                let _ = responses
                    .send((sequence, protocol::failure(&Value::Null, &error)))
                    .await;
                break;
            }
            Ok(Frame::Message(bytes)) => bytes,
        };

        let request = match parse(&bytes) {
            Ok(Incoming::Request(request)) => request,
            Ok(Incoming::Notification(notification)) => {
                // A notification is never answered and never executed as a
                // request, so a client cannot trigger an unobservable side
                // effect. The model notifications are the exception: they are
                // the only inbound path the bridge listens on, and they also
                // answer nothing.
                let handled = bridge.handle(&notification.method, &notification.params)
                    || read_web.handle(&notification.method, &notification.params);
                if !handled {
                    tracing::debug!(method = %notification.method, "notification dropped");
                }
                continue;
            }
            Err(error) => {
                let _ = responses
                    .send((sequence, protocol::failure(&error.id, &error.error)))
                    .await;
                sequence += 1;
                continue;
            }
        };
        tracing::debug!(method = %request.method, id = ?request.id, "request");

        if request.method == "initialize" || !connection.initialized {
            // Connection state is read-loop state; `initialize` runs here before
            // the queue so no later request can observe a half-initialized
            // connection.
            let response = match tokio::time::timeout(
                state.limits.request_timeout,
                dispatch(&state, &mut connection, &request),
            )
            .await
            {
                Ok(Ok(result)) => protocol::success(&request.id.to_json(), result),
                Ok(Err(error)) => protocol::failure(&request.id.to_json(), &error),
                Err(_) => protocol::failure(
                    &request.id.to_json(),
                    &RpcError::agent(format!(
                        "request timed out after {:?}",
                        state.limits.request_timeout
                    )),
                ),
            };
            if responses.send((sequence, response)).await.is_err() {
                break;
            }
            sequence += 1;
            if connection.close {
                break;
            }
            continue;
        }

        // One permit per accepted request, taken before the queue, so the
        // running request plus everything queued is exactly the cap.
        let permit = match permits.clone().try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => {
                let error = RpcError::new(
                    TOO_MANY_IN_FLIGHT,
                    format!(
                        "too many in-flight requests: the limit is {}",
                        state.limits.max_in_flight
                    ),
                );
                if responses
                    .send((sequence, protocol::failure(&request.id.to_json(), &error)))
                    .await
                    .is_err()
                {
                    break;
                }
                sequence += 1;
                continue;
            }
        };

        let frame_bytes = bytes.len();
        if !reserve_bytes(&budget, frame_bytes, state.limits.max_queued_bytes) {
            let error = RpcError::new(
                TOO_MANY_IN_FLIGHT,
                format!(
                    "queued request bytes would pass the {} MiB limit",
                    state.limits.max_queued_bytes / (1024 * 1024)
                ),
            );
            let _ = responses
                .send((sequence, protocol::failure(&request.id.to_json(), &error)))
                .await;
            sequence += 1;
            continue;
        }

        let job = Job {
            request,
            state: state.clone(),
            sequence,
            responses: responses.clone(),
            timeout: state.limits.request_timeout,
            accepted_at: Instant::now(),
            queued_bytes: frame_bytes,
            budget: budget.clone(),
            connection: worker_connection.clone(),
            _permit: permit,
        };
        match jobs.try_send(job) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(job)) => {
                let error = RpcError::new(
                    TOO_MANY_IN_FLIGHT,
                    format!(
                        "too many in-flight requests: the limit is {}",
                        state.limits.max_in_flight
                    ),
                );
                if responses
                    .send((
                        job.sequence,
                        protocol::failure(&job.request.id.to_json(), &error),
                    ))
                    .await
                    .is_err()
                {
                    break;
                }
            }
            Err(mpsc::error::TrySendError::Closed(_)) => break,
        }
        sequence += 1;
    }

    drop(jobs);
    if !drain {
        worker.abort();
    }
    let _ = worker.await;
    drop(responses);
    // Nothing can drain this connection's streams any more. Ending them now
    // lets a local run fail at once instead of idling for five minutes.
    bridge.close_all();
    web_bridge.close_all();
    // A connection that goes away leaves no link behind, so a later prompt
    // answers with the fixed "not connected" failure instead of opening a
    // stream nobody drains. Per-session generations keep a newer connection's
    // attachment intact.
    if let Some(connection) = &connection_bridge {
        connection.clear();
    }
    match writer_result {
        Some(result) => result,
        None => join_result(writer.await),
    }
}

/// Writes responses in request order and model notifications as they arrive.
///
/// Responses keep their sequence: one that finishes early waits for every
/// earlier one. Notifications may interleave between responses. Both go through
/// one task, so two frames are never written into each other mid-line.
async fn write_responses<W>(
    mut writer: W,
    mut receiver: mpsc::Receiver<Ordered>,
    mut notifications: mpsc::Receiver<Value>,
) -> io::Result<()>
where
    W: AsyncWrite + Unpin,
{
    let mut pending: BTreeMap<u64, Value> = BTreeMap::new();
    let mut next = 0;
    let mut notifications_open = true;
    loop {
        tokio::select! {
            // Responses first: a ready response must not wait behind a burst of
            // notifications.
            biased;
            item = receiver.recv() => {
                let Some((sequence, value)) = item else {
                    // Every response sender is gone, so the connection is
                    // shutting down and nothing left can be answered.
                    return Ok(());
                };
                pending.insert(sequence, value);
                while let Some(value) = pending.remove(&next) {
                    write_line(&mut writer, &value).await?;
                    next += 1;
                }
            }
            notification = notifications.recv(), if notifications_open => {
                match notification {
                    Some(value) => write_line(&mut writer, &value).await?,
                    // The bridge is gone but responses may still be pending.
                    None => notifications_open = false,
                }
            }
        }
    }
}

/// The writer task's result, without leaking a panic into the caller.
fn join_result(result: Result<io::Result<()>, tokio::task::JoinError>) -> io::Result<()> {
    match result {
        Ok(result) => result,
        Err(error) => Err(io::Error::other(format!(
            "response writer stopped: {error}"
        ))),
    }
}

/// Decodes one frame body as a request or a notification.
#[allow(clippy::result_large_err)]
fn parse(bytes: &[u8]) -> Result<Incoming, protocol::RequestError> {
    let value: Value = match serde_json::from_slice(bytes) {
        Ok(value) => value,
        Err(error) => {
            return Err(protocol::RequestError {
                id: Value::Null,
                error: RpcError::parse(format!("invalid JSON: {error}")),
            })
        }
    };
    protocol::parse_incoming(value)
}

async fn dispatch(
    state: &State,
    connection: &mut Connection,
    request: &Request,
) -> Result<Value, RpcError> {
    if request.method == "initialize" {
        if connection.initialized {
            return Err(RpcError::invalid_request(
                "connection is already initialized",
            ));
        }
        let params: InitializeParams = decode(request)?;
        if params.protocol != PROTOCOL_VERSION {
            // The client cannot speak this build's protocol, so close after the
            // response instead of leaving a half-usable connection.
            connection.close = true;
            return Err(RpcError::new(
                INVALID_PARAMS,
                format!(
                    "protocol {} is not supported; this agent speaks {}",
                    params.protocol, PROTOCOL_VERSION
                ),
            )
            .with_data(json!({
                "reason": "protocol_mismatch",
                "supported": PROTOCOL_VERSION,
                "requested": params.protocol,
            })));
        }
        connection.initialized = true;
        return Ok(json!({
            "protocol": PROTOCOL_VERSION,
            "agent": AGENT_NAME,
            "version": env!("CARGO_PKG_VERSION"),
            "capabilities": {
                "fs": true,
                "sessions": true,
                // The bridge answers model notifications on every connection;
                // whether a session may open a stream is the runtime's call.
                "model": true,
                // A session can own a Pi agent, build one on its first prompt,
                // and carry its events back over this connection.
                "agent": true,
                // User shell rules can be listed, added, and revoked.
                "rules": true,
                // Web tools can be proxied to the local app over this link.
                "web": true,
            },
        }));
    }

    if !connection.initialized {
        return Err(RpcError::agent(
            "initialize must be the first request on a connection",
        ));
    }
    dispatch_method(state, request, None).await
}

/// Dispatches one method on an initialized connection.
///
/// Every branch is independent of connection state, so the read loop can run
/// these concurrently once `initialize` has completed.
async fn dispatch_method(
    state: &State,
    request: &Request,
    connection: Option<&ConnectionBridge>,
) -> Result<Value, RpcError> {
    match request.method.as_str() {
        "ping" => Ok(json!({ "ok": true, "now": crate::session::rfc3339_now() })),
        // Test-only: keeps a request open so the connection timeout can be
        // exercised without a blocking thread that would outlive the runtime.
        #[cfg(test)]
        "test.sleep" => {
            #[derive(Deserialize)]
            struct Params {
                millis: u64,
            }
            let params: Params = decode(request)?;
            tokio::time::sleep(Duration::from_millis(params.millis)).await;
            Ok(json!({ "ok": true }))
        }
        "session.create" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Params {
                #[serde(default)]
                conversation_id: Option<String>,
                #[serde(default)]
                workspace: Option<String>,
                #[serde(default)]
                history: Option<Vec<protocol::HistoryMessage>>,
                #[serde(default)]
                permission_mode: Option<String>,
                #[serde(default)]
                web_search_enabled: Option<bool>,
            }
            let params: Params = decode(request)?;
            let permission_mode = match params.permission_mode.as_deref() {
                None => cottage_security::PermissionMode::Ask,
                Some(raw) => cottage_security::PermissionMode::parse(raw)
                    .ok_or_else(|| invalid_control("permissionMode must be ask, auto, or full"))?,
            };
            let web_search_enabled = params.web_search_enabled.unwrap_or(false);
            let history = params.history.unwrap_or_default();
            // Refused before a session or app-managed directory exists, so a
            // bad transcript leaves the host untouched and the client can
            // correct and retry.
            protocol::validate_history(&history).map_err(history_error)?;
            let explicit = params
                .workspace
                .as_deref()
                .map(str::trim)
                .filter(|workspace| !workspace.is_empty());
            let workspace = match explicit {
                Some(workspace) => PathBuf::from(workspace),
                None => {
                    let root = state.app_workspaces.as_deref().ok_or_else(|| {
                        RpcError::invalid_params(
                            "a workspace or conversationId is required for session.create",
                        )
                    })?;
                    let conversation_id = params.conversation_id.as_deref().ok_or_else(|| {
                        RpcError::invalid_params("conversationId is required for session.create")
                    })?;
                    app_managed_workspace(root, conversation_id)?
                }
            };
            let session = state
                .sessions
                .create_with_settings(&workspace, history, permission_mode, web_search_enabled)
                .map_err(create_error)?;
            Ok(session_result(&session))
        }
        "session.configure" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Params {
                session: String,
                #[serde(default)]
                permission_mode: Option<String>,
                #[serde(default)]
                web_search_enabled: Option<bool>,
            }
            let params: Params = decode(request)?;
            protocol::validate_session_id(&params.session)
                .map_err(|error| RpcError::invalid_params(error.message()))?;
            let permission_mode = match params.permission_mode.as_deref() {
                None => None,
                Some(raw) => {
                    Some(cottage_security::PermissionMode::parse(raw).ok_or_else(|| {
                        invalid_control("permissionMode must be ask, auto, or full")
                    })?)
                }
            };
            let session = session_by_id(state, &params.session)?;
            let configured = session.configure(permission_mode, params.web_search_enabled);
            Ok(json!({ "configured": configured }))
        }
        "session.list" => Ok(json!({
            "sessions": state
                .sessions
                .list()
                .iter()
                .map(|session| session.to_json())
                .collect::<Vec<_>>(),
        })),
        "session.get" => {
            let session = session_for(state, request)?;
            Ok(session_result(&session))
        }
        "session.stop" => {
            let id = session_id(request)?;
            match state.sessions.stop(&id) {
                Some(session) => {
                    session.shutdown().await;
                    Ok(json!({ "ok": true }))
                }
                None => Err(session_not_found()),
            }
        }
        "session.prompt" => {
            let params: protocol::SessionPromptParams = decode(request)?;
            protocol::validate_prompt(&params.text).map_err(prompt_error)?;
            protocol::validate_session_id(&params.session)
                .map_err(|error| RpcError::invalid_params(error.message()))?;
            let session = session_by_id(state, &params.session)?;
            let Some(connection) = connection else {
                return Err(bridge_absent());
            };
            connection.bind(&session);
            let (agent, events) = ensure_agent(&session, state.rules()).await?;
            session.touch();
            // Marking the run accepted before the response means a cancel that
            // arrives with the acceptance already sees a live run, and it
            // clears any cancel left from the previous one.
            session.signal().prompt_accepted();
            // The run is spawned so the response can carry acceptance at once:
            // a remote app shows the person's message without waiting for the
            // model, exactly as the local one does.
            crate::agent::spawn_prompt(agent, events, params.text);
            Ok(json!({ "accepted": true }))
        }
        "session.cancel" => {
            let params: protocol::SessionCancelParams = decode(request)?;
            protocol::validate_session_id(&params.session)
                .map_err(|error| RpcError::invalid_params(error.message()))?;
            let session = session_by_id(state, &params.session)?;
            if let Some(connection) = connection {
                connection.bind(&session);
            }
            match session.agent() {
                Some(agent) => {
                    // A prompt may be accepted, queued behind a running one, or
                    // not yet at Pi's run. The signal records the cancel first:
                    // the stream function consumes it, so a run that reaches
                    // the model after this point is refused there even when
                    // Pi's own start cleared the abort flag.
                    let running = session.signal().cancel();
                    // Aborting the run leaves Pi's follow-up queue intact, so a
                    // prompt accepted behind it would start as soon as the run
                    // ends, answer, and count as "cancelled" to no one. Drop
                    // that queue here: a cancel stops everything the person
                    // accepted before it, not only what is streaming.
                    let (steering, follow_ups) = agent.clear_queue();
                    let queued = !steering.is_empty() || !follow_ups.is_empty();
                    if running {
                        // A file write's gate is awaited inside Pi's run, not
                        // selected on the run token, so aborting the agent
                        // alone would leave the card waiting out the 120 s
                        // window. Deny every waiting confirmation first: that
                        // answer ends the gate's wait and the tool call blocks.
                        session.cancel_approvals();
                        agent.abort();
                    }
                    if running || queued {
                        session.touch();
                    }
                    Ok(json!({ "cancelled": running || queued }))
                }
                // Nothing has run yet, so there is nothing to stop.
                None => Ok(json!({ "cancelled": false })),
            }
        }
        "session.approval_reply" => {
            #[derive(Deserialize)]
            struct Params {
                session: String,
                #[serde(rename = "requestId")]
                request_id: String,
                approved: bool,
                #[serde(default)]
                remember: bool,
            }
            let params: Params = decode(request)?;
            let session = session_by_id(state, &params.session)?;
            if let Some(connection) = connection {
                connection.bind(&session);
            }
            // Unknown, already answered, or expired ids answer `false`: only a
            // waiting request can be approved, and only once. The pending rules
            // leave the map with the request, so a denial, timeout, cancel, or
            // lost link drops them without touching the live store.
            let (resolved, rules) =
                session.resolve_approval_with_rules(&params.request_id, params.approved);
            let mut remembered = false;
            let mut warning = None;
            if resolved && params.approved && params.remember && !rules.is_empty() {
                match state.rules.remember(rules) {
                    Ok(_) => remembered = true,
                    // The command was already released: the person approved it,
                    // and the answer must not be retried. The rule just was not
                    // saved, and the reply says so.
                    Err(error) => {
                        tracing::warn!(%error, "an approved rule could not be saved");
                        warning = Some(RULES_NOT_SAVED);
                    }
                }
            }
            Ok(json!({
                "resolved": resolved,
                "remembered": remembered,
                "rules": warning,
            }))
        }
        "rules.list" => {
            // Rules are per host, but a request still names a live session, so
            // an app cannot ask a daemon it is not attached to.
            let _session = session_for(state, request)?;
            Ok(json!({ "rules": rule_views(&state.rules.user_rules()) }))
        }
        "rules.add" => {
            #[derive(Deserialize)]
            struct Params {
                session: String,
                command: String,
                #[serde(default)]
                effect: Option<String>,
            }
            let params: Params = decode(request)?;
            let _session = session_by_id(state, &params.session)?;
            let effect =
                parse_effect(params.effect.as_deref().unwrap_or("allow")).map_err(rules_error)?;
            let rules = state
                .rules
                .add_command(&params.command, effect, &fresh_origin())
                .map_err(rules_error)?;
            Ok(json!({ "rules": rule_views(&rules) }))
        }
        "rules.revoke" => {
            #[derive(Deserialize)]
            struct Params {
                session: String,
                id: String,
            }
            let params: Params = decode(request)?;
            let _session = session_by_id(state, &params.session)?;
            let (removed, rules) = state.rules.revoke(&params.id).map_err(rules_error)?;
            Ok(json!({ "removed": removed, "rules": rule_views(&rules) }))
        }
        "workspace.set" => {
            #[derive(Deserialize)]
            struct Params {
                session: String,
                workspace: String,
            }
            let params: Params = decode(request)?;
            // An agent's tools and working directory are bound to the root it
            // was built with, so switching after the first prompt would leave
            // the two disagreeing. Refusing is honest; J1 can rebuild.
            if state
                .sessions
                .get(&params.session)
                .is_some_and(|session| session.agent().is_some())
            {
                return Err(RpcError::new(
                    AGENT_ERROR,
                    "the session workspace cannot change after its first prompt",
                )
                .with_data(json!({ "reason": "workspace_locked" })));
            }
            let session = state
                .sessions
                .set_workspace(&params.session, Path::new(&params.workspace))
                .map_err(set_workspace_error)?;
            Ok(session_result(&session))
        }
        "fs.browse" => {
            #[derive(Deserialize)]
            struct Params {
                path: String,
            }
            let params: Params = decode(request)?;
            fs::browse(&params.path).await
        }
        "fs.list" => {
            let (session, path) = session_path(state, request)?;
            fs::list(session.fs(), path).await
        }
        "fs.mkdir" => {
            let (session, path) = session_path(state, request)?;
            fs::mkdir(session.fs(), path).await
        }
        "fs.read" => {
            let (session, path) = session_path(state, request)?;
            fs::read(session.fs(), path).await
        }
        other => Err(RpcError::method_not_found(other)),
    }
}

/// Decodes `request.params` into the method's parameter type.
fn decode<T: DeserializeOwned>(request: &Request) -> Result<T, RpcError> {
    serde_json::from_value(request.params.clone()).map_err(|error| {
        RpcError::invalid_params(format!("invalid params for {}: {error}", request.method))
    })
}

/// Resolves `{ "session": "<id>" }`.
fn session_id(request: &Request) -> Result<String, RpcError> {
    #[derive(Deserialize)]
    struct Params {
        session: String,
    }
    Ok(decode::<Params>(request)?.session)
}

/// Resolves the session and the validated relative path.
fn session_path(
    state: &State,
    request: &Request,
) -> Result<(Arc<Session>, std::path::PathBuf), RpcError> {
    #[derive(Deserialize)]
    struct Params {
        session: String,
        path: String,
    }
    let params: Params = decode(request)?;
    let session = session_by_id(state, &params.session)?;
    let path = fs::relative(&params.path)?;
    Ok((session, path))
}

/// Resolves `{ "session": "<id>" }` to a live session.
fn session_for(state: &State, request: &Request) -> Result<Arc<Session>, RpcError> {
    let id = session_id(request)?;
    session_by_id(state, &id)
}

fn session_by_id(state: &State, id: &str) -> Result<Arc<Session>, RpcError> {
    state.sessions.get(id).ok_or_else(session_not_found)
}

fn session_not_found() -> RpcError {
    RpcError::new(SESSION_NOT_FOUND, "session not found")
}

/// The fixed failure for a prompt with no connection to carry its streams.
pub const BRIDGE_ABSENT: &str = "agent bridge is not connected";

/// The fixed warning when an approved rule could not be saved.
pub const RULES_NOT_SAVED: &str = "the allow rule could not be saved";

/// The fixed failure when a rule add or revoke could not be written.
pub const RULES_WRITE_FAILED: &str = "the rule change could not be saved";

/// The wire shape of one user rule: no scope and no built-in rules.
fn rule_views(rules: &[Rule]) -> Vec<Value> {
    rules
        .iter()
        .map(|rule| {
            json!({
                "id": rule.id,
                "pattern": rule.pattern.join(" "),
                "effect": effect_name(rule.effect),
                "note": rule.note,
                "createdAt": rule.created_at,
            })
        })
        .collect()
}

/// Maps a rule refusal: the cap is too large, a bad command or effect is
/// invalid params, and a failed write is an agent error. None echo a path.
fn rules_error(error: RulesError) -> RpcError {
    match error {
        RulesError::Full => {
            RpcError::new(TOO_LARGE, error.to_string()).with_data(json!({ "reason": "rules_full" }))
        }
        RulesError::Io(_) => {
            tracing::warn!(%error, "the rule file could not be written");
            RpcError::new(AGENT_ERROR, RULES_WRITE_FAILED)
                .with_data(json!({ "reason": "rules_not_saved" }))
        }
        _ => RpcError::new(INVALID_PARAMS, error.to_string())
            .with_data(json!({ "reason": "invalid_rule" })),
    }
}

fn bridge_absent() -> RpcError {
    RpcError::new(AGENT_ERROR, BRIDGE_ABSENT).with_data(json!({ "reason": "bridge_unavailable" }))
}

/// Rejects a malformed control setting with a fixed, typed invalid-params error.
fn invalid_control(message: &str) -> RpcError {
    RpcError::new(INVALID_PARAMS, message).with_data(json!({ "reason": "invalid_setting" }))
}

/// Maps a prompt refusal to its typed error: an empty prompt is invalid
/// params, an oversized one is too large. Neither echoes the text.
fn prompt_error(error: protocol::PromptError) -> RpcError {
    let code = match error {
        protocol::PromptError::Empty => INVALID_PARAMS,
        protocol::PromptError::TooLong => TOO_LARGE,
    };
    RpcError::new(code, error.message()).with_data(json!({ "reason": error.reason() }))
}

/// Maps a history refusal to its typed error: a bad role or empty text is
/// invalid params, an oversized array or text is too large. Neither echoes the
/// text.
fn history_error(error: protocol::HistoryError) -> RpcError {
    let code = match error {
        protocol::HistoryError::Role | protocol::HistoryError::Empty => INVALID_PARAMS,
        protocol::HistoryError::TextTooLong | protocol::HistoryError::TooLarge => TOO_LARGE,
    };
    RpcError::new(code, error.message()).with_data(json!({ "reason": error.reason() }))
}

/// Maps a build failure: a refused workspace is a workspace refusal, and a Pi
/// refusal is an agent error. Both carry a fixed message, never an OS path.
fn agent_error(error: crate::agent::BuildError) -> RpcError {
    let code = match error {
        crate::agent::BuildError::Workspace => WORKSPACE_REFUSED,
        crate::agent::BuildError::WorkspaceOpen | crate::agent::BuildError::Session => AGENT_ERROR,
    };
    RpcError::new(code, error.message()).with_data(json!({ "reason": error.reason() }))
}

/// Returns a session's agent and its event sink, building both on first use.
///
/// The build is the only time a session touches the workspace policy, so a
/// refusal is remembered by the session's absence of an agent: a later prompt
/// retries and gets the same fixed answer.
async fn ensure_agent(
    session: &Arc<Session>,
    rules: Arc<RuleAdmin>,
) -> Result<
    (
        Arc<pi_coding_agent::AgentSession>,
        Arc<crate::events::SessionEvents>,
    ),
    RpcError,
> {
    if let (Some(agent), Some(events)) = (session.agent(), session.events()) {
        return Ok((agent, events));
    }
    let (agent, events) = crate::agent::build_with_rules(
        session,
        session.link(),
        cottage_security::sandbox::detect,
        rules,
    )
    .await
    .map_err(agent_error)?;
    session.attach_agent(Arc::clone(&agent), Arc::clone(&events));
    Ok((agent, events))
}

/// The one session shape `session.create`, `session.get`, and `workspace.set`
/// all return, plus the id under `session` as the brief names it.
fn session_result(session: &Session) -> Value {
    let mut value = session.to_json();
    if let Some(object) = value.as_object_mut() {
        object.insert("session".to_owned(), Value::from(session.id()));
    }
    value
}

/// The fixed refusal for an app-managed workspace that cannot be created.
const APP_WORKSPACE_FAILED: &str = "the app-managed workspace could not be created";

/// Whether `id` is safe to use as one app-managed workspace folder name.
///
/// Matches the desktop rule: 1–128 ASCII alphanumeric, `-`, or `_` bytes.
fn valid_conversation_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// Returns the canonical folder for `conversation_id` under `root`, creating
/// the root and leaf with mode `0700` when absent.
///
/// An existing symlink or non-directory at either path is refused, and the
/// canonical leaf must stay under the canonical root. Filesystem failures
/// never reach the wire with a path in them.
fn app_managed_workspace(root: &Path, conversation_id: &str) -> Result<PathBuf, RpcError> {
    if !valid_conversation_id(conversation_id) {
        return Err(RpcError::invalid_params("invalid conversation id"));
    }
    let leaf = root.join(conversation_id);
    ensure_app_dir(root)?;
    ensure_app_dir(&leaf)?;
    let canonical_root = root.canonicalize().map_err(|_| app_workspace_failed())?;
    let canonical_leaf = leaf.canonicalize().map_err(|_| app_workspace_failed())?;
    if canonical_leaf == canonical_root || !canonical_leaf.starts_with(&canonical_root) {
        return Err(app_workspace_failed());
    }
    Ok(canonical_leaf)
}

/// Ensures `path` is a real directory, creating it privately when absent.
fn ensure_app_dir(path: &Path) -> Result<(), RpcError> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let mut builder = std::fs::DirBuilder::new();
            builder.mode(0o700);
            match builder.create(path) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err(app_workspace_failed()),
            }
            std::fs::symlink_metadata(path).map_err(|_| app_workspace_failed())?
        }
        Err(_) => return Err(app_workspace_failed()),
    };
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(app_workspace_failed());
    }
    Ok(())
}

fn app_workspace_failed() -> RpcError {
    RpcError::invalid_params(APP_WORKSPACE_FAILED)
}

/// Maps a workspace refusal on `session.create`.
fn create_error(error: CreateError) -> RpcError {
    match error {
        CreateError::Entropy(message) => {
            RpcError::internal(format!("could not generate a session id: {message}"))
        }
        CreateError::Workspace(workspace) => workspace_error(workspace),
        // The OS error names a temporary path, so the client gets a fixed
        // reason and the path stays out of the wire.
        CreateError::Output(error) => {
            tracing::warn!(%error, "could not create a session's output folder");
            RpcError::internal("the session's output folder could not be created")
        }
        CreateError::Full { limit } => RpcError::new(
            SESSION_LIMIT,
            format!("session limit reached: the limit is {limit}"),
        ),
    }
}

/// Maps `workspace.set` failures.
fn set_workspace_error(error: SetWorkspaceError) -> RpcError {
    match error {
        SetWorkspaceError::NotFound(_) => session_not_found(),
        SetWorkspaceError::Workspace(workspace) => workspace_error(workspace),
    }
}

/// A policy refusal is `-32010` with the typed reason; a path that simply does
/// not open is invalid params.
fn workspace_error(error: cottage_security::WorkspaceError) -> RpcError {
    let reason = protocol::workspace_reason(&error);
    let refusal = matches!(
        error,
        cottage_security::WorkspaceError::FilesystemRoot
            | cottage_security::WorkspaceError::ForbiddenRoot(_)
            | cottage_security::WorkspaceError::SensitivePath(_)
            | cottage_security::WorkspaceError::HomeDirectory(_)
            | cottage_security::WorkspaceError::AboveHome { .. }
            | cottage_security::WorkspaceError::InsideHome { .. }
            | cottage_security::WorkspaceError::WorkspaceOverlap { .. }
            | cottage_security::WorkspaceError::HomeUnavailable
    );
    let code = if refusal {
        WORKSPACE_REFUSED
    } else {
        INVALID_PARAMS
    };
    RpcError::new(code, error.to_string()).with_data(json!({ "reason": reason }))
}

async fn write_line<W>(writer: &mut W, value: &Value) -> io::Result<()>
where
    W: AsyncWrite + Unpin,
{
    let bytes = protocol::encode(value)?;
    writer.write_all(&bytes).await?;
    writer.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::AGENT_ERROR;
    use crate::session::SESSION_IDLE_TIMEOUT;
    use serde_json::Value;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    struct Harness {
        client: BufReader<tokio::io::DuplexStream>,
        server: tokio::task::JoinHandle<io::Result<()>>,
        state: Arc<State>,
        next_id: i64,
    }

    impl Harness {
        fn start(registry: SessionRegistry) -> Self {
            Self::start_with(State::new(registry))
        }

        fn start_with(state: State) -> Self {
            let (client, server_side) = tokio::io::duplex(4 * 1024 * 1024);
            let state = Arc::new(state);
            let server_state = Arc::clone(&state);
            let server =
                tokio::spawn(async move { serve_connection(server_side, server_state).await });
            Self {
                client: BufReader::new(client),
                server,
                state,
                next_id: 1,
            }
        }

        async fn write(&mut self, value: &Value) {
            let mut line = serde_json::to_vec(value).expect("json");
            line.push(b'\n');
            self.client.get_mut().write_all(&line).await.expect("write");
        }

        async fn read(&mut self) -> Value {
            let mut line = String::new();
            self.client
                .read_line(&mut line)
                .await
                .expect("read response");
            assert!(!line.is_empty(), "connection closed before a response");
            serde_json::from_str(&line).expect("response json")
        }

        async fn call(&mut self, method: &str, params: Value) -> Value {
            let id = self.next_id;
            self.next_id += 1;
            self.write(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params,
            }))
            .await;
            let response = self.read().await;
            assert_eq!(response["id"], id);
            response
        }

        async fn initialize(&mut self) {
            let response = self
                .call("initialize", json!({"protocol": PROTOCOL_VERSION}))
                .await;
            assert!(response.get("result").is_some(), "{response}");
        }

        async fn close(self) {
            self.server.abort();
        }
    }

    fn workspace() -> tempfile::TempDir {
        tempfile::tempdir().expect("workspace")
    }

    fn registry() -> SessionRegistry {
        SessionRegistry::new(SESSION_IDLE_TIMEOUT)
    }

    fn state_with_workspaces(root: &Path) -> State {
        State::new(registry()).with_app_workspaces(root.join("workspaces"))
    }

    /// Reads the error code from a failed response.
    fn code(response: &Value) -> i64 {
        response["error"]["code"]
            .as_i64()
            .unwrap_or_else(|| panic!("no error in {response}"))
    }

    #[test]
    fn build_failures_map_to_their_typed_errors() {
        // The build path itself is unreachable through `session.create`,
        // because the registry applies the same policy first. The mapping is
        // still the contract for the defence-in-depth check, so it is pinned
        // here rather than left unexecuted.
        let refused = agent_error(crate::agent::BuildError::Workspace);
        assert_eq!(refused.code, WORKSPACE_REFUSED);
        assert_eq!(refused.message, crate::agent::WORKSPACE_UNUSABLE);
        assert_eq!(
            refused.data.as_ref().expect("data")["reason"],
            "workspace_unusable"
        );

        let open = agent_error(crate::agent::BuildError::WorkspaceOpen);
        assert_eq!(open.code, AGENT_ERROR);
        assert_eq!(open.message, crate::agent::WORKSPACE_UNOPENABLE);
        assert_eq!(
            open.data.as_ref().expect("data")["reason"],
            "workspace_unopenable"
        );

        let session = agent_error(crate::agent::BuildError::Session);
        assert_eq!(session.code, AGENT_ERROR);
        assert_eq!(session.message, crate::agent::SESSION_UNUSABLE);
        assert_eq!(
            session.data.as_ref().expect("data")["reason"],
            "session_unusable"
        );
    }

    #[tokio::test]
    async fn an_approval_reply_resolves_once_and_reports_unknown_requests() {
        let registry = registry();
        let root = workspace();
        let session = registry.create(root.path(), Vec::new()).expect("session");
        let id = session.id().to_owned();
        let (request_id, _receiver) = session.begin_approval();
        let mut harness = Harness::start(registry);
        harness.initialize().await;

        let response = harness
            .call(
                "session.approval_reply",
                json!({ "session": id, "requestId": request_id.clone(), "approved": true }),
            )
            .await;
        assert_eq!(response["result"]["resolved"], true, "{response}");

        // The same request is gone, so a second answer resolves nothing.
        let again = harness
            .call(
                "session.approval_reply",
                json!({ "session": id, "requestId": request_id, "approved": true }),
            )
            .await;
        assert_eq!(again["result"]["resolved"], false, "{again}");

        let unknown = harness
            .call(
                "session.approval_reply",
                json!({ "session": id, "requestId": "ap-404", "approved": true }),
            )
            .await;
        assert_eq!(unknown["result"]["resolved"], false, "{unknown}");

        let missing = harness
            .call(
                "session.approval_reply",
                json!({ "session": "missing", "requestId": "ap-1", "approved": true }),
            )
            .await;
        assert_eq!(code(&missing), SESSION_NOT_FOUND);
        harness.close().await;
    }

    #[tokio::test]
    async fn initialize_reports_versions_and_capabilities() {
        let mut harness = Harness::start(registry());
        let response = harness
            .call(
                "initialize",
                json!({"protocol": 1, "client": "cottage", "version": "0.0.0"}),
            )
            .await;
        let result = &response["result"];
        assert_eq!(result["protocol"], 1);
        assert_eq!(result["agent"], AGENT_NAME);
        assert_eq!(result["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(result["capabilities"]["fs"], true);
        assert_eq!(result["capabilities"]["sessions"], true);
        assert_eq!(result["capabilities"]["model"], true);
        assert_eq!(result["capabilities"]["agent"], true);
        assert_eq!(result["capabilities"]["rules"], true);
        assert_eq!(result["capabilities"]["web"], true);
        harness.close().await;
    }

    #[tokio::test]
    async fn session_create_and_configure_validate_and_apply_control_settings() {
        let root = workspace();
        let mut harness = Harness::start(registry());
        harness.initialize().await;

        // Missing fields keep the protocol's original Ask / web-off defaults.
        let defaults = harness
            .call("session.create", json!({ "workspace": root.path() }))
            .await;
        assert!(defaults.get("result").is_some(), "{defaults}");
        let default_id = defaults["result"]["session"].as_str().expect("session id");
        let default = session_by_id(&harness.state, default_id).expect("session");
        assert_eq!(
            default.permission_mode().get(),
            cottage_security::PermissionMode::Ask
        );
        assert!(!default.web_search_enabled());
        assert!(!default
            .desired_active_tools()
            .iter()
            .any(|name| name == "web_search"));

        // Explicit create settings are stored before an agent exists.
        let created = harness
            .call(
                "session.create",
                json!({
                    "workspace": root.path(),
                    "permissionMode": "auto",
                    "webSearchEnabled": true,
                }),
            )
            .await;
        assert!(created.get("result").is_some(), "{created}");
        let id = created["result"]["session"]
            .as_str()
            .expect("session id")
            .to_owned();
        let session = session_by_id(&harness.state, &id).expect("session");
        assert_eq!(
            session.permission_mode().get(),
            cottage_security::PermissionMode::Auto
        );
        assert!(session.web_search_enabled());
        assert_eq!(
            session.desired_active_tools(),
            vec!["web_search", "open_url"]
        );

        // Configure before build updates each setting independently.
        let configured = harness
            .call(
                "session.configure",
                json!({ "session": id, "permissionMode": "full" }),
            )
            .await;
        assert_eq!(configured["result"]["configured"], true, "{configured}");
        assert_eq!(
            session.permission_mode().get(),
            cottage_security::PermissionMode::Full
        );
        assert!(session.web_search_enabled());
        let configured = harness
            .call(
                "session.configure",
                json!({ "session": id, "webSearchEnabled": false }),
            )
            .await;
        assert_eq!(configured["result"]["configured"], true, "{configured}");
        assert!(!session.web_search_enabled());
        assert!(session.desired_active_tools().is_empty());
        assert_eq!(
            session.permission_mode().get(),
            cottage_security::PermissionMode::Full
        );

        // Build the real agent, then prove configure updates the active tools
        // live and leaves a pending approval card untouched.
        let (agent, events) = crate::agent::build_with_rules(
            &session,
            session.link(),
            cottage_security::sandbox::detect,
            harness.state.rules(),
        )
        .await
        .expect("the agent builds");
        session.attach_agent(agent, events);
        let agent = session.agent().expect("agent");
        assert!(!agent.active_tools().iter().any(|name| name == "web_search"));
        let (pending, receiver) = session.begin_approval();
        let configured = harness
            .call(
                "session.configure",
                json!({
                    "session": id,
                    "permissionMode": "ask",
                    "webSearchEnabled": true,
                }),
            )
            .await;
        assert_eq!(configured["result"]["configured"], true, "{configured}");
        assert_eq!(
            session.permission_mode().get(),
            cottage_security::PermissionMode::Ask
        );
        let active = agent.active_tools();
        assert!(active.iter().any(|name| name == "web_search"));
        assert!(active.iter().any(|name| name == "open_url"));
        assert!(session.resolve_approval(&pending, true));
        assert!(receiver
            .await
            .expect("the pending approval survives configure"));
        assert_eq!(session.approvals().pending_len(), 0);

        let configured = harness
            .call(
                "session.configure",
                json!({ "session": id, "webSearchEnabled": false }),
            )
            .await;
        assert_eq!(configured["result"]["configured"], true, "{configured}");
        let active = agent.active_tools();
        assert!(!active.iter().any(|name| name == "web_search"));
        assert!(!active.iter().any(|name| name == "open_url"));
        harness.close().await;
    }

    #[tokio::test]
    async fn session_controls_reject_invalid_values_and_unknown_sessions() {
        let root = workspace();
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        for value in [
            json!("yolo"),
            json!("Ask"),
            json!(""),
            json!(1),
            json!(true),
        ] {
            let response = harness
                .call(
                    "session.create",
                    json!({ "workspace": root.path(), "permissionMode": value }),
                )
                .await;
            assert_eq!(code(&response), INVALID_PARAMS, "{response}");
        }
        let bad_type = harness
            .call(
                "session.create",
                json!({ "workspace": root.path(), "webSearchEnabled": "yes" }),
            )
            .await;
        assert_eq!(code(&bad_type), INVALID_PARAMS, "{bad_type}");

        let created = harness
            .call("session.create", json!({ "workspace": root.path() }))
            .await;
        let id = created["result"]["session"]
            .as_str()
            .expect("session id")
            .to_owned();
        let bad_mode = harness
            .call(
                "session.configure",
                json!({ "session": id, "permissionMode": "unsafe" }),
            )
            .await;
        assert_eq!(code(&bad_mode), INVALID_PARAMS, "{bad_mode}");
        assert_eq!(bad_mode["error"]["data"]["reason"], "invalid_setting");
        let bad_bool = harness
            .call(
                "session.configure",
                json!({ "session": id, "webSearchEnabled": 1 }),
            )
            .await;
        assert_eq!(code(&bad_bool), INVALID_PARAMS, "{bad_bool}");
        let missing = harness
            .call(
                "session.configure",
                json!({ "session": "missing", "permissionMode": "auto" }),
            )
            .await;
        assert_eq!(code(&missing), SESSION_NOT_FOUND, "{missing}");
        let invalid_id = harness
            .call(
                "session.configure",
                json!({ "session": "", "permissionMode": "auto" }),
            )
            .await;
        assert_eq!(code(&invalid_id), INVALID_PARAMS, "{invalid_id}");
        harness.close().await;
    }

    #[tokio::test]
    async fn a_protocol_mismatch_is_typed_and_closes_the_connection() {
        let mut harness = Harness::start(registry());
        let response = harness.call("initialize", json!({"protocol": 2})).await;
        assert_eq!(code(&response), INVALID_PARAMS);
        assert_eq!(response["error"]["data"]["reason"], "protocol_mismatch");
        assert_eq!(response["error"]["data"]["supported"], 1);
        let mut rest = String::new();
        let read = harness.client.read_line(&mut rest).await.expect("read");
        assert_eq!(read, 0, "the connection closes after the response");
        harness.close().await;
    }

    #[tokio::test]
    async fn a_method_before_initialize_is_refused() {
        let mut harness = Harness::start(registry());
        let response = harness.call("session.list", json!({})).await;
        assert_eq!(code(&response), AGENT_ERROR);
        harness.close().await;
    }

    #[tokio::test]
    async fn an_unknown_method_is_reported() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        let response = harness.call("agent.prompt", json!({})).await;
        assert_eq!(code(&response), protocol::METHOD_NOT_FOUND);
        harness.close().await;
    }

    #[tokio::test]
    async fn malformed_json_is_a_parse_error() {
        let mut harness = Harness::start(registry());
        harness
            .client
            .get_mut()
            .write_all(b"{not json\n")
            .await
            .expect("write");
        let response = harness.read().await;
        assert_eq!(code(&response), protocol::PARSE_ERROR);
        assert_eq!(response["id"], Value::Null);
        harness.close().await;
    }

    #[tokio::test]
    async fn invalid_envelopes_are_invalid_requests() {
        let mut harness = Harness::start(registry());
        for bad in [
            json!({"id": 1, "method": "ping"}),
            json!({"jsonrpc": "2.0", "id": 1, "method": ""}),
            json!({"jsonrpc": "2.0", "id": 1}),
            json!({"jsonrpc": "1.0", "id": 1, "method": "ping"}),
        ] {
            harness.write(&bad).await;
            let response = harness.read().await;
            assert_eq!(code(&response), protocol::INVALID_REQUEST, "{bad}");
        }
        harness.close().await;
    }

    #[tokio::test]
    async fn a_notification_is_never_answered() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;

        harness
            .write(&json!({"jsonrpc": "2.0", "method": "ping"}))
            .await;
        harness
            .write(&json!({
                "jsonrpc": "2.0",
                "method": "session.create",
                "params": { "workspace": workspace().path() },
            }))
            .await;

        // The next message with an id is the very next response: the two
        // notifications produced neither a result nor an error.
        let response = harness.call("session.list", json!({})).await;
        assert_eq!(response["result"]["sessions"], json!([]));
        harness.close().await;
    }

    #[tokio::test]
    async fn a_second_initialize_is_rejected() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        let response = harness
            .call("initialize", json!({"protocol": PROTOCOL_VERSION}))
            .await;
        assert_eq!(code(&response), protocol::INVALID_REQUEST);
        // The connection is still usable.
        let ping = harness.call("ping", json!({})).await;
        assert_eq!(ping["result"]["ok"], true);
        harness.close().await;
    }

    #[tokio::test]
    async fn session_results_share_one_shape() {
        let root = workspace();
        let mut harness = Harness::start(registry());
        harness.initialize().await;

        let created = harness
            .call("session.create", json!({"workspace": root.path()}))
            .await;
        let result = &created["result"];
        for field in ["session", "id", "workspace", "created_at", "last_active_at"] {
            assert!(result.get(field).is_some(), "missing {field}: {result}");
        }
        let id = result["session"].as_str().expect("id").to_owned();
        assert_eq!(result["session"], result["id"]);

        let got = harness.call("session.get", json!({"session": id})).await;
        assert_eq!(got["result"], created["result"]);

        let other = workspace();
        let moved = harness
            .call(
                "workspace.set",
                json!({"session": id, "workspace": other.path()}),
            )
            .await;
        assert_eq!(moved["result"]["session"], created["result"]["session"]);
        assert_eq!(
            moved["result"]["workspace"],
            other.path().canonicalize().unwrap().display().to_string()
        );
        harness.close().await;
    }

    #[tokio::test]
    async fn session_create_stops_at_the_registry_limit() {
        let mut state = State::new(SessionRegistry::with_limit(SESSION_IDLE_TIMEOUT, 1));
        state.limits.request_timeout = Duration::from_secs(5);
        let mut harness = Harness::start_with(state);
        harness.initialize().await;

        let first = workspace();
        let created = harness
            .call("session.create", json!({"workspace": first.path()}))
            .await;
        assert!(created.get("result").is_some(), "{created}");

        let second = workspace();
        let refused = harness
            .call("session.create", json!({"workspace": second.path()}))
            .await;
        assert_eq!(code(&refused), SESSION_LIMIT);
        let listed = harness.call("session.list", json!({})).await;
        assert_eq!(
            listed["result"]["sessions"]
                .as_array()
                .expect("sessions")
                .len(),
            1,
            "the refused create did not add a session"
        );
        harness.close().await;
    }

    #[tokio::test]
    async fn session_create_opens_a_workspace() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        let root = workspace();
        let response = harness
            .call("session.create", json!({"workspace": root.path()}))
            .await;
        let id = response["result"]["session"].as_str().expect("session id");
        assert_eq!(id.len(), 32);
        assert_eq!(
            response["result"]["workspace"],
            root.path().canonicalize().unwrap().display().to_string()
        );
        harness.close().await;
    }

    #[tokio::test]
    async fn session_create_with_conversation_id_uses_the_app_managed_folder() {
        let base = tempfile::tempdir().expect("base");
        let mut harness = Harness::start_with(state_with_workspaces(base.path()));
        harness.initialize().await;
        let response = harness
            .call("session.create", json!({"conversationId": "conv-1_ok"}))
            .await;
        let expected = base.path().join("workspaces").join("conv-1_ok");
        assert_eq!(
            response["result"]["workspace"],
            expected
                .canonicalize()
                .expect("canonical")
                .display()
                .to_string()
        );
        assert!(expected.is_dir());
        for dir in [base.path().join("workspaces"), expected.clone()] {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::symlink_metadata(&dir)
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o700, "{} must be private", dir.display());
        }
        harness.close().await;
    }

    #[tokio::test]
    async fn session_create_allows_the_configured_daemon_cottage_workspace_tree() {
        let base = tempfile::tempdir().expect("base");
        std::fs::create_dir_all(base.path().join(".cottage")).expect("cottage dir");
        let app_root = base.path().join(".cottage/workspaces");
        let mut harness =
            Harness::start_with(State::new(registry()).with_app_workspaces(app_root.clone()));
        harness.initialize().await;
        let response = harness
            .call("session.create", json!({"conversationId": "conv-daemon"}))
            .await;
        let expected = app_root
            .join("conv-daemon")
            .canonicalize()
            .expect("canonical workspace");
        assert_eq!(
            response["result"]["workspace"],
            expected.display().to_string(),
            "{response}"
        );
        harness.close().await;
    }

    #[tokio::test]
    async fn session_create_refuses_an_unconfigured_cottage_named_workspace_tree() {
        let base = tempfile::tempdir().expect("base");
        let workspace = base.path().join(".cottage/workspaces/conv-daemon");
        std::fs::create_dir_all(&workspace).expect("unconfigured workspace");
        let mut harness = Harness::start_with(State::new(registry()));
        harness.initialize().await;
        let response = harness
            .call(
                "session.create",
                json!({"conversationId": "conv-daemon", "workspace": workspace}),
            )
            .await;
        assert_eq!(response["error"]["code"], WORKSPACE_REFUSED, "{response}");
        harness.close().await;
    }

    #[tokio::test]
    async fn session_create_reuses_the_folder_for_one_conversation() {
        let base = tempfile::tempdir().expect("base");
        let mut harness = Harness::start_with(state_with_workspaces(base.path()));
        harness.initialize().await;
        let first = harness
            .call("session.create", json!({"conversationId": "conv-1"}))
            .await;
        let second = harness
            .call("session.create", json!({"conversationId": "conv-1"}))
            .await;
        assert_eq!(first["result"]["workspace"], second["result"]["workspace"]);
        harness.close().await;
    }

    #[tokio::test]
    async fn session_create_uses_different_folders_for_different_conversations() {
        let base = tempfile::tempdir().expect("base");
        let mut harness = Harness::start_with(state_with_workspaces(base.path()));
        harness.initialize().await;
        let first = harness
            .call("session.create", json!({"conversationId": "conv-a"}))
            .await;
        let second = harness
            .call("session.create", json!({"conversationId": "conv-b"}))
            .await;
        assert_ne!(first["result"]["workspace"], second["result"]["workspace"]);
        assert_eq!(
            first["result"]["workspace"],
            base.path()
                .join("workspaces")
                .join("conv-a")
                .canonicalize()
                .expect("canonical")
                .display()
                .to_string()
        );
        assert_eq!(
            second["result"]["workspace"],
            base.path()
                .join("workspaces")
                .join("conv-b")
                .canonicalize()
                .expect("canonical")
                .display()
                .to_string()
        );
        harness.close().await;
    }

    #[tokio::test]
    async fn session_create_refuses_invalid_conversation_ids_without_creating_directories() {
        let base = tempfile::tempdir().expect("base");
        let mut harness = Harness::start_with(state_with_workspaces(base.path()));
        harness.initialize().await;
        let workspaces = base.path().join("workspaces");
        let invalid = [
            String::new(),
            "../escape".to_owned(),
            "a/b".to_owned(),
            "a b".to_owned(),
            "a\0b".to_owned(),
            "café".to_owned(),
            "x".repeat(129),
        ];
        for id in invalid {
            let response = harness
                .call("session.create", json!({"conversationId": id}))
                .await;
            assert_eq!(code(&response), INVALID_PARAMS, "{response}");
            assert!(
                !workspaces.exists(),
                "the workspaces root was created for {id:?}"
            );
            assert!(
                !base.path().join("workspaces").join(&id).exists(),
                "a leaf was created for {id:?}"
            );
        }
        harness.close().await;
    }

    #[tokio::test]
    async fn session_create_requires_a_workspace_or_conversation_id() {
        let base = tempfile::tempdir().expect("base");
        let mut harness = Harness::start_with(state_with_workspaces(base.path()));
        harness.initialize().await;
        let missing = harness.call("session.create", json!({"history": []})).await;
        assert_eq!(code(&missing), INVALID_PARAMS, "{missing}");
        let blank = harness
            .call("session.create", json!({"workspace": "   ", "history": []}))
            .await;
        assert_eq!(code(&blank), INVALID_PARAMS, "{blank}");
        assert!(!base.path().join("workspaces").exists());
        harness.close().await;
    }

    #[tokio::test]
    async fn session_create_keeps_an_explicit_workspace_with_app_workspaces_enabled() {
        let base = tempfile::tempdir().expect("base");
        let explicit = workspace();
        let mut harness = Harness::start_with(state_with_workspaces(base.path()));
        harness.initialize().await;
        let response = harness
            .call(
                "session.create",
                json!({
                    "workspace": explicit.path(),
                    "conversationId": "conv-1",
                }),
            )
            .await;
        assert_eq!(
            response["result"]["workspace"],
            explicit
                .path()
                .canonicalize()
                .unwrap()
                .display()
                .to_string()
        );
        assert!(!base.path().join("workspaces").exists());
        harness.close().await;
    }

    #[tokio::test]
    async fn session_create_validates_history_before_creating_the_app_workspace() {
        let base = tempfile::tempdir().expect("base");
        let mut harness = Harness::start_with(state_with_workspaces(base.path()));
        harness.initialize().await;
        let response = harness
            .call(
                "session.create",
                json!({
                    "conversationId": "conv-bad-history",
                    "history": [{"role": "system", "text": "nope"}],
                }),
            )
            .await;
        assert_eq!(code(&response), INVALID_PARAMS, "{response}");
        assert!(!base.path().join("workspaces").exists());
        harness.close().await;
    }

    #[tokio::test]
    async fn session_create_refuses_an_unsafe_app_workspace_with_a_fixed_message() {
        // A regular file at the workspaces root cannot be used as a folder.
        let base = tempfile::tempdir().expect("base");
        let root = base.path().join("workspaces");
        std::fs::write(&root, b"not a directory").expect("file");
        let mut harness = Harness::start_with(state_with_workspaces(base.path()));
        harness.initialize().await;
        let response = harness
            .call("session.create", json!({"conversationId": "conv-1"}))
            .await;
        assert_eq!(code(&response), INVALID_PARAMS, "{response}");
        assert_eq!(
            response["error"]["message"],
            "the app-managed workspace could not be created"
        );
        assert!(
            !response
                .to_string()
                .contains(&base.path().display().to_string()),
            "the error leaked a filesystem path: {response}"
        );
        harness.close().await;

        // A symlink at the leaf is refused, not followed.
        let base = tempfile::tempdir().expect("base");
        let workspaces = base.path().join("workspaces");
        std::fs::create_dir(&workspaces).expect("workspaces");
        let target = base.path().join("elsewhere");
        std::fs::create_dir(&target).expect("target");
        std::os::unix::fs::symlink(&target, workspaces.join("conv-1")).expect("symlink");
        let mut harness = Harness::start_with(state_with_workspaces(base.path()));
        harness.initialize().await;
        let response = harness
            .call("session.create", json!({"conversationId": "conv-1"}))
            .await;
        assert_eq!(code(&response), INVALID_PARAMS, "{response}");
        assert_eq!(
            response["error"]["message"],
            "the app-managed workspace could not be created"
        );
        assert!(
            !response
                .to_string()
                .contains(&base.path().display().to_string()),
            "the error leaked a filesystem path: {response}"
        );
        assert_eq!(
            std::fs::read_dir(&target).expect("target").count(),
            0,
            "nothing was created through the symlink"
        );
        harness.close().await;
    }

    #[tokio::test]
    async fn session_create_refuses_the_root_home_and_ancestors() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        let home = cottage_security::account_home().expect("home");
        let ancestor = home.parent().expect("ancestor").to_path_buf();
        for path in [std::path::PathBuf::from("/"), home.clone(), ancestor] {
            let response = harness
                .call("session.create", json!({ "workspace": path }))
                .await;
            assert_eq!(code(&response), WORKSPACE_REFUSED, "{response}");
            assert!(response["result"].is_null(), "{response}");
        }
        harness.close().await;
    }

    #[tokio::test]
    async fn sessions_list_get_and_stop() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        let root = workspace();
        let created = harness
            .call("session.create", json!({"workspace": root.path()}))
            .await;
        let id = created["result"]["session"]
            .as_str()
            .expect("id")
            .to_owned();

        let listed = harness.call("session.list", json!({})).await;
        let sessions = listed["result"]["sessions"].as_array().expect("sessions");
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["id"], id);
        assert!(sessions[0]["created_at"].as_str().is_some());

        let fetched = harness.call("session.get", json!({"session": id})).await;
        assert_eq!(fetched["result"]["id"], id);

        let stopped = harness.call("session.stop", json!({"session": id})).await;
        assert_eq!(stopped["result"]["ok"], true);

        let missing = harness.call("session.get", json!({"session": id})).await;
        assert_eq!(code(&missing), SESSION_NOT_FOUND);
        harness.close().await;
    }

    #[tokio::test]
    async fn workspace_set_changes_the_root() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        let first = workspace();
        let second = workspace();
        let created = harness
            .call("session.create", json!({"workspace": first.path()}))
            .await;
        let id = created["result"]["session"]
            .as_str()
            .expect("id")
            .to_owned();

        let response = harness
            .call(
                "workspace.set",
                json!({"session": id, "workspace": second.path()}),
            )
            .await;
        assert_eq!(
            response["result"]["workspace"],
            second.path().canonicalize().unwrap().display().to_string()
        );

        std::fs::write(second.path().join("marker.txt"), b"second").expect("marker");
        let read = harness
            .call("fs.read", json!({"session": id, "path": "marker.txt"}))
            .await;
        assert_eq!(read["result"]["content"], "second");

        let root = harness
            .call("workspace.set", json!({"session": id, "workspace": "/"}))
            .await;
        assert_eq!(code(&root), WORKSPACE_REFUSED, "{root}");
        let unchanged = harness
            .call("fs.read", json!({"session": id, "path": "marker.txt"}))
            .await;
        assert_eq!(unchanged["result"]["content"], "second");
        harness.close().await;
    }

    /// Creates a session and returns the harness with its id.
    async fn session_with(harness: &mut Harness, root: &tempfile::TempDir) -> String {
        let created = harness
            .call("session.create", json!({"workspace": root.path()}))
            .await;
        created["result"]["session"]
            .as_str()
            .expect("session id")
            .to_owned()
    }

    #[tokio::test]
    async fn fs_list_reports_file_dir_symlink_and_other() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        let root = workspace();
        let id = session_with(&mut harness, &root).await;
        std::fs::write(root.path().join("file.txt"), b"hello").expect("file");
        std::fs::create_dir(root.path().join("dir")).expect("dir");
        std::os::unix::fs::symlink("/etc/passwd", root.path().join("link")).expect("symlink");
        let fifo = root.path().join("pipe");
        let name = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).expect("cstr");
        // SAFETY: `name` is a NUL-terminated path inside the temporary root.
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);

        let response = harness
            .call("fs.list", json!({"session": id, "path": "."}))
            .await;
        let entries = response["result"]["entries"].as_array().expect("entries");
        let mut kinds = std::collections::HashMap::new();
        for entry in entries {
            kinds.insert(
                entry["name"].as_str().expect("name").to_owned(),
                entry["kind"].as_str().expect("kind").to_owned(),
            );
        }
        assert_eq!(kinds["file.txt"], "file");
        assert_eq!(kinds["dir"], "dir");
        assert_eq!(kinds["link"], "symlink");
        assert_eq!(kinds["pipe"], "other");
        harness.close().await;
    }

    #[tokio::test]
    async fn fs_browse_lists_only_folders_in_name_order() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        let root = workspace();
        std::fs::create_dir(root.path().join("zeta")).expect("dir");
        std::fs::create_dir(root.path().join("Alpha")).expect("dir");
        std::fs::write(root.path().join("file.txt"), b"hello").expect("file");
        std::os::unix::fs::symlink(root.path().join("zeta"), root.path().join("link"))
            .expect("symlink");
        let canonical = std::fs::canonicalize(root.path()).expect("canonical");

        let response = harness.call("fs.browse", json!({"path": canonical})).await;
        assert_eq!(
            response["result"]["path"].as_str(),
            canonical.to_str(),
            "{response}"
        );
        assert_eq!(response["result"]["truncated"], false);
        assert_eq!(response["result"]["selectable"], true, "{response}");
        assert!(response["result"]["reason"].is_null(), "{response}");
        let entries = response["result"]["entries"].as_array().expect("entries");
        let names: Vec<&str> = entries
            .iter()
            .map(|entry| entry["name"].as_str().expect("name"))
            .collect();
        assert_eq!(names, vec!["Alpha", "zeta"], "files and links are omitted");
        assert_eq!(
            entries[0]["path"].as_str(),
            canonical.join("Alpha").to_str()
        );
        assert_eq!(
            response["result"]["parent"].as_str(),
            canonical.parent().and_then(|path| path.to_str())
        );
        harness.close().await;
    }

    #[tokio::test]
    async fn fs_browse_rejects_home_and_root_workspaces() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;

        let root = harness.call("fs.browse", json!({"path": "/"})).await;
        assert_eq!(root["result"]["path"], "/", "{root}");
        assert_eq!(root["result"]["selectable"], false, "{root}");
        assert_eq!(root["result"]["reason"], "filesystem_root", "{root}");

        let home = cottage_security::account_home().expect("account home");
        let home = std::fs::canonicalize(home).expect("canonical home");
        let home = home.to_str().expect("utf-8 home");
        let response = harness.call("fs.browse", json!({"path": home})).await;
        assert_eq!(response["result"]["path"], home, "{response}");
        assert_eq!(response["result"]["selectable"], false, "{response}");
        assert_eq!(response["result"]["reason"], "home_directory", "{response}");
        harness.close().await;
    }

    #[tokio::test]
    async fn fs_browse_refuses_relative_missing_and_file_paths() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        let root = workspace();
        let canonical = std::fs::canonicalize(root.path()).expect("canonical");
        let file = canonical.join("file.txt");
        std::fs::write(&file, b"hello").expect("file");

        let relative = harness.call("fs.browse", json!({"path": "home"})).await;
        assert_eq!(code(&relative), protocol::FS_DENIED);
        assert_eq!(relative["error"]["data"]["reason"], "invalid_path");

        let missing = harness
            .call("fs.browse", json!({"path": canonical.join("missing")}))
            .await;
        assert_eq!(code(&missing), protocol::FS_DENIED);
        assert_eq!(missing["error"]["data"]["reason"], "not_found");

        let not_dir = harness.call("fs.browse", json!({"path": file})).await;
        assert_eq!(code(&not_dir), protocol::FS_DENIED);
        assert_eq!(not_dir["error"]["data"]["reason"], "not_a_directory");
        harness.close().await;
    }

    #[tokio::test]
    async fn fs_list_refuses_absolute_parent_and_symlink_escapes() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        let root = workspace();
        let id = session_with(&mut harness, &root).await;
        let outside = workspace();
        std::os::unix::fs::symlink(outside.path(), root.path().join("escape")).expect("symlink");

        for path in ["/etc", "../", "../etc", "a/../../b", "", "escape/sub"] {
            let response = harness
                .call("fs.list", json!({"session": id, "path": path}))
                .await;
            assert_eq!(code(&response), protocol::FS_DENIED, "{path:?}");
        }
        let escaped = harness
            .call("fs.list", json!({"session": id, "path": "escape"}))
            .await;
        assert_eq!(code(&escaped), protocol::FS_DENIED);
        assert_eq!(escaped["error"]["data"]["reason"], "symlink_refused");
        harness.close().await;
    }

    #[tokio::test]
    async fn fs_mkdir_creates_nested_directories_inside_the_root() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        let root = workspace();
        let id = session_with(&mut harness, &root).await;

        let created = harness
            .call("fs.mkdir", json!({"session": id, "path": "a/b/c"}))
            .await;
        assert_eq!(created["result"]["ok"], true);
        assert!(root.path().join("a/b/c").is_dir());

        for path in ["/tmp/outside", "../outside", "a/../../outside"] {
            let refused = harness
                .call("fs.mkdir", json!({"session": id, "path": path}))
                .await;
            assert_eq!(code(&refused), protocol::FS_DENIED, "{path}");
        }
        harness.close().await;
    }

    #[tokio::test]
    async fn fs_read_returns_content_and_marks_truncation() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        let root = workspace();
        let id = session_with(&mut harness, &root).await;
        std::fs::write(root.path().join("small.txt"), b"hello").expect("small");

        let small = harness
            .call("fs.read", json!({"session": id, "path": "small.txt"}))
            .await;
        assert_eq!(small["result"]["content"], "hello");
        assert_eq!(small["result"]["truncated"], false);

        let big = vec![b'a'; protocol::MAX_READ_BYTES + 10];
        std::fs::write(root.path().join("big.txt"), &big).expect("big");
        let read = harness
            .call("fs.read", json!({"session": id, "path": "big.txt"}))
            .await;
        assert_eq!(read["result"]["truncated"], true);
        assert_eq!(
            read["result"]["content"].as_str().expect("content").len(),
            protocol::MAX_READ_BYTES
        );

        std::fs::write(root.path().join("binary.bin"), [0xffu8, 0xfe, 0x00]).expect("binary");
        let invalid = harness
            .call("fs.read", json!({"session": id, "path": "binary.bin"}))
            .await;
        assert_eq!(code(&invalid), protocol::INVALID_CONTENT);
        harness.close().await;
    }

    #[tokio::test]
    async fn fs_read_refuses_a_symlink() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        let root = workspace();
        let id = session_with(&mut harness, &root).await;
        std::os::unix::fs::symlink("/etc/passwd", root.path().join("leak")).expect("symlink");
        let response = harness
            .call("fs.read", json!({"session": id, "path": "leak"}))
            .await;
        assert_eq!(code(&response), protocol::FS_DENIED);
        harness.close().await;
    }

    #[tokio::test]
    async fn fs_read_refuses_a_fifo_without_blocking() {
        let root = workspace();
        let fifo = root.path().join("pipe");
        let name = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).expect("path");
        // SAFETY: `name` is a NUL-terminated path in a live temporary directory.
        let made = unsafe { libc::mkfifo(name.as_ptr(), 0o600) };
        assert_eq!(made, 0, "mkfifo: {}", std::io::Error::last_os_error());

        let mut harness = Harness::start(registry());
        harness.initialize().await;
        let id = session_with(&mut harness, &root).await;

        let started = std::time::Instant::now();
        let response = harness
            .call("fs.read", json!({"session": id, "path": "pipe"}))
            .await;
        assert_eq!(code(&response), protocol::FS_DENIED);
        assert_eq!(response["error"]["data"]["reason"], "not_a_regular_file");
        assert!(started.elapsed() < Duration::from_secs(2));
        harness.close().await;
    }

    #[tokio::test]
    async fn fs_methods_report_an_unknown_session() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        for (method, params) in [
            ("fs.list", json!({"session": "missing", "path": "."})),
            ("fs.mkdir", json!({"session": "missing", "path": "a"})),
            ("fs.read", json!({"session": "missing", "path": "a"})),
            (
                "workspace.set",
                json!({"session": "missing", "workspace": "/tmp"}),
            ),
        ] {
            let response = harness.call(method, params).await;
            assert_eq!(code(&response), SESSION_NOT_FOUND, "{method}");
        }
        harness.close().await;
    }

    #[tokio::test]
    async fn ping_reports_an_rfc3339_time() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;
        let response = harness.call("ping", json!({})).await;
        assert_eq!(response["result"]["ok"], true);
        let now = response["result"]["now"].as_str().expect("now");
        assert_eq!(now.len(), 20);
        assert!(now.ends_with('Z'));
        harness.close().await;
    }

    #[tokio::test]
    async fn a_request_above_the_in_flight_cap_is_answered_at_once() {
        let mut state = State::new(registry());
        state.limits.max_in_flight = 2;
        state.limits.request_timeout = Duration::from_secs(5);
        let mut harness = Harness::start_with(state);
        harness.initialize().await;

        for id in 2..=4 {
            harness
                .write(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": "test.sleep",
                    "params": { "millis": 300 },
                }))
                .await;
        }
        let mut responses = Vec::new();
        for _ in 2..=4 {
            responses.push(harness.read().await);
        }
        assert_eq!(responses[0]["result"]["ok"], true, "{}", responses[0]);
        assert_eq!(responses[1]["result"]["ok"], true, "{}", responses[1]);
        assert_eq!(code(&responses[2]), TOO_MANY_IN_FLIGHT);
        assert_eq!(responses[2]["id"], 4);
        harness.close().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sixty_five_concurrent_requests_are_capped_at_sixty_four() {
        let mut harness = Harness::start(registry());
        harness.initialize().await;

        // One notification is ignored; the rest are slow requests, so all 64
        // permits are held while the reader reaches the 65th.
        harness
            .write(&json!({"jsonrpc": "2.0", "method": "ping"}))
            .await;
        for id in 2..=66 {
            harness
                .write(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": "test.sleep",
                    "params": { "millis": 20 },
                }))
                .await;
        }

        let mut responses = Vec::new();
        for _ in 2..=66 {
            responses.push(harness.read().await);
        }

        // Responses keep request order, and exactly the last one is over the cap.
        for (index, response) in responses.iter().enumerate() {
            assert_eq!(response["id"], (index as i64) + 2, "{response}");
        }
        let refused: Vec<_> = responses
            .iter()
            .filter(|response| response.get("error").is_some())
            .collect();
        assert_eq!(refused.len(), 1, "{responses:?}");
        assert_eq!(code(refused[0]), TOO_MANY_IN_FLIGHT);
        assert_eq!(refused[0]["id"], 66);
        assert_eq!(
            responses
                .iter()
                .filter(|response| response["result"]["ok"] == true)
                .count(),
            protocol::MAX_IN_FLIGHT
        );
        harness.close().await;
    }

    #[tokio::test]
    async fn queued_request_bytes_are_capped() {
        // Three identical slow requests; the budget holds exactly two frames.
        let requests: Vec<Value> = (2..=4)
            .map(|id| {
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": "test.sleep",
                    "params": { "millis": 300 },
                })
            })
            .collect();
        let frame_bytes: Vec<usize> = requests
            .iter()
            .map(|value| serde_json::to_vec(value).expect("frame").len())
            .collect();
        let cap = frame_bytes[0] + frame_bytes[1];

        let mut state = State::new(registry());
        state.limits.request_timeout = Duration::from_secs(5);
        state.limits.max_queued_bytes = cap;
        let mut harness = Harness::start_with(state);
        harness.initialize().await;

        for request in &requests {
            harness.write(request).await;
        }
        let responses: Vec<Value> = vec![
            harness.read().await,
            harness.read().await,
            harness.read().await,
        ];

        assert_eq!(responses[0]["result"]["ok"], true, "{}", responses[0]);
        assert_eq!(responses[1]["result"]["ok"], true, "{}", responses[1]);
        assert_eq!(code(&responses[2]), TOO_MANY_IN_FLIGHT);
        assert_eq!(responses[2]["id"], 4);
        assert!(
            responses[2]["error"]["message"]
                .as_str()
                .expect("message")
                .contains("queued request bytes"),
            "{}",
            responses[2]
        );
        harness.close().await;
    }

    #[tokio::test]
    async fn the_timeout_budget_includes_queue_wait() {
        let mut state = State::new(registry());
        state.limits.request_timeout = Duration::from_millis(300);
        let mut harness = Harness::start_with(state);
        harness.initialize().await;

        let started = Instant::now();
        harness
            .write(&json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "test.sleep",
                "params": { "millis": 500 },
            }))
            .await;
        harness
            .write(&json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "test.sleep",
                "params": { "millis": 5000 },
            }))
            .await;

        let first = harness.read().await;
        let second = harness.read().await;
        assert_eq!(code(&first), AGENT_ERROR);
        assert_eq!(code(&second), AGENT_ERROR);
        assert!(
            second["error"]["message"]
                .as_str()
                .expect("message")
                .contains("in the queue"),
            "{second}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "a queued request must not run its full sleep after the budget"
        );
        harness.close().await;
    }

    #[tokio::test]
    async fn the_default_in_flight_cap_is_64() {
        assert_eq!(Limits::default().max_in_flight, protocol::MAX_IN_FLIGHT);
        assert_eq!(protocol::MAX_IN_FLIGHT, 64);
    }

    #[tokio::test]
    async fn a_timed_out_request_is_answered_with_agent_error() {
        // A test-only method holds the request open, so the budget expires
        // while the dispatch future is still pending.
        let mut state = State::new(registry());
        state.limits.request_timeout = Duration::from_millis(50);
        let mut harness = Harness::start_with(state);
        harness.initialize().await;

        let started = std::time::Instant::now();
        let response = harness.call("test.sleep", json!({"millis": 5000})).await;
        assert_eq!(code(&response), AGENT_ERROR);
        assert!(started.elapsed() >= Duration::from_millis(40));
        assert!(started.elapsed() < Duration::from_secs(2));
        harness.close().await;
    }

    #[tokio::test]
    async fn a_frame_over_the_cap_ends_the_connection_with_an_error() {
        // The transport-level cap is covered in `protocol`; this test drives
        // the connection branch by shrinking the connection to a reader that
        // never sends a newline.
        struct Endless;
        impl AsyncRead for Endless {
            fn poll_read(
                self: std::pin::Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
                buf: &mut tokio::io::ReadBuf<'_>,
            ) -> std::task::Poll<io::Result<()>> {
                let take = buf.remaining().min(64 * 1024);
                buf.put_slice(&vec![b'x'; take]);
                std::task::Poll::Ready(Ok(()))
            }
        }
        impl AsyncWrite for Endless {
            fn poll_write(
                self: std::pin::Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
                buf: &[u8],
            ) -> std::task::Poll<io::Result<usize>> {
                std::task::Poll::Ready(Ok(buf.len()))
            }
            fn poll_flush(
                self: std::pin::Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
            ) -> std::task::Poll<io::Result<()>> {
                std::task::Poll::Ready(Ok(()))
            }
            fn poll_shutdown(
                self: std::pin::Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
            ) -> std::task::Poll<io::Result<()>> {
                std::task::Poll::Ready(Ok(()))
            }
        }

        // The fake stream discards the error response, so the assertion is
        // that the connection returns instead of hanging or growing forever.
        let state = Arc::new(State::new(registry()));
        tokio::time::timeout(Duration::from_secs(30), serve_connection(Endless, state))
            .await
            .expect("the connection finishes")
            .expect("no I/O failure");
    }

    /// A connection with the model bridge in the test's hand.
    struct ModelHarness {
        client: BufReader<tokio::io::DuplexStream>,
        bridge: ModelBridge,
        server: tokio::task::JoinHandle<io::Result<()>>,
    }

    impl ModelHarness {
        /// Starts one connection and keeps the bridge the daemon would hand a
        /// remote loop.
        async fn start(idle_timeout: Duration) -> Self {
            let mut state = State::new(registry());
            state.limits.model_idle_timeout = idle_timeout;
            Self::start_with(state).await
        }

        /// Same, with limits the caller chose (queue sizes, for instance).
        async fn start_with(state: State) -> Self {
            let (client, server_side) = tokio::io::duplex(4 * 1024 * 1024);
            let (sender, receiver) = tokio::sync::oneshot::channel();
            let server = tokio::spawn(serve_connection_observed(
                server_side,
                Arc::new(state),
                move |bridge| {
                    let _ = sender.send(bridge);
                },
            ));
            let bridge = receiver.await.expect("bridge handle");
            Self {
                client: BufReader::new(client),
                bridge,
                server,
            }
        }

        async fn write(&mut self, value: &Value) {
            let mut line = serde_json::to_vec(value).expect("json");
            line.push(b'\n');
            self.client.get_mut().write_all(&line).await.expect("write");
        }

        async fn read(&mut self) -> Value {
            let mut line = String::new();
            self.client.read_line(&mut line).await.expect("read");
            assert!(!line.is_empty(), "the connection closed");
            serde_json::from_str(&line).expect("json")
        }

        /// Sends one notification, which is never answered.
        async fn notify(&mut self, value: Value) {
            self.write(&value).await;
        }

        /// Sends one request and returns its response.
        async fn call(&mut self, id: i64, method: &str, params: Value) -> Value {
            self.write(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params,
            }))
            .await;
            self.read().await
        }

        async fn close(self) {
            self.server.abort();
        }
    }

    fn idle() -> Duration {
        Duration::from_secs(60)
    }

    fn open(bridge: &ModelBridge) -> crate::model::ModelStream {
        bridge
            .open("s1", json!({ "id": "local" }), json!({}), json!({}))
            .expect("open")
    }

    #[tokio::test]
    async fn a_model_request_precedes_any_response() {
        let mut harness = ModelHarness::start(idle()).await;
        let stream = open(&harness.bridge);
        let request = harness.read().await;
        assert_eq!(request["jsonrpc"], "2.0");
        assert_eq!(request["method"], "model.request");
        assert!(
            request.get("id").is_none(),
            "a notification carries no request id: {request}"
        );
        assert_eq!(request["params"]["streamId"], stream.id());
        assert_eq!(request["params"]["session"], "s1");
        assert_eq!(request["params"]["model"]["id"], "local");
        assert!(stream.id().starts_with("m-"), "{}", stream.id());
        harness.close().await;
    }

    #[tokio::test]
    async fn events_are_yielded_in_order_until_done() {
        let mut harness = ModelHarness::start(idle()).await;
        let mut stream = open(&harness.bridge);
        let id = stream.id().to_owned();
        let _ = harness.read().await;

        let sent = [
            json!({ "type": "text_start", "index": 0 }),
            json!({ "type": "text_delta", "index": 0, "delta": "hi" }),
            json!({ "type": "done", "message": { "role": "assistant" } }),
        ];
        for event in &sent {
            harness
                .notify(protocol::model_event(&id, event.clone()))
                .await;
        }

        for expected in &sent {
            assert_eq!(stream.next().await.expect("event"), *expected);
        }
        assert!(stream.next().await.is_none(), "the stream is closed");
        assert_eq!(harness.bridge.active(), 0, "the slot was released");
        harness.close().await;
    }

    #[tokio::test]
    async fn an_error_event_closes_the_stream() {
        let mut harness = ModelHarness::start(idle()).await;
        let mut stream = open(&harness.bridge);
        let id = stream.id().to_owned();
        let _ = harness.read().await;

        let error = json!({ "type": "error", "message": "upstream failed" });
        harness
            .notify(protocol::model_event(&id, error.clone()))
            .await;
        assert_eq!(stream.next().await.expect("error event"), error);
        assert!(stream.next().await.is_none());
        harness.close().await;
    }

    #[tokio::test]
    async fn dropping_a_stream_cancels_it_on_the_wire() {
        let mut harness = ModelHarness::start(idle()).await;
        let stream = open(&harness.bridge);
        let id = stream.id().to_owned();
        let _ = harness.read().await;
        drop(stream);

        let cancel = harness.read().await;
        assert_eq!(cancel["method"], "model.cancel");
        assert_eq!(cancel["params"]["streamId"], id);
        assert_eq!(harness.bridge.active(), 0);
        harness.close().await;
    }

    #[tokio::test]
    async fn the_fifth_stream_is_refused_and_the_first_four_survive() {
        let mut harness = ModelHarness::start(idle()).await;
        let mut streams: Vec<_> = (0..4).map(|_| open(&harness.bridge)).collect();
        for stream in &streams {
            let request = harness.read().await;
            assert_eq!(request["params"]["streamId"], stream.id());
        }
        assert_eq!(harness.bridge.active(), 4);

        let mut fifth = open(&harness.bridge);
        assert!(fifth.id().starts_with("m-"));
        let refusal = fifth.next().await.expect("terminal error");
        assert_eq!(refusal["type"], "error");
        assert!(fifth.next().await.is_none());
        assert_eq!(harness.bridge.active(), 4, "the first four stay open");

        // Nothing was written for the refusal, and the four still work.
        let id = streams[0].id().to_owned();
        let event = json!({ "type": "text_delta", "index": 0, "delta": "x" });
        harness
            .notify(protocol::model_event(&id, event.clone()))
            .await;
        assert_eq!(streams[0].next().await.expect("event"), event);
        assert_eq!(harness.bridge.active(), 4);
        let ping = harness
            .call(1, "initialize", json!({"protocol": PROTOCOL_VERSION}))
            .await;
        assert!(ping.get("result").is_some(), "{ping}");
        harness.close().await;
    }

    #[tokio::test]
    async fn an_event_after_the_terminal_one_is_ignored() {
        let mut harness = ModelHarness::start(idle()).await;
        let mut stream = open(&harness.bridge);
        let id = stream.id().to_owned();
        let _ = harness.read().await;

        let done = json!({ "type": "done", "message": {} });
        harness
            .notify(protocol::model_event(&id, done.clone()))
            .await;
        harness
            .notify(protocol::model_event(
                &id,
                json!({ "type": "text_delta", "index": 0, "delta": "late" }),
            ))
            .await;

        assert_eq!(stream.next().await.expect("done"), done);
        assert!(stream.next().await.is_none(), "the late event is dropped");
        harness.close().await;
    }

    #[tokio::test]
    async fn an_unknown_cancel_is_ignored_and_the_connection_stays_usable() {
        let mut harness = ModelHarness::start(idle()).await;
        harness.notify(protocol::model_cancel("m-999")).await;
        let initialized = harness
            .call(1, "initialize", json!({"protocol": PROTOCOL_VERSION}))
            .await;
        assert!(initialized.get("result").is_some(), "{initialized}");
        let ping = harness.call(2, "ping", json!({})).await;
        assert_eq!(ping["result"]["ok"], true);
        harness.close().await;
    }

    #[tokio::test]
    async fn an_idle_stream_is_cancelled_and_failed() {
        let mut harness = ModelHarness::start(Duration::from_millis(50)).await;
        let mut stream = open(&harness.bridge);
        let _ = harness.read().await;

        let cancel = harness.read().await;
        assert_eq!(cancel["method"], "model.cancel");
        assert_eq!(cancel["params"]["streamId"], stream.id());

        let failure = stream.next().await.expect("terminal error");
        assert_eq!(failure["type"], "error");
        assert!(
            failure["message"]
                .as_str()
                .expect("message")
                .contains("idle"),
            "{failure}"
        );
        assert!(stream.next().await.is_none());
        assert_eq!(harness.bridge.active(), 0);
        harness.close().await;
    }

    /// A writer that collects every byte for the test to inspect.
    #[derive(Clone, Default)]
    struct Buffer(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

    impl AsyncWrite for Buffer {
        fn poll_write(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
            buf: &[u8],
        ) -> std::task::Poll<io::Result<usize>> {
            self.0.lock().expect("buffer").extend_from_slice(buf);
            std::task::Poll::Ready(Ok(buf.len()))
        }

        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<io::Result<()>> {
            std::task::Poll::Ready(Ok(()))
        }

        fn poll_shutdown(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<io::Result<()>> {
            std::task::Poll::Ready(Ok(()))
        }
    }

    /// Waits until `buffer` holds `count` complete lines and parses them.
    async fn collected(buffer: &Buffer, count: usize) -> Vec<Value> {
        for _ in 0..1000 {
            {
                let bytes = buffer.0.lock().expect("buffer");
                let text = String::from_utf8(bytes.clone()).expect("utf8");
                let lines: Vec<&str> = text.lines().collect();
                if lines.len() >= count && text.ends_with('\n') {
                    return lines
                        .into_iter()
                        .map(|line| serde_json::from_str(line).expect("every line parses"))
                        .collect();
                }
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("the writer produced fewer than {count} lines");
    }

    #[tokio::test]
    async fn response_order_holds_while_notifications_interleave() {
        let (responses, receiver) = mpsc::channel::<Ordered>(8);
        let (notifications, notification_receiver) = mpsc::channel::<Value>(8);
        let buffer = Buffer::default();

        let writer = tokio::spawn(write_responses(
            buffer.clone(),
            receiver,
            notification_receiver,
        ));

        // The second response is ready first. Nothing may be written for it
        // before the first, which has not arrived yet.
        responses
            .send((
                1,
                json!({ "jsonrpc": "2.0", "id": 2, "result": { "n": 2 } }),
            ))
            .await
            .expect("response");
        for event in [json!({ "type": "text_delta" }), json!({ "type": "done" })] {
            notifications
                .send(json!({
                    "jsonrpc": "2.0",
                    "method": protocol::MODEL_EVENT,
                    "params": { "streamId": "m-1", "event": event },
                }))
                .await
                .expect("notification");
        }
        // Let the writer drain what it has before the first response arrives, so
        // the notifications really do land between the two responses.
        let interleaved = collected(&buffer, 2).await;
        assert!(
            interleaved.iter().all(|line| line.get("method").is_some()),
            "{interleaved:?}"
        );

        responses
            .send((
                0,
                json!({ "jsonrpc": "2.0", "id": 1, "result": { "n": 1 } }),
            ))
            .await
            .expect("response");
        let lines = collected(&buffer, 4).await;

        let ids: Vec<Value> = lines
            .iter()
            .filter_map(|line| line.get("id"))
            .cloned()
            .collect();
        assert_eq!(
            ids,
            vec![Value::from(1), Value::from(2)],
            "responses keep their request order: {lines:?}"
        );
        let methods: Vec<Value> = lines
            .iter()
            .filter_map(|line| line.get("method"))
            .cloned()
            .collect();
        assert_eq!(
            methods,
            vec![
                Value::from(protocol::MODEL_EVENT),
                Value::from(protocol::MODEL_EVENT)
            ]
        );
        writer.abort();
        let _ = writer.await;
    }

    #[tokio::test]
    async fn a_stream_that_is_not_read_ends_with_one_terminal_error() {
        let mut state = State::new(registry());
        state.limits.max_queued_stream_events = 2;
        let mut harness = ModelHarness::start_with(state).await;

        let mut stream = open(&harness.bridge);
        let id = stream.id().to_owned();
        let _ = harness.read().await;

        // Six events and no consumer: the third overflows the two-slot queue, so
        // the buffer cannot grow past it and the stream must end.
        for index in 0..6 {
            harness
                .notify(protocol::model_event(
                    &id,
                    json!({ "type": "text_delta", "index": index }),
                ))
                .await;
        }

        let mut seen = Vec::new();
        tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(event) = stream.next().await {
                seen.push(event);
            }
        })
        .await
        .expect("the stream ends instead of buffering forever");

        assert_eq!(
            seen.len(),
            3,
            "two buffered events, then one terminal: {seen:?}"
        );
        assert_eq!(seen[0]["index"], 0);
        assert_eq!(seen[1]["index"], 1);
        assert_eq!(seen[2]["type"], "error");
        assert!(
            seen[2]["message"]
                .as_str()
                .expect("message")
                .contains("not being read"),
            "{}",
            seen[2]
        );
        assert_eq!(harness.bridge.active(), 0, "the slot was released");

        // Ending the stream locally is not enough: the app must be told, or its
        // provider keeps running and burning the local credential for output
        // nobody reads.
        let cancel = tokio::time::timeout(Duration::from_secs(10), harness.read())
            .await
            .expect("the app is told to cancel");
        assert_eq!(cancel["method"], protocol::MODEL_CANCEL, "{cancel}");
        assert_eq!(cancel["params"]["streamId"], id);
        harness.close().await;
    }

    #[tokio::test]
    async fn a_connection_that_cannot_drain_refuses_new_streams() {
        // A writer queue nobody drains: the first request fills it, so the next
        // stream is refused instead of queued behind it.
        let (notifications, _pending) = mpsc::channel::<Value>(1);
        let bridge = ModelBridge::new(notifications, BridgeLimits::default());
        let first = open(&bridge);
        let mut second = open(&bridge);

        assert_eq!(bridge.active(), 1, "the refused stream never took a slot");
        let refusal = second.next().await.expect("terminal error");
        assert_eq!(refusal["type"], "error");
        assert!(
            refusal["message"]
                .as_str()
                .expect("message")
                .contains("not reading"),
            "{refusal}"
        );
        assert!(second.next().await.is_none());
        assert!(first.id().starts_with("m-"));
    }

    #[tokio::test]
    async fn two_connections_have_independent_streams() {
        let mut first = ModelHarness::start(idle()).await;
        let mut second = ModelHarness::start(idle()).await;

        let mut left: Vec<_> = (0..4).map(|_| open(&first.bridge)).collect();
        for stream in &left {
            assert_eq!(first.read().await["params"]["streamId"], stream.id());
        }
        let mut right: Vec<_> = (0..4).map(|_| open(&second.bridge)).collect();
        for stream in &right {
            assert_eq!(second.read().await["params"]["streamId"], stream.id());
        }
        assert_eq!(first.bridge.active(), 4);
        assert_eq!(second.bridge.active(), 4);
        // Each connection counts its own streams, so both start at `m-1`.
        assert_eq!(left[0].id(), right[0].id());
        assert_eq!(left[3].id(), right[3].id());

        // The fifth is refused on the first connection only.
        let mut fifth = open(&first.bridge);
        let refusal = fifth.next().await.expect("terminal error");
        assert_eq!(refusal["type"], "error");
        assert_eq!(first.bridge.active(), 4);
        assert_eq!(second.bridge.active(), 4);

        // An event addressed to one connection never reaches the other.
        let event = json!({ "type": "text_delta", "index": 0, "delta": "left" });
        first
            .notify(protocol::model_event(left[0].id(), event.clone()))
            .await;
        assert_eq!(left[0].next().await.expect("event"), event);
        assert!(
            tokio::time::timeout(Duration::from_millis(100), right[0].next())
                .await
                .is_err(),
            "the other connection saw the event"
        );

        first.close().await;
        second.close().await;
    }

    #[tokio::test]
    async fn rules_add_list_and_revoke_cross_the_wire_in_camel_case() {
        let registry = registry();
        let root = workspace();
        let session = registry.create(root.path(), Vec::new()).expect("session");
        let id = session.id().to_owned();
        let mut harness = Harness::start(registry);
        harness.initialize().await;

        let added = harness
            .call(
                "rules.add",
                json!({ "session": id, "command": "git status && echo done" }),
            )
            .await;
        let rules = added["result"]["rules"]
            .as_array()
            .unwrap_or_else(|| panic!("rules: {added}"));
        assert_eq!(rules.len(), 2, "{added}");
        assert_eq!(rules[0]["pattern"], "git status");
        assert_eq!(rules[0]["effect"], "allow");
        assert!(rules[0]["createdAt"].is_string(), "{added}");
        assert!(rules[0].get("scope").is_none(), "{added}");
        let first = rules[0]["id"].as_str().expect("an id").to_owned();
        assert!(first.starts_with("user-shell-"), "{first}");

        let listed = harness.call("rules.list", json!({ "session": id })).await;
        assert_eq!(listed["result"]["rules"], added["result"]["rules"]);

        let revoked = harness
            .call("rules.revoke", json!({ "session": id, "id": first }))
            .await;
        assert_eq!(revoked["result"]["removed"], true, "{revoked}");
        assert_eq!(revoked["result"]["rules"].as_array().map(Vec::len), Some(1));

        let builtin = harness
            .call(
                "rules.revoke",
                json!({ "session": id, "id": "builtin-deny-sudo" }),
            )
            .await;
        assert_eq!(builtin["result"]["removed"], false, "{builtin}");
        assert_eq!(builtin["result"]["rules"].as_array().map(Vec::len), Some(1));
        harness.close().await;
    }

    #[tokio::test]
    async fn a_dynamic_or_unknown_effect_add_is_refused_without_a_rule() {
        let registry = registry();
        let root = workspace();
        let session = registry.create(root.path(), Vec::new()).expect("session");
        let id = session.id().to_owned();
        let mut harness = Harness::start(registry);
        harness.initialize().await;

        let dynamic = harness
            .call(
                "rules.add",
                json!({ "session": id, "command": "echo $HOME" }),
            )
            .await;
        assert_eq!(code(&dynamic), INVALID_PARAMS, "{dynamic}");

        let effect = harness
            .call(
                "rules.add",
                json!({ "session": id, "command": "echo hi", "effect": "sometimes" }),
            )
            .await;
        assert_eq!(code(&effect), INVALID_PARAMS, "{effect}");

        let listed = harness.call("rules.list", json!({ "session": id })).await;
        assert_eq!(
            listed["result"]["rules"].as_array().map(Vec::len),
            Some(0),
            "{listed}"
        );
        harness.close().await;
    }

    #[tokio::test]
    async fn remembering_an_approval_stores_the_pending_exact_rules() {
        let registry = registry();
        let root = workspace();
        let session = registry.create(root.path(), Vec::new()).expect("session");
        let id = session.id().to_owned();
        let pending = cottage_security::rules_for_command(
            "echo hi",
            cottage_security::Effect::Allow,
            "test",
            "2026-12-12T10:00:00Z",
        )
        .expect("the command parses");
        let (request_id, _receiver) = session.begin_approval_with(pending);
        let admin = Arc::new(RuleAdmin::in_memory());
        let mut harness = Harness::start_with(State::with_rules(registry, Arc::clone(&admin)));
        harness.initialize().await;

        let reply = harness
            .call(
                "session.approval_reply",
                json!({
                    "session": id,
                    "requestId": request_id,
                    "approved": true,
                    "remember": true,
                }),
            )
            .await;
        assert_eq!(reply["result"]["resolved"], true, "{reply}");
        assert_eq!(reply["result"]["remembered"], true, "{reply}");
        assert!(reply["result"]["rules"].is_null(), "{reply}");

        let listed = harness.call("rules.list", json!({ "session": id })).await;
        let rules = listed["result"]["rules"].as_array().expect("rules");
        assert_eq!(rules.len(), 1, "{listed}");
        assert_eq!(rules[0]["pattern"], "echo hi");
        harness.close().await;
    }

    #[tokio::test]
    async fn a_denied_or_cancelled_approval_stores_no_rule() {
        let registry = registry();
        let root = workspace();
        let session = registry.create(root.path(), Vec::new()).expect("session");
        let id = session.id().to_owned();
        let pending = cottage_security::rules_for_command(
            "echo hi",
            cottage_security::Effect::Allow,
            "test",
            "2026-12-12T10:00:00Z",
        )
        .expect("the command parses");
        let (denied_id, _receiver) = session.begin_approval_with(pending.clone());
        let admin = Arc::new(RuleAdmin::in_memory());
        let mut harness = Harness::start_with(State::with_rules(registry, Arc::clone(&admin)));
        harness.initialize().await;

        let denied = harness
            .call(
                "session.approval_reply",
                json!({
                    "session": id,
                    "requestId": denied_id,
                    "approved": false,
                    "remember": true,
                }),
            )
            .await;
        assert_eq!(denied["result"]["resolved"], true, "{denied}");
        assert_eq!(denied["result"]["remembered"], false, "{denied}");

        // A cancelled request is already gone: the reply resolves nothing and
        // has no rules left to store.
        let (cancelled_id, _receiver) = session.begin_approval_with(pending);
        session.cancel_approvals();
        let cancelled = harness
            .call(
                "session.approval_reply",
                json!({
                    "session": id,
                    "requestId": cancelled_id,
                    "approved": true,
                    "remember": true,
                }),
            )
            .await;
        assert_eq!(cancelled["result"]["resolved"], false, "{cancelled}");
        assert_eq!(cancelled["result"]["remembered"], false, "{cancelled}");

        assert!(admin.user_rules().is_empty());
        harness.close().await;
    }

    #[tokio::test]
    async fn a_failed_rule_write_still_releases_the_command() {
        let dir = tempfile::tempdir().expect("rules dir");
        std::fs::write(dir.path().join("elsewhere.json"), b"{}").expect("target");
        let path = dir.path().join("rules.json");
        std::os::unix::fs::symlink(dir.path().join("elsewhere.json"), &path).expect("symlink");
        let admin = Arc::new(RuleAdmin::load(path));

        let registry = registry();
        let root = workspace();
        let session = registry.create(root.path(), Vec::new()).expect("session");
        let id = session.id().to_owned();
        let pending = cottage_security::rules_for_command(
            "echo hi",
            cottage_security::Effect::Allow,
            "test",
            "2026-12-12T10:00:00Z",
        )
        .expect("the command parses");
        let (request_id, receiver) = session.begin_approval_with(pending);
        let mut harness = Harness::start_with(State::with_rules(registry, Arc::clone(&admin)));
        harness.initialize().await;

        let reply = harness
            .call(
                "session.approval_reply",
                json!({
                    "session": id,
                    "requestId": request_id,
                    "approved": true,
                    "remember": true,
                }),
            )
            .await;
        assert_eq!(reply["result"]["resolved"], true, "{reply}");
        assert_eq!(reply["result"]["remembered"], false, "{reply}");
        assert_eq!(reply["result"]["rules"], RULES_NOT_SAVED, "{reply}");
        assert!(
            receiver.await.expect("the command was released"),
            "the approved command must still run"
        );
        assert!(admin.user_rules().is_empty());
        harness.close().await;
    }

    #[tokio::test]
    async fn the_two_hundred_and_first_rule_is_typed_too_large() {
        let registry = registry();
        let root = workspace();
        let session = registry.create(root.path(), Vec::new()).expect("session");
        let id = session.id().to_owned();
        let admin = Arc::new(RuleAdmin::in_memory());
        let full: Vec<cottage_security::Rule> = (0..cottage_security::MAX_USER_RULES)
            .map(|index| {
                cottage_security::rules_for_command(
                    &format!("echo {index}"),
                    cottage_security::Effect::Allow,
                    &format!("cap-{index}"),
                    "2026-12-12T10:00:00Z",
                )
                .expect("the command parses")
                .remove(0)
            })
            .collect();
        admin.remember(full).expect("the first two hundred fit");

        let mut harness = Harness::start_with(State::with_rules(registry, admin));
        harness.initialize().await;
        let response = harness
            .call(
                "rules.add",
                json!({ "session": id, "command": "echo over" }),
            )
            .await;
        assert_eq!(code(&response), TOO_LARGE, "{response}");
        assert_eq!(response["error"]["data"]["reason"], "rules_full");
        harness.close().await;
    }
}
