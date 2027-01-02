//! The session event stream a remote conversation mirrors.
//!
//! One [`SessionEvents`] is attached to one daemon session when its agent is
//! built. It translates Pi's [`AgentSessionEvent`]s into the app's own agent
//! payload subset (`delta`, `thinking`, `message`, `tool`, `settled`, `error`)
//! and forwards each one as a `session.event` notification. A bash call's
//! receipt arrives on the same stream as a `receipt` payload, so the app's
//! receipt row shows a remote command exactly as it shows a local one.
//!
//! Two rules shape every translation here:
//!
//! - the payload keys are the app's: `conversationId` names the daemon session
//!   on every variant, and `settled` and `error` also carry `sessionId`. One
//!   session is one conversation, so both are the session id;
//! - every string that originated with a provider is bounded before it
//!   reaches the wire, using the same caps the app applies locally. A remote
//!   app must not have to defend against its own daemon.
//!
//! A tool payload always carries the whole card, because the app upserts every
//! column from every tool event.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use pi_agent_core::AgentEvent;
use pi_ai::{content_text, AssistantMessage, AssistantMessageEvent, Message, StopReason};
use pi_coding_agent::{AgentSessionEvent, SessionMessage};
use serde::Serialize;
use serde_json::Value;
use tokio::sync::mpsc;

use crate::link::Link;
use crate::protocol;
use crate::session::RunSignal;
use cottage_runtime::{ReceiptSink, ShellReceipt};

/// The tag for one streamed assistant text fragment.
pub const EVENT_DELTA: &str = "delta";
/// The tag for the start, deltas, and end of one reasoning stretch.
pub const EVENT_THINKING: &str = "thinking";
/// The tag for a completed assistant message.
pub const EVENT_MESSAGE: &str = "message";
/// The tag for a tool card start, update, or end.
pub const EVENT_TOOL: &str = "tool";
/// The tag for a confirmation the app must answer.
pub const EVENT_PERMISSION: &str = "permission";
/// The tag for the end of a turn, after its retries.
pub const EVENT_SETTLED: &str = "settled";
/// The tag for a fixed, user-facing failure.
pub const EVENT_ERROR: &str = "error";
/// The tag for one remote bash call's receipt.
pub const EVENT_RECEIPT: &str = "receipt";

/// The most one streamed text fragment may carry.
pub const MAX_DELTA_CHARS: usize = 4_096;
/// The most one finalized assistant message may carry.
pub const MAX_MESSAGE_CHARS: usize = 64_000;
/// The most one reasoning stretch may carry.
pub const MAX_THINKING_CHARS: usize = 64_000;
/// The most one tool result may carry.
pub const MAX_TOOL_OUTPUT_CHARS: usize = 16_000;
/// The most one serialized tool input may carry over the wire.
pub const MAX_TOOL_INPUT_CHARS: usize = 4_000;
/// Appended in place of a removed tail, so a reader can tell it was cut.
pub const TRUNCATION_MARKER: &str = "\n… [truncated]";

/// The fixed code for a run that failed without a provider error.
pub const CODE_RUN_FAILED: &str = "run-failed";
/// The fixed message for a run that failed without a provider error.
pub const MESSAGE_RUN_FAILED: &str = "the run could not be completed";
/// The fixed code for a run that settled with no reply.
pub const CODE_NO_REPLY: &str = "no-reply";
/// The fixed message for a run that settled with no reply.
pub const MESSAGE_NO_REPLY: &str = "the model returned no reply";
/// The fixed code for a provider that denied the plan or model access.
pub const CODE_USAGE_DENIED: &str = "usage-denied";
/// The fixed message for a provider that denied the plan or model access.
pub const MESSAGE_USAGE_DENIED: &str = "Your plan does not include access to this model.";

/// Cut `text` to `max` characters, counting code points so a surrogate pair is
/// never split, and mark the cut. Returns the text and whether it was cut.
pub fn cap_text(text: &str, max: usize) -> (String, bool) {
    let length = text.chars().count();
    if length <= max {
        return (text.to_string(), false);
    }
    let kept: String = text.chars().take(max).collect();
    (format!("{kept}{TRUNCATION_MARKER}"), true)
}

