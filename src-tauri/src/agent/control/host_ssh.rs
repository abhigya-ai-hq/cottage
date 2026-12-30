//! SSH host adapter for phone remote control.
//!
//! The desktop already owns SSH agent sessions in [`RemoteSessions`]. This
//! adapter exposes those sessions to paired controllers through the inner
//! control protocol: listing SSH hosts and sessions, starting a session with
//! the existing connect flow, relaying prompts, approvals and events, and
//! mapping existing remote error codes to control errors.
//!
//! SSH keys, model credentials and shell access stay on the desktop. The
//! adapter only calls the existing remote session methods; it adds no shell
//! or file bypass.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::sync::{Arc, Mutex as StdMutex, MutexGuard};

use async_trait::async_trait;
use cottage_security::PermissionMode;
use serde_json::{json, Map, Value};
use tokio::sync::mpsc;

use crate::agent::error;
use crate::agent::remote::host::DEFAULT_PORT;
use crate::agent::remote::session::{
    self, AppEnv, RemoteCancelInfo, RemoteEnv, RemoteHostInfo, RemotePromptInfo,
    RemoteSessionObserver, RemoteStartInfo, RemoteStopInfo,
};
use crate::agent::runtime::{valid_conversation_id, AgentState};

use super::protocol::{
    ControlError, HostCapabilities, HostKind, HostSessionSummary, PendingApproval, SessionSnapshot,
    SessionStatus,
};
use super::service::{ControlService, HostAdapter, HostRequestContext};

/// Most recent events kept per conversation for snapshots.
const MAX_RECENT_EVENTS: usize = 200;

/// Approval choices offered to controllers for one shell confirmation.
const APPROVAL_OPTIONS: [&str; 3] = ["once", "deny", "remember"];

/// Install the SSH host adapter on the running desktop app.
pub fn install(app: &tauri::AppHandle) {
    use tauri::Manager;

    let service = app.state::<ControlService>().inner().clone();
    let adapter = SshHostAdapter::new(
        Arc::new(AppSshBackend { app: app.clone() }),
        service.clone(),
    );
    app.state::<AgentState>()
        .remote()
        .set_observer(adapter.observer());
    service.register_host_adapter(Arc::new(adapter));
}

/// One live SSH session as reported by the backend.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ActiveSshSession {
    pub(crate) conversation_id: String,
    pub(crate) alias: String,
}

/// Validated fields for `session.start` on an SSH target.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SshStartRequest {
    pub(crate) conversation_id: String,
    pub(crate) alias: String,
    pub(crate) workspace: Option<String>,
    pub(crate) model: Option<String>,
    pub(crate) reasoning_effort: Option<String>,
    pub(crate) permission_mode: Option<PermissionMode>,
    pub(crate) web_search_enabled: Option<bool>,
}

/// Validated fields for `ssh.add`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SshAddHostInput {
    pub(crate) alias: String,
    pub(crate) hostname: String,
    pub(crate) user: Option<String>,
    pub(crate) port: u16,
}

/// The existing remote-session operations the SSH adapter needs.
#[async_trait]
pub(crate) trait SshHostBackend: Send + Sync {
    fn hosts(&self) -> Result<Vec<RemoteHostInfo>, String>;
    fn add_host(&self, input: SshAddHostInput) -> Result<RemoteHostInfo, String>;
    async fn setup_host(&self, alias: &str) -> Result<(), String>;
    async fn active_sessions(&self) -> Result<Vec<ActiveSshSession>, String>;
    async fn start(&self, request: SshStartRequest) -> Result<RemoteStartInfo, String>;
    async fn configure(
        &self,
        conversation_id: &str,
        permission_mode: Option<PermissionMode>,
        web_search_enabled: Option<bool>,
    ) -> Result<bool, String>;
    async fn prompt(&self, conversation_id: &str, text: &str) -> Result<RemotePromptInfo, String>;
    async fn cancel(&self, conversation_id: &str) -> Result<RemoteCancelInfo, String>;
    async fn stop(&self, conversation_id: &str) -> Result<RemoteStopInfo, String>;
    async fn permission_reply(
        &self,
        conversation_id: &str,
        request_id: &str,
        approved: bool,
        remember: bool,
    ) -> Result<bool, String>;
}

/// Production backend over the app's [`RemoteSessions`] registry.
struct AppSshBackend {
    app: tauri::AppHandle,
}

impl AppSshBackend {
    fn env(&self) -> Result<Arc<dyn RemoteEnv>, String> {
        use tauri::Manager;
        let state = self.app.state::<AgentState>();
        let pins = state.pins()?;
        Ok(Arc::new(AppEnv::new(self.app.clone(), pins)))
    }
}

