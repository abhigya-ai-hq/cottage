//! The confirmation bridge between Pi and the webview.
//!
//! Pi asks its host to confirm a tool call. Here that becomes one
//! `agent://permission` event and a wait for `agent_permission_reply`. Every
//! wait ends: a reply, the dialog's timeout, or the run's cancellation. All
//! three answer, and only a reply can answer yes.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use pi_coding_agent::extensions::{DialogOptions, ExtensionUi, NotifyLevel};
use tokio::sync::oneshot;

use crate::agent::events::{AgentEmitter, AgentEventPayload, NoticePayload, PermissionPayload};
use crate::agent::policy::PERMISSION_TIMEOUT_MS;

/// One confirmation a conversation is waiting for: where the answer goes, the
/// exact tool name a remembered grant would be keyed by, and whether this
/// device may remember it at all.
struct Waiting {
    sender: oneshot::Sender<bool>,
    tool_name: String,
    rememberable: bool,
}

/// The confirmations a conversation is waiting for, and the tools it has
/// allowed for the rest of the chat.
///
/// A grant is one exact tool name for one conversation, held in memory only.
/// It is never written to disk, logged, or sent over an event.
pub struct PendingPermissions {
    next: AtomicU64,
    waiting: Mutex<HashMap<String, HashMap<String, Waiting>>>,
    grants: Mutex<HashMap<String, HashSet<String>>>,
}

impl Default for PendingPermissions {
    fn default() -> Self {
        Self::new()
    }
}

impl PendingPermissions {
    pub fn new() -> Self {
        Self {
            next: AtomicU64::new(1),
            waiting: Mutex::new(HashMap::new()),
            grants: Mutex::new(HashMap::new()),
        }
    }

    /// Reserve a request id and the channel its answer arrives on. The tool
    /// name and whether this device can remember it travel with the request,
    /// so a confirmed reply never trusts the caller to name either again.
    ///
    /// Only a device tool is rememberable: the device list is what the policy
    /// gate reads back, and a file write or a connector write is not in it.
    pub fn register(
        &self,
        conversation_id: &str,
        tool_name: &str,
        rememberable: bool,
    ) -> (String, oneshot::Receiver<bool>) {
        let request_id = format!("perm_{}", self.next.fetch_add(1, Ordering::Relaxed));
        let (sender, receiver) = oneshot::channel();
        self.waiting
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entry(conversation_id.to_string())
            .or_default()
            .insert(
                request_id.clone(),
                Waiting {
                    sender,
                    tool_name: tool_name.to_string(),
                    rememberable,
                },
            );
        (request_id, receiver)
    }

    /// Answer one request. A request that already timed out or was cancelled
    /// answers `false` here and is gone.
    ///
    /// Only a yes that asked to be remembered grants the tool. A denied reply
    /// never grants, whatever `remember` says.
    pub fn resolve(
        &self,
        conversation_id: &str,
        request_id: &str,
        confirmed: bool,
        remember: bool,
    ) -> bool {
        self.resolve_remembering(conversation_id, request_id, confirmed, remember, |_| true)
    }

    /// Answer one request, handing the tool name to `remembered` when the
    /// answer is a yes that asked to be remembered for this device.
    ///
    /// `remembered` answers whether this device accepted the name. Only then is
    /// the tool granted for the conversation, so a list that is full leaves the
    /// tool answering this request alone instead of quietly becoming a chat
    /// grant the device list never held.
    ///
    /// The grant is recorded only once the answer is delivered, so a request
    /// whose wait already ended is never granted, and a reply that never
    /// arrives cannot widen permission on its way out. The save still runs
    /// inside this call, before the command returns, so a caller that persists
    /// the grant has done so before the webview asks again.
    pub fn resolve_remembering<F: FnOnce(&str) -> bool>(
        &self,
        conversation_id: &str,
        request_id: &str,
        confirmed: bool,
        remember: bool,
        remembered: F,
    ) -> bool {
        let waiting = self
            .waiting
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get_mut(conversation_id)
            .and_then(|pending| pending.remove(request_id));
        match waiting {
            Some(waiting) => {
                // A wait that already ended has no receiver left, so this late
                // reply answers nothing and grants nothing.
                let delivered = waiting.sender.send(confirmed).is_ok();
                if delivered
                    && confirmed
                    && remember
                    && waiting.rememberable
                    && remembered(&waiting.tool_name)
                {
                    self.grant(conversation_id, &waiting.tool_name);
                }
                delivered
            }
            None => false,
        }
    }