/// A tool card's input, bounded for the wire. Over the cap this is still a
/// valid JSON object: a preview of the serialized arguments and a flag.
pub fn cap_tool_input(input: &Value) -> Value {
    let serialized = serde_json::to_string(input).unwrap_or_default();
    if serialized.chars().count() <= MAX_TOOL_INPUT_CHARS {
        return input.clone();
    }
    let (preview, _) = cap_text(&serialized, MAX_TOOL_INPUT_CHARS);
    serde_json::json!({ "truncated": true, "preview": preview })
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeltaPayload {
    /// The app's conversation key: this daemon session.
    pub conversation_id: String,
    pub text: String,
}

/// One completed reasoning stretch, stored with the reply it produced.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThinkingPartPayload {
    pub text: String,
    /// UTC, millisecond precision, `YYYY-MM-DDTHH:mm:ss.sssZ`.
    pub started_at: String,
    /// UTC, millisecond precision, `YYYY-MM-DDTHH:mm:ss.sssZ`.
    pub ended_at: String,
}

/// One live reasoning frame. `phase` is `start`, `delta`, or `end`; only a
/// delta carries text. `index` matches Pi's content-block index.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThinkingPayload {
    /// The app's conversation key: this daemon session.
    pub conversation_id: String,
    pub index: usize,
    pub phase: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePayload {
    /// The app's conversation key: this daemon session.
    pub conversation_id: String,
    pub message_id: String,
    pub role: String,
    pub text: String,
    /// UTC, millisecond precision, `YYYY-MM-DDTHH:mm:ss.sssZ`.
    pub created_at: String,
    /// The reasoning behind this reply, oldest first. Omitted when there was
    /// none, so a reply that never reasoned keeps the payload shape it had.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub thinking: Vec<ThinkingPartPayload>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolPayload {
    /// The app's conversation key: this daemon session.
    pub conversation_id: String,
    pub tool_call_id: String,
    /// The assistant row that issued the call, or null when that message wrote
    /// no text row.
    pub message_id: Option<String>,
    pub name: String,
    /// `running`, `completed`, `failed`, or `denied`.
    pub status: String,
    pub input: Value,
    pub output: Option<String>,
    /// UTC, millisecond precision. It stays at the call's start.
    pub started_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionPayload {
    /// The app's conversation key: this daemon session.
    pub conversation_id: String,
    /// The id `session.approval_reply` answers with.
    pub request_id: String,
    pub tool_name: String,
    /// What the card shows: the exact command for `bash`, or the tool name
    /// and the model-supplied path for `write` and `edit`.
    pub summary: String,
    /// How long the daemon waits before it denies on its own.
    pub timeout_ms: u64,
    /// Always false: a remote tool call is never rememberable here.
    pub device_tool: bool,
    /// True only when the command can become exact user rules, so the app may
    /// offer "always allow this command".
    pub can_remember: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettledPayload {
    /// The app's conversation key: this daemon session.
    pub conversation_id: String,
    /// The Pi session that settled, which is this daemon session.
    pub session_id: String,
    pub aborted: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorPayload {
    /// The app's conversation key: this daemon session.
    pub conversation_id: String,
    /// The Pi session that failed, which is this daemon session.
    pub session_id: String,
    pub code: String,
    pub message: String,
}

/// One remote bash call's receipt, tagged with the conversation it belongs to.
///
/// The receipt is the runtime's serializable shape, forwarded untouched, so
/// the app parses it with the same code it uses for a local call.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptPayload {
    /// The app's conversation key: this daemon session.
    pub conversation_id: String,
    pub receipt: cottage_runtime::ShellReceipt,
}

/// Everything this daemon tells a remote conversation.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SessionEventPayload {
    Delta(DeltaPayload),
    Thinking(ThinkingPayload),
    Message(MessagePayload),
    Tool(ToolPayload),
    Permission(PermissionPayload),
    Settled(SettledPayload),
    Error(ErrorPayload),
    Receipt(ReceiptPayload),
}

impl SessionEventPayload {
    /// The wire tag for this payload.
    pub fn name(&self) -> &'static str {
        match self {
            Self::Delta(_) => EVENT_DELTA,
            Self::Thinking(_) => EVENT_THINKING,
            Self::Message(_) => EVENT_MESSAGE,
            Self::Tool(_) => EVENT_TOOL,
            Self::Permission(_) => EVENT_PERMISSION,
            Self::Settled(_) => EVENT_SETTLED,
            Self::Error(_) => EVENT_ERROR,
            Self::Receipt(_) => EVENT_RECEIPT,
        }
    }

    /// The payload as JSON, tagged by `type`.
    pub fn to_json(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }
}