#[async_trait]
impl SshHostBackend for AppSshBackend {
    fn hosts(&self) -> Result<Vec<RemoteHostInfo>, String> {
        session::hosts()
    }

    fn add_host(&self, input: SshAddHostInput) -> Result<RemoteHostInfo, String> {
        session::add_host(
            &input.alias,
            &input.hostname,
            input.user.as_deref(),
            Some(input.port),
        )
    }

    async fn setup_host(&self, alias: &str) -> Result<(), String> {
        let env = self.env()?;
        session::setup_host(env, alias.to_string()).await
    }

    async fn active_sessions(&self) -> Result<Vec<ActiveSshSession>, String> {
        use tauri::Manager;
        let state = self.app.state::<AgentState>();
        Ok(state
            .remote()
            .active_entries()
            .await
            .into_iter()
            .map(|(conversation_id, alias)| ActiveSshSession {
                conversation_id,
                alias,
            })
            .collect())
    }

    async fn start(&self, request: SshStartRequest) -> Result<RemoteStartInfo, String> {
        use tauri::Manager;
        let state = self.app.state::<AgentState>();
        let env = self.env()?;
        let built = session::start_request_with_controls(
            request.conversation_id,
            request.alias,
            request.workspace,
            None,
            request.model,
            request.reasoning_effort.map(|effort| vec![effort]),
            None,
            None,
            request.permission_mode,
            request.web_search_enabled,
        )?;
        state.remote().connect(built, env).await
    }

    async fn configure(
        &self,
        conversation_id: &str,
        permission_mode: Option<PermissionMode>,
        web_search_enabled: Option<bool>,
    ) -> Result<bool, String> {
        use tauri::Manager;
        let state = self.app.state::<AgentState>();
        state
            .remote()
            .configure(conversation_id, permission_mode, web_search_enabled)
            .await
    }

    async fn prompt(&self, conversation_id: &str, text: &str) -> Result<RemotePromptInfo, String> {
        use tauri::Manager;
        let state = self.app.state::<AgentState>();
        state.remote().prompt(conversation_id, text).await
    }

    async fn cancel(&self, conversation_id: &str) -> Result<RemoteCancelInfo, String> {
        use tauri::Manager;
        let state = self.app.state::<AgentState>();
        state.remote().cancel(conversation_id).await
    }

    async fn stop(&self, conversation_id: &str) -> Result<RemoteStopInfo, String> {
        use tauri::Manager;
        let state = self.app.state::<AgentState>();
        state.remote().stop(conversation_id).await
    }

    async fn permission_reply(
        &self,
        conversation_id: &str,
        request_id: &str,
        approved: bool,
        remember: bool,
    ) -> Result<bool, String> {
        use tauri::Manager;
        let state = self.app.state::<AgentState>();
        state
            .remote()
            .permission_reply(conversation_id, request_id, approved, remember)
            .await
    }
}

/// One queued host-to-controller message.
struct Outbound {
    controller_id: String,
    kind: &'static str,
    payload: Value,
}

#[derive(Clone, Debug)]
struct PendingSshApproval {
    approval_request_id: String,
    tool: String,
    summary: String,
    options: Vec<String>,
}

struct SshSessionRecord {
    alias: String,
    status: SessionStatus,
    events: VecDeque<Value>,
    pending: HashMap<String, PendingSshApproval>,
    seq: u64,
    truncated: bool,
}

impl SshSessionRecord {
    fn new(alias: impl Into<String>) -> Self {
        Self {
            alias: alias.into(),
            status: SessionStatus::Idle,
            events: VecDeque::new(),
            pending: HashMap::new(),
            seq: 0,
            truncated: false,
        }
    }
}

#[derive(Default)]
struct AdapterState {
    sessions: HashMap<String, SshSessionRecord>,
    attached: HashMap<String, BTreeSet<String>>,
}

struct SshAdapterInner {
    state: StdMutex<AdapterState>,
    outbox: mpsc::UnboundedSender<Outbound>,
}