    /// Allow one exact tool name for the rest of a conversation's chat.
    pub fn grant(&self, conversation_id: &str, tool_name: &str) {
        self.grants
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entry(conversation_id.to_string())
            .or_default()
            .insert(tool_name.to_string());
    }

    /// True when this exact tool name was allowed for this conversation.
    pub fn is_granted(&self, conversation_id: &str, tool_name: &str) -> bool {
        self.grants
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(conversation_id)
            .is_some_and(|tools| tools.contains(tool_name))
    }

    /// Drop one tool's grant in every conversation, so a revoke from settings
    /// reaches a chat that has already answered. Without this a running session
    /// keeps its own yes and the revoke looks like it did nothing.
    pub fn revoke_everywhere(&self, tool_name: &str) {
        self.grants
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .retain(|_, tools| {
                tools.remove(tool_name);
                !tools.is_empty()
            });
    }

    /// Drop every grant in every conversation.
    pub fn clear_all(&self) {
        self.grants
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
    }

    /// Drop every grant a conversation holds, so the next call asks again.
    pub fn clear(&self, conversation_id: &str) {
        self.grants
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(conversation_id);
    }

    /// Answer every pending request for a conversation with `false`, as a
    /// cancel does.
    pub fn deny_all(&self, conversation_id: &str) {
        let pending = self
            .waiting
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(conversation_id);
        if let Some(pending) = pending {
            for (_, waiting) in pending {
                let _ = waiting.sender.send(false);
            }
        }
    }

    /// The ids a conversation is waiting for, oldest first.
    #[cfg(test)]
    pub fn request_ids(&self, conversation_id: &str) -> Vec<String> {
        let mut ids: Vec<String> = self
            .waiting
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(conversation_id)
            .map(|pending| pending.keys().cloned().collect())
            .unwrap_or_default();
        ids.sort();
        ids
    }
}

/// The Pi interface that asks the webview.
pub struct BridgeExtensionUi {
    emitter: Arc<dyn AgentEmitter>,
    conversation_id: String,
    pending: Arc<PendingPermissions>,
    /// The device tools that ask, by exact name. Only these can be remembered
    /// for the device; a silent action never reaches this bridge, and every
    /// other ask is this request only.
    rememberable_tools: Arc<HashSet<String>>,
}

impl BridgeExtensionUi {
    pub fn new(
        emitter: Arc<dyn AgentEmitter>,
        conversation_id: impl Into<String>,
        pending: Arc<PendingPermissions>,
        rememberable_tools: Arc<HashSet<String>>,
    ) -> Self {
        Self {
            emitter,
            conversation_id: conversation_id.into(),
            pending,
            rememberable_tools,
        }
    }
}

#[async_trait]
impl ExtensionUi for BridgeExtensionUi {
    fn has_ui(&self) -> bool {
        true
    }

    fn notify(&self, message: &str, level: NotifyLevel) {
        // A notice is diagnostics in the log and one transient banner in the
        // webview. Keep it out of the transcript and out of the webview's
        // history rows: the reader dismisses it, and a reload is not owed it.
        log::debug!("agent notice ({level:?}): {message}");
        let level = match level {
            NotifyLevel::Info => "info",
            NotifyLevel::Warning => "warning",
            NotifyLevel::Error => "error",
        };
        self.emitter.emit(AgentEventPayload::Notice(NoticePayload {
            conversation_id: self.conversation_id.clone(),
            message: message.to_string(),
            level: level.to_string(),
        }));
    }

