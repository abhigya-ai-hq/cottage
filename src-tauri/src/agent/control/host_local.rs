//! Local host adapter: exposes in-process `AgentState` sessions to controllers.
//!
//! Controllers list, start, snapshot, prompt, cancel and answer approvals over
//! the control channel. The adapter calls the same runtime start, prompt,
//! cancel and permission reply paths the local UI uses, so workspace policy,
//! grants and confirmation rules are never bypassed. Session events emitted
//! for the local UI are mirrored to controllers attached to that conversation;
//! the host keeps writing the persisted transcript itself.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};

use async_trait::async_trait;
use cottage_security::PermissionMode;
use serde_json::{json, Map, Value};
use tokio::sync::mpsc;

use super::protocol::{
    ControlError, HostCapabilities, HostKind, HostSessionSummary, PendingApproval, SessionSnapshot,
    SessionStatus,
};
use super::service::{ControlService, HostAdapter, HostRequestContext};
use crate::agent::error;
use crate::agent::events::{AgentEmitter, AgentEventPayload};
use crate::agent::runtime::{self, PromptImage};

/// Most recent events kept per conversation for snapshots and late controllers.
pub const MAX_SNAPSHOT_EVENTS: usize = 200;
/// Actions advertised on every approval request.
pub const APPROVAL_OPTIONS: [&str; 3] = ["once", "deny", "remember"];
const CODE_ALREADY_RESOLVED: &str = "already_resolved";
const CODE_INVALID_PAYLOAD: &str = "invalid_payload";

/// The fields a controller sends with `session.start`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct StartRequest {
    pub conversation_id: String,
    pub workspace_root: Option<String>,
    pub instructions: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub permission_mode: Option<PermissionMode>,
    pub web_search_enabled: Option<bool>,
}

/// The local runtime calls the adapter makes. Production calls `runtime.rs`;
/// tests substitute a recording mock so no model is required.
#[async_trait]
pub(crate) trait LocalRuntime: Send + Sync {
    async fn start(&self, request: StartRequest) -> Result<(), String>;
    async fn prompt(
        &self,
        conversation_id: &str,
        text: &str,
        images: Option<Vec<PromptImage>>,
    ) -> Result<(), String>;
    async fn cancel(&self, conversation_id: &str) -> Result<(), String>;
    async fn approval_reply(
        &self,
        conversation_id: &str,
        approval_request_id: &str,
        confirmed: bool,
        remember: bool,
    ) -> runtime::PermissionReplyOutcome;
    async fn configure(
        &self,
        conversation_id: &str,
        permission_mode: Option<PermissionMode>,
        web_search_enabled: Option<bool>,
    ) -> Result<bool, String>;
}

/// Where unsolicited host messages go. Production sends through the control
/// service; tests record the calls.
#[async_trait]
pub(crate) trait HostNotifier: Send + Sync {
    async fn session_event(
        &self,
        device_id: &str,
        conversation_id: &str,
        event_seq: u64,
        event: &Value,
    );
    async fn approval_request(
        &self,
        device_id: &str,
        conversation_id: &str,
        approval_request_id: &str,
        tool: &str,
        summary: &str,
        options: &[String],
    );
    async fn approval_resolved(
        &self,
        device_id: &str,
        conversation_id: &str,
        approval_request_id: &str,
        confirmed: bool,
    );
    async fn state(&self, device_id: &str, conversation_id: &str, status: SessionStatus);
}

/// One unsolicited message produced by state change.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Outbound {
    SessionEvent {
        device_id: String,
        conversation_id: String,
        event_seq: u64,
        event: Value,
    },
    ApprovalRequest {
        device_id: String,
        conversation_id: String,
        approval_request_id: String,
        tool: String,
        summary: String,
        options: Vec<String>,
    },
    ApprovalResolved {
        device_id: String,
        conversation_id: String,
        approval_request_id: String,
        confirmed: bool,
    },
    State {
        device_id: String,
        conversation_id: String,
        status: SessionStatus,
    },
}

struct PendingEntry {
    approval_request_id: String,
    tool: String,
    summary: String,
    options: Vec<String>,
}

struct ConversationState {
    title: String,
    status: SessionStatus,
    events: VecDeque<Value>,
    seq: u64,
    truncated: bool,
    pending: Vec<PendingEntry>,
    controllers: HashSet<String>,
    error_this_run: bool,
}