impl SshAdapterInner {
    fn lock(&self) -> MutexGuard<'_, AdapterState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn enqueue(&self, controller_id: &str, kind: &'static str, payload: Value) {
        let _ = self.outbox.send(Outbound {
            controller_id: controller_id.to_string(),
            kind,
            payload,
        });
    }

    fn attach(&self, conversation_id: &str, controller_id: &str) {
        self.lock()
            .attached
            .entry(conversation_id.to_string())
            .or_default()
            .insert(controller_id.to_string());
    }

    fn ensure_record(&self, conversation_id: &str, alias: &str) -> SessionStatus {
        let mut state = self.lock();
        let record = state
            .sessions
            .entry(conversation_id.to_string())
            .or_insert_with(|| SshSessionRecord::new(alias));
        if record.alias != alias {
            record.alias = alias.to_string();
        }
        record.status
    }

    fn mark_already_resolved(&self, conversation_id: &str, request_id: &str) {
        let (removed, status, controllers) = {
            let mut state = self.lock();
            let Some(record) = state.sessions.get_mut(conversation_id) else {
                return;
            };
            let removed = record.pending.remove(request_id).is_some();
            let mut changed = false;
            if removed && record.pending.is_empty() && record.status != SessionStatus::Stopped {
                record.status = SessionStatus::Running;
                changed = true;
            }
            let status = changed.then_some(record.status);
            let controllers = state
                .attached
                .get(conversation_id)
                .map(|set| set.iter().cloned().collect::<Vec<_>>())
                .unwrap_or_default();
            (removed, status, controllers)
        };
        if !removed {
            return;
        }
        for controller in controllers {
            self.enqueue(
                &controller,
                "session.approval_resolved",
                json!({
                    "conversationId": conversation_id,
                    "approvalRequestId": request_id,
                    "confirmed": false,
                }),
            );
            if let Some(status) = status {
                self.enqueue(
                    &controller,
                    "session.state",
                    json!({
                        "conversationId": conversation_id,
                        "status": status,
                    }),
                );
            }
        }
    }
}

impl SshAdapterInner {
    /// Clears every pending approval for a conversation and fans out a
    /// denied resolution for each one. `next_status` is applied unless the
    /// session is already stopped.
    fn clear_pending(&self, conversation_id: &str, next_status: Option<SessionStatus>) {
        let (pending_ids, status_change, controllers) = {
            let mut state = self.lock();
            let Some(record) = state.sessions.get_mut(conversation_id) else {
                return;
            };
            let mut pending_ids: Vec<String> = record.pending.keys().cloned().collect();
            pending_ids.sort();
            record.pending.clear();
            let previous = record.status;
            if let Some(status) = next_status {
                if record.status != SessionStatus::Stopped {
                    record.status = status;
                }
            }
            let status_change = (record.status != previous).then_some(record.status);
            let controllers = state
                .attached
                .get(conversation_id)
                .map(|set| set.iter().cloned().collect::<Vec<_>>())
                .unwrap_or_default();
            (pending_ids, status_change, controllers)
        };
        for controller in controllers {
            for request_id in &pending_ids {
                self.enqueue(
                    &controller,
                    "session.approval_resolved",
                    json!({
                        "conversationId": conversation_id,
                        "approvalRequestId": request_id,
                        "confirmed": false,
                    }),
                );
            }
            if let Some(status) = status_change {
                self.enqueue(
                    &controller,
                    "session.state",
                    json!({
                        "conversationId": conversation_id,
                        "status": status,
                    }),
                );
            }
        }
    }
}

impl RemoteSessionObserver for SshAdapterInner {
    fn session_opened(&self, conversation_id: &str, alias: &str) {
        let (previous, controllers) = {
            let mut state = self.lock();
            let previous = state
                .sessions
                .insert(conversation_id.to_string(), SshSessionRecord::new(alias));
            let controllers = state
                .attached
                .get(conversation_id)
                .map(|set| set.iter().cloned().collect::<Vec<_>>())
                .unwrap_or_default();
            (previous, controllers)
        };
        if previous.as_ref().is_some_and(|record| {
            record.status != SessionStatus::Stopped || !record.pending.is_empty()
        }) {
            for controller in controllers {
                self.enqueue(
                    &controller,
                    "session.state",
                    json!({
                        "conversationId": conversation_id,
                        "status": SessionStatus::Idle,
                    }),
                );
            }
        }
    }