/// One live reasoning stretch, accumulating until the block ends.
#[derive(Clone, Debug)]
struct ThinkingCard {
    text: String,
    started_at: String,
    ended_at: String,
}

/// One tool card, as Pi last reported it.
#[derive(Clone, Debug)]
struct ToolCard {
    name: String,
    input: Value,
    started_at: String,
}

/// What one run accumulated. Reset at the start of every run.
#[derive(Default)]
struct EventState {
    thinking: Vec<ThinkingCard>,
    cards: HashMap<String, ToolCard>,
    message_ids: HashMap<String, String>,
    next_message: u64,
    replied: bool,
    failed: bool,
    settled: bool,
}

/// The translator and sink for one daemon session.
pub struct SessionEvents {
    session: String,
    /// Shared with the session so a cancel can tell whether a run is live.
    signal: Arc<RunSignal>,
    /// The same link the agent streams through, so a permission can tell
    /// whether a connection is there to answer it.
    link: Arc<Link>,
    outbound: mpsc::UnboundedSender<Value>,
    state: Mutex<EventState>,
}

impl std::fmt::Debug for SessionEvents {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SessionEvents")
            .field("session", &self.session)
            .finish_non_exhaustive()
    }
}

impl SessionEvents {
    /// Builds a sink that forwards every event to the live connection.
    ///
    /// The forwarder is a task, so a slow connection applies backpressure
    /// without dropping an event and without blocking the agent's own task. It
    /// resolves the link per event: an event emitted after a reconnect goes to
    /// the new connection, and one emitted while no connection is attached is
    /// dropped, because nobody is listening.
    pub fn new(session: &str, link: Arc<Link>, signal: Arc<RunSignal>) -> Self {
        let (events, mut queued) = mpsc::unbounded_channel::<Value>();
        let forwarder_link = Arc::clone(&link);
        tokio::spawn(async move {
            while let Some(event) = queued.recv().await {
                let Some(attached) = forwarder_link.current() else {
                    continue;
                };
                if attached.notifications().send(event).await.is_err() {
                    // The connection went away between resolving and sending;
                    // the next event resolves again.
                    continue;
                }
            }
        });
        Self {
            session: session.to_owned(),
            signal,
            link,
            outbound: events,
            state: Mutex::new(EventState::default()),
        }
    }

    /// Emits one confirmation for the app to answer.
    ///
    /// A permission event is the only event the app must answer, so it is
    /// emitted only when a connection is attached: a request nobody can answer
    /// would otherwise hold the command until its timeout. The caller checks
    /// [`Self::connected`] first and denies when there is no link.
    pub fn permission(&self, payload: PermissionPayload) {
        self.emit(SessionEventPayload::Permission(payload));
    }

    /// Emits one receipt for a bash call that ended.
    ///
    /// The row is a notice, not a transcript row: a receipt emitted with no
    /// connection attached is dropped here, so an offline session never
    /// queues a receipt nobody will read.
    pub fn receipt(&self, receipt: ShellReceipt) {
        if !self.connected() {
            return;
        }
        self.emit(SessionEventPayload::Receipt(ReceiptPayload {
            conversation_id: self.session.clone(),
            receipt,
        }));
    }

    /// True when a connection is attached to carry an event now.
    pub fn connected(&self) -> bool {
        self.link.current().is_some()
    }