impl ConversationState {
    fn new(conversation_id: &str) -> Self {
        Self {
            title: conversation_id.to_string(),
            status: SessionStatus::Idle,
            events: VecDeque::new(),
            seq: 0,
            truncated: false,
            pending: Vec::new(),
            controllers: HashSet::new(),
            error_this_run: false,
        }
    }
}

#[derive(Default)]
struct AdapterState {
    conversations: BTreeMap<String, ConversationState>,
}

impl AdapterState {
    fn ensure(&mut self, conversation_id: &str) -> &mut ConversationState {
        self.conversations
            .entry(conversation_id.to_string())
            .or_insert_with(|| ConversationState::new(conversation_id))
    }
}

/// The local host adapter registered with `ControlService`.
pub struct LocalHostAdapter {
    runtime: Arc<dyn LocalRuntime>,
    notifier: Arc<dyn HostNotifier>,
    state: Mutex<AdapterState>,
    outbox: Option<mpsc::UnboundedSender<Outbound>>,
}

impl LocalHostAdapter {
    pub(crate) fn new(
        runtime: Arc<dyn LocalRuntime>,
        notifier: Arc<dyn HostNotifier>,
        outbox: Option<mpsc::UnboundedSender<Outbound>>,
    ) -> Self {
        Self {
            runtime,
            notifier,
            state: Mutex::new(AdapterState::default()),
            outbox,
        }
    }