    fn session_event(&self, conversation_id: &str, alias: &str, event: Value) {
        let kind = event
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let permission = if kind == "permission" {
            let request_id = event
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if request_id.is_empty() {
                None
            } else {
                Some(PendingSshApproval {
                    approval_request_id: request_id,
                    tool: event
                        .get("toolName")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    summary: event
                        .get("summary")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    options: APPROVAL_OPTIONS.iter().map(|v| v.to_string()).collect(),
                })
            }
        } else {
            None
        };

        let (seq, inserted_permission, cleared_pending, status_change, controllers) = {
            let mut state = self.lock();
            let record = state
                .sessions
                .entry(conversation_id.to_string())
                .or_insert_with(|| SshSessionRecord::new(alias));
            if record.alias != alias {
                record.alias = alias.to_string();
            }
            record.seq = record.seq.saturating_add(1);
            let seq = record.seq;
            if record.events.len() >= MAX_RECENT_EVENTS {
                record.events.pop_front();
                record.truncated = true;
            }
            record.events.push_back(event.clone());
            let previous_status = record.status;
            let mut cleared_pending = Vec::new();
            if matches!(kind.as_str(), "tool" | "settled" | "error") {
                let mut ids: Vec<String> = record.pending.keys().cloned().collect();
                ids.sort();
                if !ids.is_empty() {
                    record.pending.clear();
                    if record.status == SessionStatus::NeedsApproval {
                        record.status = match kind.as_str() {
                            "settled" => SessionStatus::Idle,
                            "error" => SessionStatus::Failed,
                            _ => SessionStatus::Running,
                        };
                    }
                    cleared_pending = ids;
                }
            }
            let mut inserted_permission = None;
            match kind.as_str() {
                "permission" => {
                    if let Some(pending) = permission {
                        record
                            .pending
                            .insert(pending.approval_request_id.clone(), pending.clone());
                        inserted_permission = Some(pending);
                    }
                    if record.status != SessionStatus::Stopped {
                        record.status = SessionStatus::NeedsApproval;
                    }
                }
                "settled" => {
                    record.status = if record.pending.is_empty() {
                        SessionStatus::Idle
                    } else {
                        SessionStatus::NeedsApproval
                    };
                }
                "error" => {
                    if record.status != SessionStatus::Stopped {
                        record.status = SessionStatus::Failed;
                    }
                }
                "delta" | "thinking" | "message" | "tool" | "receipt" => {
                    if !matches!(
                        record.status,
                        SessionStatus::NeedsApproval
                            | SessionStatus::Stopped
                            | SessionStatus::Failed
                    ) {
                        record.status = SessionStatus::Running;
                    }
                }
                _ => {}
            }
            let status_change = (record.status != previous_status).then_some(record.status);
            let controllers = state
                .attached
                .get(conversation_id)
                .map(|set| set.iter().cloned().collect::<Vec<_>>())
                .unwrap_or_default();
            (
                seq,
                inserted_permission,
                cleared_pending,
                status_change,
                controllers,
            )
        };

        for controller in controllers {
            self.enqueue(
                &controller,
                "session.event",
                json!({
                    "conversationId": conversation_id,
                    "event": event.clone(),
                    "seq": seq,
                }),
            );
            if let Some(pending) = &inserted_permission {
                self.enqueue(
                    &controller,
                    "session.approval_request",
                    json!({
                        "conversationId": conversation_id,
                        "approvalRequestId": pending.approval_request_id,
                        "tool": pending.tool,
                        "summary": pending.summary,
                        "options": pending.options,
                    }),
                );
            }
            for request_id in &cleared_pending {
                self.enqueue(
                    &controller,
                    "session.approval_resolved",
                    json!({
                        "conversationId": conversation_id,
                        "approvalRequestId": request_id,
                        "confirmed": false,
                    }),
                );
            }
            if let Some(status) = status_change {
                self.enqueue(
                    &controller,
                    "session.state",
                    json!({
                        "conversationId": conversation_id,
                        "status": status,
                    }),
                );
            }
        }
    }

    fn approval_resolved(&self, conversation_id: &str, request_id: &str, confirmed: bool) {
        let (removed, status, controllers) = {
            let mut state = self.lock();
            let Some(record) = state.sessions.get_mut(conversation_id) else {
                return;
            };
            let removed = record.pending.remove(request_id).is_some();
            if !removed {
                return;
            }
            let status = if record.status == SessionStatus::Stopped {
                record.status
            } else if record.pending.is_empty() {
                record.status = SessionStatus::Running;
                record.status
            } else {
                record.status = SessionStatus::NeedsApproval;
                record.status
            };
            let controllers = state
                .attached
                .get(conversation_id)
                .map(|set| set.iter().cloned().collect::<Vec<_>>())
                .unwrap_or_default();
            (removed, status, controllers)
        };
        debug_assert!(removed);
        for controller in controllers {
            self.enqueue(
                &controller,
                "session.approval_resolved",
                json!({
                    "conversationId": conversation_id,
                    "approvalRequestId": request_id,
                    "confirmed": confirmed,
                }),
            );
            self.enqueue(
                &controller,
                "session.state",
                json!({
                    "conversationId": conversation_id,
                    "status": status,
                }),
            );
        }
    }

    fn session_closed(&self, conversation_id: &str) {
        self.clear_pending(conversation_id, Some(SessionStatus::Stopped));
    }
}

async fn run_outbox(mut receiver: mpsc::UnboundedReceiver<Outbound>, service: ControlService) {
    while let Some(outbound) = receiver.recv().await {
        let result = if outbound.kind == "session.event" {
            service
                .send_session_event(&outbound.controller_id, outbound.payload)
                .await
        } else {
            service
                .send_unsolicited(&outbound.controller_id, outbound.kind, outbound.payload)
                .await
        };
        if let Err(failed) = result {
            log::debug!("An SSH control message was not delivered: {}", failed.code);
        }
    }
}

