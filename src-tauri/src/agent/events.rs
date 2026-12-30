//! Tauri events the agent forwards, and the payload shapes the webview stores.
//!
//! Every payload is camelCase, and every timestamp is the exact UTC `DateIso`
//! shape Evolu accepts. The webview writer upserts every tool-card column on
//! every event, so a tool payload always carries the whole card.

use std::sync::Arc;

use serde::Serialize;

/// The channel for one streamed assistant text fragment.
pub const EVENT_DELTA: &str = "agent://delta";
/// The channel for the start, deltas and end of one reasoning stretch.
pub const EVENT_THINKING: &str = "agent://thinking";
/// The channel for a completed assistant message. The chat send path writes
/// user turns, so only assistant text arrives here.
pub const EVENT_MESSAGE: &str = "agent://message";
/// The channel for a tool card start, update, or end.
pub const EVENT_TOOL: &str = "agent://tool";
/// The channel for a confirmation request the webview must answer.
pub const EVENT_PERMISSION: &str = "agent://permission";
/// The channel for the end of a turn, after its retries and compactions.
pub const EVENT_SETTLED: &str = "agent://settled";
/// The channel for a fixed, user-facing failure.
pub const EVENT_ERROR: &str = "agent://error";
/// The channel for a transient, user-facing notice.
pub const EVENT_NOTICE: &str = "agent://notice";
/// The channel for one local bash call's receipt.
pub const EVENT_RECEIPT: &str = "agent://receipt";

/// The channel for a daemon event `type`, or `None` for a type this app does
/// not display. A remote event is forwarded on its own channel only: a type
/// this build does not know is dropped rather than shown in the wrong place.
pub fn channel_for(kind: &str) -> Option<&'static str> {
    match kind {
        "delta" => Some(EVENT_DELTA),
        "thinking" => Some(EVENT_THINKING),
        "message" => Some(EVENT_MESSAGE),
        "tool" => Some(EVENT_TOOL),
        "permission" => Some(EVENT_PERMISSION),
        "settled" => Some(EVENT_SETTLED),
        "error" => Some(EVENT_ERROR),
        "receipt" => Some(EVENT_RECEIPT),
        _ => None,
    }
}

/// The most one streamed text fragment may carry.
pub const MAX_DELTA_CHARS: usize = 4_096;
/// The most one finalized assistant message may carry.
pub const MAX_MESSAGE_CHARS: usize = 64_000;
/// The most one reasoning stretch may carry. Same budget as the answer: the
/// text is display-only, but it syncs with the row and must stay bounded.
pub const MAX_THINKING_CHARS: usize = 64_000;
/// The most one tool result may carry. The live session keeps the full value.
pub const MAX_TOOL_OUTPUT_CHARS: usize = 16_000;
/// The most one serialized tool input may carry over IPC. A `write` argument
/// can hold a whole file, so the card keeps only a preview.
pub const MAX_TOOL_INPUT_CHARS: usize = 4_000;
/// Appended in place of a removed tail, so a reader can tell it was cut.
pub const TRUNCATION_MARKER: &str = "\n… [truncated]";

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

/// A tool card's input, bounded for IPC. Over the cap this is still a valid
/// JSON object: a preview of the serialized arguments and a truncation flag.
pub fn cap_tool_input(input: &serde_json::Value) -> serde_json::Value {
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
    pub conversation_id: String,
    pub text: String,
}

/// One completed reasoning stretch, stored with the reply it produced.
///
/// `started_at` and `ended_at` bracket the first and last delta, so the
/// transcript can say how long it took. A reply that reasoned twice keeps two
/// entries; they are never joined into one.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThinkingPartPayload {
    pub text: String,
    /// UTC, millisecond precision, `YYYY-MM-DDTHH:mm:ss.sssZ`.
    pub started_at: String,
    /// UTC, millisecond precision, `YYYY-MM-DDTHH:mm:ss.sssZ`.
    pub ended_at: String,
}