    fn lock(&self) -> MutexGuard<'_, AdapterState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn enqueue(&self, outbound: Vec<Outbound>) {
        let Some(tx) = &self.outbox else {
            return;
        };
        for item in outbound {
            let _ = tx.send(item);
        }
    }

    async fn publish(&self, outbound: Vec<Outbound>) {
        if self.outbox.is_some() {
            self.enqueue(outbound);
            return;
        }
        for item in outbound {
            deliver(&*self.notifier, item).await;
        }
    }

    /// Record one agent event, update conversation state and return the
    /// unsolicited messages it produces.
    fn record_agent_event_sync(
        &self,
        conversation_id: &str,
        kind: &str,
        payload: Value,
    ) -> Vec<Outbound> {
        let mut outbound = Vec::new();
        let mut state = self.lock();
        let conv = state.ensure(conversation_id);

        let mut event = payload;
        if let Value::Object(map) = &mut event {
            map.insert("kind".to_string(), Value::String(kind.to_string()));
        }
        conv.seq = conv.seq.saturating_add(1);
        let event_seq = conv.seq;
        conv.events.push_back(event.clone());
        if conv.events.len() > MAX_SNAPSHOT_EVENTS {
            conv.events.pop_front();
            conv.truncated = true;
        }

        let controllers = controllers_of(conv);
        for device_id in &controllers {
            outbound.push(Outbound::SessionEvent {
                device_id: device_id.clone(),
                conversation_id: conversation_id.to_string(),
                event_seq,
                event: event.clone(),
            });
        }

        match kind {
            "permission" => {
                let request_id = string_field(&event, "requestId");
                let tool = string_field(&event, "toolName");
                let summary = string_field(&event, "summary");
                if !request_id.is_empty() {
                    let options: Vec<String> = APPROVAL_OPTIONS
                        .iter()
                        .map(|option| option.to_string())
                        .collect();
                    conv.pending.push(PendingEntry {
                        approval_request_id: request_id.clone(),
                        tool: tool.clone(),
                        summary: summary.clone(),
                        options: options.clone(),
                    });
                    for device_id in &controllers {
                        outbound.push(Outbound::ApprovalRequest {
                            device_id: device_id.clone(),
                            conversation_id: conversation_id.to_string(),
                            approval_request_id: request_id.clone(),
                            tool: tool.clone(),
                            summary: summary.clone(),
                            options: options.clone(),
                        });
                    }
                }
                set_status(
                    conv,
                    conversation_id,
                    SessionStatus::NeedsApproval,
                    &mut outbound,
                );
            }
            "tool" => {
                let denied = event.get("status").and_then(Value::as_str) == Some("denied");
                clear_pending(conv, conversation_id, !denied, &mut outbound);
                if conv.pending.is_empty() {
                    set_status(conv, conversation_id, SessionStatus::Running, &mut outbound);
                }
            }
            "settled" => {
                clear_pending(conv, conversation_id, false, &mut outbound);
                let aborted = event
                    .get("aborted")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let status = if aborted {
                    SessionStatus::Stopped
                } else if conv.error_this_run {
                    SessionStatus::Failed
                } else {
                    SessionStatus::Idle
                };
                conv.error_this_run = false;
                set_status(conv, conversation_id, status, &mut outbound);
            }
            "error" => {
                clear_pending(conv, conversation_id, false, &mut outbound);
                conv.error_this_run = true;
                set_status(conv, conversation_id, SessionStatus::Failed, &mut outbound);
            }
            "delta" | "thinking" | "message" => {
                if conv.status != SessionStatus::NeedsApproval {
                    set_status(conv, conversation_id, SessionStatus::Running, &mut outbound);
                }
            }
            _ => {}
        }
        outbound
    }

    #[cfg(test)]
    async fn record_agent_event(&self, conversation_id: &str, kind: &str, payload: Value) {
        let outbound = self.record_agent_event_sync(conversation_id, kind, payload);
        self.publish(outbound).await;
    }

    fn on_permission_resolved_sync(
        &self,
        conversation_id: &str,
        approval_request_id: &str,
        confirmed: bool,
    ) -> Vec<Outbound> {
        let mut outbound = Vec::new();
        let mut state = self.lock();
        let Some(conv) = state.conversations.get_mut(conversation_id) else {
            return outbound;
        };
        let before = conv.pending.len();
        conv.pending
            .retain(|entry| entry.approval_request_id != approval_request_id);
        if conv.pending.len() == before {
            return outbound;
        }
        for device_id in controllers_of(conv) {
            outbound.push(Outbound::ApprovalResolved {
                device_id,
                conversation_id: conversation_id.to_string(),
                approval_request_id: approval_request_id.to_string(),
                confirmed,
            });
        }
        if conv.pending.is_empty() && conv.status == SessionStatus::NeedsApproval {
            set_status(conv, conversation_id, SessionStatus::Running, &mut outbound);
        }
        outbound
    }

    fn attach(&self, conversation_id: &str, controller_device_id: &str) {
        let mut state = self.lock();
        if let Some(conv) = state.conversations.get_mut(conversation_id) {
            conv.controllers.insert(controller_device_id.to_string());
        }
    }

    async fn handle_list(
        &self,
        controller_device_id: &str,
        payload: Value,
    ) -> Result<Value, ControlError> {
        object(&payload)?;
        let summaries: Vec<HostSessionSummary> = {
            let mut state = self.lock();
            let mut summaries = Vec::with_capacity(state.conversations.len());
            for (conversation_id, conv) in state.conversations.iter_mut() {
                conv.controllers.insert(controller_device_id.to_string());
                summaries.push(HostSessionSummary {
                    conversation_id: conversation_id.clone(),
                    title: conv.title.clone(),
                    status: conv.status,
                    host_kind: HostKind::Local,
                    host_alias: None,
                    project_id: None,
                });
            }
            summaries
        };
        serde_json::to_value(json!({ "sessions": summaries }))
            .map_err(|_| ControlError::new("internal", "could not encode session list"))
    }

    async fn handle_start(
        &self,
        controller_device_id: &str,
        payload: Value,
    ) -> Result<Value, ControlError> {
        let map = object(&payload)?;
        let conversation_id = required_conversation_id(map)?;
        let workspace_root = optional_string(map, "workspaceRoot")?;
        if workspace_root
            .as_deref()
            .is_some_and(|root| !root.trim().is_empty())
        {
            return Err(ControlError::new(
                "workspace_refused",
                "The workspace root is chosen on the host, not by a remote controller.",
            ));
        }
        let workspace_root = None;
        let ssh_alias = optional_string(map, "sshAlias")?;
        if ssh_alias
            .as_deref()
            .is_some_and(|alias| !alias.trim().is_empty())
        {
            return Err(ControlError::unsupported(
                "the local adapter does not handle SSH sessions",
            ));
        }
        let request = StartRequest {
            conversation_id: conversation_id.clone(),
            workspace_root,
            instructions: optional_string(map, "instructions")?,
            model: optional_string(map, "model")?,
            reasoning_effort: optional_string(map, "reasoningEffort")?,
            permission_mode: optional_permission_mode(map, "permissionMode")?,
            web_search_enabled: optional_bool(map, "webSearchEnabled")?,
        };
        self.runtime.start(request).await.map_err(control_error)?;
        {
            let mut state = self.lock();
            let conv = state.ensure(&conversation_id);
            conv.controllers.insert(controller_device_id.to_string());
        }
        Ok(json!({ "started": true, "hostKind": "local", "hostAlias": null }))
    }

    async fn handle_snapshot(
        &self,
        controller_device_id: &str,
        payload: Value,
    ) -> Result<Value, ControlError> {
        let map = object(&payload)?;
        let conversation_id = required_conversation_id(map)?;
        let snapshot = {
            let mut state = self.lock();
            let Some(conv) = state.conversations.get_mut(&conversation_id) else {
                return Err(untracked_conversation(&conversation_id, "session.snapshot"));
            };
            conv.controllers.insert(controller_device_id.to_string());
            SessionSnapshot {
                conversation_id: conversation_id.clone(),
                status: conv.status,
                host_kind: HostKind::Local,
                host_alias: None,
                events: conv.events.iter().cloned().collect(),
                pending_approvals: conv
                    .pending
                    .iter()
                    .map(|entry| PendingApproval {
                        approval_request_id: entry.approval_request_id.clone(),
                        tool: entry.tool.clone(),
                        summary: entry.summary.clone(),
                        options: entry.options.clone(),
                    })
                    .collect(),
                seq: conv.seq,
                truncated: conv.truncated,
            }
        };
        serde_json::to_value(&snapshot)
            .map_err(|_| ControlError::new("internal", "could not encode session snapshot"))
    }

    async fn handle_prompt(
        &self,
        controller_device_id: &str,
        payload: Value,
    ) -> Result<Value, ControlError> {
        let map = object(&payload)?;
        let conversation_id = required_conversation_id(map)?;
        let text = match map.get("text") {
            Some(Value::String(text)) => text.clone(),
            _ => {
                return Err(ControlError::new(
                    CODE_INVALID_PAYLOAD,
                    "text must be a string",
                ))
            }
        };
        let images = match map.get("images") {
            None | Some(Value::Null) => None,
            Some(value) => Some(
                serde_json::from_value::<Vec<PromptImage>>(value.clone()).map_err(|_| {
                    ControlError::new(CODE_INVALID_PAYLOAD, "images must be an array of images")
                })?,
            ),
        };
        if !self.lock().conversations.contains_key(&conversation_id) {
            return Err(untracked_conversation(&conversation_id, "session.prompt"));
        }
        self.runtime
            .prompt(&conversation_id, &text, images)
            .await
            .map_err(control_error)?;
        let mut outbound = Vec::new();
        {
            let mut state = self.lock();
            let conv = state.ensure(&conversation_id);
            conv.controllers.insert(controller_device_id.to_string());
            conv.error_this_run = false;
            if conv.pending.is_empty() {
                set_status(
                    conv,
                    &conversation_id,
                    SessionStatus::Running,
                    &mut outbound,
                );
            }
        }
        self.publish(outbound).await;
        Ok(json!({ "accepted": true }))
    }

    async fn handle_configure(
        &self,
        controller_device_id: &str,
        payload: Value,
    ) -> Result<Value, ControlError> {
        let map = object(&payload)?;
        let conversation_id = required_conversation_id(map)?;
        let permission_mode = optional_permission_mode(map, "permissionMode")?;
        let web_search_enabled = optional_bool(map, "webSearchEnabled")?;
        if !self.lock().conversations.contains_key(&conversation_id) {
            return Err(untracked_conversation(
                &conversation_id,
                "session.configure",
            ));
        }
        let configured = self
            .runtime
            .configure(&conversation_id, permission_mode, web_search_enabled)
            .await
            .map_err(control_error)?;
        if configured {
            self.attach(&conversation_id, controller_device_id);
        }
        Ok(json!({ "configured": configured }))
    }

    async fn handle_cancel(
        &self,
        controller_device_id: &str,
        payload: Value,
    ) -> Result<Value, ControlError> {
        let map = object(&payload)?;
        let conversation_id = required_conversation_id(map)?;
        if !self.lock().conversations.contains_key(&conversation_id) {
            return Err(untracked_conversation(&conversation_id, "session.cancel"));
        }
        self.runtime
            .cancel(&conversation_id)
            .await
            .map_err(control_error)?;
        let mut outbound = Vec::new();
        {
            let mut state = self.lock();
            let conv = state.ensure(&conversation_id);
            conv.controllers.insert(controller_device_id.to_string());
            clear_pending(conv, &conversation_id, false, &mut outbound);
            conv.error_this_run = false;
            set_status(
                conv,
                &conversation_id,
                SessionStatus::Stopped,
                &mut outbound,
            );
        }
        self.publish(outbound).await;
        Ok(json!({ "cancelled": true }))
    }

    async fn handle_approval_reply(
        &self,
        controller_device_id: &str,
        payload: Value,
    ) -> Result<Value, ControlError> {
        let map = object(&payload)?;
        let conversation_id = required_conversation_id(map)?;
        let approval_request_id = match map.get("approvalRequestId") {
            Some(Value::String(id)) if !id.trim().is_empty() && id.chars().count() <= 100 => {
                id.clone()
            }
            _ => {
                return Err(ControlError::new(
                    CODE_INVALID_PAYLOAD,
                    "approvalRequestId must be a non-empty string",
                ))
            }
        };
        let confirmed = match map.get("confirmed") {
            Some(Value::Bool(value)) => *value,
            _ => {
                return Err(ControlError::new(
                    CODE_INVALID_PAYLOAD,
                    "confirmed must be a boolean",
                ))
            }
        };
        let remember = match map.get("remember") {
            None => false,
            Some(Value::Bool(value)) => *value,
            Some(_) => {
                return Err(ControlError::new(
                    CODE_INVALID_PAYLOAD,
                    "remember must be a boolean",
                ))
            }
        };
        if !self.lock().conversations.contains_key(&conversation_id) {
            return Err(untracked_conversation(
                &conversation_id,
                "session.approval_reply",
            ));
        }
        self.attach(&conversation_id, controller_device_id);
        let outcome = self
            .runtime
            .approval_reply(&conversation_id, &approval_request_id, confirmed, remember)
            .await;
        if !outcome.resolved {
            if let Some(code) = outcome.error {
                return Err(control_error(code));
            }
            return Err(ControlError::new(
                CODE_ALREADY_RESOLVED,
                "approval was already resolved",
            ));
        }
        let outbound =
            self.on_permission_resolved_sync(&conversation_id, &approval_request_id, confirmed);
        self.publish(outbound).await;
        if let Some(code) = outcome.error {
            return Err(control_error(code));
        }
        Ok(json!({ "ok": true }))
    }
}