/// The SSH host adapter registered with [`ControlService`].
pub struct SshHostAdapter {
    inner: Arc<SshAdapterInner>,
    backend: Arc<dyn SshHostBackend>,
}

impl SshHostAdapter {
    fn new(backend: Arc<dyn SshHostBackend>, service: ControlService) -> Self {
        let (outbox, receiver) = mpsc::unbounded_channel();
        let inner = Arc::new(SshAdapterInner {
            state: StdMutex::new(AdapterState::default()),
            outbox,
        });
        // `install` runs from the desktop setup callback, before the main
        // thread enters a Tokio context; the app runtime is still available.
        tauri::async_runtime::spawn(run_outbox(receiver, service));
        Self { inner, backend }
    }

    /// The observer that records SSH session lifecycle and events.
    pub(crate) fn observer(&self) -> Arc<dyn RemoteSessionObserver> {
        Arc::clone(&self.inner) as Arc<dyn RemoteSessionObserver>
    }

    fn attach(&self, conversation_id: &str, controller_id: &str) {
        self.inner.attach(conversation_id, controller_id);
    }

    /// Ensures a record exists for a live backend session, or returns None.
    async fn lookup(
        &self,
        conversation_id: &str,
    ) -> Result<Option<(String, SessionStatus)>, ControlError> {
        {
            let state = self.inner.lock();
            if let Some(record) = state.sessions.get(conversation_id) {
                return Ok(Some((record.alias.clone(), record.status)));
            }
        }
        let active = self
            .backend
            .active_sessions()
            .await
            .map_err(map_backend_error)?;
        if let Some(found) = active
            .into_iter()
            .find(|session| session.conversation_id == conversation_id)
        {
            self.inner
                .ensure_record(&found.conversation_id, &found.alias);
            let state = self.inner.lock();
            return Ok(state
                .sessions
                .get(conversation_id)
                .map(|record| (record.alias.clone(), record.status)));
        }
        Ok(None)
    }

    async fn require_session(
        &self,
        conversation_id: &str,
    ) -> Result<(String, SessionStatus), ControlError> {
        self.lookup(conversation_id)
            .await?
            .ok_or_else(unknown_conversation_error)
    }

    fn ssh_list(&self) -> Result<Value, ControlError> {
        let hosts = self.backend.hosts().map_err(map_backend_error)?;
        Ok(json!({ "hosts": hosts }))
    }