/// One live reasoning frame. `phase` is `start`, `delta` or `end`; only a
/// delta carries text. `index` matches Pi's content-block index, so a second
/// stretch in the same message is a new block rather than a continuation.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThinkingPayload {
    pub conversation_id: String,
    pub index: usize,
    pub phase: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePayload {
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
    pub conversation_id: String,
    pub tool_call_id: String,
    /// The assistant row that issued the call, or null when that message wrote
    /// no text row.
    pub message_id: Option<String>,
    pub name: String,
    /// `running`, `completed`, `failed`, or `denied`.
    pub status: String,
    pub input: serde_json::Value,
    pub output: Option<String>,
    /// UTC, millisecond precision. It stays at the call's start.
    pub started_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionPayload {
    pub conversation_id: String,
    pub request_id: String,
    pub tool_name: String,
    pub summary: String,
    pub timeout_ms: u64,
    /// True when this exact name is one the session's device manifest carries,
    /// so "always allow on this device" is an answer that can be kept. A file
    /// write or a connector write is never one.
    pub device_tool: bool,
    /// True when this request can be remembered: a device tool here, or an
    /// exact shell rule on a remote host. A local shell command is false.
    pub can_remember: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettledPayload {
    pub conversation_id: String,
    /// The session that ended. A start that replaced a live session emits its
    /// events under a new id, so a reader comparing this with the session it is
    /// watching can drop the settle of the one it replaced.
    pub session_id: String,
    pub aborted: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorPayload {
    pub conversation_id: String,
    /// The session that reported this failure. A start that replaced a live
    /// session mints a new id, so the replacement can ignore the failure the
    /// aborted run leaves behind. A failure the run names itself — the empty
    /// reply said at its settle — carries the id of the session it ended.
    pub session_id: String,
    pub code: String,
    pub message: String,
}

/// One transient notice, such as a capability that is unavailable.
///
/// A notice is not a failure and not a transcript row: the webview shows it
/// once, in a banner, and the reader dismisses it. `level` is `info`,
/// `warning`, or `error`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticePayload {
    pub conversation_id: String,
    pub message: String,
    pub level: String,
}

/// One local bash call's receipt, tagged with the conversation it belongs to.
///
/// The receipt itself is the runtime's serializable shape, so the webview sees
/// one object: command, decision, matched rule, backend, exit code, duration,
/// and the truncation and cancellation flags.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptPayload {
    pub conversation_id: String,
    pub receipt: cottage_runtime::ShellReceipt,
}

/// The shell receipt sink for one session: one event per receipt.
pub struct AppReceiptSink {
    conversation_id: String,
    emitter: Arc<dyn AgentEmitter>,
}

impl AppReceiptSink {
    pub fn new(conversation_id: String, emitter: Arc<dyn AgentEmitter>) -> Self {
        Self {
            conversation_id,
            emitter,
        }
    }
}

impl cottage_runtime::ReceiptSink for AppReceiptSink {
    fn emit(&self, receipt: cottage_runtime::ShellReceipt) {
        self.emitter
            .emit(AgentEventPayload::Receipt(ReceiptPayload {
                conversation_id: self.conversation_id.clone(),
                receipt,
            }));
    }
}

/// Everything the runtime can tell the webview.
#[derive(Clone, Debug, PartialEq)]
pub enum AgentEventPayload {
    Delta(DeltaPayload),
    Thinking(ThinkingPayload),
    Message(MessagePayload),
    Tool(ToolPayload),
    Permission(PermissionPayload),
    Settled(SettledPayload),
    Error(ErrorPayload),
    Notice(NoticePayload),
    Receipt(ReceiptPayload),
}

impl AgentEventPayload {
    /// The Tauri channel this payload belongs on.
    pub fn name(&self) -> &'static str {
        match self {
            Self::Delta(_) => EVENT_DELTA,
            Self::Thinking(_) => EVENT_THINKING,
            Self::Message(_) => EVENT_MESSAGE,
            Self::Tool(_) => EVENT_TOOL,
            Self::Permission(_) => EVENT_PERMISSION,
            Self::Settled(_) => EVENT_SETTLED,
            Self::Error(_) => EVENT_ERROR,
            Self::Notice(_) => EVENT_NOTICE,
            Self::Receipt(_) => EVENT_RECEIPT,
        }
    }

    /// The payload as JSON. Serialization cannot fail for these shapes.
    pub fn to_json(&self) -> serde_json::Value {
        match self {
            Self::Delta(payload) => json(payload),
            Self::Thinking(payload) => json(payload),
            Self::Message(payload) => json(payload),
            Self::Tool(payload) => json(payload),
            Self::Permission(payload) => json(payload),
            Self::Settled(payload) => json(payload),
            Self::Error(payload) => json(payload),
            Self::Notice(payload) => json(payload),
            Self::Receipt(payload) => json(payload),
        }
    }
}