#[async_trait]
impl HostAdapter for LocalHostAdapter {
    fn capabilities(&self) -> HostCapabilities {
        HostCapabilities {
            host: true,
            agent: true,
            ssh: false,
            push: false,
        }
    }

    async fn handle_request(
        &self,
        ctx: HostRequestContext,
        kind: &str,
        payload: Value,
    ) -> Result<Value, ControlError> {
        match kind {
            "sessions.list" => self.handle_list(&ctx.controller_device_id, payload).await,
            "session.start" => self.handle_start(&ctx.controller_device_id, payload).await,
            "session.snapshot" => {
                self.handle_snapshot(&ctx.controller_device_id, payload)
                    .await
            }
            "session.prompt" => self.handle_prompt(&ctx.controller_device_id, payload).await,
            "session.configure" => {
                self.handle_configure(&ctx.controller_device_id, payload)
                    .await
            }
            "session.cancel" => self.handle_cancel(&ctx.controller_device_id, payload).await,
            "session.approval_reply" => {
                self.handle_approval_reply(&ctx.controller_device_id, payload)
                    .await
            }
            other => Err(ControlError::unsupported(format!(
                "the local adapter does not handle {other}"
            ))),
        }
    }
}

/// The production runtime bridge to `AgentState` commands.
struct TauriRuntime {
    app: tauri::AppHandle,
}