    /// Resolves when the link is attached or cleared.
    ///
    /// A permission wait uses this to deny when the connection that carried
    /// the request goes away: the app that holds the card can no longer answer.
    pub fn link_changes(&self) -> tokio::sync::watch::Receiver<u64> {
        self.link.changes()
    }

    /// The session this sink belongs to.
    pub fn session(&self) -> &str {
        &self.session
    }

    /// Translates one Pi session event into zero or more wire events.
    pub fn handle(&self, event: &AgentSessionEvent) {
        match event {
            AgentSessionEvent::Agent(AgentEvent::AgentStart) => {
                self.signal.started();
                self.reset();
            }
            AgentSessionEvent::Agent(AgentEvent::MessageUpdate { event, .. }) => {
                self.update(event);
            }
            AgentSessionEvent::Agent(AgentEvent::MessageEnd {
                message: SessionMessage::Llm(Message::Assistant(assistant)),
                ..
            }) => self.finish(assistant),
            AgentSessionEvent::Agent(AgentEvent::ToolExecutionStart {
                tool_call_id,
                tool_name,
                args,
            }) => self.tool_started(tool_call_id, tool_name, args),
            AgentSessionEvent::Agent(AgentEvent::ToolExecutionUpdate {
                tool_call_id,
                tool_name,
                args,
                ..
            }) => self.tool_started(tool_call_id, tool_name, args),
            AgentSessionEvent::Agent(AgentEvent::ToolExecutionEnd {
                tool_call_id,
                tool_name,
                result,
                is_error,
            }) => self.tool_ended(tool_call_id, tool_name, result, *is_error),
            AgentSessionEvent::AgentEnd {
                messages,
                will_retry,
            } => {
                if !will_retry {
                    self.end_run(messages);
                }
            }
            AgentSessionEvent::Settled { aborted } => self.settled(*aborted),
            _ => {}
        }
    }

    /// Emits one fixed failure, at most once per run.
    ///
    /// A failure this daemon names itself never carries provider text: the
    /// message is one of this module's constants.
    pub fn fail(&self, code: &str, message: &str) {
        let mut state = self.lock();
        if state.failed || state.settled {
            return;
        }
        state.failed = true;
        drop(state);
        self.emit(SessionEventPayload::Error(ErrorPayload {
            conversation_id: self.session.clone(),
            session_id: self.session.clone(),
            code: code.to_owned(),
            message: message.to_owned(),
        }));
    }

    fn reset(&self) {
        *self.lock() = EventState::default();
    }

    fn update(&self, event: &AssistantMessageEvent) {
        match event {
            AssistantMessageEvent::ThinkingStart { index } => {
                self.lock().thinking.push(ThinkingCard {
                    text: String::new(),
                    started_at: now(),
                    ended_at: now(),
                });
                self.emit(SessionEventPayload::Thinking(ThinkingPayload {
                    conversation_id: self.session.clone(),
                    index: *index,
                    phase: "start".to_owned(),
                    text: String::new(),
                }));
            }
            AssistantMessageEvent::ThinkingDelta { index, delta } => {
                {
                    let mut state = self.lock();
                    if let Some(card) = state.thinking.last_mut() {
                        let room = MAX_THINKING_CHARS.saturating_sub(card.text.chars().count());
                        let (text, _) = cap_text(delta, room.min(MAX_DELTA_CHARS));
                        card.text.push_str(&text);
                        card.ended_at = now();
                    }
                }
                let (text, _) = cap_text(delta, MAX_DELTA_CHARS);
                self.emit(SessionEventPayload::Thinking(ThinkingPayload {
                    conversation_id: self.session.clone(),
                    index: *index,
                    phase: "delta".to_owned(),
                    text,
                }));
            }
            AssistantMessageEvent::ThinkingEnd { index } => {
                if let Some(card) = self.lock().thinking.last_mut() {
                    card.ended_at = now();
                }
                self.emit(SessionEventPayload::Thinking(ThinkingPayload {
                    conversation_id: self.session.clone(),
                    index: *index,
                    phase: "end".to_owned(),
                    text: String::new(),
                }));
            }
            AssistantMessageEvent::TextDelta { delta, .. } => {
                if delta.is_empty() {
                    return;
                }
                let (text, _) = cap_text(delta, MAX_DELTA_CHARS);
                self.emit(SessionEventPayload::Delta(DeltaPayload {
                    conversation_id: self.session.clone(),
                    text,
                }));
            }
            _ => {}
        }
    }