fn json<T: Serialize>(payload: &T) -> serde_json::Value {
    match serde_json::to_value(payload) {
        Ok(value) => value,
        Err(error) => {
            log::error!("The agent event payload could not be serialized: {error}");
            serde_json::Value::Null
        }
    }
}

/// Where the runtime sends events. The Tauri shell forwards them to the
/// webview; tests record them.
pub trait AgentEmitter: Send + Sync {
    fn emit(&self, event: AgentEventPayload);

    /// Send an already serialized payload on `name`.
    ///
    /// A remote session's daemon builds the payload in the exact shape the
    /// webview expects, so the app passes it through instead of rebuilding it
    /// from the local payload types, which are `Serialize` only.
    fn emit_raw(&self, name: &str, payload: serde_json::Value);
}

/// The shell emitter: one Tauri event per payload, addressed to the main
/// webview by the payload's own channel name. Desktop and mobile share it.
pub struct TauriEmitter {
    app: tauri::AppHandle,
}

impl TauriEmitter {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }
}

impl AgentEmitter for TauriEmitter {
    fn emit(&self, event: AgentEventPayload) {
        self.emit_raw(event.name(), event.to_json());
    }

    fn emit_raw(&self, name: &str, payload: serde_json::Value) {
        use tauri::Emitter;
        if let Err(error) = self.app.emit(name, payload) {
            log::warn!("The agent event could not be emitted: {error}");
        }
    }
}

/// A record of what was emitted, for tests and for a host without a webview.
#[cfg(test)]
pub struct RecordingEmitter {
    events: std::sync::Mutex<Vec<AgentEventPayload>>,
    raw: std::sync::Mutex<Vec<(String, serde_json::Value)>>,
}

#[cfg(test)]
impl Default for RecordingEmitter {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
impl RecordingEmitter {
    pub fn new() -> Self {
        Self {
            events: std::sync::Mutex::new(Vec::new()),
            raw: std::sync::Mutex::new(Vec::new()),
        }
    }

    pub fn take(&self) -> Vec<AgentEventPayload> {
        std::mem::take(
            &mut *self
                .events
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        )
    }

    /// The raw `(channel, payload)` pairs emitted through `emit_raw`.
    pub fn take_raw(&self) -> Vec<(String, serde_json::Value)> {
        std::mem::take(
            &mut *self
                .raw
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        )
    }
}

#[cfg(test)]
impl AgentEmitter for RecordingEmitter {
    fn emit(&self, event: AgentEventPayload) {
        self.events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(event);
    }