#[async_trait]
impl LocalRuntime for TauriRuntime {
    async fn start(&self, request: StartRequest) -> Result<(), String> {
        use tauri::Manager;
        let proxy_url = self
            .app
            .try_state::<ControlService>()
            .and_then(|service| service.host_proxy_url());
        runtime::host_start(
            &self.app,
            runtime::HostStartRequest {
                conversation_id: request.conversation_id,
                workspace_root: request.workspace_root,
                instructions: request.instructions,
                model: request.model,
                reasoning_effort: request.reasoning_effort,
                permission_mode: request.permission_mode,
                web_search_enabled: request.web_search_enabled,
            },
            proxy_url,
        )
        .await
        .map(|_| ())
    }

    async fn configure(
        &self,
        conversation_id: &str,
        permission_mode: Option<PermissionMode>,
        web_search_enabled: Option<bool>,
    ) -> Result<bool, String> {
        runtime::host_configure(
            &self.app,
            conversation_id.to_string(),
            permission_mode,
            web_search_enabled,
        )
        .await
    }

    async fn prompt(
        &self,
        conversation_id: &str,
        text: &str,
        images: Option<Vec<PromptImage>>,
    ) -> Result<(), String> {
        runtime::host_prompt(
            &self.app,
            conversation_id.to_string(),
            text.to_string(),
            images,
        )
        .await
    }