    fn ssh_add(&self, map: &Map<String, Value>) -> Result<Value, ControlError> {
        let alias = required_field_string(map, "alias")?;
        let hostname = required_field_string(map, "hostname")?;
        let user = match map.get("user") {
            None | Some(Value::Null) => None,
            Some(Value::String(value)) => {
                let trimmed = value.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_string())
            }
            Some(_) => return Err(invalid_input("user must be a string")),
        };
        let port = optional_port(map)?;
        let host = self
            .backend
            .add_host(SshAddHostInput {
                alias,
                hostname,
                user,
                port,
            })
            .map_err(map_host_error)?;
        Ok(json!({ "host": host }))
    }

    async fn ssh_setup(&self, map: &Map<String, Value>) -> Result<Value, ControlError> {
        let alias = required_string(map, "alias")?;
        self.backend
            .setup_host(&alias)
            .await
            .map_err(map_setup_error)?;
        Ok(json!({ "ready": true }))
    }

    async fn sessions_list(&self, controller_id: &str) -> Result<Value, ControlError> {
        let active = self
            .backend
            .active_sessions()
            .await
            .map_err(map_backend_error)?;
        for session in &active {
            self.inner
                .ensure_record(&session.conversation_id, &session.alias);
            self.attach(&session.conversation_id, controller_id);
        }
        let state = self.inner.lock();
        let sessions: Vec<HostSessionSummary> = active
            .into_iter()
            .filter_map(|session| {
                let record = state.sessions.get(&session.conversation_id)?;
                Some(HostSessionSummary {
                    conversation_id: session.conversation_id,
                    title: record.alias.clone(),
                    status: record.status,
                    host_kind: HostKind::Ssh,
                    host_alias: Some(record.alias.clone()),
                    project_id: None,
                })
            })
            .collect();
        Ok(json!({ "sessions": sessions }))
    }

    async fn session_snapshot(
        &self,
        controller_id: &str,
        conversation_id: &str,
    ) -> Result<Value, ControlError> {
        let (alias, _status) = self.require_session(conversation_id).await?;
        self.attach(conversation_id, controller_id);
        let (events, pending_approvals, seq, truncated, current_status) = {
            let state = self.inner.lock();
            let Some(record) = state.sessions.get(conversation_id) else {
                return Err(unknown_conversation_error());
            };
            let mut pending: Vec<PendingApproval> = record
                .pending
                .values()
                .map(|approval| PendingApproval {
                    approval_request_id: approval.approval_request_id.clone(),
                    tool: approval.tool.clone(),
                    summary: approval.summary.clone(),
                    options: approval.options.clone(),
                })
                .collect();
            pending.sort_by(|a, b| a.approval_request_id.cmp(&b.approval_request_id));
            (
                record.events.iter().cloned().collect::<Vec<_>>(),
                pending,
                record.seq,
                record.truncated,
                record.status,
            )
        };
        let snapshot = SessionSnapshot {
            conversation_id: conversation_id.to_string(),
            status: current_status,
            host_kind: HostKind::Ssh,
            host_alias: Some(alias),
            events,
            pending_approvals,
            seq,
            truncated,
        };
        serde_json::to_value(snapshot).map_err(|_| {
            ControlError::new("internal", "The session snapshot could not be encoded.")
        })
    }

    async fn session_start(
        &self,
        controller_id: &str,
        map: &Map<String, Value>,
    ) -> Result<Value, ControlError> {
        let conversation_id = required_conversation_id(map)?;
        let alias = required_string(map, "sshAlias")?;
        let workspace = match map.get("workspaceRoot") {
            None | Some(Value::Null) => None,
            Some(Value::String(value)) if value.trim().is_empty() => None,
            Some(Value::String(_)) => {
                return Err(ControlError::new(
                    "workspace_refused",
                    "The workspace root is chosen on the host, not by a remote controller.",
                ))
            }
            Some(_) => return Err(invalid_input("workspaceRoot must be a string")),
        };
        let model = optional_string(map, "model")?;
        let reasoning_effort = optional_string(map, "reasoningEffort")?;
        let permission_mode = optional_permission_mode(map)?;
        let web_search_enabled = optional_bool(map, "webSearchEnabled")?;
        // Ruling: the existing remote connect flow has no instruction channel
        // (instructions stay a local-runtime feature), and per-turn reasoning
        // effort is selected by the daemon's model.request options rather than
        // this side. Validate their shape, then pass model/reasoning through
        // the existing model selection path; do not invent a new control path.
        if let Some(instructions) = map.get("instructions") {
            if !instructions.is_string() && !instructions.is_null() {
                return Err(invalid_input("instructions must be a string"));
            }
        }
        let info = self
            .backend
            .start(SshStartRequest {
                conversation_id: conversation_id.clone(),
                alias,
                workspace,
                model,
                reasoning_effort,
                permission_mode,
                web_search_enabled,
            })
            .await
            .map_err(map_backend_error)?;
        self.inner.ensure_record(&conversation_id, &info.alias);
        self.attach(&conversation_id, controller_id);
        Ok(json!({
            "started": true,
            "hostKind": "ssh",
            "hostAlias": info.alias,
        }))
    }

    async fn session_configure(
        &self,
        controller_id: &str,
        map: &Map<String, Value>,
    ) -> Result<Value, ControlError> {
        let conversation_id = required_conversation_id(map)?;
        let permission_mode = optional_permission_mode(map)?;
        let web_search_enabled = optional_bool(map, "webSearchEnabled")?;
        self.require_session(&conversation_id).await?;
        self.attach(&conversation_id, controller_id);
        let configured = self
            .backend
            .configure(&conversation_id, permission_mode, web_search_enabled)
            .await
            .map_err(map_backend_error)?;
        Ok(json!({ "configured": configured }))
    }

    async fn session_prompt(
        &self,
        controller_id: &str,
        map: &Map<String, Value>,
    ) -> Result<Value, ControlError> {
        let conversation_id = required_conversation_id(map)?;
        let text = required_field_string(map, "text")?;
        match map.get("images") {
            None | Some(Value::Null) => {}
            Some(Value::Array(images)) if images.is_empty() => {}
            Some(Value::Array(_)) => {
                return Err(invalid_input("images are not supported for SSH sessions"))
            }
            Some(_) => return Err(invalid_input("images must be an array")),
        }
        self.require_session(&conversation_id).await?;
        self.attach(&conversation_id, controller_id);
        let info = self
            .backend
            .prompt(&conversation_id, &text)
            .await
            .map_err(map_backend_error)?;
        Ok(json!({ "accepted": info.accepted }))
    }

    async fn session_cancel(
        &self,
        controller_id: &str,
        map: &Map<String, Value>,
    ) -> Result<Value, ControlError> {
        let conversation_id = required_conversation_id(map)?;
        self.require_session(&conversation_id).await?;
        self.attach(&conversation_id, controller_id);
        let info = self
            .backend
            .cancel(&conversation_id)
            .await
            .map_err(map_backend_error)?;
        self.inner
            .clear_pending(&conversation_id, Some(SessionStatus::Idle));
        Ok(json!({ "cancelled": info.cancelled }))
    }

    async fn session_stop(
        &self,
        controller_id: &str,
        map: &Map<String, Value>,
    ) -> Result<Value, ControlError> {
        let conversation_id = required_conversation_id(map)?;
        self.require_session(&conversation_id).await?;
        self.attach(&conversation_id, controller_id);
        let info = self
            .backend
            .stop(&conversation_id)
            .await
            .map_err(map_backend_error)?;
        Ok(json!({ "stopped": info.stopped }))
    }

    async fn session_approval_reply(
        &self,
        controller_id: &str,
        map: &Map<String, Value>,
    ) -> Result<Value, ControlError> {
        let conversation_id = required_conversation_id(map)?;
        let approval_request_id = required_string(map, "approvalRequestId")?;
        let confirmed = map
            .get("confirmed")
            .and_then(Value::as_bool)
            .ok_or_else(|| invalid_input("confirmed must be a boolean"))?;
        let remember = match map.get("remember") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(value)) => *value,
            Some(_) => return Err(invalid_input("remember must be a boolean")),
        };
        self.require_session(&conversation_id).await?;
        self.attach(&conversation_id, controller_id);
        let is_pending = {
            let state = self.inner.lock();
            state
                .sessions
                .get(&conversation_id)
                .is_some_and(|record| record.pending.contains_key(&approval_request_id))
        };
        if !is_pending {
            return Err(already_resolved_error());
        }
        match self
            .backend
            .permission_reply(&conversation_id, &approval_request_id, confirmed, remember)
            .await
        {
            Ok(true) => Ok(json!({ "ok": true })),
            Ok(false) => {
                self.inner
                    .mark_already_resolved(&conversation_id, &approval_request_id);
                Err(already_resolved_error())
            }
            Err(code) => Err(map_backend_error(code)),
        }
    }
}