    fn finish(&self, assistant: &AssistantMessage) {
        if matches!(
            assistant.stop_reason,
            StopReason::Error | StopReason::Aborted
        ) {
            return;
        }
        let text = assistant.text();
        if text.trim().is_empty() {
            return;
        }
        let (text, _) = cap_text(&text, MAX_MESSAGE_CHARS);
        let mut state = self.lock();
        state.replied = true;
        let message_id = next_message_id(&mut state);
        for call in assistant.tool_calls() {
            state
                .message_ids
                .insert(call.id.clone(), message_id.clone());
        }
        let thinking = std::mem::take(&mut state.thinking);
        let thinking = thinking
            .into_iter()
            .map(|card| ThinkingPartPayload {
                text: card.text,
                started_at: card.started_at,
                ended_at: card.ended_at,
            })
            .collect();
        drop(state);
        self.emit(SessionEventPayload::Message(MessagePayload {
            conversation_id: self.session.clone(),
            message_id,
            role: "assistant".to_owned(),
            text,
            created_at: now(),
            thinking,
        }));
    }

    fn tool_started(&self, tool_call_id: &str, tool_name: &str, args: &Value) {
        let card = {
            let mut state = self.lock();
            let message_id = state.message_ids.get(tool_call_id).cloned();
            let card = state
                .cards
                .entry(tool_call_id.to_owned())
                .or_insert_with(|| ToolCard {
                    name: tool_name.to_owned(),
                    input: cap_tool_input(args),
                    started_at: now(),
                });
            SessionEventPayload::Tool(ToolPayload {
                conversation_id: self.session.clone(),
                tool_call_id: tool_call_id.to_owned(),
                message_id,
                name: card.name.clone(),
                status: "running".to_owned(),
                input: card.input.clone(),
                output: None,
                started_at: card.started_at.clone(),
            })
        };
        self.emit(card);
    }

    fn tool_ended(
        &self,
        tool_call_id: &str,
        tool_name: &str,
        result: &pi_agent_core::AgentToolResult,
        is_error: bool,
    ) {
        let payload = {
            let mut state = self.lock();
            let message_id = state.message_ids.get(tool_call_id).cloned();
            let card = state
                .cards
                .remove(tool_call_id)
                .unwrap_or_else(|| ToolCard {
                    name: tool_name.to_owned(),
                    input: Value::Null,
                    started_at: now(),
                });
            let (output, _) = cap_text(&content_text(&result.content), MAX_TOOL_OUTPUT_CHARS);
            SessionEventPayload::Tool(ToolPayload {
                conversation_id: self.session.clone(),
                tool_call_id: tool_call_id.to_owned(),
                message_id,
                name: card.name,
                status: if is_error { "failed" } else { "completed" }.to_owned(),
                input: card.input,
                output: Some(output),
                started_at: card.started_at,
            })
        };
        self.emit(payload);
    }

    fn end_run(&self, messages: &[SessionMessage]) {
        let failed = messages.iter().rev().find_map(|message| match message {
            SessionMessage::Llm(Message::Assistant(assistant)) => {
                (assistant.stop_reason == StopReason::Error).then_some(assistant)
            }
            _ => None,
        });
        if let Some(assistant) = failed {
            if assistant.error_message.as_deref() == Some(MESSAGE_USAGE_DENIED) {
                self.fail(CODE_USAGE_DENIED, MESSAGE_USAGE_DENIED);
            } else {
                self.fail(CODE_RUN_FAILED, MESSAGE_RUN_FAILED);
            }
        }
    }