    async fn cancel(&self, conversation_id: &str) -> Result<(), String> {
        runtime::host_cancel(&self.app, conversation_id).await
    }

    async fn approval_reply(
        &self,
        conversation_id: &str,
        approval_request_id: &str,
        confirmed: bool,
        remember: bool,
    ) -> runtime::PermissionReplyOutcome {
        runtime::host_permission_reply(
            &self.app,
            conversation_id,
            approval_request_id,
            confirmed,
            remember,
        )
        .await
    }
}

/// Sends unsolicited host messages through the control service.
struct ServiceNotifier {
    service: ControlService,
}

#[async_trait]
impl HostNotifier for ServiceNotifier {
    async fn session_event(
        &self,
        device_id: &str,
        conversation_id: &str,
        event_seq: u64,
        event: &Value,
    ) {
        let payload = json!({
            "conversationId": conversation_id,
            "eventSeq": event_seq,
            "event": event,
        });
        if let Err(error) = self.service.send_session_event(device_id, payload).await {
            log::debug!("Could not forward a session event: {}", error.code);
        }
    }

    async fn approval_request(
        &self,
        device_id: &str,
        conversation_id: &str,
        approval_request_id: &str,
        tool: &str,
        summary: &str,
        options: &[String],
    ) {
        if let Err(error) = self
            .service
            .send_approval_request(
                device_id,
                conversation_id,
                approval_request_id,
                tool,
                summary,
                options,
            )
            .await
        {
            log::debug!("Could not send an approval request: {}", error.code);
        }
    }

    async fn approval_resolved(
        &self,
        device_id: &str,
        conversation_id: &str,
        approval_request_id: &str,
        confirmed: bool,
    ) {
        let payload = json!({
            "conversationId": conversation_id,
            "approvalRequestId": approval_request_id,
            "confirmed": confirmed,
        });
        if let Err(error) = self
            .service
            .send_unsolicited(device_id, "session.approval_resolved", payload)
            .await
        {
            log::debug!("Could not send an approval resolution: {}", error.code);
        }
    }

    async fn state(&self, device_id: &str, conversation_id: &str, status: SessionStatus) {
        let payload = json!({
            "conversationId": conversation_id,
            "status": status,
        });
        if let Err(error) = self
            .service
            .send_unsolicited(device_id, "session.state", payload)
            .await
        {
            log::debug!("Could not send a session state: {}", error.code);
        }
    }
}

async fn deliver(notifier: &dyn HostNotifier, outbound: Outbound) {
    match outbound {
        Outbound::SessionEvent {
            device_id,
            conversation_id,
            event_seq,
            event,
        } => {
            notifier
                .session_event(&device_id, &conversation_id, event_seq, &event)
                .await;
        }
        Outbound::ApprovalRequest {
            device_id,
            conversation_id,
            approval_request_id,
            tool,
            summary,
            options,
        } => {
            notifier
                .approval_request(
                    &device_id,
                    &conversation_id,
                    &approval_request_id,
                    &tool,
                    &summary,
                    &options,
                )
                .await;
        }
        Outbound::ApprovalResolved {
            device_id,
            conversation_id,
            approval_request_id,
            confirmed,
        } => {
            notifier
                .approval_resolved(
                    &device_id,
                    &conversation_id,
                    &approval_request_id,
                    confirmed,
                )
                .await;
        }
        Outbound::State {
            device_id,
            conversation_id,
            status,
        } => {
            notifier.state(&device_id, &conversation_id, status).await;
        }
    }
}

fn controllers_of(conv: &ConversationState) -> Vec<String> {
    let mut ids: Vec<String> = conv.controllers.iter().cloned().collect();
    ids.sort();
    ids
}

fn broadcast_state(
    conv: &ConversationState,
    conversation_id: &str,
    status: SessionStatus,
    outbound: &mut Vec<Outbound>,
) {
    for device_id in controllers_of(conv) {
        outbound.push(Outbound::State {
            device_id,
            conversation_id: conversation_id.to_string(),
            status,
        });
    }
}

fn set_status(
    conv: &mut ConversationState,
    conversation_id: &str,
    status: SessionStatus,
    outbound: &mut Vec<Outbound>,
) {
    if conv.status != status {
        conv.status = status;
        broadcast_state(conv, conversation_id, status, outbound);
    }
}