#[async_trait]
impl HostAdapter for SshHostAdapter {
    fn capabilities(&self) -> HostCapabilities {
        HostCapabilities {
            ssh: true,
            ..HostCapabilities::default()
        }
    }

    async fn handle_request(
        &self,
        ctx: HostRequestContext,
        kind: &str,
        payload: Value,
    ) -> Result<Value, ControlError> {
        match kind {
            "ssh.list" => self.ssh_list(),
            "ssh.add" => {
                let map = payload_map(&payload)?;
                self.ssh_add(&map)
            }
            "ssh.setup" => {
                let map = payload_map(&payload)?;
                self.ssh_setup(&map).await
            }
            "sessions.list" => self.sessions_list(&ctx.controller_device_id).await,
            "session.snapshot" => {
                let map = payload_map(&payload)?;
                let conversation_id = required_conversation_id(&map)?;
                self.session_snapshot(&ctx.controller_device_id, &conversation_id)
                    .await
            }
            "session.start" => {
                let map = payload_map(&payload)?;
                self.session_start(&ctx.controller_device_id, &map).await
            }
            "session.configure" => {
                let map = payload_map(&payload)?;
                self.session_configure(&ctx.controller_device_id, &map)
                    .await
            }
            "session.prompt" => {
                let map = payload_map(&payload)?;
                self.session_prompt(&ctx.controller_device_id, &map).await
            }
            "session.cancel" => {
                let map = payload_map(&payload)?;
                self.session_cancel(&ctx.controller_device_id, &map).await
            }
            "session.stop" => {
                let map = payload_map(&payload)?;
                self.session_stop(&ctx.controller_device_id, &map).await
            }
            "session.approval_reply" => {
                let map = payload_map(&payload)?;
                self.session_approval_reply(&ctx.controller_device_id, &map)
                    .await
            }
            _ => Err(ControlError::unsupported(format!(
                "SSH host adapter does not handle {kind}"
            ))),
        }
    }
}

fn payload_map(payload: &Value) -> Result<&Map<String, Value>, ControlError> {
    payload
        .as_object()
        .ok_or_else(|| ControlError::new("invalid_payload", "payload must be a JSON object"))
}

fn invalid_input(message: impl Into<String>) -> ControlError {
    ControlError::new("invalid_input", message)
}

fn required_field_string(map: &Map<String, Value>, field: &str) -> Result<String, ControlError> {
    map.get(field)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| invalid_input(format!("{field} must be a string")))
}

fn required_string(map: &Map<String, Value>, field: &str) -> Result<String, ControlError> {
    let value = required_field_string(map, field)?;
    if value.trim().is_empty() {
        return Err(invalid_input(format!("{field} must not be empty")));
    }
    Ok(value)
}

fn optional_string(map: &Map<String, Value>, field: &str) -> Result<Option<String>, ControlError> {
    match map.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if !value.trim().is_empty() => Ok(Some(value.clone())),
        Some(Value::String(_)) => Err(invalid_input(format!(
            "{field} must not be empty when present"
        ))),
        Some(_) => Err(invalid_input(format!("{field} must be a string"))),
    }
}