    fn settled(&self, aborted: bool) {
        self.signal.settled();
        // The no-reply failure is computed and emitted before the settle is
        // recorded: `fail` refuses to speak after one, and this error belongs
        // before the settle on the wire.
        let no_reply = {
            let state = self.lock();
            !state.replied && !aborted && !state.failed
        };
        if no_reply {
            self.fail(CODE_NO_REPLY, MESSAGE_NO_REPLY);
        }
        self.lock().settled = true;
        self.emit(SessionEventPayload::Settled(SettledPayload {
            conversation_id: self.session.clone(),
            session_id: self.session.clone(),
            aborted,
        }));
    }

    fn emit(&self, payload: SessionEventPayload) {
        let event = payload.to_json();
        let _ = self
            .outbound
            .send(protocol::session_event(&self.session, event));
    }

    fn lock(&self) -> MutexGuard<'_, EventState> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }
}

/// The receipt sink for one daemon session: one `receipt` event per call.
///
/// It holds the session's own [`SessionEvents`], which resolves the current
/// connection per event, so a reconnect carries the next command's receipt
/// without rebuilding the sink or the bash operations.
pub struct RemoteReceiptSink {
    events: Arc<SessionEvents>,
}

impl RemoteReceiptSink {
    pub fn new(events: Arc<SessionEvents>) -> Self {
        Self { events }
    }
}

impl ReceiptSink for RemoteReceiptSink {
    fn emit(&self, receipt: ShellReceipt) {
        self.events.receipt(receipt);
    }
}

/// A message id that is stable for one daemon session and unique within it.
fn next_message_id(state: &mut EventState) -> String {
    state.next_message += 1;
    format!("msg-{}-{}", unix_millis(), state.next_message)
}

/// The current instant, in RFC 3339 UTC with millisecond precision.
fn now() -> String {
    crate::session::rfc3339_millis(SystemTime::now())
}