fn clear_pending(
    conv: &mut ConversationState,
    conversation_id: &str,
    confirmed: bool,
    outbound: &mut Vec<Outbound>,
) -> bool {
    if conv.pending.is_empty() {
        return false;
    }
    let pending = std::mem::take(&mut conv.pending);
    let controllers = controllers_of(conv);
    for entry in pending {
        for device_id in &controllers {
            outbound.push(Outbound::ApprovalResolved {
                device_id: device_id.clone(),
                conversation_id: conversation_id.to_string(),
                approval_request_id: entry.approval_request_id.clone(),
                confirmed,
            });
        }
    }
    true
}

fn string_field(event: &Value, field: &str) -> String {
    event
        .get(field)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn object(payload: &Value) -> Result<&Map<String, Value>, ControlError> {
    payload.as_object().ok_or_else(|| {
        ControlError::new(
            CODE_INVALID_PAYLOAD,
            "request payload must be a JSON object",
        )
    })
}

fn required_conversation_id(map: &Map<String, Value>) -> Result<String, ControlError> {
    match map.get("conversationId") {
        Some(Value::String(value))
            if !value.trim().is_empty()
                && value.chars().count() <= 200
                && runtime::valid_conversation_id(value) =>
        {
            Ok(value.clone())
        }
        _ => Err(ControlError::new(
            CODE_INVALID_PAYLOAD,
            "conversationId must be a non-empty valid conversation id",
        )),
    }
}

fn optional_string(map: &Map<String, Value>, field: &str) -> Result<Option<String>, ControlError> {
    match map.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(ControlError::new(
            CODE_INVALID_PAYLOAD,
            format!("{field} must be a string"),
        )),
    }
}

fn optional_bool(map: &Map<String, Value>, field: &str) -> Result<Option<bool>, ControlError> {
    match map.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(ControlError::new(
            CODE_INVALID_PAYLOAD,
            format!("{field} must be a boolean"),
        )),
    }
}

fn optional_permission_mode(
    map: &Map<String, Value>,
    field: &str,
) -> Result<Option<PermissionMode>, ControlError> {
    match map.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => PermissionMode::parse(value).map(Some).ok_or_else(|| {
            ControlError::new(
                CODE_INVALID_PAYLOAD,
                format!("{field} must be ask, auto, or full"),
            )
        }),
        Some(_) => Err(ControlError::new(
            CODE_INVALID_PAYLOAD,
            format!("{field} must be a string"),
        )),
    }
}

/// Untracked conversations may belong to another host adapter (SSH), so the
/// local adapter declines them with `unsupported` and dispatch tries the next.
fn untracked_conversation(conversation_id: &str, kind: &str) -> ControlError {
    ControlError::unsupported(format!(
        "the local adapter does not handle {kind} for conversation {conversation_id}"
    ))
}

fn control_error(code: String) -> ControlError {
    let message = match code.as_str() {
        error::CODE_INVALID_INPUT => error::MESSAGE_INVALID_INPUT,
        error::CODE_EMPTY_PROMPT => error::MESSAGE_EMPTY_PROMPT,
        error::CODE_NOT_STARTED => error::MESSAGE_NOT_STARTED,
        error::CODE_NOT_CONFIGURED => error::MESSAGE_NOT_CONFIGURED,
        error::CODE_WORKSPACE => error::MESSAGE_WORKSPACE,
        error::CODE_UNAVAILABLE => error::MESSAGE_UNAVAILABLE,
        error::CODE_MODEL_UNAVAILABLE => error::MESSAGE_MODEL_UNAVAILABLE,
        error::CODE_BUSY => error::MESSAGE_BUSY,
        error::CODE_GRANTS_FULL => "This device's tool allow list is full.",
        _ => "The local host rejected the request.",
    };
    ControlError::new(code, message)
}

/// Emitter wrapper that mirrors local session events to the installed adapter.
struct ForwardingEmitter {
    inner: Arc<dyn AgentEmitter>,
    conversation_id: String,
}

impl AgentEmitter for ForwardingEmitter {
    fn emit(&self, event: AgentEventPayload) {
        let kind = event_kind(&event);
        let payload = event.to_json();
        self.inner.emit(event);
        if let Some(adapter) = installed() {
            let outbound = adapter.record_agent_event_sync(&self.conversation_id, kind, payload);
            adapter.enqueue(outbound);
        }
    }

    fn emit_raw(&self, name: &str, payload: Value) {
        self.inner.emit_raw(name, payload);
    }
}