fn optional_bool(
    map: &Map<String, Value>,
    field: &str,
) -> Result<Option<bool>, ControlError> {
    match map.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(invalid_input(format!("{field} must be a boolean"))),
    }
}

fn optional_permission_mode(
    map: &Map<String, Value>,
) -> Result<Option<PermissionMode>, ControlError> {
    match map.get("permissionMode") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => PermissionMode::parse(value)
            .map(Some)
            .ok_or_else(|| invalid_input("permissionMode must be ask, auto, or full")),
        Some(_) => Err(invalid_input("permissionMode must be a string")),
    }
}

fn required_conversation_id(map: &Map<String, Value>) -> Result<String, ControlError> {
    let conversation_id = required_string(map, "conversationId")?;
    if !valid_conversation_id(&conversation_id) {
        return Err(invalid_input("conversationId is not valid"));
    }
    Ok(conversation_id)
}

fn unknown_conversation_error() -> ControlError {
    ControlError::new("unknown_conversation", "Unknown conversation.")
}

fn already_resolved_error() -> ControlError {
    ControlError::new("already_resolved", "Already resolved.")
}

fn optional_port(map: &Map<String, Value>) -> Result<u16, ControlError> {
    match map.get("port") {
        None | Some(Value::Null) => Ok(DEFAULT_PORT),
        Some(Value::Number(number)) => number
            .as_u64()
            .filter(|port| (1..=u16::MAX as u64).contains(port))
            .map(|port| port as u16)
            .ok_or_else(|| ControlError::new("host-port-invalid", "Enter a port from 1 to 65535.")),
        Some(_) => Err(ControlError::new(
            "host-port-invalid",
            "Enter a port from 1 to 65535.",
        )),
    }
}

fn map_host_error(code: String) -> ControlError {
    let (mapped, message) = match code.as_str() {
        "host-exists" => ("host-exists", "That name is already in SSH config."),
        "host-alias-invalid" => (
            "host-alias-invalid",
            "Use letters, numbers, dots, underscores or dashes for the name.",
        ),
        "host-hostname-invalid" => (
            "host-hostname-invalid",
            "Enter a valid hostname or IP address.",
        ),
        "host-user-invalid" => ("host-user-invalid", "Enter a valid user name."),
        "host-port-invalid" => ("host-port-invalid", "Enter a port from 1 to 65535."),
        "host-config-read" => ("host-config-read", "Couldn't read SSH config."),
        "host-config-write" => ("host-config-write", "Couldn't save to SSH config."),
        _ => return map_backend_error(code),
    };
    ControlError::new(mapped, message)
}

fn map_setup_error(code: String) -> ControlError {
    let (mapped, message) = match code.as_str() {
        "host-not-found" => ("host-not-found", "The SSH host is not configured."),
        "host-alias-invalid" => (
            "host-alias-invalid",
            "Use letters, numbers, dots, underscores or dashes for the name.",
        ),
        "host-config-read" => ("host-config-read", "Couldn't read SSH config."),
        error::CODE_REMOTE_INSTALL => (
            "host-install-failed",
            "The remote helper could not be installed.",
        ),
        error::CODE_REMOTE_HOST => ("host-config-read", "Couldn't read SSH config."),
        _ => return map_backend_error(code),
    };
    ControlError::new(mapped, message)
}

fn map_backend_error(code: String) -> ControlError {
    let (mapped, message) = match code.as_str() {
        error::CODE_NOT_STARTED | error::CODE_REMOTE_SESSION_GONE => {
            ("unknown_conversation", "Unknown conversation.")
        }
        error::CODE_EMPTY_PROMPT => ("empty_prompt", "The prompt is empty."),
        error::CODE_INVALID_INPUT => ("invalid_input", "The request is not valid."),
        error::CODE_REMOTE_HOST => ("invalid_host", "The SSH host is not configured."),
        error::CODE_REMOTE_INSTALL => (
            "remote_install_failed",
            "The remote helper could not be installed.",
        ),
        error::CODE_REMOTE_WORKSPACE => (
            "workspace_refused",
            "The workspace was refused by the remote host.",
        ),
        error::CODE_REMOTE_PROMPT => ("prompt_rejected", "The prompt was refused."),
        error::CODE_NOT_CONFIGURED => ("not_configured", "The host is not configured."),
        error::CODE_REMOTE_SESSION => ("remote_session", "The remote session failed."),
        error::CODE_UNAVAILABLE => ("unavailable", "The remote host is unavailable."),
        _ => ("remote_error", "The SSH session request failed."),
    };
    ControlError::new(mapped, message)
}

#[cfg(test)]
#[path = "tests_ssh.rs"]
mod tests_ssh;