    async fn confirm(&self, title: &str, message: &str, dialog: &DialogOptions) -> bool {
        // A device tool this chat already allowed answers itself. No request is
        // registered and no event is emitted, so the reader is not asked twice.
        // Settings clears that answer when it revokes the device grant.
        if self.rememberable_tools.contains(title)
            && self.pending.is_granted(&self.conversation_id, title)
        {
            return true;
        }

        let rememberable = self.rememberable_tools.contains(title);
        let (request_id, receiver) =
            self.pending
                .register(&self.conversation_id, title, rememberable);
        let timeout_ms = dialog.timeout_ms.unwrap_or(PERMISSION_TIMEOUT_MS).max(1);

        self.emitter
            .emit(AgentEventPayload::Permission(PermissionPayload {
                conversation_id: self.conversation_id.clone(),
                request_id: request_id.clone(),
                tool_name: title.to_string(),
                summary: message.to_string(),
                timeout_ms,
                device_tool: rememberable,
                can_remember: rememberable,
            }));

        let cancel = dialog.cancel.clone();
        let wait_for_cancel = async move {
            match cancel {
                Some(token) => token.cancelled().await,
                // Nothing cancels it: this branch never resolves.
                None => std::future::pending::<()>().await,
            }
        };

        let confirmed = tokio::select! {
            answer = receiver => answer.unwrap_or(false),
            _ = tokio::time::sleep(Duration::from_millis(timeout_ms)) => false,
            _ = wait_for_cancel => false,
        };

        // A timeout or a cancel leaves the sender in the map; drop it so a
        // late reply cannot answer a second caller.
        if !confirmed {
            let _ = self
                .pending
                .resolve(&self.conversation_id, &request_id, false, false);
        }
        confirmed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    use crate::agent::events::RecordingEmitter;
    use crate::agent::grants::DeviceGrants;
    use crate::agent::policy::{decide_with_tools, Decision, DeviceToolPolicy, ToolApproval};

    fn ui() -> (
        Arc<RecordingEmitter>,
        BridgeExtensionUi,
        Arc<PendingPermissions>,
    ) {
        let recorder = Arc::new(RecordingEmitter::new());
        let pending = Arc::new(PendingPermissions::new());
        let ui = BridgeExtensionUi::new(
            recorder.clone(),
            "conversation",
            pending.clone(),
            Arc::new(HashSet::new()),
        );
        (recorder, ui, pending)
    }

    /// A session whose device manifest carries `tool`.
    fn device_ui(
        tool: &str,
    ) -> (
        Arc<RecordingEmitter>,
        BridgeExtensionUi,
        Arc<PendingPermissions>,
    ) {
        let recorder = Arc::new(RecordingEmitter::new());
        let pending = Arc::new(PendingPermissions::new());
        let rememberable_tools = Arc::new(HashSet::from([tool.to_string()]));
        let ui = BridgeExtensionUi::new(
            recorder.clone(),
            "conversation",
            pending.clone(),
            rememberable_tools,
        );
        (recorder, ui, pending)
    }

    #[test]
    fn a_notice_reaches_the_webview_as_a_notice_event() {
        let (recorder, ui, _pending) = ui();
        ui.notify(
            "Bash is unavailable: no sandbox backend is available",
            NotifyLevel::Warning,
        );

        let events = recorder.take();
        assert_eq!(events.len(), 1, "one notice, one event");
        match &events[0] {
            AgentEventPayload::Notice(payload) => {
                assert_eq!(payload.conversation_id, "conversation");
                assert_eq!(payload.level, "warning");
                assert_eq!(
                    payload.message,
                    "Bash is unavailable: no sandbox backend is available"
                );
            }
            other => panic!("expected a notice, got {other:?}"),
        }
        assert_eq!(events[0].name(), crate::agent::events::EVENT_NOTICE);
    }

    #[tokio::test]
    async fn a_reply_answers_the_confirmation_and_the_event_names_the_request() {
        let (recorder, ui, pending) = ui();
        let pending_for_reply = pending.clone();
        tokio::spawn(async move {
            loop {
                let ids = pending_for_reply.request_ids("conversation");
                if let Some(request) = ids.first() {
                    pending_for_reply.resolve("conversation", request, true, false);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        });

        let confirmed = ui
            .confirm(
                "write",
                "write notes.txt (2 bytes)",
                &DialogOptions {
                    cancel: None,
                    timeout_ms: Some(1_000),
                },
            )
            .await;
        assert!(confirmed);

        let events = recorder.take();
        let permission = events
            .iter()
            .find_map(|event| match event {
                AgentEventPayload::Permission(payload) => Some(payload.clone()),
                _ => None,
            })
            .expect("a permission event is emitted");
        assert_eq!(permission.tool_name, "write");
        assert_eq!(permission.summary, "write notes.txt (2 bytes)");
        assert_eq!(permission.timeout_ms, 1_000);
        assert!(permission.request_id.starts_with("perm_"));
        // A file write is this request only: the device list never holds it.
        assert!(!permission.device_tool);
    }

    #[tokio::test]
    async fn the_event_says_whether_this_device_can_keep_the_answer() {
        let (recorder, ui, _pending) = device_ui("alarm_set");
        let _ = ui
            .confirm(
                "alarm_set",
                "Set an alarm, hour 7",
                &DialogOptions {
                    cancel: None,
                    timeout_ms: Some(10),
                },
            )
            .await;

        let permission = recorder
            .take()
            .into_iter()
            .find_map(|event| match event {
                AgentEventPayload::Permission(payload) => Some(payload),
                _ => None,
            })
            .expect("a permission event is emitted");
        assert!(permission.device_tool);
        assert_eq!(permission.tool_name, "alarm_set");
    }

    #[tokio::test]
    async fn a_granted_tool_answers_without_asking_again() {
        let (recorder, ui, pending) = device_ui("alarm_set");
        pending.grant("conversation", "alarm_set");

        // A 1ms timeout makes this a proof of immediacy: a request that was
        // actually registered and then waited on would come back denied.
        let confirmed = ui
            .confirm(
                "alarm_set",
                "Set an alarm",
                &DialogOptions {
                    cancel: None,
                    timeout_ms: Some(1),
                },
            )
            .await;

        assert!(confirmed);
        // No request was registered and no permission event was emitted.
        assert!(pending.request_ids("conversation").is_empty());
        assert!(recorder.take().is_empty());
    }

    #[tokio::test]
    async fn the_same_tool_in_another_conversation_still_asks() {
        let recorder = Arc::new(RecordingEmitter::new());
        let pending = Arc::new(PendingPermissions::new());
        let devices = Arc::new(HashSet::from(["alarm_set".to_string()]));
        let allowed = BridgeExtensionUi::new(
            recorder.clone(),
            "conversation",
            pending.clone(),
            devices.clone(),
        );
        let other = BridgeExtensionUi::new(recorder.clone(), "other", pending.clone(), devices);
        pending.grant("conversation", "alarm_set");

        assert!(
            allowed
                .confirm(
                    "alarm_set",
                    "Set an alarm",
                    &DialogOptions {
                        cancel: None,
                        timeout_ms: Some(1),
                    },
                )
                .await
        );

        let denied = other
            .confirm(
                "alarm_set",
                "Set an alarm",
                &DialogOptions {
                    cancel: None,
                    timeout_ms: Some(1),
                },
            )
            .await;
        assert!(!denied);

        let events = recorder.take();
        assert_eq!(events.len(), 1, "only the other conversation asked");
        match &events[0] {
            AgentEventPayload::Permission(payload) => {
                assert_eq!(payload.conversation_id, "other");
                assert_eq!(payload.tool_name, "alarm_set");
            }
            other => panic!("expected a permission event, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_different_tool_in_the_same_conversation_still_asks() {
        let (recorder, ui, pending) = device_ui("alarm_set");
        pending.grant("conversation", "alarm_set");

        let confirmed = ui
            .confirm(
                "torch_set",
                "edit notes.txt",
                &DialogOptions {
                    cancel: None,
                    timeout_ms: Some(1),
                },
            )
            .await;

        assert!(!confirmed);
        let events = recorder.take();
        assert_eq!(events.len(), 1);
        match &events[0] {
            AgentEventPayload::Permission(payload) => assert_eq!(payload.tool_name, "torch_set"),
            other => panic!("expected a permission event, got {other:?}"),
        }
        // The unrelated tool was not granted by asking.
        assert!(!pending.is_granted("conversation", "torch_set"));
    }

    #[test]
    fn only_a_remembered_reply_to_a_device_tool_grants() {
        let pending = PendingPermissions::new();

        let (id, receiver) = pending.register("conversation", "alarm_set", true);
        assert!(pending.resolve("conversation", &id, true, false));
        drop(receiver);
        assert!(!pending.is_granted("conversation", "alarm_set"));

        let (id, receiver) = pending.register("conversation", "alarm_set", true);
        assert!(pending.resolve("conversation", &id, false, true));
        drop(receiver);
        assert!(!pending.is_granted("conversation", "alarm_set"));

        // A remember on a name the device cannot keep grants nothing: a file
        // write is the workspace's, not the device list's.
        let (id, receiver) = pending.register("conversation", "write", false);
        assert!(pending.resolve("conversation", &id, true, true));
        drop(receiver);
        assert!(!pending.is_granted("conversation", "write"));

        let (id, receiver) = pending.register("conversation", "torch_set", true);
        assert!(pending.resolve("conversation", &id, true, true));
        drop(receiver);
        assert!(pending.is_granted("conversation", "torch_set"));
        // A grant never widens to another conversation or another tool.
        assert!(!pending.is_granted("other", "torch_set"));
        assert!(!pending.is_granted("conversation", "alarm_set"));
    }

    #[test]
    fn a_remembered_reply_is_written_to_the_device_list() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(crate::agent::grants::GRANTS_FILE);
        let pending = PendingPermissions::new();
        let (id, receiver) = pending.register("conversation", "message_compose", true);
        let mut grants = DeviceGrants::default();

        assert!(
            pending.resolve_remembering("conversation", &id, true, true, |tool| {
                assert!(grants.grant(tool));
                grants.save(&path).unwrap();
                true
            })
        );
        drop(receiver);

        assert!(DeviceGrants::load(&path).allows("message_compose"));
        assert!(pending.is_granted("conversation", "message_compose"));
    }

    #[test]
    fn a_device_list_that_refuses_the_name_grants_the_chat_nothing() {
        let pending = PendingPermissions::new();
        let (id, receiver) = pending.register("conversation", "message_compose", true);

        // A full list answers `false`, which is the moment a remembered yes
        // must stop widening: the tool keeps this request's answer only.
        assert!(
            pending.resolve_remembering("conversation", &id, true, true, |_| false),
            "the tool is answered whatever the list does"
        );
        drop(receiver);

        assert!(!pending.is_granted("conversation", "message_compose"));
    }

    #[test]
    fn a_save_that_fails_still_answers_and_keeps_the_grant_for_this_run() {
        let dir = tempfile::tempdir().unwrap();
        let blocked = dir.path().join("blocked");
        std::fs::write(&blocked, "not a directory").unwrap();
        let pending = PendingPermissions::new();
        let (id, receiver) = pending.register("conversation", "message_compose", true);
        let mut grants = DeviceGrants::default();

        let answered = pending.resolve_remembering("conversation", &id, true, true, |tool| {
            let accepted = grants.grant(tool);
            assert!(grants.save(&blocked.join("agent-grants.json")).is_err());
            accepted
        });
        drop(receiver);

        assert!(answered, "the tool is answered whatever the disk does");
        assert!(grants.allows("message_compose"));
        // The change stayed in memory, so the chat is granted too.
        assert!(pending.is_granted("conversation", "message_compose"));
    }

    #[test]
    fn a_reply_for_a_tool_the_device_cannot_keep_persists_nothing() {
        let pending = PendingPermissions::new();
        let (id, receiver) = pending.register("conversation", "write", false);
        let mut remembered: Vec<String> = Vec::new();

        assert!(
            pending.resolve_remembering("conversation", &id, true, true, |tool| {
                remembered.push(tool.to_string());
                true
            })
        );
        drop(receiver);

        assert!(remembered.is_empty());
        assert!(!pending.is_granted("conversation", "write"));
    }

    #[tokio::test]
    async fn revoking_a_device_grant_stops_a_running_conversation() {
        use crate::agent::runtime::revoke_grant;

        let (recorder, ui, pending) = device_ui("alarm_set");
        let devices = [DeviceToolPolicy {
            name: "alarm_set".to_string(),
            label: "Set an alarm".to_string(),
            approval: ToolApproval::Ask,
            keys: vec!["hour".to_string()],
        }];
        let input = serde_json::json!({ "hour": 7 });
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(crate::agent::grants::GRANTS_FILE);
        let grants = std::sync::Mutex::new(DeviceGrants::default());
        assert!(grants.lock().unwrap().grant("alarm_set"));

        // Before the revoke the gate skips the prompt, and the chat holds the
        // answer that made it skip.
        assert_eq!(
            decide_with_tools(
                Path::new("."),
                true,
                &devices,
                &[],
                &grants.lock().unwrap(),
                "alarm_set",
                &input
            ),
            Decision::Allow {
                input: input.clone()
            }
        );
        pending.grant("conversation", "alarm_set");

        // The revoke command's own body, not the two calls it makes: dropping
        // either half here leaves a store that says the tool is still allowed.
        revoke_grant(pending.as_ref(), &grants, &path, "alarm_set").unwrap();
        assert!(!grants.lock().unwrap().allows("alarm_set"));
        assert!(!DeviceGrants::load(&path).allows("alarm_set"), "written");

        // The gate asks again, and the chat asks instead of answering itself.
        assert!(matches!(
            decide_with_tools(
                Path::new("."),
                true,
                &devices,
                &[],
                &grants.lock().unwrap(),
                "alarm_set",
                &input
            ),
            Decision::Ask { .. }
        ));
        assert!(!pending.is_granted("conversation", "alarm_set"));
        let confirmed = ui
            .confirm(
                "alarm_set",
                "Set an alarm, hour 7",
                &DialogOptions {
                    cancel: None,
                    timeout_ms: Some(1),
                },
            )
            .await;
        assert!(!confirmed);
        assert_eq!(recorder.take().len(), 1, "the second call asked");
    }

    #[tokio::test]
    async fn clearing_every_grant_stops_a_running_conversation() {
        use crate::agent::runtime::clear_grants;

        let (recorder, ui, pending) = device_ui("alarm_set");
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(crate::agent::grants::GRANTS_FILE);
        let grants = std::sync::Mutex::new(DeviceGrants::default());
        assert!(grants.lock().unwrap().grant("alarm_set"));
        pending.grant("conversation", "alarm_set");

        // The clear command's own body, so removing either half fails here.
        clear_grants(pending.as_ref(), &grants, &path).unwrap();
        assert!(grants.lock().unwrap().names().is_empty());
        assert!(DeviceGrants::load(&path).names().is_empty(), "written");

        let confirmed = ui
            .confirm(
                "alarm_set",
                "Set an alarm",
                &DialogOptions {
                    cancel: None,
                    timeout_ms: Some(1),
                },
            )
            .await;
        assert!(!confirmed);
        assert_eq!(recorder.take().len(), 1);
    }

    #[tokio::test]
    async fn a_reply_after_the_wait_ended_grants_nothing() {
        let (recorder, ui, pending) = ui();
        // A timeout or cancel drops the receiver while the sender is still in
        // the map, which is the exact state a late reply lands in.
        let (request_id, receiver) = pending.register("conversation", "write", false);
        drop(receiver);

        assert!(!pending.resolve("conversation", &request_id, true, true));
        assert!(!pending.is_granted("conversation", "write"));

        // The tool still asks, so no grant leaked out of the dead request.
        let confirmed = ui
            .confirm(
                "write",
                "write notes.txt",
                &DialogOptions {
                    cancel: None,
                    timeout_ms: Some(1),
                },
            )
            .await;
        assert!(!confirmed);
        assert_eq!(recorder.take().len(), 1);
    }

    #[tokio::test]
    async fn clearing_the_grants_restores_the_prompt() {
        let (recorder, ui, pending) = device_ui("alarm_set");
        pending.grant("conversation", "alarm_set");
        pending.clear("conversation");

        let confirmed = ui
            .confirm(
                "alarm_set",
                "write notes.txt",
                &DialogOptions {
                    cancel: None,
                    timeout_ms: Some(1),
                },
            )
            .await;

        assert!(!confirmed);
        assert_eq!(recorder.take().len(), 1);
    }

    #[tokio::test]
    async fn a_timeout_denies() {
        let (_recorder, ui, _pending) = ui();
        let confirmed = ui
            .confirm(
                "write",
                "write notes.txt",
                &DialogOptions {
                    cancel: None,
                    timeout_ms: Some(10),
                },
            )
            .await;
        assert!(!confirmed);
    }

    #[tokio::test]
    async fn a_cancel_denies_without_waiting_for_the_timeout() {
        let (_recorder, ui, _pending) = ui();
        let token = tokio_util::sync::CancellationToken::new();
        let cancel = token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            cancel.cancel();
        });

        let started = std::time::Instant::now();
        let confirmed = ui
            .confirm(
                "write",
                "write notes.txt",
                &DialogOptions {
                    cancel: Some(token),
                    timeout_ms: Some(60_000),
                },
            )
            .await;
        assert!(!confirmed);
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