fn event_kind(event: &AgentEventPayload) -> &'static str {
    match event {
        AgentEventPayload::Delta(_) => "delta",
        AgentEventPayload::Thinking(_) => "thinking",
        AgentEventPayload::Message(_) => "message",
        AgentEventPayload::Tool(_) => "tool",
        AgentEventPayload::Permission(_) => "permission",
        AgentEventPayload::Settled(_) => "settled",
        AgentEventPayload::Error(_) => "error",
        AgentEventPayload::Notice(_) => "notice",
        AgentEventPayload::Receipt(_) => "receipt",
    }
}

static INSTALLED: OnceLock<Mutex<Option<Weak<LocalHostAdapter>>>> = OnceLock::new();

fn installed_slot() -> &'static Mutex<Option<Weak<LocalHostAdapter>>> {
    INSTALLED.get_or_init(|| Mutex::new(None))
}

fn installed() -> Option<Arc<LocalHostAdapter>> {
    installed_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .as_ref()
        .and_then(Weak::upgrade)
}

fn set_installed(adapter: &Arc<LocalHostAdapter>) {
    *installed_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Arc::downgrade(adapter));
}

/// Install the local host adapter on the running app.
pub fn install(app: &tauri::AppHandle) {
    use tauri::Manager;
    let Some(service) = app.try_state::<ControlService>() else {
        log::warn!("Local control host adapter not installed: control service is unavailable");
        return;
    };
    let service = (*service).clone();
    let notifier: Arc<dyn HostNotifier> = Arc::new(ServiceNotifier {
        service: service.clone(),
    });
    let worker_notifier = notifier.clone();
    let runtime: Arc<dyn LocalRuntime> = Arc::new(TauriRuntime { app: app.clone() });
    let (tx, mut rx) = mpsc::unbounded_channel::<Outbound>();
    let adapter = Arc::new(LocalHostAdapter::new(runtime, notifier, Some(tx)));
    tauri::async_runtime::spawn(async move {
        while let Some(outbound) = rx.recv().await {
            deliver(&*worker_notifier, outbound).await;
        }
    });
    service.register_host_adapter(adapter.clone());
    set_installed(&adapter);
}

/// Wrap the app emitter so every event is mirrored to the local control host.
pub(crate) fn wrap_emitter(
    inner: Arc<dyn AgentEmitter>,
    conversation_id: &str,
) -> Arc<dyn AgentEmitter> {
    Arc::new(ForwardingEmitter {
        inner,
        conversation_id: conversation_id.to_string(),
    })
}

/// Record a conversation started by the host or a controller as idle.
pub(crate) fn notify_session_started(conversation_id: &str) {
    let Some(adapter) = installed() else {
        return;
    };
    let mut outbound = Vec::new();
    {
        let mut state = adapter.lock();
        let conv = state.ensure(conversation_id);
        conv.error_this_run = false;
        set_status(conv, conversation_id, SessionStatus::Idle, &mut outbound);
    }
    adapter.enqueue(outbound);
}

/// Clear pending confirmations and mark a removed session stopped.
pub(crate) fn notify_session_removed(conversation_id: &str) {
    let Some(adapter) = installed() else {
        return;
    };
    let mut outbound = Vec::new();
    {
        let mut state = adapter.lock();
        if let Some(conv) = state.conversations.get_mut(conversation_id) {
            clear_pending(conv, conversation_id, false, &mut outbound);
            set_status(conv, conversation_id, SessionStatus::Stopped, &mut outbound);
        }
    }
    adapter.enqueue(outbound);
}

/// Clear pending confirmations after a cancel or stop.
pub(crate) fn notify_approvals_denied(conversation_id: &str) {
    let Some(adapter) = installed() else {
        return;
    };
    let mut outbound = Vec::new();
    {
        let mut state = adapter.lock();
        if let Some(conv) = state.conversations.get_mut(conversation_id) {
            clear_pending(conv, conversation_id, false, &mut outbound);
        }
    }
    adapter.enqueue(outbound);
}

/// Mirror a confirmation resolved by the local UI to attached controllers.
pub(crate) fn notify_permission_resolved(
    conversation_id: &str,
    approval_request_id: &str,
    confirmed: bool,
) {
    let Some(adapter) = installed() else {
        return;
    };
    let outbound =
        adapter.on_permission_resolved_sync(conversation_id, approval_request_id, confirmed);
    adapter.enqueue(outbound);
}

#[cfg(test)]
#[path = "host_local_tests.rs"]
mod tests;