    fn emit_raw(&self, name: &str, payload: serde_json::Value) {
        self.raw
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push((name.to_string(), payload));
    }
}

/// Epoch milliseconds as the Evolu `DateIso` shape, in UTC.
///
/// The webview schema rejects an offset or a nanosecond fraction, so this is
/// the only timestamp formatter the agent uses. An out-of-range value falls
/// back to the current time rather than to 1970, which would sort a live event
/// to the top of a transcript.
pub fn date_iso(timestamp_ms: i64) -> String {
    use chrono::{SecondsFormat, TimeZone, Utc};
    match Utc.timestamp_millis_opt(timestamp_ms) {
        chrono::LocalResult::Single(time) => time.to_rfc3339_opts(SecondsFormat::Millis, true),
        _ => Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    }
}

/// A stable id for one message: conversation, role, timestamp and text.
///
/// The webview derives its row id from this, so the same message must always
/// produce the same value.
pub fn message_id(conversation_id: &str, role: &str, timestamp_ms: i64, text: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(conversation_id.as_bytes());
    hasher.update(role.as_bytes());
    hasher.update(timestamp_ms.to_string().as_bytes());
    hasher.update(text.as_bytes());
    let digest = hasher.finalize();
    format!("msg_{}", hex(&digest[..16]))
}

/// Lowercase hex for a byte slice.
pub(crate) fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamps_are_the_evolu_date_iso_shape() {
        assert_eq!(date_iso(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
        assert_eq!(date_iso(0), "1970-01-01T00:00:00.000Z");
        let late = date_iso(1_700_000_000_999);
        assert_eq!(late.len(), "2023-11-14T22:13:20.123Z".len());
        assert!(late.ends_with('Z'));
    }

    #[test]
    fn an_out_of_range_timestamp_does_not_become_1970() {
        let fallback = date_iso(i64::MAX);
        assert_ne!(fallback, "1970-01-01T00:00:00.000Z");
        assert!(fallback.ends_with('Z'));
        assert_eq!(fallback.len(), "2023-11-14T22:13:20.123Z".len());
    }

    #[test]
    fn text_is_capped_on_a_code_point_and_marked() {
        let (kept, cut) = cap_text("hello", 10);
        assert_eq!(kept, "hello");
        assert!(!cut);

        let (kept, cut) = cap_text("hello world", 5);
        assert_eq!(kept, format!("hello{TRUNCATION_MARKER}"));
        assert!(cut);

        let (kept, cut) = cap_text("ééééé", 3);
        assert_eq!(kept.chars().filter(|c| *c == 'é').count(), 3);
        assert!(cut);
    }

    #[test]
    fn a_large_tool_input_becomes_a_bounded_preview_object() {
        let small = serde_json::json!({ "path": "a.txt", "content": "hi" });
        assert_eq!(cap_tool_input(&small), small);

        let large = serde_json::json!({
            "path": "a.txt",
            "content": "x".repeat(MAX_TOOL_INPUT_CHARS + 500),
        });
        let capped = cap_tool_input(&large);
        assert_eq!(capped["truncated"], serde_json::json!(true));
        let preview = capped["preview"].as_str().expect("a preview string");
        assert!(preview.ends_with(TRUNCATION_MARKER));
        assert_eq!(
            preview.chars().count(),
            MAX_TOOL_INPUT_CHARS + TRUNCATION_MARKER.chars().count()
        );
        // Still a JSON object the webview can store.
        assert!(capped.is_object());
    }

    #[test]
    fn a_message_id_is_stable_and_role_scoped() {
        let first = message_id("conversation", "assistant", 1_700_000_000_123, "hello");
        let again = message_id("conversation", "assistant", 1_700_000_000_123, "hello");
        assert_eq!(first, again);
        assert_ne!(
            first,
            message_id("conversation", "user", 1_700_000_000_123, "hello")
        );
        assert_ne!(
            first,
            message_id("conversation", "assistant", 1_700_000_000_124, "hello")
        );
        assert!(first.starts_with("msg_"));
    }

    #[test]
    fn a_remote_event_type_maps_to_one_channel_or_none() {
        assert_eq!(channel_for("delta"), Some(EVENT_DELTA));
        assert_eq!(channel_for("thinking"), Some(EVENT_THINKING));
        assert_eq!(channel_for("message"), Some(EVENT_MESSAGE));
        assert_eq!(channel_for("tool"), Some(EVENT_TOOL));
        assert_eq!(channel_for("permission"), Some(EVENT_PERMISSION));
        assert_eq!(channel_for("settled"), Some(EVENT_SETTLED));
        assert_eq!(channel_for("error"), Some(EVENT_ERROR));
        assert_eq!(channel_for("receipt"), Some(EVENT_RECEIPT));
        assert_eq!(channel_for(""), None);
    }

    #[test]
    fn payloads_use_camel_case_names_and_channel_names() {
        let payload = AgentEventPayload::Tool(ToolPayload {
            conversation_id: "c".into(),
            tool_call_id: "t".into(),
            message_id: None,
            name: "read".into(),
            status: "running".into(),
            input: serde_json::json!({ "path": "a.txt" }),
            output: None,
            started_at: date_iso(0),
        });
        assert_eq!(payload.name(), EVENT_TOOL);
        let value = payload.to_json();
        assert_eq!(value["conversationId"], "c");
        assert_eq!(value["toolCallId"], "t");
        assert!(value["messageId"].is_null());
        assert_eq!(value["startedAt"], "1970-01-01T00:00:00.000Z");
    }

    #[test]
    fn a_thinking_frame_carries_its_phase_and_index() {
        let payload = AgentEventPayload::Thinking(ThinkingPayload {
            conversation_id: "c".into(),
            index: 1,
            phase: "delta".into(),
            text: "Plan.".into(),
        });

        assert_eq!(payload.name(), EVENT_THINKING);
        assert_eq!(payload.name(), "agent://thinking");
        let value = payload.to_json();
        assert_eq!(value["conversationId"], "c");
        assert_eq!(value["index"], 1);
        assert_eq!(value["phase"], "delta");
        assert_eq!(value["text"], "Plan.");
    }

    #[test]
    fn a_message_payload_omits_thinking_when_there_was_none() {
        let bare = AgentEventPayload::Message(MessagePayload {
            conversation_id: "c".into(),
            message_id: "m".into(),
            role: "assistant".into(),
            text: "Answer.".into(),
            created_at: date_iso(0),
            thinking: Vec::new(),
        });
        assert!(bare.to_json().get("thinking").is_none());

        let with_thinking = AgentEventPayload::Message(MessagePayload {
            conversation_id: "c".into(),
            message_id: "m".into(),
            role: "assistant".into(),
            text: "Answer.".into(),
            created_at: date_iso(0),
            thinking: vec![ThinkingPartPayload {
                text: "Plan.".into(),
                started_at: date_iso(0),
                ended_at: date_iso(1),
            }],
        });
        let value = with_thinking.to_json();
        assert_eq!(value["thinking"][0]["text"], "Plan.");
        assert_eq!(
            value["thinking"][0]["startedAt"],
            "1970-01-01T00:00:00.000Z"
        );
        assert_eq!(value["thinking"][0]["endedAt"], "1970-01-01T00:00:00.001Z");
    }

    fn shell_receipt(decision: cottage_runtime::ReceiptDecision) -> cottage_runtime::ShellReceipt {
        cottage_runtime::ShellReceipt {
            command: "rm -f note.txt".into(),
            cwd: "/work".into(),
            decision,
            matched_rule: Some("deny-rm".into()),
            sandbox_kind: "seatbelt".into(),
            filesystem_only: false,
            exit_code: None,
            duration_ms: 3,
            truncated: false,
            cancelled: false,
        }
    }

    #[test]
    fn a_receipt_payload_uses_the_receipt_channel_and_the_receipt_shape() {
        let payload = AgentEventPayload::Receipt(ReceiptPayload {
            conversation_id: "c".into(),
            receipt: shell_receipt(cottage_runtime::ReceiptDecision::Denied),
        });

        assert_eq!(payload.name(), EVENT_RECEIPT);
        assert_eq!(payload.name(), "agent://receipt");
        let value = payload.to_json();
        assert_eq!(value["conversationId"], "c");
        assert_eq!(value["receipt"]["command"], "rm -f note.txt");
        assert_eq!(value["receipt"]["cwd"], "/work");
        assert_eq!(value["receipt"]["decision"], "denied");
        assert_eq!(value["receipt"]["matchedRule"], "deny-rm");
        assert_eq!(value["receipt"]["sandboxKind"], "seatbelt");
        assert_eq!(value["receipt"]["filesystemOnly"], false);
        assert!(value["receipt"]["exitCode"].is_null());
        assert_eq!(value["receipt"]["durationMs"], 3);
        assert_eq!(value["receipt"]["truncated"], false);
        assert_eq!(value["receipt"]["cancelled"], false);
    }

    #[test]
    fn the_receipt_sink_emits_one_event_per_call() {
        use cottage_runtime::ReceiptSink;
        let recorder = Arc::new(RecordingEmitter::new());
        let sink = AppReceiptSink::new("c".into(), recorder.clone());

        sink.emit(shell_receipt(cottage_runtime::ReceiptDecision::Allow));
        sink.emit(shell_receipt(cottage_runtime::ReceiptDecision::Error));

        let events = recorder.take();
        assert_eq!(events.len(), 2, "one event per receipt, not one per run");
        for event in &events {
            assert_eq!(event.name(), EVENT_RECEIPT);
            match event {
                AgentEventPayload::Receipt(payload) => assert_eq!(payload.conversation_id, "c"),
                other => panic!("expected a receipt, got {other:?}"),
            }
        }
    }
}