fn unix_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The object's keys, sorted, so the assertion is about the set of keys
    /// and not about the serializer's map order.
    fn keys(value: &Value) -> Vec<String> {
        let mut keys = value
            .as_object()
            .expect("object")
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        keys.sort();
        keys
    }

    #[test]
    fn a_delta_carries_type_and_text() {
        let payload = SessionEventPayload::Delta(DeltaPayload {
            conversation_id: "session-1".to_owned(),
            text: "hello".to_owned(),
        });
        let value = payload.to_json();
        assert_eq!(payload.name(), "delta");
        assert_eq!(value["type"], "delta");
        assert_eq!(value["text"], "hello");
        // Same keys as the app's DeltaPayload.
        assert_eq!(keys(&value), vec!["conversationId", "text", "type"]);
    }

    #[test]
    fn a_message_carries_the_camel_case_columns() {
        let payload = SessionEventPayload::Message(MessagePayload {
            conversation_id: "session-1".to_owned(),
            message_id: "msg-1".to_owned(),
            role: "assistant".to_owned(),
            text: "hi".to_owned(),
            created_at: "2024-01-01T00:00:00.000Z".to_owned(),
            thinking: Vec::new(),
        });
        let value = payload.to_json();
        assert_eq!(value["type"], "message");
        assert_eq!(value["messageId"], "msg-1");
        assert_eq!(value["createdAt"], "2024-01-01T00:00:00.000Z");
        // An empty reasoning list is omitted, so a plain reply keeps its shape.
        assert!(value.get("thinking").is_none());
        assert_eq!(
            keys(&value),
            // Same keys as the app's MessagePayload.
            vec![
                "conversationId",
                "createdAt",
                "messageId",
                "role",
                "text",
                "type"
            ]
        );
    }

    #[test]
    fn a_tool_card_carries_its_whole_state() {
        let payload = SessionEventPayload::Tool(ToolPayload {
            conversation_id: "session-1".to_owned(),
            tool_call_id: "call-1".to_owned(),
            message_id: None,
            name: "read".to_owned(),
            status: "running".to_owned(),
            input: serde_json::json!({ "path": "note.txt" }),
            output: None,
            started_at: "2024-01-01T00:00:00.000Z".to_owned(),
        });
        let value = payload.to_json();
        assert_eq!(value["type"], "tool");
        assert_eq!(value["toolCallId"], "call-1");
        assert_eq!(value["input"]["path"], "note.txt");
        assert!(value["output"].is_null());
        assert_eq!(
            keys(&value),
            // Same keys as the app's ToolPayload.
            vec![
                "conversationId",
                "input",
                "messageId",
                "name",
                "output",
                "startedAt",
                "status",
                "toolCallId",
                "type",
            ]
        );
    }

    #[test]
    fn an_error_carries_a_fixed_code_and_message() {
        let payload = SessionEventPayload::Error(ErrorPayload {
            conversation_id: "session-1".to_owned(),
            session_id: "session-1".to_owned(),
            code: CODE_RUN_FAILED.to_owned(),
            message: MESSAGE_RUN_FAILED.to_owned(),
        });
        let value = payload.to_json();
        assert_eq!(value["type"], "error");
        assert_eq!(
            keys(&value),
            vec!["code", "conversationId", "message", "sessionId", "type"]
        );
    }

    #[test]
    fn settled_carries_the_aborted_flag() {
        let payload = SessionEventPayload::Settled(SettledPayload {
            conversation_id: "session-1".to_owned(),
            session_id: "session-1".to_owned(),
            aborted: true,
        });
        let value = payload.to_json();
        assert_eq!(value["type"], "settled");
        assert_eq!(value["aborted"], true);
        assert_eq!(
            keys(&value),
            vec!["aborted", "conversationId", "sessionId", "type"]
        );
    }

    #[test]
    fn a_thinking_frame_carries_its_phase_and_index() {
        let payload = SessionEventPayload::Thinking(ThinkingPayload {
            conversation_id: "session-1".to_owned(),
            index: 2,
            phase: "delta".to_owned(),
            text: "why".to_owned(),
        });
        let value = payload.to_json();
        assert_eq!(value["type"], "thinking");
        assert_eq!(value["index"], 2);
        assert_eq!(value["phase"], "delta");
        assert_eq!(
            keys(&value),
            vec!["conversationId", "index", "phase", "text", "type"]
        );
    }

    #[test]
    fn caps_count_characters_and_mark_the_cut() {
        let (capped, cut) = cap_text("abcde", 5);
        assert_eq!(capped, "abcde");
        assert!(!cut);
        let (capped, cut) = cap_text("abcde", 2);
        assert!(cut);
        assert_eq!(capped, format!("ab{TRUNCATION_MARKER}"));
    }

    #[test]
    fn an_oversized_tool_input_becomes_a_preview() {
        let input = serde_json::json!({ "text": "x".repeat(MAX_TOOL_INPUT_CHARS + 10) });
        let capped = cap_tool_input(&input);
        assert_eq!(capped["truncated"], true);
        assert!(capped["preview"].as_str().is_some());
    }

    fn receipt() -> ShellReceipt {
        ShellReceipt {
            command: "echo hello".to_owned(),
            cwd: "/work".to_owned(),
            decision: cottage_runtime::ReceiptDecision::AskApproved,
            matched_rule: None,
            sandbox_kind: "seatbelt".to_owned(),
            filesystem_only: false,
            exit_code: Some(0),
            duration_ms: 9,
            truncated: false,
            cancelled: false,
        }
    }

    /// The app reads this as `ReceiptPayload`: `conversationId` beside the
    /// nested runtime shape, every key camelCase.
    #[test]
    fn a_receipt_carries_the_conversation_and_the_untouched_runtime_shape() {
        let payload = SessionEventPayload::Receipt(ReceiptPayload {
            conversation_id: "session-1".to_owned(),
            receipt: receipt(),
        });
        let value = payload.to_json();
        assert_eq!(payload.name(), EVENT_RECEIPT);
        assert_eq!(value["type"], "receipt");
        assert_eq!(value["conversationId"], "session-1");
        assert_eq!(keys(&value), vec!["conversationId", "receipt", "type"]);
        assert_eq!(
            keys(&value["receipt"]),
            vec![
                "cancelled",
                "command",
                "cwd",
                "decision",
                "durationMs",
                "exitCode",
                "filesystemOnly",
                "matchedRule",
                "sandboxKind",
                "truncated",
            ]
        );
        assert_eq!(value["receipt"]["decision"], "askApproved");
        assert_eq!(value["receipt"]["exitCode"], 0);
    }

    /// A link nobody attached receives nothing, and a later attach does not
    /// deliver the receipt that was emitted offline.
    #[tokio::test]
    async fn a_receipt_without_a_link_is_dropped_and_not_queued() {
        use crate::model::{BridgeLimits, ModelBridge};
        use tokio::sync::mpsc;

        let link = Arc::new(Link::new());
        let events = Arc::new(SessionEvents::new(
            "session-1",
            Arc::clone(&link),
            Arc::new(RunSignal::default()),
        ));
        let receipts = RemoteReceiptSink::new(Arc::clone(&events));
        // No connection: the call must not panic and must not reach the wire.
        receipts.emit(receipt());

        let (outbound, _inbound) = mpsc::channel(8);
        let (notifications, mut queue) = mpsc::channel(8);
        link.attach(
            ModelBridge::new(outbound, BridgeLimits::default()),
            notifications,
        );
        assert!(
            queue.try_recv().is_err(),
            "a receipt emitted with no link was delivered later"
        );

        // Once a connection is attached, the next receipt goes out at once.
        receipts.emit(receipt());
        let frame = tokio::time::timeout(std::time::Duration::from_secs(2), queue.recv())
            .await
            .expect("the receipt arrives")
            .expect("a frame");
        assert_eq!(frame["method"], "session.event");
        assert_eq!(frame["params"]["session"], "session-1");
        assert_eq!(frame["params"]["event"]["type"], "receipt");
        assert_eq!(frame["params"]["event"]["conversationId"], "session-1");
        assert_eq!(frame["params"]["event"]["receipt"]["command"], "echo hello");
    }

    fn failed_run(copy: &str) -> Vec<SessionMessage> {
        vec![SessionMessage::Llm(Message::Assistant(
            AssistantMessage::failed(&crate::agent::fixed_model(), StopReason::Error, copy),
        ))]
    }

    async fn error_event_for(copy: &str) -> Value {
        use crate::model::{BridgeLimits, ModelBridge};
        use tokio::sync::mpsc;

        let (outbound, _inbound) = mpsc::channel(8);
        let (notifications, mut queue) = mpsc::channel(8);
        let link = Arc::new(Link::new());
        link.attach(
            ModelBridge::new(outbound, BridgeLimits::default()),
            notifications,
        );
        let events = SessionEvents::new("session-1", link, Arc::new(RunSignal::default()));
        events.handle(&AgentSessionEvent::AgentEnd {
            messages: failed_run(copy),
            will_retry: false,
        });
        let frame = tokio::time::timeout(std::time::Duration::from_secs(2), queue.recv())
            .await
            .expect("the error event arrives")
            .expect("a frame");
        frame["params"]["event"].clone()
    }

    #[tokio::test]
    async fn a_usage_denied_failure_keeps_its_fixed_copy_and_code() {
        let event = error_event_for(crate::events::MESSAGE_USAGE_DENIED).await;
        assert_eq!(event["type"], "error");
        assert_eq!(event["code"], crate::events::CODE_USAGE_DENIED);
        assert_eq!(event["message"], crate::events::MESSAGE_USAGE_DENIED);
    }

    #[tokio::test]
    async fn auth_and_other_failures_remain_generic_run_failures() {
        for copy in [
            "Sign in to use the agent.",
            "The model service is busy. Try again in a moment.",
            "upstream said something private",
            crate::agent::STREAM_FAILED,
        ] {
            let event = error_event_for(copy).await;
            assert_eq!(event["code"], CODE_RUN_FAILED, "{copy}");
            assert_eq!(event["message"], MESSAGE_RUN_FAILED, "{copy}");
        }
    }
}
