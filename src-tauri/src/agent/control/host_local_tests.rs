//! Unit tests for the local host adapter mapping and approval fan-out.

use super::*;
use crate::agent::control::protocol::{ControlConfigureInput, PeerKeyInput};
use crate::agent::control::relay::{
    RelayChannel, RelayEvent, RelayReceiver, RelaySender, RelayTransport,
};
use crate::agent::control::service::ControlEventSink;
use std::collections::HashMap;
use std::time::Duration;
use tokio::sync::mpsc;

struct NoTransport;

#[async_trait]
impl RelayTransport for NoTransport {
    async fn connect(&self, _url: &str) -> Result<RelayChannel, ControlError> {
        Err(ControlError::new("unused", "no relay in adapter tests"))
    }
}

struct NoEvents;

impl ControlEventSink for NoEvents {
    fn emit(&self, _event: &str, _payload: Value) {}
}

fn dummy_service() -> ControlService {
    ControlService::with_parts(Arc::new(NoTransport), Arc::new(NoEvents), None)
}

fn context(controller: &str) -> HostRequestContext {
    HostRequestContext {
        controller_device_id: controller.to_string(),
        kind: String::new(),
        service: dummy_service(),
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Sent {
    Event {
        device_id: String,
        conversation_id: String,
        event_seq: u64,
        event: Value,
    },
    Approval {
        device_id: String,
        conversation_id: String,
        approval_request_id: String,
        tool: String,
        summary: String,
        options: Vec<String>,
    },
    Resolved {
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

#[derive(Default)]
struct RecordingNotifier {
    sent: Mutex<Vec<Sent>>,
}

impl RecordingNotifier {
    fn take(&self) -> Vec<Sent> {
        std::mem::take(&mut *self.sent.lock().unwrap())
    }
}

#[async_trait]
impl HostNotifier for RecordingNotifier {
    async fn session_event(
        &self,
        device_id: &str,
        conversation_id: &str,
        event_seq: u64,
        event: &Value,
    ) {
        self.sent.lock().unwrap().push(Sent::Event {
            device_id: device_id.to_string(),
            conversation_id: conversation_id.to_string(),
            event_seq,
            event: event.clone(),
        });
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
        self.sent.lock().unwrap().push(Sent::Approval {
            device_id: device_id.to_string(),
            conversation_id: conversation_id.to_string(),
            approval_request_id: approval_request_id.to_string(),
            tool: tool.to_string(),
            summary: summary.to_string(),
            options: options.to_vec(),
        });
    }

    async fn approval_resolved(
        &self,
        device_id: &str,
        conversation_id: &str,
        approval_request_id: &str,
        confirmed: bool,
    ) {
        self.sent.lock().unwrap().push(Sent::Resolved {
            device_id: device_id.to_string(),
            conversation_id: conversation_id.to_string(),
            approval_request_id: approval_request_id.to_string(),
            confirmed,
        });
    }

    async fn state(&self, device_id: &str, conversation_id: &str, status: SessionStatus) {
        self.sent.lock().unwrap().push(Sent::State {
            device_id: device_id.to_string(),
            conversation_id: conversation_id.to_string(),
            status,
        });
    }
}

struct MockRuntime {
    start_result: Mutex<Result<(), String>>,
    prompt_result: Mutex<Result<(), String>>,
    cancel_result: Mutex<Result<(), String>>,
    starts: Mutex<Vec<StartRequest>>,
    prompts: Mutex<Vec<(String, String, usize)>>,
    cancels: Mutex<Vec<String>>,
    replies: Mutex<Vec<(String, String, bool, bool)>>,
    configures: Mutex<Vec<(String, Option<PermissionMode>, Option<bool>)>>,
    resolved: Mutex<HashSet<String>>,
}

impl MockRuntime {
    fn new() -> Self {
        Self {
            start_result: Mutex::new(Ok(())),
            prompt_result: Mutex::new(Ok(())),
            cancel_result: Mutex::new(Ok(())),
            starts: Mutex::new(Vec::new()),
            prompts: Mutex::new(Vec::new()),
            cancels: Mutex::new(Vec::new()),
            replies: Mutex::new(Vec::new()),
            configures: Mutex::new(Vec::new()),
            resolved: Mutex::new(HashSet::new()),
        }
    }

    fn fail_start(&self, code: &str) {
        *self.start_result.lock().unwrap() = Err(code.to_string());
    }

    fn pre_resolve(&self, approval_request_id: &str) {
        self.resolved
            .lock()
            .unwrap()
            .insert(approval_request_id.to_string());
    }
}

#[async_trait]
impl LocalRuntime for MockRuntime {
    async fn start(&self, request: StartRequest) -> Result<(), String> {
        self.starts.lock().unwrap().push(request);
        self.start_result.lock().unwrap().clone()
    }

    async fn prompt(
        &self,
        conversation_id: &str,
        text: &str,
        images: Option<Vec<PromptImage>>,
    ) -> Result<(), String> {
        self.prompts.lock().unwrap().push((
            conversation_id.to_string(),
            text.to_string(),
            images.map(|items| items.len()).unwrap_or(0),
        ));
        self.prompt_result.lock().unwrap().clone()
    }

    async fn cancel(&self, conversation_id: &str) -> Result<(), String> {
        self.cancels
            .lock()
            .unwrap()
            .push(conversation_id.to_string());
        self.cancel_result.lock().unwrap().clone()
    }

    async fn approval_reply(
        &self,
        conversation_id: &str,
        approval_request_id: &str,
        confirmed: bool,
        remember: bool,
    ) -> runtime::PermissionReplyOutcome {
        self.replies.lock().unwrap().push((
            conversation_id.to_string(),
            approval_request_id.to_string(),
            confirmed,
            remember,
        ));
        let first = self
            .resolved
            .lock()
            .unwrap()
            .insert(approval_request_id.to_string());
        runtime::PermissionReplyOutcome {
            resolved: first,
            error: None,
        }
    }

    async fn configure(
        &self,
        conversation_id: &str,
        permission_mode: Option<PermissionMode>,
        web_search_enabled: Option<bool>,
    ) -> Result<bool, String> {
        self.configures.lock().unwrap().push((
            conversation_id.to_string(),
            permission_mode,
            web_search_enabled,
        ));
        Ok(true)
    }
}

fn setup() -> (
    Arc<LocalHostAdapter>,
    Arc<MockRuntime>,
    Arc<RecordingNotifier>,
) {
    let runtime = Arc::new(MockRuntime::new());
    let notifier = Arc::new(RecordingNotifier::default());
    let adapter = Arc::new(LocalHostAdapter::new(
        runtime.clone(),
        notifier.clone(),
        None,
    ));
    (adapter, runtime, notifier)
}

fn permission_event(request_id: &str, tool: &str, summary: &str) -> Value {
    json!({
        "conversationId": "conv-1",
        "requestId": request_id,
        "toolName": tool,
        "summary": summary,
        "timeoutMs": 60_000,
        "deviceTool": false,
        "canRemember": false,
    })
}

#[tokio::test]
async fn start_prompt_and_cancel_map_request_fields_and_replies() {
    let (adapter, runtime, _notifier) = setup();
    let ctx = context("controller-a");

    let start = adapter
        .handle_request(
            ctx.clone(),
            "session.start",
            json!({
                "conversationId": "conv-1",
                "instructions": "be brief",
                "model": "cottage-default",
                "reasoningEffort": "low",
            }),
        )
        .await
        .unwrap();
    assert_eq!(
        start,
        json!({"started": true, "hostKind": "local", "hostAlias": null})
    );
    assert_eq!(
        runtime.starts.lock().unwrap().as_slice(),
        &[StartRequest {
            conversation_id: "conv-1".into(),
            workspace_root: None,
            instructions: Some("be brief".into()),
            model: Some("cottage-default".into()),
            reasoning_effort: Some("low".into()),
            permission_mode: None,
            web_search_enabled: None,
        }]
    );

    let prompt = adapter
        .handle_request(
            ctx.clone(),
            "session.prompt",
            json!({"conversationId": "conv-1", "text": "hello"}),
        )
        .await
        .unwrap();
    assert_eq!(prompt, json!({"accepted": true}));
    assert_eq!(
        runtime.prompts.lock().unwrap().as_slice(),
        &[("conv-1".to_string(), "hello".to_string(), 0)]
    );

    let cancel = adapter
        .handle_request(
            ctx.clone(),
            "session.cancel",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    assert_eq!(cancel, json!({"cancelled": true}));
    assert_eq!(runtime.cancels.lock().unwrap().as_slice(), &["conv-1"]);
}

#[tokio::test]
async fn controller_workspace_root_is_rejected_and_blank_is_ignored() {
    let (adapter, runtime, _notifier) = setup();
    let ctx = context("controller-a");
    for root in [
        "/tmp/work",
        "/",
        "/etc",
        "/home/me",
        "relative",
        "../escape",
    ] {
        let error = adapter
            .handle_request(
                ctx.clone(),
                "session.start",
                json!({
                    "conversationId": "conv-1",
                    "workspaceRoot": root,
                }),
            )
            .await
            .expect_err("controller workspace root is refused");
        assert_eq!(error.code, "workspace_refused", "{root}");
    }
    assert!(runtime.starts.lock().unwrap().is_empty());

    adapter
        .handle_request(
            ctx,
            "session.start",
            json!({
                "conversationId": "conv-1",
                "workspaceRoot": "   ",
            }),
        )
        .await
        .expect("blank workspace root uses the app-managed workspace");
    let starts = runtime.starts.lock().unwrap().clone();
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0].workspace_root, None);
}

#[tokio::test]
async fn start_and_configure_map_remote_capability_fields() {
    let (adapter, runtime, _notifier) = setup();
    let ctx = context("controller-a");
    adapter
        .handle_request(
            ctx.clone(),
            "session.start",
            json!({
                "conversationId": "conv-1",
                "permissionMode": "full",
                "webSearchEnabled": true,
            }),
        )
        .await
        .unwrap();
    let starts = runtime.starts.lock().unwrap().clone();
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0].permission_mode, Some(PermissionMode::Full));
    assert_eq!(starts[0].web_search_enabled, Some(true));

    let configured = adapter
        .handle_request(
            ctx,
            "session.configure",
            json!({
                "conversationId": "conv-1",
                "permissionMode": "auto",
                "webSearchEnabled": false,
            }),
        )
        .await
        .unwrap();
    assert_eq!(configured, json!({"configured": true}));
    assert_eq!(
        runtime.configures.lock().unwrap().as_slice(),
        &[(
            "conv-1".to_string(),
            Some(PermissionMode::Auto),
            Some(false),
        )]
    );
}

#[tokio::test]
async fn start_failure_returns_ok_false_with_error_code_and_message() {
    let (adapter, runtime, _notifier) = setup();
    runtime.fail_start("agent-not-configured");
    let error = adapter
        .handle_request(
            context("controller-a"),
            "session.start",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "agent-not-configured");
    assert_eq!(error.message, "The agent is not configured on this build.");
}

#[tokio::test]
async fn list_and_snapshot_report_contract_shapes_and_status() {
    let (adapter, _runtime, _notifier) = setup();
    let ctx = context("controller-a");
    adapter
        .handle_request(
            ctx.clone(),
            "session.start",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();

    let list = adapter
        .handle_request(ctx.clone(), "sessions.list", json!({}))
        .await
        .unwrap();
    assert_eq!(
        list,
        json!({
            "sessions": [{
                "conversationId": "conv-1",
                "title": "conv-1",
                "status": "idle",
                "hostKind": "local",
                "hostAlias": null,
                "projectId": null,
            }]
        })
    );

    let empty = adapter
        .handle_request(
            ctx.clone(),
            "session.snapshot",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    assert_eq!(empty["status"], "idle");
    assert_eq!(empty["hostKind"], "local");
    assert_eq!(empty["hostAlias"], Value::Null);
    assert_eq!(empty["seq"], 0);
    assert_eq!(empty["truncated"], false);
    assert_eq!(empty["events"], json!([]));
    assert_eq!(empty["pendingApprovals"], json!([]));

    // 205 events keep the last 200 and flag the cut.
    for index in 0..205 {
        adapter.record_agent_event_sync(
            "conv-1",
            "delta",
            json!({"conversationId": "conv-1", "text": format!("d{index}")}),
        );
    }
    let snapshot = adapter
        .handle_request(
            ctx.clone(),
            "session.snapshot",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    let events = snapshot["events"].as_array().unwrap();
    assert_eq!(events.len(), MAX_SNAPSHOT_EVENTS);
    assert_eq!(events[0]["text"], "d5");
    assert_eq!(events[0]["kind"], "delta");
    assert_eq!(events[199]["text"], "d204");
    assert_eq!(snapshot["seq"], 205);
    assert_eq!(snapshot["truncated"], true);
    assert_eq!(snapshot["status"], "running");

    // A short conversation is not marked truncated.
    adapter
        .handle_request(
            ctx.clone(),
            "session.start",
            json!({"conversationId": "conv-2"}),
        )
        .await
        .unwrap();
    for index in 0..3 {
        adapter.record_agent_event_sync(
            "conv-2",
            "delta",
            json!({"conversationId": "conv-2", "text": format!("x{index}")}),
        );
    }
    adapter.record_agent_event_sync(
        "conv-1",
        "settled",
        json!({"conversationId": "conv-1", "sessionId": "ses_1", "aborted": false}),
    );
    let short = adapter
        .handle_request(
            ctx.clone(),
            "session.snapshot",
            json!({"conversationId": "conv-2"}),
        )
        .await
        .unwrap();
    assert_eq!(short["seq"], 3);
    assert_eq!(short["truncated"], false);
    assert_eq!(short["events"].as_array().unwrap().len(), 3);
    let settled = adapter
        .handle_request(
            ctx.clone(),
            "session.snapshot",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    assert_eq!(settled["status"], "idle");
    assert_eq!(settled["seq"], 206);
}

#[tokio::test]
async fn snapshot_lists_pending_approvals_while_waiting() {
    let (adapter, _runtime, notifier) = setup();
    let ctx = context("controller-a");
    adapter
        .handle_request(
            ctx.clone(),
            "session.start",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    adapter
        .record_agent_event(
            "conv-1",
            "permission",
            permission_event("perm_7", "write_file", "Write a.txt"),
        )
        .await;

    let snapshot = adapter
        .handle_request(
            ctx.clone(),
            "session.snapshot",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    assert_eq!(snapshot["status"], "needs_approval");
    assert_eq!(
        snapshot["pendingApprovals"],
        json!([{
            "approvalRequestId": "perm_7",
            "tool": "write_file",
            "summary": "Write a.txt",
            "options": ["once", "deny", "remember"],
        }])
    );
    let sent = notifier.take();
    assert!(sent.iter().any(|item| matches!(
        item,
        Sent::Approval { device_id, approval_request_id, tool, summary, options, .. }
            if device_id == "controller-a"
                && approval_request_id == "perm_7"
                && tool == "write_file"
                && summary == "Write a.txt"
                && options == &vec!["once".to_string(), "deny".to_string(), "remember".to_string()]
    )));
    assert!(sent.iter().any(|item| matches!(
        item,
        Sent::State {
            status: SessionStatus::NeedsApproval,
            ..
        }
    )));
}

#[tokio::test]
async fn events_go_only_to_controllers_attached_to_that_conversation() {
    let (adapter, _runtime, _notifier) = setup();
    adapter
        .handle_request(
            context("controller-a"),
            "session.start",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    adapter
        .handle_request(
            context("controller-b"),
            "session.start",
            json!({"conversationId": "conv-2"}),
        )
        .await
        .unwrap();

    let first = adapter.record_agent_event_sync(
        "conv-1",
        "delta",
        json!({"conversationId": "conv-1", "text": "only a"}),
    );
    assert!(first.iter().all(|item| match item {
        Outbound::SessionEvent { device_id, .. }
        | Outbound::State { device_id, .. }
        | Outbound::ApprovalRequest { device_id, .. }
        | Outbound::ApprovalResolved { device_id, .. } => device_id == "controller-a",
    }));
    assert!(first
        .iter()
        .any(|item| matches!(item, Outbound::SessionEvent { device_id, event_seq, .. } if device_id == "controller-a" && *event_seq == 1)));

    // Snapshot attaches controller-b to conv-1.
    adapter
        .handle_request(
            context("controller-b"),
            "session.snapshot",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    let second = adapter.record_agent_event_sync(
        "conv-1",
        "delta",
        json!({"conversationId": "conv-1", "text": "both"}),
    );
    let mut recipients: Vec<String> = second
        .iter()
        .filter_map(|item| match item {
            Outbound::SessionEvent { device_id, .. } => Some(device_id.clone()),
            _ => None,
        })
        .collect();
    recipients.sort();
    assert_eq!(recipients, vec!["controller-a", "controller-b"]);
}

#[tokio::test]
async fn approval_first_reply_wins_and_late_controller_gets_already_resolved() {
    let (adapter, runtime, notifier) = setup();
    adapter
        .handle_request(
            context("controller-a"),
            "session.start",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    adapter
        .handle_request(
            context("controller-b"),
            "session.start",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    adapter
        .record_agent_event(
            "conv-1",
            "permission",
            permission_event("perm_1", "write_file", "Write a.txt"),
        )
        .await;
    notifier.take();

    let first = adapter
        .handle_request(
            context("controller-a"),
            "session.approval_reply",
            json!({
                "conversationId": "conv-1",
                "approvalRequestId": "perm_1",
                "confirmed": true,
                "remember": true,
            }),
        )
        .await
        .unwrap();
    assert_eq!(first, json!({"ok": true}));
    assert_eq!(
        runtime.replies.lock().unwrap().as_slice(),
        &[("conv-1".to_string(), "perm_1".to_string(), true, true)]
    );
    let sent = notifier.take();
    assert!(sent.contains(&Sent::Resolved {
        device_id: "controller-a".into(),
        conversation_id: "conv-1".into(),
        approval_request_id: "perm_1".into(),
        confirmed: true,
    }));
    assert!(sent.contains(&Sent::Resolved {
        device_id: "controller-b".into(),
        conversation_id: "conv-1".into(),
        approval_request_id: "perm_1".into(),
        confirmed: true,
    }));
    assert!(sent.contains(&Sent::State {
        device_id: "controller-a".into(),
        conversation_id: "conv-1".into(),
        status: SessionStatus::Running,
    }));

    let late = adapter
        .handle_request(
            context("controller-b"),
            "session.approval_reply",
            json!({
                "conversationId": "conv-1",
                "approvalRequestId": "perm_1",
                "confirmed": false,
                "remember": false,
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(late.code, "already_resolved");
    assert!(notifier.take().is_empty(), "late reply broadcasts nothing");
}

#[tokio::test]
async fn host_ui_reply_resolves_before_a_late_controller_reply() {
    let (adapter, runtime, notifier) = setup();
    adapter
        .handle_request(
            context("controller-a"),
            "session.start",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    adapter
        .record_agent_event(
            "conv-1",
            "permission",
            permission_event("perm_9", "shell", "Run tests"),
        )
        .await;
    notifier.take();

    // The local UI answered first; the runtime already consumed the request
    // and the adapter mirrors the resolution to controllers.
    runtime.pre_resolve("perm_9");
    let outbound = adapter.on_permission_resolved_sync("conv-1", "perm_9", false);
    adapter.publish(outbound).await;
    let sent = notifier.take();
    assert!(sent.contains(&Sent::Resolved {
        device_id: "controller-a".into(),
        conversation_id: "conv-1".into(),
        approval_request_id: "perm_9".into(),
        confirmed: false,
    }));
    assert!(sent.contains(&Sent::State {
        device_id: "controller-a".into(),
        conversation_id: "conv-1".into(),
        status: SessionStatus::Running,
    }));

    let late = adapter
        .handle_request(
            context("controller-a"),
            "session.approval_reply",
            json!({
                "conversationId": "conv-1",
                "approvalRequestId": "perm_9",
                "confirmed": true,
                "remember": false,
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(late.code, "already_resolved");
    assert!(notifier.take().is_empty());
}

#[tokio::test]
async fn cancel_clears_pending_approvals_and_stops_the_session() {
    let (adapter, runtime, notifier) = setup();
    let ctx = context("controller-a");
    adapter
        .handle_request(
            ctx.clone(),
            "session.start",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    adapter
        .record_agent_event(
            "conv-1",
            "permission",
            permission_event("perm_3", "write_file", "Write b.txt"),
        )
        .await;
    notifier.take();

    let cancel = adapter
        .handle_request(
            ctx.clone(),
            "session.cancel",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    assert_eq!(cancel, json!({"cancelled": true}));
    assert_eq!(runtime.cancels.lock().unwrap().as_slice(), &["conv-1"]);
    let sent = notifier.take();
    assert!(sent.contains(&Sent::Resolved {
        device_id: "controller-a".into(),
        conversation_id: "conv-1".into(),
        approval_request_id: "perm_3".into(),
        confirmed: false,
    }));
    assert!(sent.contains(&Sent::State {
        device_id: "controller-a".into(),
        conversation_id: "conv-1".into(),
        status: SessionStatus::Stopped,
    }));

    let snapshot = adapter
        .handle_request(ctx, "session.snapshot", json!({"conversationId": "conv-1"}))
        .await
        .unwrap();
    assert_eq!(snapshot["status"], "stopped");
    assert_eq!(snapshot["pendingApprovals"], json!([]));
}

#[tokio::test]
async fn error_and_abort_set_failed_and_stopped_statuses() {
    let (adapter, _runtime, _notifier) = setup();
    adapter
        .handle_request(
            context("controller-a"),
            "session.start",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    adapter.record_agent_event_sync(
        "conv-1",
        "error",
        json!({
            "conversationId": "conv-1",
            "sessionId": "ses_1",
            "code": "agent-provider-unavailable",
            "message": "down",
        }),
    );
    adapter.record_agent_event_sync(
        "conv-1",
        "settled",
        json!({"conversationId": "conv-1", "sessionId": "ses_1", "aborted": false}),
    );
    let snapshot = adapter
        .handle_request(
            context("controller-a"),
            "session.snapshot",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    assert_eq!(snapshot["status"], "failed");

    adapter.record_agent_event_sync(
        "conv-1",
        "settled",
        json!({"conversationId": "conv-1", "sessionId": "ses_1", "aborted": true}),
    );
    let snapshot = adapter
        .handle_request(
            context("controller-a"),
            "session.snapshot",
            json!({"conversationId": "conv-1"}),
        )
        .await
        .unwrap();
    assert_eq!(snapshot["status"], "stopped");
}

#[tokio::test]
async fn untracked_conversation_and_ssh_alias_are_unsupported() {
    let (adapter, runtime, _notifier) = setup();
    let ctx = context("controller-a");
    for (kind, payload) in [
        ("session.snapshot", json!({"conversationId": "missing-1"})),
        (
            "session.prompt",
            json!({"conversationId": "missing-1", "text": "hi"}),
        ),
        ("session.cancel", json!({"conversationId": "missing-1"})),
        (
            "session.approval_reply",
            json!({
                "conversationId": "missing-1",
                "approvalRequestId": "perm_1",
                "confirmed": true,
                "remember": false,
            }),
        ),
    ] {
        let error = adapter
            .handle_request(ctx.clone(), kind, payload)
            .await
            .unwrap_err();
        assert_eq!(error.code, "unsupported", "{kind}");
    }

    let error = adapter
        .handle_request(ctx.clone(), "session.snapshot", json!({}))
        .await
        .unwrap_err();
    assert_eq!(error.code, "invalid_payload");
    let error = adapter
        .handle_request(ctx.clone(), "sessions.list", json!("not-an-object"))
        .await
        .unwrap_err();
    assert_eq!(error.code, "invalid_payload");
    let error = adapter
        .handle_request(
            ctx.clone(),
            "session.start",
            json!({"conversationId": "conv-1", "sshAlias": "prod"}),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "unsupported");
    assert!(runtime.starts.lock().unwrap().is_empty());

    let error = adapter
        .handle_request(ctx.clone(), "ssh.list", json!({}))
        .await
        .unwrap_err();
    assert_eq!(error.code, "unsupported");

    for (kind, payload) in [
        (
            "ssh.add",
            json!({"alias": "prod", "hostname": "prod.example.com"}),
        ),
        ("ssh.setup", json!({"alias": "prod"})),
    ] {
        let error = adapter
            .handle_request(ctx.clone(), kind, payload)
            .await
            .unwrap_err();
        assert_eq!(error.code, "unsupported", "{kind}");
    }
}

#[derive(Default)]
struct TestHubState {
    next: u64,
    conns: HashMap<u64, TestConn>,
}

struct TestConn {
    device: Option<String>,
    tx: mpsc::UnboundedSender<RelayEvent>,
}

#[derive(Default)]
struct TestHub {
    state: Mutex<TestHubState>,
}

impl TestHub {
    fn handle_text(&self, conn_id: u64, text: &str) {
        let Ok(value) = serde_json::from_str::<Value>(text) else {
            return;
        };
        match value.get("type").and_then(Value::as_str) {
            Some("hello") => self.handle_hello(conn_id, &value),
            Some("frame") => self.handle_frame(conn_id, &value),
            _ => {}
        }
    }

    fn handle_hello(&self, conn_id: u64, value: &Value) {
        let Some(device_id) = value.get("deviceId").and_then(Value::as_str) else {
            return;
        };
        let capabilities: HostCapabilities = value
            .get("capabilities")
            .cloned()
            .and_then(|caps| serde_json::from_value(caps).ok())
            .unwrap_or_default();
        let mut state = self.state.lock().unwrap();
        let Some(conn) = state.conns.get_mut(&conn_id) else {
            return;
        };
        conn.device = Some(device_id.to_string());
        let self_tx = conn.tx.clone();
        let mut online = Vec::new();
        let mut others = Vec::new();
        for (other_id, other) in &state.conns {
            if *other_id == conn_id {
                continue;
            }
            if let Some(id) = &other.device {
                online.push(json!({
                    "deviceId": id,
                    "capabilities": capabilities,
                }));
                others.push(other.tx.clone());
            }
        }
        let welcome = json!({
            "type": "welcome",
            "v": 1,
            "deviceId": device_id,
            "online": online,
        });
        let _ = self_tx.send(RelayEvent::Text(welcome.to_string()));
        let presence = json!({
            "type": "presence",
            "deviceId": device_id,
            "online": true,
            "capabilities": capabilities,
        });
        for tx in others {
            let _ = tx.send(RelayEvent::Text(presence.to_string()));
        }
    }

    fn handle_frame(&self, conn_id: u64, value: &Value) {
        let state = self.state.lock().unwrap();
        let Some(conn) = state.conns.get(&conn_id) else {
            return;
        };
        let Some(from) = conn.device.clone() else {
            return;
        };
        let self_tx = conn.tx.clone();
        let (Some(to), Some(id), Some(payload)) = (
            value.get("to").and_then(Value::as_str),
            value.get("id").and_then(Value::as_str),
            value.get("payload").and_then(Value::as_str),
        ) else {
            return;
        };
        let targets: Vec<_> = state
            .conns
            .values()
            .filter(|other| other.device.as_deref() == Some(to))
            .map(|other| other.tx.clone())
            .collect();
        let ok = !targets.is_empty();
        if ok {
            let frame = json!({
                "type": "frame",
                "from": from,
                "id": id,
                "payload": payload,
            });
            for tx in targets {
                let _ = tx.send(RelayEvent::Text(frame.to_string()));
            }
        }
        let ack = if ok {
            json!({"type": "frame.ack", "id": id, "ok": true})
        } else {
            json!({"type": "frame.ack", "id": id, "ok": false, "reason": "offline"})
        };
        let _ = self_tx.send(RelayEvent::Text(ack.to_string()));
    }
}

struct TestTransport {
    hub: Arc<TestHub>,
}

struct TestSender {
    hub: Arc<TestHub>,
    conn_id: u64,
}

#[async_trait]
impl RelaySender for TestSender {
    async fn send_text(&mut self, text: String) -> Result<(), ControlError> {
        self.hub.handle_text(self.conn_id, &text);
        Ok(())
    }

    async fn close(&mut self) {}
}

struct TestReceiver {
    rx: mpsc::UnboundedReceiver<RelayEvent>,
}

#[async_trait]
impl RelayReceiver for TestReceiver {
    async fn recv(&mut self) -> RelayEvent {
        self.rx.recv().await.unwrap_or(RelayEvent::Closed {
            code: None,
            reason: None,
        })
    }
}

#[async_trait]
impl RelayTransport for TestTransport {
    async fn connect(&self, _url: &str) -> Result<RelayChannel, ControlError> {
        let conn_id = {
            let mut state = self.hub.state.lock().unwrap();
            state.next += 1;
            state.next
        };
        let (tx, rx) = mpsc::unbounded_channel();
        self.hub
            .state
            .lock()
            .unwrap()
            .conns
            .insert(conn_id, TestConn { device: None, tx });
        Ok(RelayChannel {
            sender: Box::new(TestSender {
                hub: self.hub.clone(),
                conn_id,
            }),
            receiver: Box::new(TestReceiver { rx }),
        })
    }
}

struct FallbackAdapter {
    seen: Mutex<Vec<String>>,
}

#[async_trait]
impl HostAdapter for FallbackAdapter {
    fn capabilities(&self) -> HostCapabilities {
        HostCapabilities {
            host: true,
            agent: true,
            ssh: true,
            push: false,
        }
    }

    async fn handle_request(
        &self,
        _ctx: HostRequestContext,
        kind: &str,
        payload: Value,
    ) -> Result<Value, ControlError> {
        self.seen.lock().unwrap().push(kind.to_string());
        Ok(json!({"handledBy": "fallback", "kind": kind, "payload": payload}))
    }
}

async fn wait_for<F: Fn() -> bool>(condition: F) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        if condition() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(condition(), "condition timed out");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dispatch_falls_through_from_local_to_ssh_adapter_for_ssh_and_untracked() {
    let hub = Arc::new(TestHub::default());
    let events: Arc<dyn ControlEventSink> = Arc::new(NoEvents);
    let host_dir = tempfile::tempdir().unwrap();
    let controller_dir = tempfile::tempdir().unwrap();
    let host = ControlService::with_parts(
        Arc::new(TestTransport { hub: hub.clone() }),
        events.clone(),
        Some(host_dir.path().to_path_buf()),
    );
    let controller = ControlService::with_parts(
        Arc::new(TestTransport { hub: hub.clone() }),
        events,
        Some(controller_dir.path().to_path_buf()),
    );
    host.configure(ControlConfigureInput {
        relay_url: "wss://relay.example.test/control/v1".into(),
        token: "token-host".into(),
        device_id: "host".into(),
        user_id: "user-1".into(),
        push_url: None,
        proxy_url: None,
    })
    .unwrap();
    controller
        .configure(ControlConfigureInput {
            relay_url: "wss://relay.example.test/control/v1".into(),
            token: "token-controller".into(),
            device_id: "controller".into(),
            user_id: "user-1".into(),
            push_url: None,
            proxy_url: None,
        })
        .unwrap();
    let host_key = host.identity().unwrap().public_key;
    let controller_key = controller.identity().unwrap().public_key;
    host.set_peer_keys(vec![PeerKeyInput {
        device_id: "controller".into(),
        control_key: controller_key,
    }])
    .unwrap();
    controller
        .set_peer_keys(vec![PeerKeyInput {
            device_id: "host".into(),
            control_key: host_key,
        }])
        .unwrap();

    let runtime = Arc::new(MockRuntime::new());
    let notifier = Arc::new(RecordingNotifier::default());
    host.register_host_adapter(Arc::new(LocalHostAdapter::new(
        runtime.clone(),
        notifier,
        None,
    )));
    let fallback = Arc::new(FallbackAdapter {
        seen: Mutex::new(Vec::new()),
    });
    host.register_host_adapter(fallback.clone());

    host.connect().await.unwrap();
    controller.connect().await.unwrap();
    wait_for(|| {
        controller
            .status()
            .online
            .iter()
            .any(|peer| peer.device_id == "host")
            && host
                .status()
                .online
                .iter()
                .any(|peer| peer.device_id == "controller")
    })
    .await;

    let start = controller
        .request(
            "host",
            "session.start",
            json!({"conversationId": "conv-ssh-1", "sshAlias": "prod"}),
            Some(3000),
        )
        .await
        .unwrap();
    assert_eq!(start["handledBy"], "fallback");
    assert_eq!(start["kind"], "session.start");

    for (kind, payload) in [
        ("session.snapshot", json!({"conversationId": "conv-ssh-1"})),
        (
            "session.prompt",
            json!({"conversationId": "conv-ssh-1", "text": "run"}),
        ),
        ("session.cancel", json!({"conversationId": "conv-ssh-1"})),
        (
            "session.approval_reply",
            json!({
                "conversationId": "conv-ssh-1",
                "approvalRequestId": "perm_1",
                "confirmed": true,
                "remember": false,
            }),
        ),
    ] {
        let result = controller
            .request("host", kind, payload, Some(3000))
            .await
            .unwrap();
        assert_eq!(result["handledBy"], "fallback", "{kind}");
        assert_eq!(result["kind"], kind);
    }
    assert_eq!(
        fallback.seen.lock().unwrap().as_slice(),
        &[
            "session.start",
            "session.snapshot",
            "session.prompt",
            "session.cancel",
            "session.approval_reply"
        ]
    );

    // Local conversations stay on the first adapter.
    let local_start = controller
        .request(
            "host",
            "session.start",
            json!({"conversationId": "conv-local-1"}),
            Some(3000),
        )
        .await
        .unwrap();
    assert_eq!(
        local_start,
        json!({"started": true, "hostKind": "local", "hostAlias": null})
    );
    let local_snapshot = controller
        .request(
            "host",
            "session.snapshot",
            json!({"conversationId": "conv-local-1"}),
            Some(3000),
        )
        .await
        .unwrap();
    assert_eq!(local_snapshot["hostKind"], "local");
    assert_eq!(local_snapshot["status"], "idle");
    assert_eq!(runtime.starts.lock().unwrap().len(), 1);
    assert_eq!(fallback.seen.lock().unwrap().len(), 5);

    host.disconnect();
    controller.disconnect();
}
