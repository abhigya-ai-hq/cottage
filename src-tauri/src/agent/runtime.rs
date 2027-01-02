//! The in-process agent runtime: one Pi `AgentSession` per conversation.
//!
//! A session is created on `agent_start`, subscribes to Pi's events before the
//! first prompt, and is dropped on `agent_stop`, an idle timeout, or app exit.
//! No transcript file is written: Pi's session lives in `MemoryStore`, and the
//! webview mirrors the events into Evolu.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI8, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use futures_util::FutureExt;
use pi_agent_core::AgentEvent;
use pi_ai::{content_text, now_ms, Message, ThinkingLevel};
use pi_coding_agent::agent_session::{
    AgentSession, AgentSessionEvent, AgentSessionOptions, PromptOptions, PromptOutcome,
    StreamingBehavior,
};
use pi_coding_agent::extensions::{InputSource, NotifyLevel};
use pi_coding_agent::messages::SessionMessage;
use pi_coding_agent::models::ModelRegistry;
use pi_coding_agent::session::SessionManager;
use pi_coding_agent::tools::ToolsOptions;
use serde::{Deserialize, Serialize};
use tauri::Manager;
#[cfg(desktop)]
use tauri_plugin_dialog::DialogExt;
use tokio::sync::Mutex as AsyncMutex;

use crate::agent::bash;
#[cfg(unix)]
use crate::agent::bash::TauriShellApprover;
use crate::agent::bash_settings;
use crate::agent::connector_tools;
use crate::agent::device::{self, DeviceToolSet, DeviceToolSpec};
use crate::agent::error;
use crate::agent::events::{
    cap_text, cap_tool_input, date_iso, message_id, AgentEmitter, AgentEventPayload,
    AppReceiptSink, DeltaPayload, ErrorPayload, MessagePayload, SettledPayload,
    ThinkingPartPayload, ThinkingPayload, ToolPayload, MAX_DELTA_CHARS, MAX_MESSAGE_CHARS,
    MAX_THINKING_CHARS, MAX_TOOL_OUTPUT_CHARS,
};
use crate::agent::grants::{self, DeviceGrants};
use crate::agent::permission_modes::{self, PermissionModes};
use crate::agent::policy::{allowed_tools, ToolApproval, ToolGate};
use crate::agent::provider::{
    command_proxy_url, configured_proxy_url, effort_name, parse_model_selection,
    parse_thinking_level, registry_for, AuthTokenSource, CottageTransport, ModelSelection,
    SealedPost, SessionKeys,
};
use crate::agent::remote::session::RemoteSessions;
use crate::agent::trust::TrustPins;
use crate::agent::ui::{BridgeExtensionUi, PendingPermissions};
use crate::agent::web::{self, WebToolSet};
use crate::agent::workspace::{self, ApprovedRoots, WorkspaceEntry};
use crate::agent::workspaces::{self, Workspaces};
use crate::connectors::connector::ConnectorRegistry;
use crate::connectors::state::ConnectorState;
use crate::path_policy::PickedUriRegistry;
use cottage_security::{PermissionMode, PermissionModeCell};

// The remote commands live beside their registry, but the shell registers every
// agent command under `agent::runtime`, so the functions and the two macros
// `#[tauri::command]` generates are re-exported here.
pub(crate) use crate::agent::remote::session::{
    __cmd__agent_remote_add_host, __cmd__agent_remote_browse, __cmd__agent_remote_cancel,
    __cmd__agent_remote_connect, __cmd__agent_remote_disconnect, __cmd__agent_remote_fs_list,
    __cmd__agent_remote_hosts, __cmd__agent_remote_permission_reply, __cmd__agent_remote_prompt,
    __cmd__agent_remote_rule_add, __cmd__agent_remote_rule_revoke, __cmd__agent_remote_rules,
    __cmd__agent_remote_setup_host, __cmd__agent_remote_stop,
    __tauri_command_name_agent_remote_add_host, __tauri_command_name_agent_remote_browse,
    __tauri_command_name_agent_remote_cancel, __tauri_command_name_agent_remote_connect,
    __tauri_command_name_agent_remote_disconnect, __tauri_command_name_agent_remote_fs_list,
    __tauri_command_name_agent_remote_hosts, __tauri_command_name_agent_remote_permission_reply,
    __tauri_command_name_agent_remote_prompt, __tauri_command_name_agent_remote_rule_add,
    __tauri_command_name_agent_remote_rule_revoke, __tauri_command_name_agent_remote_rules,
    __tauri_command_name_agent_remote_setup_host, __tauri_command_name_agent_remote_stop,
};
pub use crate::agent::remote::session::{
    agent_remote_add_host, agent_remote_browse, agent_remote_cancel, agent_remote_connect,
    agent_remote_disconnect, agent_remote_fs_list, agent_remote_hosts,
    agent_remote_permission_reply, agent_remote_prompt, agent_remote_rule_add,
    agent_remote_rule_revoke, agent_remote_rules, agent_remote_setup_host, agent_remote_stop,
};

/// The app-data subdirectory holding one folder per conversation.
pub const WORKSPACE_ROOT: &str = "agent-workspaces";
/// The app-data subdirectory holding Pi's oversized tool output.
pub const OUTPUT_ROOT: &str = "agent-session-output";
/// The idle time after which a session is dropped.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// How often the single idle sweeper runs.
pub const IDLE_SWEEP_INTERVAL: Duration = Duration::from_secs(60);
/// The longest instruction block a start accepts, counted in code points.
pub const MAX_INSTRUCTIONS_CHARS: usize = 12_000;
/// The largest file a workspace preview returns, in bytes.
pub const MAX_PREVIEW_BYTES: usize = 256 * 1024;
/// The fixed heading the person's own instructions follow.
const INSTRUCTIONS_HEADING: &str =
    "The user supplied the following instructions. Follow them unless a later instruction conflicts.";

/// What the webview needs to render the consent screen.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStartInfo {
    pub conversation_id: String,
    /// The identity of the session that answers. A start that replaced one
    /// reports a new value, so the webview can tell the two apart on the events
    /// that end a run.
    pub session_id: String,
    pub workspace: String,
    pub tools: Vec<String>,
    pub model: String,
}

/// What the webview needs to render the run state.
///
/// The last two fields are the session's own answer, reported so a caller
/// compares what it asked for with what is actually running instead of with a
/// copy it kept. They are `None` when no session is live, and `effort` is also
/// `None` for a model with no reasoning control.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    pub running: bool,
    pub queued: bool,
    pub consent_required: bool,
    /// The catalog id this session runs, or `None` when idle.
    pub model: Option<String>,
    /// The level this session keeps, in the composer's spelling: `none` for
    /// off, otherwise the tier. `None` when idle or when the model does not
    /// reason.
    pub effort: Option<String>,
}

/// The run state one session reports.
pub struct Activity {
    running: AtomicBool,
    queued: AtomicBool,
    /// The run a late outcome belongs to. A `Settled` event can end one run
    /// and a new prompt can start before the old prompt call returns, so an
    /// outcome may only clear the activity of its own generation.
    generation: AtomicU64,
    last_activity: Mutex<Instant>,
}

impl Default for Activity {
    fn default() -> Self {
        Self {
            running: AtomicBool::new(false),
            queued: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            last_activity: Mutex::new(Instant::now()),
        }
    }
}

impl Activity {
    /// Start a run and return its generation. A queued prompt shares the
    /// active run's activity, so it also advances the generation.
    pub fn begin_run(&self) -> u64 {
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        self.running.store(true, Ordering::SeqCst);
        self.touch();
        generation
    }

    /// End the run, whichever generation is current, as Pi's `Settled` event
    /// reports.
    pub fn settle_current(&self) {
        self.mark_settled();
    }

    /// End the run only if it is still the one that started at `generation`.
    /// A late outcome from an older run must not clear a newer run.
    pub fn settle_if_current(&self, generation: u64) {
        if self.generation.load(Ordering::SeqCst) == generation {
            self.mark_settled();
        }
    }

    fn mark_settled(&self) {
        self.running.store(false, Ordering::SeqCst);
        self.queued.store(false, Ordering::SeqCst);
        self.touch();
    }

    pub fn touch(&self) {
        *self
            .last_activity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Instant::now();
    }

    pub fn running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    pub fn queued(&self) -> bool {
        self.queued.load(Ordering::SeqCst)
    }

    fn idle_for(&self, now: Instant) -> Duration {
        now.saturating_duration_since(
            *self
                .last_activity
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        )
    }

    /// Move the last activity back by `idle_for`, so the idle sweeper can be
    /// tested without sleeping.
    #[cfg(test)]
    pub fn backdate(&self, idle_for: Duration) {
        let now = Instant::now();
        let then = now.checked_sub(idle_for).unwrap_or(now);
        *self
            .last_activity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = then;
    }
}

/// The card a tool call has emitted so far, so every later event can repeat the
/// whole card.
struct ToolCard {
    name: String,
    input: serde_json::Value,
    started_at: String,
}

/// One reasoning stretch that has streamed so far.
///
/// A thinking block is not tied to a chat row while it streams: a tool-only
/// assistant message writes no text row, and the author's reasoning still
/// belongs in the next answer. The bridge therefore keeps the open stretches
/// until a reply is written, then hands them over in one payload.
struct ThinkingCard {
    /// Pi's content-block index. A second stretch is a new card even when the
    /// index is reused by the next assistant message; `started_at` separates
    /// them.
    index: usize,
    text: String,
    started_at_ms: i64,
    ended_at_ms: Option<i64>,
}

/// Maps Pi's session events onto the webview's payloads.
pub struct EventBridge {
    conversation_id: String,
    /// The session these events belong to, echoed on the ones that end a run so
    /// a reader can ignore the settle of a session a start has replaced.
    session_id: String,
    emitter: Arc<dyn AgentEmitter>,
    activity: Arc<Activity>,
    /// Calls the gate blocked, so their end is reported as denied.
    blocked: Arc<Mutex<HashSet<String>>>,
    cards: Mutex<HashMap<String, ToolCard>>,
    /// Reasoning streamed since the last written reply, in arrival order.
    thinking: Mutex<Vec<ThinkingCard>>,
    /// The assistant row that issued a tool call, when that message wrote one.
    message_ids: Mutex<HashMap<String, String>>,
    /// A failed provider attempt is reported once per run, not once per retry.
    error_reported: AtomicBool,
    /// Whether this run wrote any assistant text. A run that ends without a
    /// row and without an error answered nothing, and has to say so.
    answered: AtomicBool,
}

impl EventBridge {
    fn new(
        conversation_id: impl Into<String>,
        session_id: impl Into<String>,
        emitter: Arc<dyn AgentEmitter>,
        activity: Arc<Activity>,
        blocked: Arc<Mutex<HashSet<String>>>,
    ) -> Self {
        Self {
            conversation_id: conversation_id.into(),
            session_id: session_id.into(),
            emitter,
            activity,
            blocked,
            cards: Mutex::new(HashMap::new()),
            thinking: Mutex::new(Vec::new()),
            message_ids: Mutex::new(HashMap::new()),
            error_reported: AtomicBool::new(false),
            answered: AtomicBool::new(false),
        }
    }

    fn handle(&self, event: &AgentSessionEvent) {
        match event {
            AgentSessionEvent::Agent(event) => self.agent_event(event),
            // Classification of a failed turn belongs at the end of the run, not
            // at the end of one attempt: Pi retries a failed attempt, and a
            // retry that succeeds must not leave a stale error behind.
            AgentSessionEvent::AgentEnd {
                messages,
                will_retry,
            } => {
                if !*will_retry {
                    if let Some(failed) = last_errored_assistant(messages) {
                        if !self.error_reported.swap(true, Ordering::SeqCst) {
                            let (code, copy) = error::provider_failure(
                                failed.error_message.as_deref().unwrap_or_default(),
                            );
                            self.emit_error(code, copy);
                        }
                    }
                }
            }
            AgentSessionEvent::ExtensionError(report) => {
                log::warn!("agent extension error in {}", report.event);
                self.emit_error(error::CODE_RUN_FAILED, error::MESSAGE_RUN_FAILED);
            }
            AgentSessionEvent::Settled { aborted } => {
                self.activity.settle_current();
                // A run that ended without a stored assistant row and without a
                // reported failure answered nothing: an empty or whitespace-only
                // reply, or one that produced no text at all. The webview has no
                // reply to show and no cause to name, so the reason is said here,
                // before the turn settles.
                if !*aborted
                    && !self.answered.load(Ordering::SeqCst)
                    && !self.error_reported.load(Ordering::SeqCst)
                {
                    log::warn!(
                        "agent run settled without a reply for {}",
                        self.conversation_id
                    );
                    self.emit_error(error::CODE_RUN_FAILED, error::MESSAGE_RUN_FAILED);
                }
                self.error_reported.store(false, Ordering::SeqCst);
                self.answered.store(false, Ordering::SeqCst);
                if let Ok(mut cards) = self.cards.lock() {
                    cards.clear();
                }
                if let Ok(mut ids) = self.message_ids.lock() {
                    ids.clear();
                }
                // A run that ended without writing a reply keeps no reasoning
                // from the try: the next turn starts from nothing.
                self.clear_thinking();
                self.emitter
                    .emit(AgentEventPayload::Settled(SettledPayload {
                        conversation_id: self.conversation_id.clone(),
                        session_id: self.session_id.clone(),
                        aborted: *aborted,
                    }));
            }
            AgentSessionEvent::PersistenceError(_) => {
                log::warn!("agent session persistence failed");
            }
            _ => {}
        }
    }

    fn agent_event(&self, event: &AgentEvent<SessionMessage>) {
        match event {
            AgentEvent::AgentStart => {
                self.error_reported.store(false, Ordering::SeqCst);
                self.answered.store(false, Ordering::SeqCst);
                self.clear_thinking();
            }
            AgentEvent::MessageUpdate {
                event: pi_ai::AssistantMessageEvent::ThinkingStart { index },
            } => self.thinking_start(*index),
            AgentEvent::MessageUpdate {
                event: pi_ai::AssistantMessageEvent::ThinkingDelta { index, delta },
            } => self.thinking_delta(*index, delta),
            AgentEvent::MessageUpdate {
                event: pi_ai::AssistantMessageEvent::ThinkingEnd { index },
            } => self.thinking_end(*index),
            AgentEvent::MessageUpdate {
                event: pi_ai::AssistantMessageEvent::TextDelta { delta, .. },
            } => {
                if delta.is_empty() {
                    return;
                }
                let (text, _) = cap_text(delta, MAX_DELTA_CHARS);
                self.emitter.emit(AgentEventPayload::Delta(DeltaPayload {
                    conversation_id: self.conversation_id.clone(),
                    text,
                }));
            }
            AgentEvent::MessageEnd { message } => self.message_end(message),
            AgentEvent::ToolExecutionStart {
                tool_call_id,
                tool_name,
                args,
            } => self.tool_start(tool_call_id, tool_name, args),
            AgentEvent::ToolExecutionUpdate {
                tool_call_id,
                partial_result,
                ..
            } => self.tool_update(tool_call_id, partial_result),
            AgentEvent::ToolExecutionEnd {
                tool_call_id,
                result,
                is_error,
                ..
            } => self.tool_end(tool_call_id, result, *is_error),
            _ => {}
        }
    }

    fn message_end(&self, message: &SessionMessage) {
        match message {
            SessionMessage::Llm(Message::Assistant(assistant)) => {
                // A failed or aborted attempt writes no chat row. A failed
                // attempt is reported only if the run ends on it; see the
                // `AgentEnd` arm above.
                if matches!(
                    assistant.stop_reason,
                    pi_ai::StopReason::Error | pi_ai::StopReason::Aborted
                ) {
                    // The attempt wrote no row, and a retry must not inherit
                    // the reasoning of the try it replaced.
                    self.clear_thinking();
                    return;
                }
                let text = assistant.text();
                // A tool-only message writes no row, so its reasoning waits for
                // the answer that follows instead of being drained into nothing.
                let thinking = if text.trim().is_empty() {
                    Vec::new()
                } else {
                    self.take_thinking()
                };
                if let Some(row) =
                    self.emit_message("assistant", &text, assistant.timestamp, thinking)
                {
                    self.answered.store(true, Ordering::SeqCst);
                    if let Ok(mut ids) = self.message_ids.lock() {
                        for call in assistant.tool_calls() {
                            ids.insert(call.id.clone(), row.clone());
                        }
                    }
                }
            }
            // User turns are written by the chat send path before the prompt
            // reaches the agent; mirroring them here would duplicate the row.
            // Tool results, system prompts, compaction summaries and the
            // session's own entries are not chat text either.
            _ => {}
        }
    }

    fn emit_message(
        &self,
        role: &str,
        text: &str,
        timestamp: i64,
        thinking: Vec<ThinkingPartPayload>,
    ) -> Option<String> {
        if text.trim().is_empty() {
            return None;
        }
        let (text, _) = cap_text(text, MAX_MESSAGE_CHARS);
        let id = message_id(&self.conversation_id, role, timestamp, &text);
        self.emitter
            .emit(AgentEventPayload::Message(MessagePayload {
                conversation_id: self.conversation_id.clone(),
                message_id: id.clone(),
                role: role.to_string(),
                text,
                created_at: date_iso(timestamp),
                thinking,
            }));
        Some(id)
    }

    fn emit_thinking(&self, index: usize, phase: &str, text: &str) {
        self.emitter
            .emit(AgentEventPayload::Thinking(ThinkingPayload {
                conversation_id: self.conversation_id.clone(),
                index,
                phase: phase.to_string(),
                text: text.to_string(),
            }));
    }

    fn thinking_start(&self, index: usize) {
        if let Ok(mut parts) = self.thinking.lock() {
            parts.push(ThinkingCard {
                index,
                text: String::new(),
                started_at_ms: now_ms(),
                ended_at_ms: None,
            });
        }
        self.emit_thinking(index, "start", "");
    }

    fn thinking_delta(&self, index: usize, delta: &str) {
        if delta.is_empty() {
            return;
        }
        let (delta, _) = cap_text(delta, MAX_DELTA_CHARS);
        if let Ok(mut parts) = self.thinking.lock() {
            let position = parts
                .iter()
                .rposition(|part| part.index == index && part.ended_at_ms.is_none());
            let part = match position {
                Some(position) => &mut parts[position],
                None => {
                    parts.push(ThinkingCard {
                        index,
                        text: String::new(),
                        started_at_ms: now_ms(),
                        ended_at_ms: None,
                    });
                    parts.last_mut().expect("a card was just pushed")
                }
            };
            let room = MAX_THINKING_CHARS.saturating_sub(part.text.chars().count());
            if room > 0 {
                part.text.extend(delta.chars().take(room));
            }
        }
        self.emit_thinking(index, "delta", &delta);
    }

    fn thinking_end(&self, index: usize) {
        let ended_at = now_ms();
        if let Ok(mut parts) = self.thinking.lock() {
            if let Some(part) = parts
                .iter_mut()
                .rev()
                .find(|part| part.index == index && part.ended_at_ms.is_none())
            {
                part.ended_at_ms = Some(ended_at);
            }
        }
        self.emit_thinking(index, "end", "");
    }

    /// Hands the streamed stretches to the reply that is being written. An
    /// open stretch ends at the message end, so it still gets a duration.
    fn take_thinking(&self) -> Vec<ThinkingPartPayload> {
        let ended_at = now_ms();
        let Ok(mut parts) = self.thinking.lock() else {
            return Vec::new();
        };
        let mut values = Vec::with_capacity(parts.len());
        for part in parts.drain(..) {
            if part.text.trim().is_empty() {
                continue;
            }
            let (text, _) = cap_text(&part.text, MAX_THINKING_CHARS);
            values.push(ThinkingPartPayload {
                text,
                started_at: date_iso(part.started_at_ms),
                ended_at: date_iso(part.ended_at_ms.unwrap_or(ended_at)),
            });
        }
        values
    }

    fn clear_thinking(&self) {
        if let Ok(mut parts) = self.thinking.lock() {
            parts.clear();
        }
    }

    fn tool_start(&self, tool_call_id: &str, tool_name: &str, args: &serde_json::Value) {
        let started_at = date_iso(now_ms());
        if let Ok(mut cards) = self.cards.lock() {
            cards.insert(
                tool_call_id.to_string(),
                ToolCard {
                    name: tool_name.to_string(),
                    input: args.clone(),
                    started_at: started_at.clone(),
                },
            );
        }
        self.emit_tool(tool_call_id, tool_name, args, None, "running", &started_at);
    }

    fn tool_update(&self, tool_call_id: &str, result: &pi_agent_core::AgentToolResult) {
        let output = content_text(&result.content);
        let (name, input, started_at) = {
            let cards = self
                .cards
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match cards.get(tool_call_id) {
                Some(card) => (
                    card.name.clone(),
                    card.input.clone(),
                    card.started_at.clone(),
                ),
                None => return,
            }
        };
        self.emit_tool(
            tool_call_id,
            &name,
            &input,
            bounded_output(output),
            "running",
            &started_at,
        );
    }

    fn tool_end(
        &self,
        tool_call_id: &str,
        result: &pi_agent_core::AgentToolResult,
        is_error: bool,
    ) {
        let output = content_text(&result.content);
        let card = self
            .cards
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(tool_call_id);
        let denied = self
            .blocked
            .lock()
            .map(|set| set.contains(tool_call_id))
            .unwrap_or(false);
        let status = if denied {
            "denied"
        } else if is_error || result.is_error {
            "failed"
        } else {
            "completed"
        };
        let (name, input, started_at) = match card {
            Some(card) => (card.name, card.input, card.started_at),
            // A start always precedes an end in Pi's loop; this is only a
            // defensive fallback so the card still names the call.
            None => (
                "tool".to_string(),
                serde_json::Value::Null,
                date_iso(now_ms()),
            ),
        };
        self.emit_tool(
            tool_call_id,
            &name,
            &input,
            bounded_output(output),
            status,
            &started_at,
        );
    }

    fn emit_tool(
        &self,
        tool_call_id: &str,
        name: &str,
        input: &serde_json::Value,
        output: Option<String>,
        status: &str,
        started_at: &str,
    ) {
        let message_id = self
            .message_ids
            .lock()
            .ok()
            .and_then(|ids| ids.get(tool_call_id).cloned());
        self.emitter.emit(AgentEventPayload::Tool(ToolPayload {
            conversation_id: self.conversation_id.clone(),
            tool_call_id: tool_call_id.to_string(),
            message_id,
            name: name.to_string(),
            status: status.to_string(),
            input: cap_tool_input(input),
            output,
            started_at: started_at.to_string(),
        }));
    }

    fn emit_error(&self, code: &str, message: &str) {
        self.emitter.emit(AgentEventPayload::Error(ErrorPayload {
            conversation_id: self.conversation_id.clone(),
            session_id: self.session_id.clone(),
            code: code.to_string(),
            message: message.to_string(),
        }));
    }
}

/// The assistant message a run ended on, when it records a provider failure.
///
/// Pi retries a failed attempt inside one run, so only the message the run
/// finally ends on decides whether the turn failed. An aborted turn is not a
/// provider failure.
fn last_errored_assistant(messages: &[SessionMessage]) -> Option<&pi_ai::AssistantMessage> {
    messages
        .iter()
        .rev()
        .find_map(|message| match message {
            SessionMessage::Llm(Message::Assistant(assistant)) => Some(assistant),
            _ => None,
        })
        .filter(|assistant| assistant.stop_reason == pi_ai::StopReason::Error)
}

fn bounded_output(text: String) -> Option<String> {
    if text.is_empty() {
        None
    } else {
        // The live session keeps the full result; the event keeps a bounded
        // card the webview can store.
        Some(cap_text(&text, MAX_TOOL_OUTPUT_CHARS).0)
    }
}

/// One live conversation.
pub struct SessionEntry {
    pub conversation_id: String,
    /// This session's own identity, reported by every start and carried by the
    /// events it emits. A start that replaces the session mints a new one, so a
    /// reader can tell the replacement's events from the ones the ended session
    /// still had in flight.
    pub session_id: String,
    pub session: Arc<AgentSession>,
    pub workspace: PathBuf,
    /// True when the workspace is a folder the person chose. Such a folder is
    /// never created, cleared, or removed by this crate.
    pub workspace_is_user_root: bool,
    pub output_dir: PathBuf,
    /// The session's private bash temp root, when sandboxed bash was registered.
    pub bash_temp_root: Option<PathBuf>,
    pub consented: Arc<AtomicBool>,
    pub activity: Arc<Activity>,
    pub bridge: Arc<EventBridge>,
    /// The file tools plus every device tool this session registered.
    pub tools: Vec<String>,
    /// The device tools alone, by exact name.
    pub device_tools: Vec<String>,
    /// The device tools that ask, by exact name. A grant is only honoured for
    /// one of these, so this is the set a device grant may name.
    pub rememberable_tools: Vec<String>,
    /// The catalog id this session runs, reported by every start.
    pub model_id: String,
    /// Whether this session's Pi model accepts image input.
    pub image_input: bool,
    /// The level this session keeps, in the composer's spelling (`none` for
    /// off), or `None` for a model with no reasoning control. Reported back so
    /// a caller can tell whether the live session still answers the question it
    /// is being asked.
    pub effort: Option<String>,
    /// The live approval mode shared with the tool gate and bash operations.
    pub permission_mode: Arc<PermissionModeCell>,
    /// Whether sandboxed bash was prepared for this session (registered even
    /// when the preference is off, so a live switch can activate it).
    pub bash_available: bool,
    /// The connector tool names registered for this session.
    pub connector_tools: Vec<String>,
    /// The web tool names registered for this session, if the toolset built.
    pub web_tools: Vec<String>,
    /// Per-session web search override: -1 follows the device preference,
    /// 0 forces off, and 1 forces on. Controllers set this for remote runs.
    pub web_search_override: AtomicI8,
}

impl SessionEntry {
    /// The complete list of tools that should be active right now. Always
    /// built from the full session tool set so updating one capability
    /// preserves every other capability's state.
    pub fn desired_active_tools(&self) -> Vec<String> {
        let mut names: Vec<String> = allowed_tools(false)
            .iter()
            .map(|name| name.to_string())
            .collect();
        if self.bash_available && bash_settings::preference() {
            names.push("bash".to_string());
        }
        names.extend(self.device_tools.iter().cloned());
        names.extend(self.connector_tools.iter().cloned());
        let mut web_override = self.web_search_override.load(Ordering::SeqCst);
        if web_override < 0 {
            web_override = if web::settings::preference() { 1 } else { 0 };
        }
        if web_override > 0 {
            names.extend(self.web_tools.iter().cloned());
        }
        names
    }

    /// Override web search for this session only. `None` follows the device
    /// preference again. Active tools are recomputed for the next tool call.
    pub fn set_web_search_override(&self, enabled: Option<bool>) {
        let value = match enabled {
            None => -1,
            Some(false) => 0,
            Some(true) => 1,
        };
        self.web_search_override.store(value, Ordering::SeqCst);
        self.apply_capability_tools();
    }

    /// Push the current desired active list to Pi. A change applies to the
    /// next request; an already-displayed permission card is untouched.
    pub fn apply_capability_tools(&self) {
        self.session.set_active_tools(&self.desired_active_tools());
    }
}

/// What [`create_session`] needs. Production builds these from the sealed
/// provider; tests build them from a fake transport and a fake interface.
pub struct SessionInputs {
    pub conversation_id: String,
    pub workspace: PathBuf,
    pub workspace_is_user_root: bool,
    /// App-managed workspace parents configured by this app. They are the only
    /// permitted exception to generic app-data denies.
    pub app_workspace_roots: Vec<PathBuf>,
    pub output_dir: PathBuf,
    pub registry: ModelRegistry,
    pub model: pi_ai::Model,
    pub emitter: Arc<dyn AgentEmitter>,
    pub consented: Arc<AtomicBool>,
    pub ui: Arc<dyn pi_coding_agent::extensions::ExtensionUi>,
    /// The phone's validated tools, or `None` when the session has none.
    pub device_tools: Option<Arc<DeviceToolSet>>,
    /// The connected apps this session may call, snapshotted at start.
    pub connectors: Option<ConnectorRegistry>,
    /// The web tools whenever the toolset can be built, registered even when
    /// the preference is off so a live switch can activate them.
    pub web_tools: Option<Arc<WebToolSet>>,
    /// The tools this device allows, shared with the settings commands.
    pub grants: Arc<Mutex<DeviceGrants>>,
    /// The approval mode resolved for this session before it was built.
    pub permission_mode: PermissionMode,
    /// The appended prompt block a new session starts with, or `None`.
    pub instructions: Option<String>,
    /// The level every turn of this session asks for, already checked. Pi clamps
    /// it to the model's own levels, so an effort the catalog does not advertise
    /// is never sent.
    pub thinking_level: ThinkingLevel,
}

/// A fresh identity for one session.
///
/// Random rather than a counter, so an id from a previous app run can never be
/// mistaken for this one's. The `ses_` prefix keeps it apart from a
/// conversation id in a log.
fn new_session_id() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!("ses_{}", crate::agent::events::hex(&bytes))
}

/// Builds the bash operations a session registers. Kept apart from
/// `create_session` so the receipt sink wiring has a seam a test can reach
/// without a whole session.
#[cfg(unix)]
fn bash_operations(
    workspace: Arc<cottage_security::WorkspaceFs>,
    temp_root: PathBuf,
    rules: Arc<cottage_security::RuleStore>,
    approver: Arc<dyn cottage_runtime::ShellApprover>,
    receipts: Arc<dyn cottage_runtime::ReceiptSink>,
    mode: Arc<PermissionModeCell>,
    no_network: bool,
) -> Arc<cottage_runtime::SandboxedBashOperations> {
    Arc::new(cottage_runtime::SandboxedBashOperations::new(
        workspace, temp_root, rules, approver, receipts, mode, no_network,
    ))
}

/// Build one session, subscribing the event bridge before any prompt runs.
pub async fn create_session(inputs: SessionInputs) -> Result<Arc<SessionEntry>, String> {
    let session_id = new_session_id();
    let activity = Arc::new(Activity::default());
    activity.touch();
    let blocked = Arc::new(Mutex::new(HashSet::new()));
    // Every local bash call reports one receipt to the same emitter the rest of
    // the session uses. Built before the bridge takes the emitter.
    #[cfg(unix)]
    let receipt_sink: Arc<dyn cottage_runtime::ReceiptSink> = Arc::new(AppReceiptSink::new(
        inputs.conversation_id.clone(),
        inputs.emitter.clone(),
    ));
    let bridge = Arc::new(EventBridge::new(
        inputs.conversation_id.clone(),
        session_id.clone(),
        inputs.emitter,
        activity.clone(),
        blocked.clone(),
    ));

    let device_tools = inputs.device_tools.clone();
    let connector_tools = inputs
        .connectors
        .as_ref()
        .and_then(connector_tools::prepare);
    let web_tools = inputs.web_tools.clone();

    let mut tool_options = ToolsOptions {
        output_dir: Some(inputs.output_dir.clone()),
        ..ToolsOptions::default()
    };

    // Every file tool reads and writes through one workspace descriptor, so a
    // symlink cannot be swapped between a policy check and an open. The same
    // descriptor backs sandboxed bash.
    #[cfg(unix)]
    let (workspace_attached, workspace_fs) = match cottage_runtime::attach_with_roots(
        &mut tool_options,
        &inputs.workspace,
        &inputs.app_workspace_roots,
    ) {
        Ok(fs) => (true, Some(fs)),
        // A policy refusal is never a reason to run file tools unconfined.
        // Every descriptor failure fails the session closed.
        Err(error) => return Err(format!("workspace: {error}")),
    };
    #[cfg(not(unix))]
    let workspace_attached = false;
    let mut bash_temp_root: Option<PathBuf> = None;

    let requested = bash_settings::preference();
    let mut bash_available = bash::local_bash_available(workspace_attached);

    if bash_available {
        // Key the temp root by session id as well as conversation: a
        // replacement session must never share or clear a root another live
        // session (or a test harness) still owns.
        match bash::bash_temp_root(
            &format!("{}-{session_id}", inputs.conversation_id),
            &inputs.workspace,
        ) {
            Ok(root) => bash_temp_root = Some(root),
            // A session without a temp root cannot sandbox a command. Keep the
            // session, leave bash unavailable, and say why when it was asked
            // for.
            Err(error) => {
                bash_available = false;
                log::warn!("Bash is unavailable: {error}");
                if requested {
                    inputs.ui.notify(
                        &format!("Bash is unavailable: {error}"),
                        NotifyLevel::Warning,
                    );
                }
            }
        }
    }

    // The setting is on but some other condition failed: warn once, and leave
    // the tool unregistered. Off is the default and is not worth a message.
    if let Some(reason) = bash::unavailable_reason(workspace_attached, requested) {
        inputs.ui.notify(
            &format!("Bash is unavailable: {reason}"),
            NotifyLevel::Warning,
        );
    }

    let permission_mode = Arc::new(PermissionModeCell::new(inputs.permission_mode));
    let gate = Arc::new(ToolGate::new(
        inputs.workspace.clone(),
        inputs.consented.clone(),
        blocked,
        device_tools
            .as_ref()
            .map(|set| set.policies())
            .unwrap_or_default(),
        connector_tools
            .as_ref()
            .map(|set| set.policies())
            .unwrap_or_default(),
        web_tools
            .as_ref()
            .map(|set| set.policies())
            .unwrap_or_default(),
        inputs.grants.clone(),
        bash_available,
        permission_mode.clone(),
    ));

    // Bash is prepared whenever the descriptor, platform, and sandbox are
    // available, even while the preference is off: the tool is registered but
    // inactive until a live switch turns it on. Its operations evaluate the
    // same rule store and the same live mode cell as the gate, so a command is
    // decided once, inside the sandbox seam.
    #[cfg(unix)]
    if bash_available {
        if let (Some(fs), Some(root)) = (workspace_fs, bash_temp_root.clone()) {
            let approver = Arc::new(TauriShellApprover::new(inputs.ui.clone()));
            let no_network = cottage_security::sandbox::detect().no_network;
            tool_options.bash.operations = Some(bash_operations(
                fs,
                root,
                gate.rules(),
                approver,
                receipt_sink,
                permission_mode.clone(),
                no_network,
            ));
        }
    }

    let mut options = AgentSessionOptions::new(
        inputs.workspace.clone(),
        "Cottage",
        SessionManager::in_memory(inputs.workspace.to_string_lossy().to_string()),
        inputs.registry,
    );
    let model_id = inputs.model.id.clone();
    let image_input = inputs.model.supports_images();
    // The level the session keeps, in the spelling the webview compares
    // against. A model with no reasoning control keeps none.
    let effort = inputs
        .model
        .reasoning
        .then(|| effort_name(inputs.thinking_level).to_string());
    options.model = Some(inputs.model);
    options.tool_options = tool_options;
    options.builtin_tools = Some(
        allowed_tools(bash_available)
            .iter()
            .map(|name| name.to_string())
            .collect(),
    );
    // The session's own level, so a reasoning model cannot spend the reply
    // budget thinking before it writes anything. A model with no advertised
    // tiers clamps this to off, and then the request carries no effort.
    options.settings.default_thinking_level = Some(inputs.thinking_level);
    // A rate-limited request gets exactly one retry, and it is the transport's
    // (`provider::CottageTransport`, after `Retry-After`). Pi's own provider
    // retry would take the busy failure — a transport error with no status —
    // and send it again, multiplying POSTs against a service already refusing
    // work. Zero here is the setting, not a default: the session is built with
    // no settings file, so nothing can raise it after this point.
    options.settings.retry.provider.max_retries = Some(0);

    let mut extensions: Vec<Arc<dyn pi_coding_agent::extensions::Extension>> =
        vec![gate as Arc<dyn pi_coding_agent::extensions::Extension>];
    if let Some(set) = &device_tools {
        extensions.push(set.extension());
    }
    if let Some(set) = &connector_tools {
        extensions.push(set.extension());
    }
    if let Some(set) = &web_tools {
        extensions.push(set.extension());
    }
    options.extensions = extensions;

    let mut tools: Vec<String> = allowed_tools(bash_available)
        .iter()
        .map(|name| name.to_string())
        .collect();
    let device_names = device_tools
        .as_ref()
        .map(|set| set.names())
        .unwrap_or_default();
    tools.extend(device_names.iter().cloned());
    let rememberable_tools = device_tools
        .as_ref()
        .map(|set| {
            set.policies()
                .into_iter()
                .filter(|policy| policy.approval == ToolApproval::Ask)
                .map(|policy| policy.name)
                .collect()
        })
        .unwrap_or_default();
    let connector_names = connector_tools
        .as_ref()
        .map(|set| set.names())
        .unwrap_or_default();
    tools.extend(connector_names.iter().cloned());
    let web_names = web_tools
        .as_ref()
        .map(|set| set.names())
        .unwrap_or_default();
    tools.extend(web_names.iter().cloned());
    options.ui = inputs.ui;
    // No AGENTS.md, no skills, no prompt templates, and no settings file: the
    // agent sees only Cottage's own prompt and the workspace's files.
    options.resources = Default::default();
    options.project_trusted = false;
    options.settings_file = None;
    // The person's instructions are part of the prompt, not of a settings file
    // and not of an event: nothing else here reads, logs, or stores them.
    options.settings.append_system_prompt = inputs.instructions;

    let session = match AgentSession::new(options).await {
        Ok(session) => Arc::new(session),
        Err(_) => {
            // Nothing owns the session's temp root yet, so remove it here.
            bash::remove_temp_root(bash_temp_root.as_deref());
            return Err(error::CODE_UNAVAILABLE.to_string());
        }
    };

    let listener = bridge.clone();
    session.subscribe(move |event| listener.handle(event));

    let entry = Arc::new(SessionEntry {
        conversation_id: inputs.conversation_id,
        session_id,
        session,
        workspace: inputs.workspace,
        workspace_is_user_root: inputs.workspace_is_user_root,
        output_dir: inputs.output_dir,
        bash_temp_root,
        consented: inputs.consented,
        activity,
        bridge,
        tools,
        device_tools: device_names,
        rememberable_tools,
        model_id,
        image_input,
        effort,
        permission_mode,
        bash_available,
        connector_tools: connector_names,
        web_tools: web_names,
        web_search_override: AtomicI8::new(-1),
    });
    // Enforce the live capability preferences on the tools Pi registered:
    // bash and web tools are registered even when off, but inactive until on.
    entry.apply_capability_tools();
    Ok(entry)
}

/// The live sessions, keyed by conversation.
///
/// Keeping the map behind a small type lets the idle and exit paths be tested
/// with real sessions built over a fake transport, without an app handle.
#[derive(Default)]
pub struct Sessions {
    map: AsyncMutex<HashMap<String, Arc<SessionEntry>>>,
}

impl Sessions {
    pub async fn get(&self, conversation_id: &str) -> Option<Arc<SessionEntry>> {
        self.map.lock().await.get(conversation_id).cloned()
    }

    pub async fn insert(&self, conversation_id: String, entry: Arc<SessionEntry>) {
        self.map.lock().await.insert(conversation_id, entry);
    }

    /// Every live session, for a live capability switch.
    pub async fn all(&self) -> Vec<Arc<SessionEntry>> {
        self.map.lock().await.values().cloned().collect()
    }

    pub async fn remove(&self, conversation_id: &str) -> Option<Arc<SessionEntry>> {
        self.map.lock().await.remove(conversation_id)
    }

    /// Take every session that has been idle past `IDLE_TIMEOUT` at `now`.
    pub async fn sweep_idle(&self, now: Instant) -> Vec<Arc<SessionEntry>> {
        let mut sessions = self.map.lock().await;
        let gone: Vec<String> = sessions
            .iter()
            .filter(|(_, entry)| {
                !entry.activity.running() && entry.activity.idle_for(now) >= IDLE_TIMEOUT
            })
            .map(|(id, _)| id.clone())
            .collect();
        gone.iter().filter_map(|id| sessions.remove(id)).collect()
    }

    /// Take every session, leaving the map empty.
    pub async fn drain(&self) -> Vec<Arc<SessionEntry>> {
        self.map
            .lock()
            .await
            .drain()
            .map(|(_, entry)| entry)
            .collect()
    }

    /// Every device tool that asks, by exact name, across the live sessions.
    ///
    /// A device grant is only ever honoured for one of these: a silent tool
    /// never asks, so a grant for it would be listed as allowed while nothing
    /// ever reads it as one.
    pub async fn rememberable_tools(&self) -> HashSet<String> {
        self.map
            .lock()
            .await
            .values()
            .flat_map(|entry| entry.rememberable_tools.iter().cloned())
            .collect()
    }

    #[cfg(test)]
    pub async fn len(&self) -> usize {
        self.map.lock().await.len()
    }
}

/// The phone webview's registered device-tool manifest.
///
/// Registration is tracked separately from the manifest value so a mobile host
/// can tell "the webview has not registered yet" from "the manifest is empty";
/// a remote start refuses the former instead of silently creating a tool-less
/// session that a later reuse would keep forever.
#[derive(Default)]
struct DeviceToolsRegistration {
    registered: bool,
    manifest: Option<Vec<DeviceToolSpec>>,
}

/// The Tauri-managed agent state.
pub struct AgentState {
    app: tauri::AppHandle,
    sessions: Sessions,
    /// The remote sessions, a sibling registry to the local one.
    remote: RemoteSessions,
    pending: Arc<PendingPermissions>,
    data_dir: Option<PathBuf>,
    pins: Option<Arc<TrustPins>>,
    /// Where each conversation's folder lives, for the life of the install.
    workspaces: Option<Arc<Workspaces>>,
    /// The tools this device allows, loaded once and written through.
    grants: Option<Arc<Mutex<DeviceGrants>>>,
    /// Approved modes per conversation, loaded once and written through.
    permission_modes: Option<Arc<Mutex<PermissionModes>>>,
    /// The phone's device-tool manifest, registered by the webview that owns
    /// it. Remote starts reuse it so a controller's session gains the same
    /// tools a local start has; desktop stores none.
    device_tools: Mutex<DeviceToolsRegistration>,
    /// Workspace folders the host-side native picker approved in this process.
    approved_roots: ApprovedRoots,
    /// The one content URI granted by the current Android picker result.
    picked_uris: PickedUriRegistry,
    sweeper: AtomicBool,
    /// Serialises session creation, so two starts cannot both build a session
    /// and discard one.
    start: AsyncMutex<()>,
}

impl AgentState {
    pub fn new(app: tauri::AppHandle) -> Self {
        let data_dir = app.path().app_data_dir().ok();
        let pins = data_dir
            .as_ref()
            .map(|dir| Arc::new(TrustPins::new(dir.join("agent-trust-pins.json"))));
        let workspaces = data_dir
            .as_ref()
            .map(|dir| Arc::new(Workspaces::new(dir.join(workspaces::REGISTRY_FILE))));
        let grants = data_dir.as_ref().map(|dir| {
            Arc::new(Mutex::new(DeviceGrants::load(
                &dir.join(grants::GRANTS_FILE),
            )))
        });
        let permission_modes = data_dir.as_ref().map(|dir| {
            Arc::new(Mutex::new(PermissionModes::load(
                &dir.join(permission_modes::MODES_FILE),
            )))
        });
        Self {
            app,
            sessions: Sessions::default(),
            remote: RemoteSessions::new(),
            pending: Arc::new(PendingPermissions::new()),
            data_dir,
            pins,
            workspaces,
            grants,
            permission_modes,
            device_tools: Mutex::new(DeviceToolsRegistration::default()),
            approved_roots: ApprovedRoots::new(),
            picked_uris: PickedUriRegistry::new(),
            sweeper: AtomicBool::new(false),
            start: AsyncMutex::new(()),
        }
    }

    fn data_dir(&self) -> Result<&Path, String> {
        self.data_dir
            .as_deref()
            .ok_or_else(|| error::CODE_WORKSPACE.to_string())
    }

    /// Canonicalise and remember a folder the host-side native picker selected.
    fn approve_picked_workspace_root(&self, raw: &str) -> Result<PathBuf, String> {
        self.approved_roots
            .approve_picked(raw)
            .map_err(|()| error::CODE_INVALID_INPUT.to_string())
    }

    /// Resolve an open/reveal path against the same process-lifetime approval
    /// registry the agent start gate uses.
    pub(crate) fn resolve_external_path(&self, raw: &str) -> Result<PathBuf, String> {
        crate::path_policy::resolve_workspace_path(
            raw,
            self.data_dir.as_deref(),
            &self.approved_roots,
        )
    }

    /// Register the exact content URI returned by the Android system picker.
    pub(crate) fn approve_picked_uri(&self, raw: &str) -> Result<String, String> {
        self.picked_uris
            .approve_picked(raw)
            .map_err(|()| error::CODE_INVALID_INPUT.to_string())
    }

    /// Whether the URI is the current picker-granted content URI.
    pub(crate) fn is_picked_uri_approved(&self, raw: &str) -> bool {
        self.picked_uris.is_approved(raw)
    }

    /// The app handle, for a command that builds its own environment.
    pub(crate) fn app(&self) -> &tauri::AppHandle {
        &self.app
    }

    /// The remote session registry.
    pub(crate) fn remote(&self) -> &RemoteSessions {
        &self.remote
    }

    pub(crate) fn pins(&self) -> Result<Arc<TrustPins>, String> {
        self.pins
            .clone()
            .ok_or_else(|| error::CODE_WORKSPACE.to_string())
    }

    fn grants(&self) -> Result<Arc<Mutex<DeviceGrants>>, String> {
        self.grants
            .clone()
            .ok_or_else(|| error::CODE_GRANTS.to_string())
    }

    fn grants_path(&self) -> Result<PathBuf, String> {
        Ok(self
            .data_dir
            .as_deref()
            .ok_or_else(|| error::CODE_GRANTS.to_string())?
            .join(grants::GRANTS_FILE))
    }

    fn permission_modes(&self) -> Result<Arc<Mutex<PermissionModes>>, String> {
        self.permission_modes
            .clone()
            .ok_or_else(|| permission_modes::SAVE_FAILURE.to_string())
    }

    fn permission_modes_path(&self) -> Result<PathBuf, String> {
        Ok(self
            .data_dir
            .as_deref()
            .ok_or_else(|| permission_modes::SAVE_FAILURE.to_string())?
            .join(permission_modes::MODES_FILE))
    }

    /// The saved mode for a conversation, defaulting to Ask when unavailable.
    fn saved_permission_mode(&self, conversation_id: &str) -> PermissionMode {
        self.permission_modes
            .as_ref()
            .map(|modes| {
                modes
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .get(conversation_id)
            })
            .unwrap_or(PermissionMode::Ask)
    }

    /// Recompute every live session's active tool list after a device-wide
    /// capability switch. Each session keeps its other capabilities.
    pub(crate) async fn refresh_active_tools(&self) {
        for entry in self.sessions.all().await {
            entry.apply_capability_tools();
        }
    }

    /// Change the device allow list and write it.
    ///
    /// The change stays in memory when the write fails, so this run keeps the
    /// grant the person just gave; the caller gets the fixed code and the
    /// failure is logged with copy that names no path. A change that refuses
    /// itself reports its own code and skips the write.
    fn edit_grants(
        &self,
        change: impl FnOnce(&mut DeviceGrants) -> Result<(), String>,
    ) -> Result<(), String> {
        let grants = self.grants()?;
        let path = self.grants_path()?;
        edit_grants_file(&grants, &path, change)
    }

    /// Drop sessions that have been idle past the timeout.
    async fn sweep_idle(&self) {
        close_idle_sessions(&self.sessions, &self.pending).await;
    }

    /// Start the single idle sweeper, once per app run.
    fn ensure_sweeper(&self) {
        if self.sweeper.swap(true, Ordering::SeqCst) {
            return;
        }
        let app = self.app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(IDLE_SWEEP_INTERVAL).await;
                if let Some(state) = app.try_state::<AgentState>() {
                    state.sweep_idle().await;
                } else {
                    return;
                }
            }
        });
    }

    async fn remove_session(&self, conversation_id: &str) -> Option<Arc<SessionEntry>> {
        remove_session_entry(&self.sessions, &self.pending, conversation_id).await
    }

    /// Abort and drop every session. Called when the app exits.
    pub async fn abort_all(&self) {
        abort_sessions(&self.sessions, &self.pending, &self.remote).await;
    }
}

/// The abort sequence, split from [`AgentState`] so a test can drive it without
/// an app handle.
async fn abort_sessions(
    sessions: &Sessions,
    pending: &PendingPermissions,
    remote: &RemoteSessions,
) {
    for entry in sessions.drain().await {
        entry.session.abort();
        pending.deny_all(&entry.conversation_id);
        pending.clear(&entry.conversation_id);
        remove_output_dir(
            &entry.output_dir,
            &entry.workspace,
            entry.workspace_is_user_root,
            entry.bash_temp_root.as_deref(),
        );
    }
    // Each entry's drop closes its SSH child and aborts its forwarder. No
    // daemon round trip runs here, so an app abort cannot wait on a host.
    remote.abort_all().await;
}

/// Drop a session by id: deny its pending confirmations, forget its grants, and
/// remove the tool-output directory it owns.
///
/// Split from [`AgentState`] so a test can prove a stop forgets the grants
/// without an app handle.
async fn remove_session_entry(
    sessions: &Sessions,
    pending: &PendingPermissions,
    conversation_id: &str,
) -> Option<Arc<SessionEntry>> {
    let entry = sessions.remove(conversation_id).await;
    if entry.is_some() {
        crate::agent::control::host_local::notify_session_removed(conversation_id);
    }
    if let Some(entry) = &entry {
        pending.deny_all(&entry.conversation_id);
        pending.clear(&entry.conversation_id);
        remove_output_dir(
            &entry.output_dir,
            &entry.workspace,
            entry.workspace_is_user_root,
            entry.bash_temp_root.as_deref(),
        );
    }
    entry
}

/// Close every session idle past [`IDLE_TIMEOUT`], pending prompts and files
/// included. Split from [`AgentState`] so a start can sweep under its lock
/// without an app handle, and a test can prove a refused start sweeps nothing.
async fn close_idle_sessions(sessions: &Sessions, pending: &PendingPermissions) {
    for entry in sessions.sweep_idle(Instant::now()).await {
        log::info!("Closing an idle agent session");
        entry.session.abort();
        pending.deny_all(&entry.conversation_id);
        pending.clear(&entry.conversation_id);
        cleanup_session_dirs(
            &entry.workspace,
            &entry.output_dir,
            entry.workspace_is_user_root,
            entry.bash_temp_root.as_deref(),
        );
    }
}

/// Remove one session's output directory.
///
/// A folder the person chose is never removed here, whatever path this call is
/// given: an output directory that is, contains, or sits inside that root is
/// left in place. `resolve_workspace` already refuses such a root, so this is
/// defence in depth against a future caller.
fn remove_output_dir(
    output_dir: &Path,
    workspace: &Path,
    workspace_is_user_root: bool,
    bash_temp_root: Option<&Path>,
) {
    bash::remove_temp_root(bash_temp_root);
    if workspace_is_user_root && paths_overlap(output_dir, workspace) {
        log::warn!("Refusing to remove an agent output directory that overlaps the workspace");
        return;
    }
    if let Err(error) = std::fs::remove_dir_all(output_dir) {
        if error.kind() != std::io::ErrorKind::NotFound {
            log::warn!("Could not remove the agent output directory: {error}");
        }
    }
}

/// Resolve a path that may not exist yet through its canonical parent.
///
/// `canonicalize` fails on a missing path, so an output directory is compared
/// through the app-data tree it will be created in. A path that cannot be
/// resolved at all is returned unchanged.
fn resolved_path(path: &Path) -> PathBuf {
    if let Ok(canonical) = std::fs::canonicalize(path) {
        return canonical;
    }
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => match std::fs::canonicalize(parent) {
            Ok(parent) => parent.join(name),
            Err(_) => path.to_path_buf(),
        },
        _ => path.to_path_buf(),
    }
}

/// True when one path is the other, contains it, or sits inside it.
fn paths_overlap(left: &Path, right: &Path) -> bool {
    let left = resolved_path(left);
    let right = resolved_path(right);
    left == right || left.starts_with(&right) || right.starts_with(&left)
}

/// A conversation id becomes a folder name, so it is limited to a safe shape.
pub fn valid_conversation_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// The argument checks a start runs before it locks or sweeps.
fn check_start_args(conversation_id: &str, instructions: &Option<String>) -> Result<(), String> {
    if !valid_conversation_id(conversation_id) {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    check_instructions(instructions)
}

/// Refuse an instruction block over the cap, reading the value without taking
/// it.
///
/// The start prologue asks first, so a refused block never waits on the start
/// lock and never closes an idle session. The directory step asks again, since
/// it is where the tree appears.
fn check_instructions(value: &Option<String>) -> Result<(), String> {
    let Some(text) = value else {
        return Ok(());
    };
    if text.trim().chars().count() > MAX_INSTRUCTIONS_CHARS {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    Ok(())
}

/// What a new session's directories hold, with the block already checked.
struct NewSession {
    instructions: Option<String>,
    workspace: PathBuf,
    workspace_is_user_root: bool,
    output_dir: PathBuf,
}

/// Resolve and check the directories a new session runs in, making neither.
///
/// This is everything a start can still refuse on before it touches a session
/// that is already live: the instruction block, the workspace root, and the
/// shape of the app-managed paths. A start that replaces a live session calls
/// it first, so a refused start leaves the old session and its run alone, and
/// [`make_session_dirs`] is the only step that writes.
fn plan_session_dirs(
    data_dir: &Path,
    conversation_id: &str,
    instructions: Option<String>,
    workspace_root: Option<&str>,
) -> Result<NewSession, String> {
    let instructions = prepare_instructions(instructions)?;

    let (workspace, workspace_is_user_root) =
        resolve_workspace(data_dir, conversation_id, workspace_root)?;

    Ok(NewSession {
        instructions,
        workspace,
        workspace_is_user_root,
        output_dir: data_dir.join(OUTPUT_ROOT).join(conversation_id),
    })
}

/// Make the directories a resolved start runs in.
///
/// This is the only place a start creates a directory. The app-managed
/// workspace is made here and comes back canonicalised; a folder the person
/// chose is already absolute and is used as it is. A failure removes whatever
/// this call made, so a start that cannot run leaves no tree behind.
fn make_session_dirs(planned: NewSession) -> Result<NewSession, String> {
    let NewSession {
        instructions,
        workspace,
        workspace_is_user_root,
        output_dir,
    } = planned;

    let workspace = if workspace_is_user_root {
        workspace
    } else {
        std::fs::create_dir_all(&workspace).map_err(|_| error::CODE_WORKSPACE.to_string())?;
        std::fs::canonicalize(&workspace).map_err(|_| error::CODE_WORKSPACE.to_string())?
    };

    if let Err(_error) = std::fs::create_dir_all(&output_dir) {
        cleanup_session_dirs(&workspace, &output_dir, workspace_is_user_root, None);
        return Err(error::CODE_WORKSPACE.to_string());
    }

    Ok(NewSession {
        instructions,
        workspace,
        workspace_is_user_root,
        output_dir,
    })
}

/// The appended prompt block a start asks for, or `None` when it asks for none.
///
/// The value is trimmed, and blank means none. More than
/// [`MAX_INSTRUCTIONS_CHARS`] code points is refused with `agent-invalid-input`;
/// the count is characters, never bytes, so a multi-byte text is not cut short.
/// The text reaches only the session's prompt: it is never logged, and never
/// part of an event or an error message.
pub fn prepare_instructions(value: Option<String>) -> Result<Option<String>, String> {
    check_instructions(&value)?;
    let Some(text) = value else {
        return Ok(None);
    };
    let text = text.trim();
    if text.is_empty() {
        return Ok(None);
    }
    Ok(Some(format!("{INSTRUCTIONS_HEADING}\n\n{text}")))
}

/// What [`session_inputs`] resolved for a start, before the session exists.
///
/// Every field is decided before a replacement can end the live session, and
/// none of them writes to the tree: the directories are only resolved, and
/// [`make_session_dirs`] is what creates them.
struct PreparedSession {
    /// The directories this start runs in, checked but not made.
    dirs: NewSession,
    registry: ModelRegistry,
    model: pi_ai::Model,
    emitter: Arc<dyn AgentEmitter>,
    ui: Arc<dyn pi_coding_agent::extensions::ExtensionUi>,
    /// The connected apps this session may call, snapshotted at start.
    connectors: Option<ConnectorRegistry>,
    /// The web tools whenever the toolset can be built, registered even when
    /// the preference is off so a live switch can activate them.
    web_tools: Option<Arc<WebToolSet>>,
    /// The tools this device allows, shared with the settings commands.
    grants: Arc<Mutex<DeviceGrants>>,
    /// The approval mode resolved from the saved map before the session exists.
    permission_mode: PermissionMode,
}

/// Build the web toolset whenever it can be built, regardless of the preference.
///
/// Off is the default, so the tools start inactive; registering them lets a
/// live switch activate them without a restart. A build failure is logged with
/// fixed copy and leaves the session without web tools rather than failing the
/// chat.
fn prepare_web_tools(
    build: impl FnOnce() -> Result<Arc<WebToolSet>, String>,
) -> Option<Arc<WebToolSet>> {
    match build() {
        Ok(set) => Some(set),
        Err(reason) => {
            log::warn!("Web search is unavailable: {reason}");
            None
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn session_inputs(
    state: &AgentState,
    conversation_id: &str,
    proxy_url: &str,
    workspace_root: Option<&str>,
    instructions: Option<String>,
    device_tools: Option<&DeviceToolSet>,
    selection: &ModelSelection,
    permission_mode: PermissionMode,
) -> Result<PreparedSession, String> {
    // The proxy was resolved by the command, so a build with no usable one
    // failed before anything was created; only its origin is derived here.
    let proxy_origin = crate::agent::provider::proxy_origin(proxy_url)
        .map_err(|_| error::CODE_NOT_CONFIGURED.to_string())?;
    let data_dir = state.data_dir()?.to_path_buf();
    let pins = state.pins()?;

    // The instruction block and the workspace root are checked here, before
    // any directory exists and before a live session is touched.
    let dirs = plan_session_dirs(&data_dir, conversation_id, instructions, workspace_root)?;

    let transport = Arc::new(CottageTransport::new(Arc::new(SealedPost::new(
        proxy_url.to_string(),
        proxy_origin,
        pins.clone(),
    ))));
    let keys = Arc::new(SessionKeys::new(Arc::new(AuthTokenSource::new(
        state.app.clone(),
    ))));
    let (registry, model) = registry_for(transport, keys, proxy_url, selection);
    let web_tools = prepare_web_tools(|| {
        let tokens = Arc::new(AuthTokenSource::new(state.app.clone()));
        web::build_web_tools(proxy_url, pins.clone(), tokens)
    });

    let tauri_emitter: Arc<dyn AgentEmitter> =
        Arc::new(crate::agent::events::TauriEmitter::new(state.app.clone()));
    let emitter = crate::agent::control::host_local::wrap_emitter(tauri_emitter, conversation_id);
    // The device tools that ask: the only tools a reply may keep for the
    // device. The session builds its policies from the same set.
    let rememberable_names: HashSet<String> = device_tools
        .map(|set| {
            set.policies()
                .into_iter()
                .filter(|policy| policy.approval == ToolApproval::Ask)
                .map(|policy| policy.name)
                .collect()
        })
        .unwrap_or_default();
    let ui: Arc<dyn pi_coding_agent::extensions::ExtensionUi> = Arc::new(BridgeExtensionUi::new(
        emitter.clone(),
        conversation_id,
        state.pending.clone(),
        Arc::new(rememberable_names),
    ));

    Ok(PreparedSession {
        dirs,
        registry,
        model,
        emitter,
        ui,
        connectors: connector_snapshot(&state.app),
        web_tools,
        grants: state.grants()?,
        permission_mode,
    })
}

/// Pick the folder a start runs in.
///
/// An absent or blank root keeps the app-managed folder, returned here as the
/// path a start composes and created later by [`make_session_dirs`], so a
/// replacement start can still refuse without making anything. A root the
/// person chose is validated and used as canonicalised, and this call neither
/// creates it nor records it for deletion. The second value says the root
/// belongs to the person, so cleanup must leave it alone.
fn resolve_workspace(
    data_dir: &Path,
    conversation_id: &str,
    workspace_root: Option<&str>,
) -> Result<(PathBuf, bool), String> {
    let chosen = workspace_root.filter(|value| !value.trim().is_empty());
    if let Some(value) = chosen {
        let app_roots = [data_dir.join(WORKSPACE_ROOT)];
        let path = workspace::user_root_with_roots(value, &app_roots)
            .map_err(|()| error::CODE_INVALID_INPUT.to_string())?;
        // Both directories below are this crate's own and are deleted with the
        // session, so a chosen root that overlaps either is refused: a root is
        // never removed, and a delete must not reach into the person's folder.
        for owned in [
            data_dir.join(OUTPUT_ROOT).join(conversation_id),
            data_dir.join(WORKSPACE_ROOT).join(conversation_id),
        ] {
            if paths_overlap(&path, &owned) {
                return Err(error::CODE_INVALID_INPUT.to_string());
            }
        }
        return Ok((path, true));
    }

    Ok((data_dir.join(WORKSPACE_ROOT).join(conversation_id), false))
}

/// The connectors a new session offers.
///
/// The registry is snapshotted once, at start, so a connect or reconnect after
/// this point applies to the next session rather than to a run in progress.
///
/// A host test, or a build with no connector state, starts with no connector
/// tools; the empty answer is what lets a session run without them.
fn connector_snapshot(app: &tauri::AppHandle) -> Option<ConnectorRegistry> {
    snapshot(app.try_state::<ConnectorState>().as_deref())
}

/// The snapshot, split from the app handle so a host test can prove the absent
/// answer.
fn snapshot(state: Option<&ConnectorState>) -> Option<ConnectorRegistry> {
    state.map(ConnectorState::registry)
}

/// What a start does with a conversation that may already have a session.
pub(crate) enum StartPlan {
    /// The live session, which keeps the workspace, prompt, model and level it
    /// started with.
    Reuse(Arc<SessionEntry>),
    /// A new session, with the instruction block this start applied.
    Create(Option<String>),
    /// The live session answers on another model or level: it is ended the way
    /// Stop ends it, and a new session is built for what this start asks for.
    Replace(Option<String>),
}

/// Whether one live session already answers what this start asks for.
///
/// A session's model and effort are settings of that session: Pi builds one
/// registry, one model and one level when it starts, and every turn reuses them.
/// So a start that names another model or another level ends that session
/// instead of handing it a request it cannot honour — a chat whose composer
/// says one model must never keep being answered by another.
///
/// The instructions are not part of this: a live session keeps the prompt it
/// started with, so a changed block alone never restarts anything.
pub(crate) fn start_plan(
    existing: Option<Arc<SessionEntry>>,
    instructions: Option<String>,
    selection: &ModelSelection,
    thinking_level: ThinkingLevel,
) -> StartPlan {
    let Some(entry) = existing else {
        return StartPlan::Create(instructions);
    };
    let effort = selection
        .reasoning
        .then(|| effort_name(thinking_level).to_string());
    if entry.model_id == selection.id
        && entry.effort == effort
        && entry.image_input == selection.image_input
    {
        return StartPlan::Reuse(entry);
    }
    StartPlan::Replace(instructions)
}

/// The start prologue: check the arguments, then take the start lock and close
/// idle sessions, returning the guard the rest of the start runs under.
///
/// The check comes first, so a refused start neither waits on another start nor
/// closes an idle session on its way out.
async fn begin_start<'a>(
    lock: &'a AsyncMutex<()>,
    sessions: &Sessions,
    pending: &PendingPermissions,
    conversation_id: &str,
    instructions: &Option<String>,
) -> Result<tokio::sync::MutexGuard<'a, ()>, String> {
    check_start_args(conversation_id, instructions)?;
    let guard = lock.lock().await;
    close_idle_sessions(sessions, pending).await;
    Ok(guard)
}

#[cfg(desktop)]
static WORKSPACE_PICK_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Open the host's native folder picker and approve its result. The renderer
/// supplies no path, so it cannot approve a directory without the user
/// choosing it in the host dialog.
#[tauri::command]
pub async fn agent_pick_workspace_root(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AgentState>,
) -> Result<Option<String>, String> {
    #[cfg(desktop)]
    {
        if window.label() != "main" {
            return Err(error::CODE_INVALID_INPUT.to_string());
        }
        let _guard = WORKSPACE_PICK_LOCK
            .try_lock()
            .map_err(|_| error::CODE_UNAVAILABLE.to_string())?;
        let (sender, receiver) = tokio::sync::oneshot::channel();
        window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("Choose a project folder")
            .pick_folder(move |path| {
                let _ = sender.send(path);
            });
        let Some(path) = receiver
            .await
            .map_err(|_| error::CODE_UNAVAILABLE.to_string())?
        else {
            return Ok(None);
        };
        let path = path
            .into_path()
            .map_err(|_| error::CODE_INVALID_INPUT.to_string())?;
        let raw = path
            .to_str()
            .ok_or_else(|| error::CODE_INVALID_INPUT.to_string())?;
        state
            .approve_picked_workspace_root(raw)
            .map(|canonical| Some(canonical.to_string_lossy().into_owned()))
    }
    #[cfg(not(desktop))]
    {
        let _ = (window, state);
        Err(error::CODE_UNAVAILABLE.to_string())
    }
}

fn gate_agent_workspace_root(
    raw: Option<&str>,
    conversation_id: &str,
    data_dir: Option<&Path>,
    approved: &ApprovedRoots,
) -> Result<Option<PathBuf>, String> {
    let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let app_roots: Vec<PathBuf> = data_dir
        .map(|dir| vec![dir.join(WORKSPACE_ROOT)])
        .unwrap_or_default();
    let canonical = workspace::user_root_with_roots(raw, &app_roots)
        .map_err(|()| error::CODE_INVALID_INPUT.to_string())?;
    let app_managed = data_dir
        .and_then(|dir| app_managed_workspace_root(dir, conversation_id))
        .is_some_and(|expected| expected == canonical);
    if !app_managed && !approved.is_approved(&canonical) {
        return Err(error::CODE_WORKSPACE_APPROVAL_REQUIRED.to_string());
    }
    Ok(Some(canonical))
}

/// Gate a start's workspace root and then run the start itself.
///
/// `agent_start` uses this for every local start. Keeping the gate and the
/// handoff together makes the process approval a read-only check: it is never
/// consumed before `start_agent` runs, whether that start succeeds or fails.
async fn start_agent_with_workspace_approval<T, F, Fut>(
    approved: &ApprovedRoots,
    data_dir: Option<&Path>,
    conversation_id: &str,
    workspace_root: Option<&str>,
    start: F,
) -> Result<T, String>
where
    F: FnOnce(Option<String>) -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    let workspace_root =
        gate_agent_workspace_root(workspace_root, conversation_id, data_dir, approved)?;
    let workspace_root = workspace_root.map(|path| path.to_string_lossy().into_owned());
    start(workspace_root).await
}

fn app_managed_workspace_root(data_dir: &Path, conversation_id: &str) -> Option<PathBuf> {
    if !valid_conversation_id(conversation_id) {
        return None;
    }
    let base = std::fs::canonicalize(data_dir).ok()?;
    let workspaces = base.join(WORKSPACE_ROOT);
    let workspaces_meta = std::fs::symlink_metadata(&workspaces).ok()?;
    if workspaces_meta.file_type().is_symlink() || !workspaces_meta.file_type().is_dir() {
        return None;
    }
    let expected = workspaces.join(conversation_id);
    let meta = std::fs::symlink_metadata(&expected).ok()?;
    if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
        return None;
    }
    let canonical = std::fs::canonicalize(&expected).ok()?;
    (canonical == expected).then_some(canonical)
}

/// Start, or return, the agent for a conversation.
///
/// `proxy_url` is the proxy the webview's chat surface uses. Sending it keeps
/// both halves on one service; an absent or blank value falls back to this
/// build's configuration, and neither source yielding a usable URL rejects with
/// `agent-not-configured` before any directory or pin is touched.
///
/// `workspace_root` is an optional folder the person chose. Absent or blank it
/// keeps the app-managed workspace. A present value must be an absolute,
/// existing directory that the host-side native picker approved in this
/// process, or the exact app-managed workspace for this conversation; it
/// becomes the session workspace as canonicalised, and this crate never
/// creates, clears, or removes it. A picker approval lasts for the life of the
/// process: successful and failed starts both keep it, while an app restart
/// starts empty and requires the folder to be picked again. Nothing is
/// persisted to disk.
///
/// `instructions` is the block a new session's prompt appends, usually the app
/// instructions and a project's own. Absent or blank it appends nothing. On an
/// existing conversation the value is ignored: a session keeps the prompt it
/// started with, and is not restarted or stopped to apply a new one.
///
/// `model` is the catalog id the conversation runs, and `reasoning_efforts` the
/// effort tiers that catalog entry advertises, highest first. Both come from the
/// same entry the composer read, so the agent asks for the model and the effort
/// the person sees. Absent or blank `model` keeps the documented default; an id
/// or effort name that cannot travel is refused before anything is created.
/// `reasoning` says that entry reasons even when it publishes no tiers, and an
/// effort sent at all already says so.
/// `reasoning_effort` is the level a turn asks for: absent asks for the lowest
/// safe tier, `none` asks for off, and an unknown name is refused.
///
/// A live session keeps the model and the level it started with, so this start
/// ends it and builds a new one when either differs; the ended run settles as
/// stopped rather than being cut off unseen. The instructions never do that: a
/// live session keeps the prompt it started with.
///
/// A replacement resolves everything the new session needs — the proxy, the
/// workspace root, the block, the model, the pinned transport, the grants —
/// before it ends the live session, so a start that is refused leaves that
/// session and any reply in flight exactly as they were. The directories and
/// the session itself are made afterwards.
///
/// The block is checked in the start prologue, before the lock and the sweep,
/// and again where a start resolves its directories: an oversized one neither
/// closes an idle session nor creates anything.
#[allow(clippy::too_many_arguments)]
async fn start_agent(
    state: &AgentState,
    conversation_id: String,
    proxy_url: Option<String>,
    device_tools: Option<Vec<DeviceToolSpec>>,
    workspace_root: Option<String>,
    instructions: Option<String>,
    model: Option<String>,
    reasoning_effort: Option<String>,
    reasoning_efforts: Option<Vec<String>>,
    reasoning: Option<bool>,
    image_input: Option<bool>,
    host_permission_mode: Option<PermissionMode>,
) -> Result<AgentStartInfo, String> {
    // Both checks run before the lock: a refused selection never waits on
    // another start, closes an idle session, or creates a directory.
    let thinking_level = parse_thinking_level(reasoning_effort.as_deref())?;
    // An effort is what a caller uses to describe a reasoning entry with no
    // published tiers, so sending one says the model reasons.
    let selection = parse_model_selection(
        model,
        reasoning_efforts,
        reasoning.unwrap_or(false) || reasoning_effort.is_some(),
        image_input.unwrap_or(false),
    )?;

    // One start at a time: two concurrent calls for a new conversation would
    // otherwise build two sessions and throw one away, with its directories.
    // The argument check runs before the lock, so a refused start does neither.
    let _starting = begin_start(
        &state.start,
        &state.sessions,
        &state.pending,
        &conversation_id,
        &instructions,
    )
    .await?;

    // Validated before any directory, pin or session exists. Off the phone a
    // non-empty manifest is refused outright, so desktop gains no tools.
    let device_tools = device::prepare(&state.app, device_tools)?;

    let plan = start_plan(
        state.sessions.get(&conversation_id).await,
        instructions,
        &selection,
        thinking_level,
    );
    let (instructions, replace) = match plan {
        StartPlan::Reuse(entry) => {
            // Idempotent: a live session keeps its own workspace, prompt, model
            // and level, whatever this call carries. The block it carried is
            // dropped.
            return Ok(start_info(&entry));
        }
        StartPlan::Create(instructions) => (instructions, false),
        StartPlan::Replace(instructions) => (instructions, true),
    };

    // Fail closed before the first directory is made. A running session above
    // needs no proxy: its trust decision was already made.
    let proxy_url = command_proxy_url(proxy_url, configured_proxy_url)?;

    // Everything this start can refuse on is resolved before the live session
    // is touched, so a refused replacement leaves the session, its model and
    // any run in flight exactly as they were. Only the directories and the
    // session itself are made after the old one goes.
    // A new or replacement session keeps the conversation's saved mode; a
    // controller's host session uses the mode it sent, defaulting to Ask.
    let permission_mode =
        host_permission_mode.unwrap_or_else(|| state.saved_permission_mode(&conversation_id));
    let prepared = resolve_before_replace(
        &state.sessions,
        &state.pending,
        &conversation_id,
        replace,
        || {
            session_inputs(
                state,
                &conversation_id,
                &proxy_url,
                workspace_root.as_deref(),
                instructions,
                device_tools.as_deref(),
                &selection,
                permission_mode,
            )
        },
    )
    .await?;

    let NewSession {
        instructions,
        workspace,
        workspace_is_user_root,
        output_dir,
    } = make_session_dirs(prepared.dirs)?;

    let app_workspace_roots = if workspace_is_user_root {
        Vec::new()
    } else {
        state
            .data_dir
            .as_deref()
            .map(|dir| vec![dir.join(WORKSPACE_ROOT)])
            .unwrap_or_default()
    };
    let created = create_session(SessionInputs {
        conversation_id: conversation_id.clone(),
        workspace: workspace.clone(),
        workspace_is_user_root,
        app_workspace_roots,
        output_dir: output_dir.clone(),
        registry: prepared.registry,
        model: prepared.model,
        emitter: prepared.emitter,
        consented: Arc::new(AtomicBool::new(false)),
        ui: prepared.ui,
        device_tools,
        connectors: prepared.connectors,
        web_tools: prepared.web_tools,
        grants: prepared.grants,
        permission_mode: prepared.permission_mode,
        instructions,
        thinking_level,
    })
    .await;

    let info = finish_start(
        &state.sessions,
        state.workspaces.as_deref(),
        &conversation_id,
        created,
        &workspace,
        &output_dir,
        workspace_is_user_root,
    )
    .await?;
    state.ensure_sweeper();
    Ok(info)
}

/// Validate a manifest a remote host start will reuse. The platform check runs
/// before tool construction, matching `device::prepare_for`: a desktop build
/// refuses a non-empty manifest instead of carrying phone tools.
fn validated_device_tools(
    platform_supports_devices: bool,
    manifest: Option<Vec<DeviceToolSpec>>,
) -> Result<Option<Vec<DeviceToolSpec>>, String> {
    let Some(manifest) = manifest else {
        return Ok(None);
    };
    if manifest.is_empty() {
        return Ok(None);
    }
    if !platform_supports_devices {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    device::validate(manifest)
        .map(Some)
        .map_err(|_| error::CODE_INVALID_INPUT.to_string())
}

/// Resolve the manifest a host start should use. Desktop needs no registration;
/// a phone must have registered before a controller can start a session, so a
/// cold-start race refuses instead of creating a session without device tools.
fn registered_host_device_tools(
    platform_supports_devices: bool,
    registration: &DeviceToolsRegistration,
) -> Result<Option<Vec<DeviceToolSpec>>, String> {
    if !platform_supports_devices {
        return Ok(None);
    }
    if !registration.registered {
        return Err(error::CODE_UNAVAILABLE.to_string());
    }
    Ok(registration.manifest.clone())
}

/// Store the phone webview's device-tool manifest for later host starts.
///
/// The manifest is owned by the webview; a remote controller never sends one.
/// Keeping the validated copy here lets a session started for a controller use
/// the same device tools a local start receives.
#[tauri::command]
pub fn agent_set_device_tools(
    state: tauri::State<'_, AgentState>,
    device_tools: Option<Vec<DeviceToolSpec>>,
) -> Result<(), String> {
    let manifest = validated_device_tools(cfg!(mobile), device_tools)?;
    let mut slot = state
        .device_tools
        .lock()
        .map_err(|_| error::CODE_UNAVAILABLE.to_string())?;
    slot.manifest = manifest;
    slot.registered = true;
    Ok(())
}

/// Start, or return, the agent for a conversation.
#[tauri::command]
pub async fn agent_start(
    state: tauri::State<'_, AgentState>,
    conversation_id: String,
    proxy_url: Option<String>,
    device_tools: Option<Vec<DeviceToolSpec>>,
    workspace_root: Option<String>,
    instructions: Option<String>,
    model: Option<String>,
    reasoning_effort: Option<String>,
    reasoning_efforts: Option<Vec<String>>,
    reasoning: Option<bool>,
    image_input: Option<bool>,
) -> Result<AgentStartInfo, String> {
    let remembered_tools = device_tools.clone();
    let state_ref = &*state;
    let gate_conversation_id = conversation_id.clone();
    let info = start_agent_with_workspace_approval(
        &state_ref.approved_roots,
        state_ref.data_dir.as_deref(),
        &gate_conversation_id,
        workspace_root.as_deref(),
        |workspace_root| async move {
            start_agent(
                state_ref,
                conversation_id,
                proxy_url,
                device_tools,
                workspace_root,
                instructions,
                model,
                reasoning_effort,
                reasoning_efforts,
                reasoning,
                image_input,
                None,
            )
            .await
        },
    )
    .await?;
    if let Some(manifest) = remembered_tools {
        if let Ok(mut slot) = state.device_tools.lock() {
            slot.manifest = if manifest.is_empty() {
                None
            } else {
                Some(manifest)
            };
            slot.registered = true;
        }
    }
    Ok(info)
}

/// Resolve a replacement start's inputs, then and only then end the live
/// session it takes the place of.
///
/// The order is the whole point. `resolve` decides everything a start can
/// refuse — the proxy, the model and level, the instruction block, the
/// workspace root, the data directory, the grant list — and a `?` there returns
/// before the old session is touched. A refused start therefore leaves the live
/// session, the model it runs and any reply in flight exactly as they were.
///
/// Only an accepted replacement drops the session, the way `agent_stop` does:
/// pending confirmations denied, the run aborted, the session removed, its
/// output directory cleared. That has to happen before the new directory tree
/// is made, because the output directory is this conversation's own and would
/// otherwise take the replacement's with it.
async fn resolve_before_replace<T>(
    sessions: &Sessions,
    pending: &PendingPermissions,
    conversation_id: &str,
    replace: bool,
    resolve: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let resolved = resolve()?;
    if replace {
        if let Some(stale) = remove_session_entry(sessions, pending, conversation_id).await {
            stale.session.abort();
        }
    }
    Ok(resolved)
}

/// Finish a start from the session-creation outcome.
///
/// The order is the point: a created session is recorded in the workspace
/// registry, then installed. A failed one is cleaned up and recorded nowhere,
/// so the registry never names a folder no session started in, and a failed
/// start leaves both the tree and the registry as they were.
///
/// The record is best effort. A registry that cannot be written was already
/// logged with fixed copy, and it never fails the start: the session runs, and
/// the listing falls back to the live session as it always did.
///
/// The outcome is a value rather than a call here, so the rule is provable
/// without a Tauri app handle.
async fn finish_start(
    sessions: &Sessions,
    workspaces: Option<&Workspaces>,
    conversation_id: &str,
    created: Result<Arc<SessionEntry>, String>,
    workspace: &Path,
    output_dir: &Path,
    workspace_is_user_root: bool,
) -> Result<AgentStartInfo, String> {
    let entry = match created {
        Ok(entry) => entry,
        Err(cause) => {
            // Nothing was registered, so the directories this call created
            // must not outlive the failure. A user-provided root is not ours,
            // so cleanup leaves it in place.
            cleanup_session_dirs(workspace, output_dir, workspace_is_user_root, None);
            return Err(cause);
        }
    };
    if let Some(workspaces) = workspaces {
        let _ = workspaces.record(conversation_id, &entry.workspace);
    }
    let info = start_info(&entry);
    sessions.insert(conversation_id.to_string(), entry).await;
    crate::agent::control::host_local::notify_session_started(conversation_id);
    Ok(info)
}

/// Remove what a failed start created. The app-managed workspace is shared by
/// conversation id, so it is removed only when empty; the output directory is
/// this session's own. A folder the person chose is never removed here.
fn cleanup_session_dirs(
    workspace: &Path,
    output_dir: &Path,
    workspace_is_user_root: bool,
    bash_temp_root: Option<&Path>,
) {
    bash::remove_temp_root(bash_temp_root);
    // Never remove an output directory that overlaps a folder the person chose.
    if !(workspace_is_user_root && paths_overlap(output_dir, workspace)) {
        let _ = std::fs::remove_dir(output_dir);
    }
    if !workspace_is_user_root {
        let _ = std::fs::remove_dir(workspace);
    }
}

fn start_info(entry: &SessionEntry) -> AgentStartInfo {
    AgentStartInfo {
        conversation_id: entry.conversation_id.clone(),
        session_id: entry.session_id.clone(),
        workspace: entry.workspace.to_string_lossy().to_string(),
        tools: entry.tools.clone(),
        model: entry.model_id.clone(),
    }
}

/// One image attached to a native agent prompt, already compressed by the webview.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptImage {
    data: String,
    mime_type: String,
}

const MAX_PROMPT_IMAGES: usize = 4;
const MAX_PROMPT_IMAGE_BASE64: usize = 2_000_000;
const MAX_PROMPT_IMAGE_BYTES: usize = 1_500_000;

/// Validate prompt images before they reach Pi's decoder.
fn prompt_images(images: Option<Vec<PromptImage>>) -> Result<Vec<pi_ai::ImageContent>, String> {
    let Some(images) = images else {
        return Ok(Vec::new());
    };
    if images.len() > MAX_PROMPT_IMAGES {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    let mut accepted = Vec::with_capacity(images.len());
    for image in images {
        if image.data.is_empty()
            || image.data.len() > MAX_PROMPT_IMAGE_BASE64
            || !matches!(
                image.mime_type.as_str(),
                "image/png" | "image/jpeg" | "image/webp"
            )
        {
            return Err(error::CODE_INVALID_INPUT.to_string());
        }
        let decoded = BASE64
            .decode(&image.data)
            .map_err(|_| error::CODE_INVALID_INPUT.to_string())?;
        if decoded.is_empty() || decoded.len() > MAX_PROMPT_IMAGE_BYTES {
            return Err(error::CODE_INVALID_INPUT.to_string());
        }
        accepted.push(pi_ai::ImageContent {
            data: image.data,
            mime_type: image.mime_type,
        });
    }
    Ok(accepted)
}

/// Send a prompt. The turn runs in the background; `agent://settled` ends it.
#[tauri::command]
pub async fn agent_prompt(
    state: tauri::State<'_, AgentState>,
    conversation_id: String,
    text: String,
    images: Option<Vec<PromptImage>>,
) -> Result<(), String> {
    prompt_agent(&state, conversation_id, text, images).await
}

async fn prompt_agent(
    state: &AgentState,
    conversation_id: String,
    text: String,
    images: Option<Vec<PromptImage>>,
) -> Result<(), String> {
    if text.trim().is_empty() {
        return Err(error::CODE_EMPTY_PROMPT.to_string());
    }
    let images = prompt_images(images)?;
    state.sweep_idle().await;

    let entry = state
        .sessions
        .get(&conversation_id)
        .await
        .ok_or_else(|| error::CODE_NOT_STARTED.to_string())?;

    if entry.activity.running() {
        // A new prompt joins the active turn as a follow-up instead of
        // starting a second one. Pi reports that as `Queued`.
        entry.activity.queued.store(true, Ordering::SeqCst);
    }
    let run = entry.activity.begin_run();

    let session = entry.session.clone();
    let activity = entry.activity.clone();
    let bridge = entry.bridge.clone();
    let app = state.app.clone();

    tauri::async_runtime::spawn(async move {
        let options = PromptOptions {
            images,
            streaming_behavior: Some(StreamingBehavior::FollowUp),
            expand: false,
            source: InputSource::Interactive,
        };
        let outcome = std::panic::AssertUnwindSafe(session.prompt(&text, options))
            .catch_unwind()
            .await;
        match outcome {
            Ok(result) => apply_prompt_outcome(result, run, &activity, &bridge),
            Err(_) => {
                // A panic in the run must not take the app down. Report it,
                // then drop the session so the next prompt starts clean.
                activity.settle_if_current(run);
                log::warn!("agent run panicked for {conversation_id}");
                bridge.emit_error(error::CODE_RUN_FAILED, error::MESSAGE_RUN_FAILED);
                if let Some(state) = app.try_state::<AgentState>() {
                    state.remove_session(&conversation_id).await;
                }
            }
        }
    });

    Ok(())
}

/// The code and fixed copy for a prompt the session refused.
///
/// Only a refusal the person can act on gets its own sentence. Everything else
/// stays the general run failure, because naming it would take the reason out
/// of the runtime and into the UI, where it cannot be trusted to stay free of
/// an upstream body.
fn prompt_failure(error: &pi_coding_agent::AgentSessionError) -> (&'static str, &'static str) {
    use pi_coding_agent::AgentSessionError;
    match error {
        AgentSessionError::NoModel => (
            error::CODE_MODEL_UNAVAILABLE,
            error::MESSAGE_MODEL_UNAVAILABLE,
        ),
        AgentSessionError::MissingSessionCwd(_) => {
            (error::CODE_WORKSPACE, error::MESSAGE_WORKSPACE)
        }
        _ => (error::CODE_RUN_FAILED, error::MESSAGE_RUN_FAILED),
    }
}

/// The variant name of a refused prompt, for the local log only.
///
/// The name is enough to tell a device run apart. The payloads are not: a
/// `Failed` body is upstream text and a working-directory issue carries a
/// path, and neither belongs in a log.
fn prompt_error_variant(error: &pi_coding_agent::AgentSessionError) -> &'static str {
    use pi_coding_agent::AgentSessionError;
    match error {
        AgentSessionError::Busy => "busy",
        AgentSessionError::NoModel => "no-model",
        AgentSessionError::NothingToCompact => "nothing-to-compact",
        AgentSessionError::Cancelled => "cancelled",
        AgentSessionError::Agent(_) => "agent",
        AgentSessionError::Session(_) => "session",
        AgentSessionError::MissingSessionCwd(_) => "missing-session-cwd",
        AgentSessionError::ImportFileNotFound(_) => "import-file-not-found",
        AgentSessionError::Failed(_) => "failed",
    }
}

/// What a finished prompt call means for the run state.
///
/// A `Queued` prompt is still part of the active turn. A `Handled` prompt ran
/// no model turn, so no `Settled` event will arrive and this must settle it. A
/// refusal leaves the session running only if something else is still driving
/// it, which is not the case for any of these outcomes.
fn apply_prompt_outcome(
    result: Result<PromptOutcome, pi_coding_agent::AgentSessionError>,
    run: u64,
    activity: &Activity,
    bridge: &EventBridge,
) {
    match result {
        Ok(PromptOutcome::Queued) => activity.queued.store(true, Ordering::SeqCst),
        Ok(PromptOutcome::Completed) | Ok(PromptOutcome::Handled) => {
            activity.settle_if_current(run)
        }
        Err(pi_coding_agent::AgentSessionError::Busy) => {
            // Busy means a run is active, so the activity stays running: the
            // active run will settle it. Only the refusal is reported.
            bridge.emit_error(error::CODE_BUSY, error::MESSAGE_BUSY);
        }
        // A cancel is reported as `agent://settled { aborted: true }`, not as
        // an error, so the two never disagree about the same turn.
        Err(pi_coding_agent::AgentSessionError::Cancelled) => activity.settle_if_current(run),
        Err(other) => {
            activity.settle_if_current(run);
            log::warn!(
                "agent prompt refused for {}: {}",
                bridge.conversation_id,
                prompt_error_variant(&other)
            );
            let (code, copy) = prompt_failure(&other);
            bridge.emit_error(code, copy);
        }
    }
}

/// Abort the current run and deny every pending confirmation.
#[tauri::command]
pub async fn agent_cancel(
    state: tauri::State<'_, AgentState>,
    conversation_id: String,
) -> Result<(), String> {
    cancel_agent(&state, &conversation_id).await
}

pub(crate) async fn cancel_agent(state: &AgentState, conversation_id: &str) -> Result<(), String> {
    let entry = state.sessions.get(conversation_id).await;
    let Some(entry) = entry else {
        return Err(error::CODE_NOT_STARTED.to_string());
    };
    state.pending.deny_all(conversation_id);
    crate::agent::control::host_local::notify_approvals_denied(conversation_id);
    entry.session.abort();
    entry.activity.touch();
    Ok(())
}

/// Stop and drop the session, and delete its tool-output directory.
#[tauri::command]
pub async fn agent_stop(
    state: tauri::State<'_, AgentState>,
    conversation_id: String,
) -> Result<(), String> {
    let Some(entry) = state.remove_session(&conversation_id).await else {
        return Err(error::CODE_NOT_STARTED.to_string());
    };
    entry.session.abort();
    Ok(())
}

/// One file inside a conversation's workspace, as a bounded text preview.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFile {
    pub name: String,
    /// Absolute and canonical.
    pub path: String,
    /// The file's text, cut at [`MAX_PREVIEW_BYTES`] when it is larger.
    pub text: String,
    /// The on-disk byte length, whether or not the text was cut.
    pub size: u64,
    pub truncated: bool,
}

const MAX_BINARY_PREVIEW_BYTES: u64 = 20 * 1024 * 1024;
const MAX_IMAGE_PIXELS: u64 = 40_000_000;

/// The tagged union the Files panel draws.
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum WorkspacePreview {
    #[serde(rename_all = "camelCase")]
    Text {
        name: String,
        path: String,
        size: u64,
        text: String,
        truncated: bool,
    },
    #[serde(rename_all = "camelCase")]
    Image {
        name: String,
        path: String,
        size: u64,
        mime_type: String,
        data_url: String,
    },
    #[serde(rename_all = "camelCase")]
    Pdf {
        name: String,
        path: String,
        size: u64,
        pages: Vec<crate::pdf_extractor::PreviewPage>,
        page_count: usize,
        truncated_pages: bool,
    },
}

/// The folder a conversation's files live in: the live session's, or the one
/// the registry remembers for it.
///
/// A live session answers with the folder it started in and nothing else, so
/// this path keeps behaving exactly as the listing always did. A remembered
/// root is canonicalised and must still be a directory: a folder that has been
/// deleted is unavailable, not an empty workspace.
async fn workspace_root(
    sessions: &Sessions,
    workspaces: Option<&Workspaces>,
    conversation_id: &str,
) -> Result<PathBuf, String> {
    if let Some(entry) = sessions.get(conversation_id).await {
        return Ok(entry.workspace.clone());
    }
    let remembered = workspaces
        .and_then(|workspaces| workspaces.lookup(conversation_id))
        .ok_or_else(|| error::CODE_NOT_STARTED.to_string())?;
    let root = std::fs::canonicalize(&remembered).map_err(|_| error::CODE_WORKSPACE.to_string())?;
    if !root.is_dir() {
        return Err(error::CODE_WORKSPACE.to_string());
    }
    Ok(root)
}

/// The top level of a conversation's workspace.
///
/// The listing is sorted directories-first and capped, and it never reads file
/// contents. An entry that resolves outside the workspace is skipped. With no
/// live session the folder comes from the workspace registry, so a chat keeps
/// its files across a restart or an idle expiry; when neither knows the chat,
/// the answer is `agent-not-started`.
#[tauri::command]
pub async fn agent_workspace_entries(
    state: tauri::State<'_, AgentState>,
    conversation_id: String,
    path: Option<String>,
) -> Result<Vec<WorkspaceEntry>, String> {
    workspace_entries(
        &state.sessions,
        state.workspaces.as_deref(),
        &conversation_id,
        path.as_deref(),
    )
    .await
}

async fn workspace_entries(
    sessions: &Sessions,
    workspaces: Option<&Workspaces>,
    conversation_id: &str,
    path: Option<&str>,
) -> Result<Vec<WorkspaceEntry>, String> {
    let root = workspace_root(sessions, workspaces, conversation_id).await?;
    let Some(path) = path else {
        return Ok(workspace::list(&root));
    };
    if path.is_empty() || !Path::new(path).is_absolute() {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    let target = std::fs::canonicalize(path).map_err(|_| error::CODE_INVALID_INPUT.to_string())?;
    if !target.starts_with(&root) || !target.is_dir() {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    Ok(workspace::list(&target))
}

/// Read one file inside a conversation's workspace, bounded for preview.
///
/// The root is resolved the way the listing resolves it, then the requested
/// path is canonicalised: it must be a file that starts with the canonical
/// root, so a symlink that leaves the root is refused for where it lands.
/// At most [`MAX_PREVIEW_BYTES`] + 1 bytes are read; a larger file returns its
/// prefix cut back to a UTF-8 char boundary and `truncated: true`. Bytes that
/// are not UTF-8 are refused, and an empty file is an empty text.
///
/// No path and no content reaches a log or an error: every refusal is one of
/// the fixed codes.
#[tauri::command]
pub async fn agent_workspace_read(
    state: tauri::State<'_, AgentState>,
    conversation_id: String,
    path: String,
) -> Result<WorkspaceFile, String> {
    let root = workspace_root(
        &state.sessions,
        state.workspaces.as_deref(),
        &conversation_id,
    )
    .await?;
    read_workspace_file(&root, &path)
}

/// Preview one file: text as bounded text, images as data URLs, PDF as the
/// first pages rendered to PNG. The path rules are the read command's rules.
#[tauri::command]
pub async fn agent_workspace_preview(
    state: tauri::State<'_, AgentState>,
    conversation_id: String,
    path: String,
) -> Result<WorkspacePreview, String> {
    let root = workspace_root(
        &state.sessions,
        state.workspaces.as_deref(),
        &conversation_id,
    )
    .await?;
    preview_workspace_file(&root, &path)
}

fn preview_workspace_file(root: &Path, path: &str) -> Result<WorkspacePreview, String> {
    let root = std::fs::canonicalize(root).map_err(|_| error::CODE_WORKSPACE.to_string())?;
    if path.is_empty() || !Path::new(path).is_absolute() {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    let target = std::fs::canonicalize(path).map_err(|_| error::CODE_INVALID_INPUT.to_string())?;
    if !target.starts_with(&root) {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    let metadata = std::fs::metadata(&target).map_err(|_| error::CODE_INVALID_INPUT.to_string())?;
    if !metadata.is_file() {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    let name = target
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| error::CODE_INVALID_INPUT.to_string())?
        .to_string();
    let target_path = target
        .to_str()
        .ok_or_else(|| error::CODE_INVALID_INPUT.to_string())?
        .to_string();
    let extension = target
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase());

    if extension.as_deref() == Some("pdf") {
        if metadata.len() > MAX_BINARY_PREVIEW_BYTES {
            return Err(error::CODE_PREVIEW_TOO_LARGE.to_string());
        }
        let bytes = std::fs::read(&target).map_err(|_| error::CODE_WORKSPACE.to_string())?;
        let (pages, page_count) = crate::pdf_extractor::render_preview_pages(bytes)?;
        return Ok(WorkspacePreview::Pdf {
            name,
            path: target_path,
            size: metadata.len(),
            truncated_pages: page_count > pages.len(),
            pages,
            page_count,
        });
    }

    if let Some(mime_type) = extension.as_deref().and_then(image_mime_type) {
        if metadata.len() > MAX_BINARY_PREVIEW_BYTES {
            return Err(error::CODE_PREVIEW_TOO_LARGE.to_string());
        }
        let bytes = std::fs::read(&target).map_err(|_| error::CODE_WORKSPACE.to_string())?;
        let (width, height) =
            image_dimensions(&bytes).ok_or_else(|| error::CODE_INVALID_INPUT.to_string())?;
        if u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS {
            return Err(error::CODE_PREVIEW_TOO_LARGE.to_string());
        }
        return Ok(WorkspacePreview::Image {
            name,
            path: target_path,
            size: metadata.len(),
            mime_type: mime_type.to_string(),
            data_url: format!("data:{mime_type};base64,{}", BASE64.encode(bytes)),
        });
    }

    let file = read_workspace_file(&root, path)?;
    Ok(WorkspacePreview::Text {
        name: file.name,
        path: file.path,
        size: file.size,
        text: file.text,
        truncated: file.truncated,
    })
}

/// Read an image's declared dimensions from its header, without decoding it.
///
/// The byte cap alone cannot stop a decompression bomb: a few kilobytes can
/// declare a 100,000 × 100,000 canvas. Every supported image format is parsed
/// here, and an unrecognised header is refused rather than handed to the
/// webview to decode.
fn image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let be16 = |at: usize| -> Option<u32> {
        Some(u32::from(u16::from_be_bytes([
            *bytes.get(at)?,
            *bytes.get(at + 1)?,
        ])))
    };
    let le16 = |at: usize| -> Option<u32> {
        Some(u32::from(u16::from_le_bytes([
            *bytes.get(at)?,
            *bytes.get(at + 1)?,
        ])))
    };
    let le24 = |at: usize| -> Option<u32> {
        Some(
            u32::from(bytes.get(at).copied()?)
                | (u32::from(bytes.get(at + 1).copied()?) << 8)
                | (u32::from(bytes.get(at + 2).copied()?) << 16),
        )
    };

    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        let width = u32::from_be_bytes(bytes.get(16..20)?.try_into().ok()?);
        let height = u32::from_be_bytes(bytes.get(20..24)?.try_into().ok()?);
        return Some((width, height));
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some((le16(6)?, le16(8)?));
    }
    if bytes.starts_with(b"BM") {
        let width = i32::from_le_bytes(bytes.get(18..22)?.try_into().ok()?);
        let height = i32::from_le_bytes(bytes.get(22..26)?.try_into().ok()?);
        return Some((width.unsigned_abs(), height.unsigned_abs()));
    }
    if bytes.starts_with(&[0xFF, 0xD8]) {
        let mut at = 2;
        while at + 9 < bytes.len() {
            if bytes[at] != 0xFF {
                at += 1;
                continue;
            }
            let marker = bytes[at + 1];
            if marker == 0xD8 || marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
                at += 2;
                continue;
            }
            let length = be16(at + 2)? as usize;
            if matches!(
                marker,
                0xC0 | 0xC1
                    | 0xC2
                    | 0xC3
                    | 0xC5
                    | 0xC6
                    | 0xC7
                    | 0xC9
                    | 0xCA
                    | 0xCB
                    | 0xCD
                    | 0xCE
                    | 0xCF
            ) {
                return Some((be16(at + 7)?, be16(at + 5)?));
            }
            if length < 2 {
                return None;
            }
            at += 2 + length;
        }
        return None;
    }
    if bytes.len() >= 30 && bytes.starts_with(b"RIFF") && bytes.get(8..12)? == b"WEBP" {
        let chunk = bytes.get(12..16)?;
        if chunk == b"VP8X" {
            return Some((le24(24)? + 1, le24(27)? + 1));
        }
        if chunk == b"VP8 " {
            return Some((le16(26)? & 0x3FFF, le16(28)? & 0x3FFF));
        }
        if chunk == b"VP8L" && bytes.get(20) == Some(&0x2F) {
            let width = 1 + (u32::from(*bytes.get(21)?) | (u32::from(*bytes.get(22)?) << 8));
            let height = 1
                + ((u32::from(*bytes.get(22)?) >> 6)
                    | (u32::from(*bytes.get(23)?) << 2)
                    | (u32::from(*bytes.get(24)?) << 10));
            return Some((width & 0x3FFF, height & 0x3FFF));
        }
    }
    // AVIF and HEIF carry their display size in an `ispe` box.
    let start = bytes.windows(4).position(|window| window == b"ispe")?;
    let width = u32::from_be_bytes(bytes.get(start + 8..start + 12)?.try_into().ok()?);
    let height = u32::from_be_bytes(bytes.get(start + 12..start + 16)?.try_into().ok()?);
    Some((width, height))
}

fn image_mime_type(extension: &str) -> Option<&'static str> {
    match extension {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "avif" => Some("image/avif"),
        "bmp" => Some("image/bmp"),
        _ => None,
    }
}

fn read_workspace_file(root: &Path, path: &str) -> Result<WorkspaceFile, String> {
    use std::io::Read as _;

    let root = std::fs::canonicalize(root).map_err(|_| error::CODE_WORKSPACE.to_string())?;
    if path.is_empty() || !Path::new(path).is_absolute() {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    let target = std::fs::canonicalize(path).map_err(|_| error::CODE_INVALID_INPUT.to_string())?;
    if !target.starts_with(&root) {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    // The type is checked on the canonical path before the open, so a FIFO or a
    // device inside the workspace is refused instead of blocking or streaming.
    let metadata = std::fs::metadata(&target).map_err(|_| error::CODE_INVALID_INPUT.to_string())?;
    if !metadata.is_file() {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    let name = target
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| error::CODE_INVALID_INPUT.to_string())?
        .to_string();
    let file = std::fs::File::open(&target).map_err(|_| error::CODE_INVALID_INPUT.to_string())?;

    let mut bytes = Vec::with_capacity(MAX_PREVIEW_BYTES + 1);
    file.take(MAX_PREVIEW_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| error::CODE_WORKSPACE.to_string())?;
    let (end, truncated) = preview(&bytes)?;
    let text = std::str::from_utf8(&bytes[..end])
        .map_err(|_| error::CODE_WORKSPACE.to_string())?
        .to_string();

    Ok(WorkspaceFile {
        name,
        path: target
            .to_str()
            .ok_or_else(|| error::CODE_INVALID_INPUT.to_string())?
            .to_string(),
        text,
        size: metadata.len(),
        truncated,
    })
}

/// Where a preview ends, and whether bytes were left out.
///
/// A file inside the cap is returned whole when it is text. A larger one ends
/// at the last char boundary at or before the cap: a UTF-8 character is one to
/// four bytes, so walking back over continuation bytes lands on the lead byte
/// of the character the cap divided. Bytes that are not text before that point
/// refuse the file.
fn preview(bytes: &[u8]) -> Result<(usize, bool), String> {
    let refuse = || error::CODE_WORKSPACE.to_string();
    if bytes.len() <= MAX_PREVIEW_BYTES {
        std::str::from_utf8(bytes).map_err(|_| refuse())?;
        return Ok((bytes.len(), false));
    }
    let mut end = MAX_PREVIEW_BYTES;
    while end > 0 && bytes[end] & 0xC0 == 0x80 {
        end -= 1;
    }
    std::str::from_utf8(&bytes[..end]).map_err(|_| refuse())?;
    Ok((end, true))
}

/// The run state and the consent state of a conversation, plus the model and
/// level the live session reports it runs.
///
/// A conversation with no live session reports idle with consent still
/// required, rather than an error: the webview polls this across a stop, an
/// idle expiry, or a first render, and an error would turn a normal state into
/// a failure banner. The agent is started explicitly with `agent_start`.
///
/// The model and the level are the session's own, not a copy of what the caller
/// last asked for, so a caller can see that a live session would answer on a
/// different model before it sends.
#[tauri::command]
pub async fn agent_status(
    state: tauri::State<'_, AgentState>,
    conversation_id: String,
) -> Result<AgentStatus, String> {
    let entry = state.sessions.get(&conversation_id).await;
    let Some(entry) = entry else {
        return Ok(AgentStatus {
            running: false,
            queued: false,
            consent_required: true,
            model: None,
            effort: None,
        });
    };
    Ok(AgentStatus {
        running: entry.activity.running(),
        queued: entry.activity.queued(),
        consent_required: !entry.consented.load(Ordering::SeqCst),
        model: Some(entry.model_id.clone()),
        effort: entry.effort.clone(),
    })
}

/// Record whether the person approved changes in this workspace. Writes stay
/// blocked until this is accepted.
#[tauri::command]
pub async fn agent_consent(
    state: tauri::State<'_, AgentState>,
    conversation_id: String,
    accepted: bool,
) -> Result<(), String> {
    let entry = state.sessions.get(&conversation_id).await;
    let Some(entry) = entry else {
        return Err(error::CODE_NOT_STARTED.to_string());
    };
    entry.consented.store(accepted, Ordering::SeqCst);
    entry.activity.touch();
    Ok(())
}

/// An absent `remember` means this reply only, so an older caller that sends no
/// value answers exactly one request.
fn remember_requested(remember: Option<bool>) -> bool {
    remember.unwrap_or(false)
}

/// The exact tool name a grant command accepts. The name is trimmed once, and
/// a blank one is refused before the list is touched.
fn grant_tool(tool: &str) -> Result<&str, String> {
    let tool = tool.trim();
    if tool.is_empty() {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    Ok(tool)
}

/// Add one tool to a list, reporting the fixed code when the list is full.
fn add_grant(grants: &mut DeviceGrants, tool: &str) -> Result<(), String> {
    if grants.grant(tool) {
        Ok(())
    } else {
        log::warn!("The agent tool grant list is full");
        Err(error::CODE_GRANTS_FULL.to_string())
    }
}

/// Change the device allow list and write it to `path`.
///
/// Split from [`AgentState::edit_grants`] so a test can drive the same lock,
/// change and save without an app handle. A failed write leaves the change in
/// memory and reports the fixed code.
fn edit_grants_file(
    grants: &Mutex<DeviceGrants>,
    path: &Path,
    change: impl FnOnce(&mut DeviceGrants) -> Result<(), String>,
) -> Result<(), String> {
    let mut held = grants
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    change(&mut held)?;
    held.save(path).map_err(|_| {
        log::warn!("Could not save the agent tool grants");
        error::CODE_GRANTS.to_string()
    })
}

/// Revoke one tool from the device list and from every conversation holding it.
///
/// Both halves matter. Dropping only the list leaves a running chat answering
/// itself from its own grant; dropping only the conversation grants leaves the
/// next call allowed by the list. The conversation grants go first, so a failed
/// write still makes the chat ask again rather than keep a yes it no longer
/// has.
pub(crate) fn revoke_grant(
    pending: &PendingPermissions,
    grants: &Mutex<DeviceGrants>,
    path: &Path,
    tool: &str,
) -> Result<(), String> {
    pending.revoke_everywhere(tool);
    edit_grants_file(grants, path, |held| {
        held.revoke(tool);
        Ok(())
    })
}

/// Revoke every tool, in the device list and in every conversation.
pub(crate) fn clear_grants(
    pending: &PendingPermissions,
    grants: &Mutex<DeviceGrants>,
    path: &Path,
) -> Result<(), String> {
    pending.clear_all();
    edit_grants_file(grants, path, |held| {
        *held = DeviceGrants::default();
        Ok(())
    })
}

/// Allow one tool on this device, refusing a name no live session's device
/// manifest carries.
///
/// The gate only ever reads a device grant for a tool the session registered,
/// so a file tool, a connector tool or a name that does not exist would be
/// listed in Trust as allowed while every call still asked. A blank or unknown
/// name is the same refusal the command reports for any other bad input.
fn add_device_grant(
    carried: &HashSet<String>,
    grants: &Mutex<DeviceGrants>,
    path: &Path,
    tool: &str,
) -> Result<(), String> {
    if !carried.contains(tool) {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    edit_grants_file(grants, path, |held| add_grant(held, tool))
}

/// Answer a pending confirmation. A request that already ended is ignored.
///
/// `remember` is optional so a caller that predates the checkbox keeps today's
/// behavior: a missing value means "this reply only". The answer is delivered
/// first, so the tool is free to run; a yes that asks to be remembered is then
/// saved for this device best effort. A list that is full or cannot be written
/// never holds the answer open, and a full list reports its own code so the
/// caller can say the tool was approved once only. A save that fails keeps this
/// run's grant, because the tool is already released with it.
#[tauri::command]
pub async fn agent_permission_reply(
    state: tauri::State<'_, AgentState>,
    conversation_id: String,
    request_id: String,
    confirmed: bool,
    remember: Option<bool>,
) -> Result<(), String> {
    let outcome =
        permission_reply(&state, &conversation_id, &request_id, confirmed, remember).await;
    if outcome.resolved {
        crate::agent::control::host_local::notify_permission_resolved(
            &conversation_id,
            &request_id,
            confirmed,
        );
    }
    match outcome.error {
        Some(code) => Err(code),
        None => Ok(()),
    }
}

/// Result of answering one confirmation request.
pub(crate) struct PermissionReplyOutcome {
    /// True when this reply answered a request that was still pending.
    pub resolved: bool,
    /// Error code the command reports after the answer was delivered.
    pub error: Option<String>,
}

pub(crate) async fn permission_reply(
    state: &AgentState,
    conversation_id: &str,
    request_id: &str,
    confirmed: bool,
    remember: Option<bool>,
) -> PermissionReplyOutcome {
    let mut refused_full = false;
    let resolved = state.pending.resolve_remembering(
        conversation_id,
        request_id,
        confirmed,
        remember_requested(remember),
        |tool| match state.edit_grants(|grants| add_grant(grants, tool)) {
            Ok(()) => true,
            // The list is full: the tool keeps this request's yes only, so the
            // conversation is not granted either.
            Err(code) if code == error::CODE_GRANTS_FULL => {
                refused_full = true;
                false
            }
            // A failed write keeps the change in memory, so the device still
            // honours this name for this run.
            Err(_) => true,
        },
    );
    PermissionReplyOutcome {
        resolved,
        error: refused_full.then(|| error::CODE_GRANTS_FULL.to_string()),
    }
}

/// The tools this device allows, for every conversation.
#[tauri::command]
pub async fn agent_grants(state: tauri::State<'_, AgentState>) -> Result<Vec<String>, String> {
    let grants = state.grants()?;
    let names = grants
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .names();
    Ok(names)
}

/// Allow one tool on this device. The running sessions read the same list as
/// this command writes, so the tool stops asking without a restart.
///
/// Only a name a live session's device manifest carries is accepted: any other
/// name would sit in Trust as allowed while the policy gate still asked every
/// time.
#[tauri::command]
pub async fn agent_grant_add(
    state: tauri::State<'_, AgentState>,
    tool: String,
) -> Result<(), String> {
    let tool = grant_tool(&tool)?;
    let carried = state.sessions.rememberable_tools().await;
    let grants = state.grants()?;
    let path = state.grants_path()?;
    add_device_grant(&carried, &grants, &path, tool)
}

/// Revoke one tool on this device. A name that is not there is not an error:
/// the list is the answer either way.
///
/// The conversation grants the same answer left behind are dropped too, so a
/// chat that is already running asks again instead of quietly keeping its yes.
#[tauri::command]
pub async fn agent_grant_remove(
    state: tauri::State<'_, AgentState>,
    tool: String,
) -> Result<(), String> {
    let tool = grant_tool(&tool)?;
    let grants = state.grants()?;
    let path = state.grants_path()?;
    revoke_grant(&state.pending, &grants, &path, tool)
}

/// Revoke every tool this device allows, in every running conversation.
#[tauri::command]
pub async fn agent_grants_clear(state: tauri::State<'_, AgentState>) -> Result<(), String> {
    let grants = state.grants()?;
    let path = state.grants_path()?;
    clear_grants(&state.pending, &grants, &path)
}

/// Whether this device is set to run sandboxed shell commands.
#[tauri::command]
pub fn agent_local_bash_get() -> bool {
    bash_settings::preference()
}

/// Persist the device setting and return the value that was stored.
///
/// The file is written before the process-wide value changes, so a failed save
/// leaves the running sessions and the setting exactly as they were. On
/// success every live session's active tools are recomputed so the change
/// applies to the next tool call without a restart.
#[tauri::command]
pub async fn agent_local_bash_set(
    app: tauri::AppHandle,
    state: tauri::State<'_, AgentState>,
    enabled: bool,
) -> Result<bool, String> {
    bash_settings::save(&app, enabled)?;
    bash_settings::set_preference(enabled);
    state.refresh_active_tools().await;
    Ok(bash_settings::preference())
}

/// Whether this device is set to let the agent search the web and open pages.
#[tauri::command]
pub fn agent_web_search_get() -> bool {
    web::settings::preference()
}

/// Persist the web search setting and return the value that was stored.
///
/// The file is written before the process-wide value changes, so a failed save
/// leaves the running sessions and the setting exactly as they were. On
/// success every live session's active tools are recomputed so the change
/// applies to the next tool call without a restart.
#[tauri::command]
pub async fn agent_web_search_set(
    app: tauri::AppHandle,
    state: tauri::State<'_, AgentState>,
    enabled: bool,
) -> Result<bool, String> {
    web::settings::save(&app, enabled)?;
    web::settings::set_preference(enabled);
    state.refresh_active_tools().await;
    Ok(web::settings::preference())
}

/// The saved approval mode for one conversation; Ask when none is saved.
#[tauri::command]
pub fn agent_permission_mode_get(
    state: tauri::State<'_, AgentState>,
    conversation_id: String,
) -> Result<PermissionMode, String> {
    if !valid_conversation_id(&conversation_id) {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    let modes = state.permission_modes()?;
    let mode = modes
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&conversation_id);
    Ok(mode)
}

/// Save one conversation's approval mode and apply it live to its session.
///
/// The mode is validated, persisted first, and only then mirrored in memory
/// and pushed into the live session's mode cell. A failure leaves the old
/// mode in place. An already-displayed permission card is never resolved by
/// this change; the next tool call reads the new mode.
#[tauri::command]
pub async fn agent_permission_mode_set(
    state: tauri::State<'_, AgentState>,
    conversation_id: String,
    mode: String,
) -> Result<PermissionMode, String> {
    if !valid_conversation_id(&conversation_id) {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    let Some(parsed) = PermissionMode::parse(&mode) else {
        return Err(permission_modes::INVALID_MODE.to_string());
    };
    let modes = state.permission_modes()?;
    let path = state.permission_modes_path()?;
    set_permission_mode(&modes, &path, &state.sessions, &conversation_id, parsed).await
}

/// Persist one mode, then update the in-memory map and the live session cell.
/// A failed save leaves both unchanged.
async fn set_permission_mode(
    modes: &Mutex<PermissionModes>,
    path: &Path,
    sessions: &Sessions,
    conversation_id: &str,
    parsed: PermissionMode,
) -> Result<PermissionMode, String> {
    let saved = {
        let mut held = modes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut candidate = held.clone();
        candidate.set(conversation_id, parsed);
        if let Err(error) = candidate.save(path) {
            log::warn!("Could not save the agent permission mode: {error}");
            return Err(permission_modes::SAVE_FAILURE.to_string());
        }
        *held = candidate;
        parsed
    };
    if let Some(entry) = sessions.get(conversation_id).await {
        entry.permission_mode.set(saved);
    }
    Ok(saved)
}

/// What the webview receives from `release_floor_admit`: the complete verified
/// policy bytes, their hash, and the typed release identity.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdmissionEvidence {
    pub origin: String,
    pub sequence: String,
    pub release_id: String,
    pub key_id: String,
    pub root_id: String,
    pub policy_sha256: String,
    /// Canonical unpadded base64url of the exact signed policy payload bytes.
    pub policy_bytes: String,
}

/// Bootstrap step 1: import browser legacy trust pins and the native legacy
/// `CORE_PIN_HOST` record for `proxy_url` as pending migration constraints.
/// Admission stays closed until `agent_legacy_import_complete` marks the
/// origin complete.
#[tauri::command]
pub async fn agent_import_legacy_pins(
    state: tauri::State<'_, AgentState>,
    pins: Vec<crate::agent::trust::LegacyPinRecord>,
    proxy_url: String,
) -> Result<(), String> {
    let trust = state.pins()?;
    trust
        .authorize_proxy_url(&proxy_url)
        .map_err(|error| error.code.as_str().to_string())?;
    trust
        .import_legacy_pins(&proxy_url, &pins)
        .map_err(|error| error.code.as_str().to_string())
}

/// Bootstrap step 2: mark legacy import complete for the canonical origin of
/// `proxy_url`. Admission fails closed until this marker is durable.
#[tauri::command]
pub async fn agent_legacy_import_complete(
    state: tauri::State<'_, AgentState>,
    proxy_url: String,
) -> Result<(), String> {
    let trust = state.pins()?;
    trust
        .authorize_proxy_url(&proxy_url)
        .map_err(|error| error.code.as_str().to_string())?;
    trust
        .mark_legacy_import_complete(&proxy_url)
        .map_err(|error| error.code.as_str().to_string())
}

/// Native-owned admission for the webview. Accepts only an exact canonical
/// origin already owned by native build configuration or native settings; no
/// bundle, sequence, hash, or nonce is accepted from JavaScript.
#[tauri::command]
pub async fn release_floor_admit(
    state: tauri::State<'_, AgentState>,
    origin: String,
) -> Result<AdmissionEvidence, String> {
    let pins = state.pins()?;
    let origin = pins
        .authorize_origin(&origin)
        .map_err(|error| error.code.as_str().to_string())?;
    let http: std::sync::Arc<dyn crate::core_proxy::CoreHttp> = std::sync::Arc::new(
        crate::core_proxy::ReqwestCoreHttp::new_no_redirect(std::time::Duration::from_secs(30))
            .map_err(|error| error.release_code().as_str().to_string())?,
    );
    let verifier = crate::core_proxy::Verifier::from_env().map_err(|_| {
        crate::core_proxy::ReleaseErrorCode::Untrusted
            .as_str()
            .to_string()
    })?;
    let admission =
        crate::core_proxy::client::admit_origin(&origin, http, &verifier, pins.release_floors())
            .await
            .map_err(|error| error.release_code().as_str().to_string())?;
    use base64::Engine as _;
    let policy_bytes =
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(admission.release().policy_bytes());
    let identity = admission.identity();
    Ok(AdmissionEvidence {
        origin: identity.origin.clone(),
        sequence: identity.sequence.clone(),
        release_id: identity.release_id.clone(),
        key_id: identity.key_id.clone(),
        root_id: identity.root_id.clone(),
        policy_sha256: identity.policy_sha256.clone(),
        policy_bytes,
    })
}

/// Seed the trust pin for a router host from the webview.
///
/// The webview sends the proxy its chat surface uses, so the pin is bound to
/// the same origin `agent_start` will verify through. When `host` is that
/// proxy's authority host, the seed also updates the native core pin record.
/// An absent or blank value falls back to this build's configuration; neither
/// yielding a usable URL rejects with `agent-not-configured` before the pin
/// store is touched.
#[tauri::command]
pub async fn agent_seed_pin(
    state: tauri::State<'_, AgentState>,
    host: String,
    digest: String,
    proxy_url: Option<String>,
) -> Result<(), String> {
    let proxy_url = command_proxy_url(proxy_url, configured_proxy_url)?;
    let proxy_origin = crate::agent::provider::proxy_origin(&proxy_url)
        .map_err(|_| error::CODE_NOT_CONFIGURED.to_string())?;
    let pins = state.pins()?;
    pins.seed(&proxy_origin, &host, &digest)
        .map_err(|error| error::pin_failure(&error).0.to_string())
}

/// Fields a control host supplies when it starts a local session.
#[derive(Clone, Debug)]
pub(crate) struct HostStartRequest {
    pub conversation_id: String,
    pub workspace_root: Option<String>,
    pub instructions: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub permission_mode: Option<PermissionMode>,
    pub web_search_enabled: Option<bool>,
}

/// Start a local session for a remote controller through the same path the local UI uses.
pub(crate) async fn host_start(
    app: &tauri::AppHandle,
    request: HostStartRequest,
    proxy_url: Option<String>,
) -> Result<AgentStartInfo, String> {
    let Some(state) = app.try_state::<AgentState>() else {
        return Err(error::CODE_UNAVAILABLE.to_string());
    };
    let device_tools = {
        let registration = state
            .device_tools
            .lock()
            .map_err(|_| error::CODE_UNAVAILABLE.to_string())?;
        registered_host_device_tools(cfg!(mobile), &registration)?
    };
    let permission_mode = request.permission_mode.unwrap_or(PermissionMode::Ask);
    let info = start_agent(
        &state,
        request.conversation_id,
        proxy_url,
        device_tools,
        request.workspace_root,
        request.instructions,
        request.model,
        request.reasoning_effort,
        None,
        None,
        None,
        Some(permission_mode),
    )
    .await?;
    if let Some(entry) = state.sessions.get(&info.conversation_id).await {
        entry.permission_mode.set(permission_mode);
        if let Some(web) = request.web_search_enabled {
            entry.set_web_search_override(Some(web));
        }
    }
    Ok(info)
}

/// Update a live host session's approval mode and web search capability.
/// Returns false when the conversation has no live session.
pub(crate) async fn host_configure(
    app: &tauri::AppHandle,
    conversation_id: String,
    permission_mode: Option<PermissionMode>,
    web_search_enabled: Option<bool>,
) -> Result<bool, String> {
    let Some(state) = app.try_state::<AgentState>() else {
        return Err(error::CODE_UNAVAILABLE.to_string());
    };
    let Some(entry) = state.sessions.get(&conversation_id).await else {
        return Ok(false);
    };
    if let Some(mode) = permission_mode {
        entry.permission_mode.set(mode);
    }
    if let Some(web) = web_search_enabled {
        entry.set_web_search_override(Some(web));
    }
    Ok(true)
}

/// Send a prompt on behalf of a remote controller.
pub(crate) async fn host_prompt(
    app: &tauri::AppHandle,
    conversation_id: String,
    text: String,
    images: Option<Vec<PromptImage>>,
) -> Result<(), String> {
    let Some(state) = app.try_state::<AgentState>() else {
        return Err(error::CODE_UNAVAILABLE.to_string());
    };
    prompt_agent(&state, conversation_id, text, images).await
}

/// Cancel a run on behalf of a remote controller.
pub(crate) async fn host_cancel(
    app: &tauri::AppHandle,
    conversation_id: &str,
) -> Result<(), String> {
    let Some(state) = app.try_state::<AgentState>() else {
        return Err(error::CODE_UNAVAILABLE.to_string());
    };
    cancel_agent(&state, conversation_id).await
}

/// Answer a pending confirmation on behalf of a remote controller.
pub(crate) async fn host_permission_reply(
    app: &tauri::AppHandle,
    conversation_id: &str,
    request_id: &str,
    confirmed: bool,
    remember: bool,
) -> PermissionReplyOutcome {
    let Some(state) = app.try_state::<AgentState>() else {
        return PermissionReplyOutcome {
            resolved: false,
            error: Some(error::CODE_UNAVAILABLE.to_string()),
        };
    };
    permission_reply(
        &state,
        conversation_id,
        request_id,
        confirmed,
        Some(remember),
    )
    .await
}

/// Abort and drop every session without awaiting, for an exit hook that runs
/// on the main thread. Desktop and mobile both call it from the run callback.
pub fn abort_all_blocking(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<AgentState>() {
        tauri::async_runtime::block_on(state.abort_all());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::events::RecordingEmitter;
    use pi_coding_agent::agent_session::SessionCwdIssue;
    use pi_coding_agent::extensions::ExtensionUi;

    /// A controller start reuses the phone webview's manifest, so the store
    /// accepts the same valid manifest only on a platform that can run it.
    #[test]
    fn host_device_tools_validate_and_require_mobile_platform() {
        let spec = DeviceToolSpec {
            id: "flashlight_set".into(),
            label: "Flashlight".into(),
            description: "Turn the flashlight on or off".into(),
            approval: ToolApproval::Silent,
            parameters: vec![],
        };
        assert!(validated_device_tools(false, Some(vec![spec.clone()])).is_err());
        let kept = validated_device_tools(true, Some(vec![spec.clone()]))
            .unwrap()
            .unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].id, "flashlight_set");
        assert!(validated_device_tools(true, Some(vec![]))
            .unwrap()
            .is_none());
        assert!(validated_device_tools(true, None).unwrap().is_none());

        let mut invalid = spec.clone();
        invalid.id = "not a tool".into();
        assert!(validated_device_tools(true, Some(vec![invalid])).is_err());

        let unregistered = DeviceToolsRegistration::default();
        assert!(registered_host_device_tools(true, &unregistered).is_err());
        assert!(registered_host_device_tools(false, &unregistered)
            .unwrap()
            .is_none());

        let registered = DeviceToolsRegistration {
            registered: true,
            manifest: Some(vec![spec]),
        };
        let host_tools = registered_host_device_tools(true, &registered)
            .unwrap()
            .unwrap();
        assert_eq!(host_tools.len(), 1);
        assert_eq!(host_tools[0].id, "flashlight_set");
    }

    /// The app-exit abort clears the remote registry, not only the local map.
    /// `AgentState` needs an app handle, so this drives the same sequence.
    #[tokio::test]
    async fn an_abort_clears_remote_sessions() {
        let sessions = Sessions::default();
        let pending = PendingPermissions::new();
        let remote = RemoteSessions::new();
        remote.insert_idle_for_test("conversation").await;
        assert_eq!(remote.len().await, 1);

        abort_sessions(&sessions, &pending, &remote).await;
        assert_eq!(remote.len().await, 0, "no remote entry outlives the abort");

        // A second abort is a no-op rather than a panic.
        abort_sessions(&sessions, &pending, &remote).await;
    }

    #[cfg(unix)]
    #[test]
    fn a_home_workspace_is_refused_while_a_project_attaches_the_six_file_operations() {
        let home = cottage_security::account_home().expect("the account has a home");
        let mut options = pi_coding_agent::tools::ToolsOptions::default();
        assert!(
            cottage_runtime::attach_with(&mut options, &home).is_err(),
            "the account home must not be a workspace root"
        );
        assert!(options.read.operations.is_none());

        let project = tempfile::tempdir().unwrap();
        let mut options = pi_coding_agent::tools::ToolsOptions::default();
        let fs = cottage_runtime::attach_with(&mut options, project.path())
            .expect("a project directory is an allowed workspace");
        assert_eq!(fs.root(), project.path().canonicalize().unwrap());
        assert!(
            options.read.operations.is_some()
                && options.write.operations.is_some()
                && options.edit.operations.is_some()
                && options.ls.operations.is_some()
                && options.find.operations.is_some()
                && options.grep.operations.is_some(),
            "the project gets the same descriptor-backed file tools"
        );
        assert!(options.bash.operations.is_none());
    }

    /// An approver that refuses every request, so the test never spawns a
    /// command and the host's sandbox does not matter.
    struct RefusingApprover;

    #[async_trait::async_trait]
    impl cottage_runtime::ShellApprover for RefusingApprover {
        async fn approve(&self, _request: cottage_runtime::ShellApprovalRequest) -> bool {
            false
        }
    }

    /// The session's sink is the emitter the webview listens to: a receipt
    /// from the bash operations reaches `agent://receipt`.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_session_bash_operations_forward_receipts_to_the_app_emitter() {
        let workspace_dir = tempfile::tempdir().expect("create workspace");
        let temp_dir = tempfile::tempdir().expect("create temp root");
        let workspace = workspace_dir
            .path()
            .canonicalize()
            .expect("canonical workspace");
        let temp_root = temp_dir.path().canonicalize().expect("canonical temp root");
        let mut options = pi_coding_agent::tools::ToolsOptions::default();
        let fs = cottage_runtime::attach_with(&mut options, &workspace).expect("attach workspace");
        let rules = Arc::new(cottage_security::RuleStore::new(Vec::new()).expect("empty rules"));
        let recorder = Arc::new(RecordingEmitter::new());
        let sink = Arc::new(AppReceiptSink::new(
            "conversation".to_string(),
            recorder.clone(),
        ));
        let operations = bash_operations(
            fs,
            temp_root,
            rules,
            Arc::new(RefusingApprover),
            sink,
            Arc::new(PermissionModeCell::new(PermissionMode::Ask)),
            true,
        );

        let on_data: pi_coding_agent::tools::OnData = Arc::new(|_: &[u8]| {});
        let result = pi_coding_agent::tools::BashOperations::exec(
            operations.as_ref(),
            "printf hi",
            &workspace,
            pi_coding_agent::tools::ExecOptions {
                on_data,
                cancel: Default::default(),
                timeout: Some(5.0),
                env: None,
            },
        )
        .await;
        assert!(result.is_err(), "an unanswered approval runs nothing");

        let receipt = recorder
            .take()
            .into_iter()
            .find_map(|event| match event {
                AgentEventPayload::Receipt(payload) => Some(payload),
                _ => None,
            })
            .expect("the app sink received the receipt");
        assert_eq!(receipt.conversation_id, "conversation");
        assert_eq!(receipt.receipt.command, "printf hi");
        assert_eq!(
            receipt.receipt.decision,
            cottage_runtime::ReceiptDecision::AskRejected
        );
    }

    /// With the setting on and a workspace the policy refuses, the session
    /// fails closed instead of starting with unconfined file tools or bash.
    #[cfg(unix)]
    #[allow(clippy::await_holding_lock)] // the preference is process-wide, so the guard spans the build
    #[tokio::test]
    async fn a_refused_workspace_fails_closed_even_with_bash_enabled() {
        let _lock = crate::agent::bash_settings::test_support::lock();
        let home = cottage_security::account_home().expect("the account has a home");
        let _preference = crate::agent::bash_settings::test_support::PreferenceGuard::set(true);

        let error = match crate::agent::tests::try_harness_at_with_roots(&home, Vec::new()).await {
            Ok(_) => panic!("a refused workspace must not start a session"),
            Err(error) => error,
        };
        assert!(error.starts_with("workspace:"), "{error}");
    }

    /// Off is the default and is silent. Turning the setting on reaches the
    /// next session, which registers bash exactly when the host can sandbox it.
    #[cfg(unix)]
    #[allow(clippy::await_holding_lock)] // the preference is process-wide, so the guard spans the build
    #[tokio::test]
    async fn the_saved_preference_is_read_when_the_session_starts() {
        let _lock = crate::agent::bash_settings::test_support::lock();
        let workspace = tempfile::tempdir().unwrap();
        let sandboxed =
            cottage_security::sandbox::detect().kind != cottage_security::SandboxKind::None;

        let _off = crate::agent::bash_settings::test_support::PreferenceGuard::set(false);
        let harness = crate::agent::tests::harness_at(workspace.path(), false).await;
        assert_eq!(
            harness.entry.tools.iter().any(|name| name == "bash"),
            sandboxed,
            "a supported host registers bash even while it is off"
        );
        assert!(
            !harness
                .entry
                .session
                .active_tools()
                .iter()
                .any(|name| name == "bash"),
            "off by default leaves bash inactive"
        );
        assert_eq!(harness.entry.bash_temp_root.is_some(), sandboxed);
        assert!(harness.ui.notices().is_empty(), "off is not a warning");

        let _on = crate::agent::bash_settings::test_support::PreferenceGuard::set(true);
        let harness = crate::agent::tests::harness_at(workspace.path(), false).await;
        assert_eq!(
            harness.entry.tools.iter().any(|name| name == "bash"),
            sandboxed,
            "a supported host gains bash; an unsupported one still refuses"
        );
        assert_eq!(
            harness
                .entry
                .session
                .active_tools()
                .iter()
                .any(|name| name == "bash"),
            sandboxed
        );
        assert_eq!(harness.entry.bash_temp_root.is_some(), sandboxed);
        assert_eq!(harness.ui.notices().len(), if sandboxed { 0 } else { 1 });
    }

    struct IdleWebBackend;

    #[async_trait::async_trait]
    impl web::WebBackend for IdleWebBackend {
        async fn search(
            &self,
            _query: &str,
            _limit: u8,
            _cancel: &tokio_util::sync::CancellationToken,
        ) -> Result<web::WebSearchResponse, web::WebFailure> {
            Ok(web::WebSearchResponse {
                version: 1,
                results: Vec::new(),
            })
        }

        async fn open(
            &self,
            url: &str,
            _cancel: &tokio_util::sync::CancellationToken,
        ) -> Result<web::WebOpenResponse, web::WebFailure> {
            Ok(web::WebOpenResponse {
                version: 1,
                url: url.to_string(),
                content: String::new(),
                truncated: false,
            })
        }
    }

    #[test]
    fn web_tools_are_built_even_when_the_setting_is_off() {
        let _lock = web::settings::test_support::lock();
        let _off = web::settings::test_support::PreferenceGuard::set(false);
        let built = prepare_web_tools(|| {
            Ok(Arc::new(WebToolSet::new(Arc::new(IdleWebBackend))) as Arc<WebToolSet>)
        });
        let built = built.expect("off still builds the toolset so it can be registered");
        let names = built.names();
        assert!(names.contains(&"web_search".to_string()));
        assert!(names.contains(&"open_url".to_string()));

        let failed = prepare_web_tools(|| Err("not configured".to_string()));
        assert!(
            failed.is_none(),
            "a build failure leaves the session without web tools"
        );
    }

    #[tokio::test]
    async fn a_session_registers_web_tools_when_passed_and_activates_by_preference() {
        let _lock = web::settings::test_support::lock();
        let _guard = web::settings::test_support::PreferenceGuard::set(false);
        let offline = crate::agent::tests::harness_with_web_tools(None).await;
        for name in ["web_search", "open_url"] {
            assert!(!offline.entry.tools.iter().any(|tool| tool == name));
            assert!(!offline
                .entry
                .session
                .active_tools()
                .iter()
                .any(|tool| tool == name));
        }

        let set = Arc::new(WebToolSet::new(Arc::new(IdleWebBackend)));
        let inactive = crate::agent::tests::harness_with_web_tools(Some(set.clone())).await;
        for name in ["web_search", "open_url"] {
            assert!(
                inactive.entry.tools.iter().any(|tool| tool == name),
                "{name} listed"
            );
            assert!(
                !inactive
                    .entry
                    .session
                    .active_tools()
                    .iter()
                    .any(|tool| tool == name),
                "{name} starts inactive while the setting is off"
            );
            assert!(
                !inactive
                    .entry
                    .rememberable_tools
                    .iter()
                    .any(|tool| tool == name),
                "{name} is not rememberable"
            );
        }

        web::settings::set_preference(true);
        let active = crate::agent::tests::harness_with_web_tools(Some(set)).await;
        for name in ["web_search", "open_url"] {
            assert!(
                active
                    .entry
                    .session
                    .active_tools()
                    .iter()
                    .any(|tool| tool == name),
                "{name} starts active while the setting is on"
            );
        }
    }

    #[tokio::test]
    async fn live_capability_toggles_update_active_tools_and_preserve_other_capabilities() {
        let _bash_lock = crate::agent::bash_settings::test_support::lock();
        let _web_lock = web::settings::test_support::lock();
        let _bash_off = crate::agent::bash_settings::test_support::PreferenceGuard::set(false);
        let _web_off = web::settings::test_support::PreferenceGuard::set(false);

        let set = Arc::new(WebToolSet::new(Arc::new(IdleWebBackend)));
        let harness = crate::agent::tests::harness_with_web_tools(Some(set)).await;
        let active = harness.entry.session.active_tools();
        assert!(!active.iter().any(|name| name == "web_search"));
        assert!(!active.iter().any(|name| name == "bash"));
        assert!(active.iter().any(|name| name == "read"));

        // Turning web search on applies live and keeps bash off.
        web::settings::set_preference(true);
        harness.entry.apply_capability_tools();
        let active = harness.entry.session.active_tools();
        assert!(active.iter().any(|name| name == "web_search"));
        assert!(active.iter().any(|name| name == "open_url"));
        assert!(!active.iter().any(|name| name == "bash"));

        // Turning bash on too keeps web on; turning web off keeps bash on.
        if harness.entry.bash_available {
            crate::agent::bash_settings::set_preference(true);
            harness.entry.apply_capability_tools();
            let active = harness.entry.session.active_tools();
            assert!(active.iter().any(|name| name == "bash"));
            assert!(active.iter().any(|name| name == "web_search"));

            web::settings::set_preference(false);
            harness.entry.apply_capability_tools();
            let active = harness.entry.session.active_tools();
            assert!(active.iter().any(|name| name == "bash"));
            assert!(!active.iter().any(|name| name == "web_search"));
        }

        // A controller's per-session override wins over the device preference.
        web::settings::set_preference(false);
        harness.entry.set_web_search_override(Some(true));
        let active = harness.entry.session.active_tools();
        assert!(active.iter().any(|name| name == "web_search"));
        harness.entry.set_web_search_override(Some(false));
        let active = harness.entry.session.active_tools();
        assert!(!active.iter().any(|name| name == "web_search"));
        harness.entry.set_web_search_override(None);
        web::settings::set_preference(true);
        harness.entry.apply_capability_tools();
        let active = harness.entry.session.active_tools();
        assert!(active.iter().any(|name| name == "web_search"));
    }

    #[test]
    fn the_web_search_setting_command_reads_the_preference() {
        let _lock = web::settings::test_support::lock();
        let _guard = web::settings::test_support::PreferenceGuard::set(false);
        assert!(!agent_web_search_get());
        web::settings::set_preference(true);
        assert!(agent_web_search_get());
    }

    #[test]
    fn conversation_ids_are_folder_safe() {
        for value in ["abc", "Abc-123_x", "a".repeat(128).as_str()] {
            assert!(valid_conversation_id(value), "{value}");
        }
        for value in ["", "../x", "a/b", "a b", "a.b", "a".repeat(129).as_str()] {
            assert!(!valid_conversation_id(value), "{value}");
        }
    }

    #[test]
    fn a_present_instruction_block_is_trimmed_and_headed() {
        let block = prepare_instructions(Some("  Answer in French.  ".into()))
            .expect("the instructions are valid")
            .expect("a block is returned");
        // The sentence is the contract, so it is pinned as a literal rather
        // than compared with the constant that produces it.
        assert!(
            block.starts_with(
                "The user supplied the following instructions. Follow them unless a later \
                 instruction conflicts.\n\nAnswer in French."
            ),
            "{block}"
        );
    }

    #[test]
    fn absent_or_blank_instructions_add_nothing() {
        for value in [None, Some(String::new()), Some("   \n\t ".into())] {
            assert_eq!(prepare_instructions(value), Ok(None));
        }
    }

    #[test]
    fn the_instruction_cap_counts_code_points_not_bytes() {
        // Well under the byte size of three bytes per point, and exactly at the
        // cap: accepted, so the count is characters.
        let at_cap = "é".repeat(MAX_INSTRUCTIONS_CHARS);
        assert!(at_cap.len() > MAX_INSTRUCTIONS_CHARS);
        assert!(prepare_instructions(Some(at_cap)).is_ok());

        let over_cap = "é".repeat(MAX_INSTRUCTIONS_CHARS + 1);
        assert_eq!(
            prepare_instructions(Some(over_cap)),
            Err(error::CODE_INVALID_INPUT.to_string())
        );
    }

    #[test]
    fn an_over_cap_instruction_is_refused_before_a_workspace_exists() {
        let over_cap = "x".repeat(MAX_INSTRUCTIONS_CHARS + 1);

        // The same path with a valid block really does make the tree, so the
        // absence below is the refusal's doing and not the fixture's.
        let accepted = tempfile::tempdir().unwrap();
        let planned = plan_session_dirs(
            accepted.path(),
            "conversation",
            Some("Be brief.".into()),
            None,
        )
        .expect("the start is accepted");
        let made = make_session_dirs(planned).expect("the start is accepted");
        assert!(made.workspace.is_dir());
        assert!(made.output_dir.is_dir());

        let refused = tempfile::tempdir().unwrap();
        let failure = plan_session_dirs(refused.path(), "conversation", Some(over_cap), None);
        assert_eq!(
            failure.err(),
            Some(error::CODE_INVALID_INPUT.to_string()),
            "the refusal names the input, not the text"
        );
        // Both directories the accepted start made are absent here: the block
        // is checked before either is created.
        assert!(!refused
            .path()
            .join(WORKSPACE_ROOT)
            .join("conversation")
            .exists());
        assert!(!refused
            .path()
            .join(OUTPUT_ROOT)
            .join("conversation")
            .exists());
    }

    #[test]
    fn planning_a_start_makes_nothing_and_making_it_does() {
        let dir = tempfile::tempdir().unwrap();

        // A replacement resolves its directories before it ends the live
        // session, so resolution must not touch the tree; only the step after
        // the drop makes it.
        let planned =
            plan_session_dirs(dir.path(), "conversation", None, None).expect("the start resolves");
        assert!(!planned.workspace.exists());
        assert!(!planned.output_dir.exists());

        let made = make_session_dirs(planned).expect("the start makes its tree");
        assert_eq!(
            made.workspace,
            std::fs::canonicalize(dir.path().join(WORKSPACE_ROOT).join("conversation")).unwrap()
        );
        assert!(made.workspace.is_dir());
        assert!(made.output_dir.is_dir());
    }

    #[test]
    fn an_absent_remember_means_this_reply_only() {
        assert!(!remember_requested(None));
        assert!(!remember_requested(Some(false)));
        assert!(remember_requested(Some(true)));
    }

    #[test]
    fn a_grant_name_is_trimmed_once_and_a_blank_one_is_refused() {
        assert_eq!(grant_tool(" message_compose ").unwrap(), "message_compose");
        assert_eq!(grant_tool("message_compose").unwrap(), "message_compose");
        for blank in ["", "   ", "\n\t"] {
            assert_eq!(
                grant_tool(blank).err(),
                Some(error::CODE_INVALID_INPUT.to_string()),
                "{blank:?}"
            );
        }
    }

    #[test]
    fn a_full_list_refuses_an_add_through_the_command_path() {
        let mut grants = DeviceGrants::default();
        for index in 0..grants::MAX_GRANTS {
            assert!(add_grant(&mut grants, &format!("k{index:03}")).is_ok());
        }

        assert_eq!(
            add_grant(&mut grants, "one_more").err(),
            Some(error::CODE_GRANTS_FULL.to_string())
        );
        assert_eq!(grants.names().len(), grants::MAX_GRANTS);
        assert!(!grants.allows("one_more"));
        // Re-adding a name that is already allowed is still fine at the cap.
        assert!(add_grant(&mut grants, "k000").is_ok());
    }

    #[test]
    fn a_grant_name_no_session_carries_is_refused_and_writes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(grants::GRANTS_FILE);
        let grants = Mutex::new(DeviceGrants::default());
        let carried = HashSet::from(["contact_find".to_string()]);

        // A file tool, a connector tool, an invented name and a silent action
        // would each be listed as allowed while the gate still asked.
        for name in ["write", "notion_create_page", "torch_set", "alarm_set"] {
            assert_eq!(
                add_device_grant(&carried, &grants, &path, name).err(),
                Some(error::CODE_INVALID_INPUT.to_string()),
                "{name}"
            );
            assert!(!grants.lock().unwrap().allows(name));
            assert!(!path.exists(), "{name} wrote a list");
        }

        add_device_grant(&carried, &grants, &path, "contact_find").unwrap();
        assert!(grants.lock().unwrap().allows("contact_find"));
        assert!(DeviceGrants::load(&path).allows("contact_find"));
    }

    #[tokio::test]
    async fn stopping_a_session_drops_its_grants() {
        let live = crate::agent::tests::harness(Vec::new(), true, true).await;
        let conversation_id = live.entry.conversation_id.clone();
        let sessions = Sessions::default();
        sessions
            .insert(conversation_id.clone(), live.entry.clone())
            .await;
        let pending = Arc::new(PendingPermissions::new());
        pending.grant(&conversation_id, "write");
        assert!(pending.is_granted(&conversation_id, "write"));

        assert!(remove_session_entry(&sessions, &pending, &conversation_id)
            .await
            .is_some());

        // The stop removed the session and the grant together.
        assert_eq!(sessions.len().await, 0);
        assert!(!pending.is_granted(&conversation_id, "write"));

        // The next call asks again instead of riding the old grant.
        let recorder = Arc::new(RecordingEmitter::new());
        let ui = BridgeExtensionUi::new(
            recorder.clone(),
            conversation_id,
            pending,
            Arc::new(HashSet::new()),
        );
        let confirmed = ui
            .confirm(
                "write",
                "write notes.txt",
                &pi_coding_agent::extensions::DialogOptions {
                    cancel: None,
                    timeout_ms: Some(1),
                },
            )
            .await;
        assert!(!confirmed);
        assert_eq!(recorder.take().len(), 1);
    }

    #[tokio::test]
    async fn closing_a_session_drops_its_grants_with_it() {
        let idle = crate::agent::tests::harness(Vec::new(), true, true).await;
        idle.entry
            .activity
            .backdate(IDLE_TIMEOUT + Duration::from_secs(1));
        let conversation_id = idle.entry.conversation_id.clone();
        let sessions = Sessions::default();
        sessions
            .insert(conversation_id.clone(), idle.entry.clone())
            .await;
        let pending = PendingPermissions::new();
        pending.grant(&conversation_id, "write");
        assert!(pending.is_granted(&conversation_id, "write"));

        close_idle_sessions(&sessions, &pending).await;

        // The session is gone, so its grant is gone: a new session asks again.
        assert_eq!(sessions.len().await, 0);
        assert!(!pending.is_granted(&conversation_id, "write"));
    }

    #[tokio::test]
    async fn a_refused_start_closes_no_idle_session() {
        let idle = crate::agent::tests::harness(Vec::new(), true, true).await;
        idle.entry
            .activity
            .backdate(IDLE_TIMEOUT + Duration::from_secs(1));
        let sessions = Sessions::default();
        sessions
            .insert("idle".to_string(), idle.entry.clone())
            .await;
        let pending = PendingPermissions::new();
        let lock = AsyncMutex::new(());

        let refused = begin_start(
            &lock,
            &sessions,
            &pending,
            "conversation",
            &Some("x".repeat(MAX_INSTRUCTIONS_CHARS + 1)),
        )
        .await;
        assert_eq!(refused.err(), Some(error::CODE_INVALID_INPUT.to_string()));
        // The check runs before the lock and the sweep: the idle session is
        // still here, so the refusal closed nothing.
        assert_eq!(sessions.len().await, 1, "the refused start closes nothing");

        // An accepted start does close it, so the assertion above is live and
        // not a session that was never sweepable.
        let accepted = begin_start(&lock, &sessions, &pending, "conversation", &None).await;
        assert!(accepted.is_ok());
        assert_eq!(sessions.len().await, 0, "an accepted start sweeps it");
    }

    #[tokio::test]
    async fn a_session_created_with_instructions_carries_them_in_its_prompt() {
        let block = prepare_instructions(Some("Answer in French.".into())).unwrap();
        let harness = crate::agent::tests::harness_with_instructions(block.clone()).await;
        harness
            .entry
            .session
            .prompt("hi", PromptOptions::default())
            .await
            .expect("the prompt completes");

        let prompt = harness.entry.session.system_prompt();
        assert!(prompt.contains(INSTRUCTIONS_HEADING), "{prompt}");
        assert!(prompt.contains("Answer in French."), "{prompt}");
    }

    #[tokio::test]
    async fn a_session_without_instructions_leaves_the_prompt_as_it_was() {
        let harness = crate::agent::tests::harness_with_instructions(None).await;
        harness
            .entry
            .session
            .prompt("hi", PromptOptions::default())
            .await
            .expect("the prompt completes");

        let prompt = harness.entry.session.system_prompt();
        assert!(!prompt.contains(INSTRUCTIONS_HEADING), "{prompt}");
        assert!(!prompt.contains("Answer in"), "{prompt}");
    }

    #[tokio::test]
    async fn an_existing_session_keeps_the_instructions_it_started_with() {
        let original = prepare_instructions(Some("Answer in French.".into())).unwrap();
        let harness = crate::agent::tests::harness_with_instructions(original).await;
        harness
            .entry
            .session
            .prompt("hi", PromptOptions::default())
            .await
            .expect("the prompt completes");
        let later = prepare_instructions(Some("Answer in Dutch.".into())).unwrap();

        // A second start finds the live session and plans to reuse it, so the
        // block it carried never reaches a session.
        let plan = start_plan(
            Some(harness.entry.clone()),
            later,
            &ModelSelection::default(),
            ThinkingLevel::Low,
        );
        assert!(matches!(plan, StartPlan::Reuse(_)));

        let prompt = harness.entry.session.system_prompt();
        assert!(prompt.contains("Answer in French."), "{prompt}");
        assert!(!prompt.contains("Dutch"), "{prompt}");
    }

    #[tokio::test]
    async fn a_start_without_a_live_session_creates_one_with_its_instructions() {
        let block = prepare_instructions(Some("Answer in Dutch.".into())).unwrap();

        match start_plan(None, block, &ModelSelection::default(), ThinkingLevel::Low) {
            StartPlan::Create(Some(block)) => assert!(block.contains("Answer in Dutch.")),
            _ => panic!("a start without a session must create one"),
        }
    }

    #[tokio::test]
    async fn a_changed_model_or_effort_ends_the_live_session() {
        let harness = crate::agent::tests::harness_with_model(
            Vec::new(),
            crate::agent::tests::advertised(&["high", "medium", "low"]),
            ThinkingLevel::Low,
        )
        .await;
        let same = crate::agent::tests::advertised(&["high", "medium", "low"]);

        // The model and the level the session reports are what this compares,
        // so a start that asks for the same pair reuses it.
        assert_eq!(harness.entry.model_id, same.id);
        assert_eq!(harness.entry.effort.as_deref(), Some("low"));
        assert!(matches!(
            start_plan(Some(harness.entry.clone()), None, &same, ThinkingLevel::Low),
            StartPlan::Reuse(_)
        ));

        // Another model: the session cannot honour it, so it is replaced.
        let other = ModelSelection {
            id: "glm-5-3-other".to_string(),
            efforts: same.efforts.clone(),
            reasoning: true,
            image_input: false,
        };
        assert!(matches!(
            start_plan(
                Some(harness.entry.clone()),
                None,
                &other,
                ThinkingLevel::Low
            ),
            StartPlan::Replace(_)
        ));

        // The same model at another level is another request, so it is
        // replaced too.
        assert!(matches!(
            start_plan(Some(harness.entry.clone()), None, &same, ThinkingLevel::Off),
            StartPlan::Replace(_)
        ));
    }

    #[tokio::test]
    async fn a_replacement_with_an_unusable_root_keeps_the_live_session_and_its_run() {
        // A session on one model, with a reply in flight that only ends when
        // the run is cancelled: the run is what a lost session would take with
        // it.
        let live = crate::agent::tests::harness_with_model(
            vec![crate::agent::tests::Reply::Stall],
            crate::agent::tests::advertised(&["high", "medium", "low"]),
            ThinkingLevel::Low,
        )
        .await;
        let conversation_id = live.entry.conversation_id.clone();
        let sessions = Sessions::default();
        sessions
            .insert(conversation_id.clone(), live.entry.clone())
            .await;
        let pending = PendingPermissions::new();
        pending.grant(&conversation_id, "write");
        // A run in flight, as `agent_prompt` records it before it spawns.
        live.entry.activity.begin_run();
        let entry = live.entry.clone();
        let run =
            tokio::spawn(
                async move { entry.session.prompt("wait", PromptOptions::default()).await },
            );
        // Let the reply reach the transport, so the run is really in flight and
        // an abort is what ends it rather than a flag set before it started.
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        // A start that would replace it — another model — whose chosen folder
        // is not there. It resolves its directories through the same step
        // `agent_start` uses before it ends anything.
        let data_dir = tempfile::tempdir().unwrap();
        let refused = resolve_before_replace(&sessions, &pending, &conversation_id, true, || {
            plan_session_dirs(
                data_dir.path(),
                &conversation_id,
                None,
                Some("missing/folder"),
            )
        })
        .await;

        assert_eq!(refused.err(), Some(error::CODE_INVALID_INPUT.to_string()));
        // Nothing was made either: resolution is the only step that ran.
        assert!(!data_dir.path().join(WORKSPACE_ROOT).exists());
        // The session, its model, its id, its grant and its run are all still
        // here, because the refusal came before the drop.
        let survivor = sessions
            .get(&conversation_id)
            .await
            .expect("the live session survives");
        assert!(Arc::ptr_eq(&survivor, &live.entry));
        assert_eq!(survivor.model_id, live.entry.model_id);
        assert_eq!(survivor.session_id, live.entry.session_id);
        assert!(survivor.activity.running(), "the run is still in flight");
        assert!(!run.is_finished(), "the run was not aborted");
        assert!(pending.is_granted(&conversation_id, "write"));

        // An accepted replacement does end the same session, so the assertions
        // above protect a session that really is the one a start would drop.
        let accepted: Result<(), String> =
            resolve_before_replace(&sessions, &pending, &conversation_id, true, || Ok(())).await;
        assert_eq!(accepted, Ok(()));
        assert!(
            sessions.get(&conversation_id).await.is_none(),
            "an accepted start ends it"
        );
        assert!(!pending.is_granted(&conversation_id, "write"));
        tokio::time::timeout(std::time::Duration::from_secs(5), run)
            .await
            .expect("the aborted run ends")
            .expect("the task does not panic");
    }

    #[test]
    fn a_session_without_connector_state_registers_no_connector_tools() {
        assert!(snapshot(None).is_none());

        let state =
            ConnectorState::with_backend(Box::new(crate::connectors::vault::MemoryBackend::new()));
        let registry = snapshot(Some(&state)).expect("the state answers");
        assert!(registry.is_empty());
    }

    #[test]
    fn a_write_two_way_tool_is_known() {
        use crate::agent::policy::is_write_tool;
        assert!(is_write_tool("write"));
        assert!(is_write_tool("edit"));
        assert!(!is_write_tool("read"));
    }

    #[test]
    fn activity_settles_and_queues() {
        let activity = Activity::default();
        let run = activity.begin_run();
        assert!(activity.running());
        activity.queued.store(true, Ordering::SeqCst);
        activity.settle_if_current(run);
        assert!(!activity.running());
        assert!(!activity.queued());
    }

    #[test]
    fn a_late_outcome_does_not_clear_a_newer_run() {
        let activity = Activity::default();

        let first = activity.begin_run();
        // Pi's `Settled` ends the run before the old prompt call returns.
        activity.settle_current();
        assert!(!activity.running());

        // A new prompt starts its own run.
        let second = activity.begin_run();
        assert!(activity.running());

        // The old call now returns `Completed`; it must not clear run two.
        activity.settle_if_current(first);
        assert!(activity.running(), "the new run stays active");
        assert_eq!(
            activity.begin_run(),
            second + 1,
            "each prompt advances the generation"
        );
        activity.settle_if_current(second + 1);
        assert!(!activity.running());
    }

    #[test]
    fn a_recording_emitter_keeps_order() {
        let emitter = RecordingEmitter::new();
        emitter.emit(AgentEventPayload::Settled(SettledPayload {
            conversation_id: "c".into(),
            session_id: "ses_test".into(),
            aborted: true,
        }));
        assert_eq!(emitter.take().len(), 1);
    }

    fn tool_events(emitter: &RecordingEmitter) -> Vec<ToolPayload> {
        emitter
            .take()
            .into_iter()
            .filter_map(|event| match event {
                AgentEventPayload::Tool(payload) => Some(payload),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn duplicate_tool_updates_share_one_card_and_one_start_time() {
        let emitter = Arc::new(RecordingEmitter::new());
        let blocked = Arc::new(Mutex::new(HashSet::new()));
        let bridge = EventBridge::new(
            "conversation",
            "ses_test",
            emitter.clone(),
            Arc::new(Activity::default()),
            blocked,
        );
        let args = serde_json::json!({ "path": "a.txt" });

        bridge.agent_event(&AgentEvent::ToolExecutionStart {
            tool_call_id: "call_1".to_string(),
            tool_name: "read".to_string(),
            args: args.clone(),
        });
        for text in ["half", "whole"] {
            bridge.agent_event(&AgentEvent::ToolExecutionUpdate {
                tool_call_id: "call_1".to_string(),
                tool_name: "read".to_string(),
                args: args.clone(),
                partial_result: pi_agent_core::AgentToolResult::text(text),
            });
        }
        bridge.agent_event(&AgentEvent::ToolExecutionEnd {
            tool_call_id: "call_1".to_string(),
            tool_name: "read".to_string(),
            result: pi_agent_core::AgentToolResult::text("done"),
            is_error: false,
        });

        let events = tool_events(&emitter);
        assert_eq!(events.len(), 4);
        assert!(events.iter().all(|event| event.tool_call_id == "call_1"));
        assert!(events
            .iter()
            .all(|event| event.started_at == events[0].started_at));
        assert_eq!(events[2].output.as_deref(), Some("whole"));
        assert_eq!(events[3].status, "completed");
        assert_eq!(events[3].output.as_deref(), Some("done"));
    }

    #[test]
    fn a_gate_blocked_call_ends_denied() {
        let emitter = Arc::new(RecordingEmitter::new());
        let blocked = Arc::new(Mutex::new(HashSet::new()));
        let bridge = EventBridge::new(
            "conversation",
            "ses_test",
            emitter.clone(),
            Arc::new(Activity::default()),
            blocked.clone(),
        );

        bridge.agent_event(&AgentEvent::ToolExecutionStart {
            tool_call_id: "call_2".to_string(),
            tool_name: "write".to_string(),
            args: serde_json::json!({ "path": "a.txt" }),
        });
        blocked.lock().unwrap().insert("call_2".to_string());
        bridge.agent_event(&AgentEvent::ToolExecutionEnd {
            tool_call_id: "call_2".to_string(),
            tool_name: "write".to_string(),
            result: pi_agent_core::AgentToolResult::error("blocked"),
            is_error: true,
        });

        let events = tool_events(&emitter);
        assert_eq!(events.len(), 2);
        assert_eq!(events[1].status, "denied");
        // The input the start carried survives onto the end.
        assert_eq!(events[1].input, serde_json::json!({ "path": "a.txt" }));
    }

    fn model() -> pi_ai::Model {
        pi_ai::Model {
            id: "model".to_string(),
            name: "Model".to_string(),
            api: "openai-completions".to_string(),
            // Persisted provider identifier; kept for session compatibility.
            provider: "confide".to_string(),
            base_url: String::new(),
            reasoning: false,
            input: vec![pi_ai::InputModality::Text],
            cost: Default::default(),
            context_window: 1,
            max_tokens: 1,
            thinking_levels: Default::default(),
            headers: Default::default(),
            sampling_params: Default::default(),
            sampling_params_by_thinking_level: Default::default(),
            compat: Default::default(),
        }
    }

    fn failed_message(stop_reason: pi_ai::StopReason, error: &str) -> SessionMessage {
        SessionMessage::Llm(Message::Assistant(pi_ai::AssistantMessage::failed(
            &model(),
            stop_reason,
            error,
        )))
    }

    fn bridge_and_emitter() -> (Arc<RecordingEmitter>, EventBridge) {
        let emitter = Arc::new(RecordingEmitter::new());
        let bridge = EventBridge::new(
            "conversation",
            "ses_test",
            emitter.clone(),
            Arc::new(Activity::default()),
            Arc::new(Mutex::new(HashSet::new())),
        );
        (emitter, bridge)
    }

    fn error_events(emitter: &RecordingEmitter) -> Vec<ErrorPayload> {
        emitter
            .take()
            .into_iter()
            .filter_map(|event| match event {
                AgentEventPayload::Error(payload) => Some(payload),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn a_final_failed_attempt_emits_one_error() {
        let (emitter, bridge) = bridge_and_emitter();
        bridge.agent_event(&AgentEvent::AgentStart);

        // The attempt's own message end is not a turn failure.
        bridge.agent_event(&AgentEvent::MessageEnd {
            message: failed_message(pi_ai::StopReason::Error, "upstream body"),
        });
        assert!(error_events(&emitter).is_empty());

        bridge.handle(&AgentSessionEvent::AgentEnd {
            messages: vec![failed_message(pi_ai::StopReason::Error, "upstream body")],
            will_retry: false,
        });

        let errors = error_events(&emitter);
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].code, error::CODE_PROVIDER);
        assert_eq!(errors[0].message, error::MESSAGE_PROVIDER);
        assert!(!errors[0].message.contains("upstream"));
        // The failure names the session that reported it, so a start that
        // replaced this one can drop it as the ended run's news.
        assert_eq!(errors[0].session_id, "ses_test");
    }

    #[test]
    fn a_failed_attempt_that_retries_and_succeeds_emits_no_error() {
        let (emitter, bridge) = bridge_and_emitter();
        bridge.agent_event(&AgentEvent::AgentStart);

        bridge.handle(&AgentSessionEvent::AgentEnd {
            messages: vec![failed_message(pi_ai::StopReason::Error, "overloaded")],
            will_retry: true,
        });

        let succeeded =
            SessionMessage::Llm(Message::Assistant(pi_ai::AssistantMessage::empty(&model())));
        bridge.handle(&AgentSessionEvent::AgentEnd {
            messages: vec![succeeded],
            will_retry: false,
        });

        assert!(error_events(&emitter).is_empty());
    }

    #[test]
    fn an_aborted_turn_reports_no_error() {
        let (emitter, bridge) = bridge_and_emitter();
        bridge.agent_event(&AgentEvent::AgentStart);
        bridge.handle(&AgentSessionEvent::AgentEnd {
            messages: vec![failed_message(
                pi_ai::StopReason::Aborted,
                "Request was aborted",
            )],
            will_retry: false,
        });
        assert!(error_events(&emitter).is_empty());
    }

    #[test]
    fn a_provider_failure_is_classified_by_its_fixed_copy() {
        for (message, code) in [
            (
                crate::agent::provider::TRANSPORT_ATTESTATION,
                error::CODE_ATTESTATION,
            ),
            (
                crate::agent::provider::TRANSPORT_PIN_CHANGED,
                error::CODE_PIN_CHANGED,
            ),
            (
                crate::agent::provider::TRANSPORT_PIN_UNREADABLE,
                error::CODE_PIN_UNREADABLE,
            ),
            (
                crate::agent::provider::TRANSPORT_SIGNED_OUT,
                error::CODE_SIGNED_OUT,
            ),
            (
                crate::agent::provider::TRANSPORT_USAGE_DENIED,
                error::CODE_USAGE_DENIED,
            ),
            (
                crate::agent::provider::TRANSPORT_CONFIGURATION,
                error::CODE_NOT_CONFIGURED,
            ),
            (
                crate::agent::provider::TRANSPORT_NETWORK,
                error::CODE_PROVIDER,
            ),
            (
                crate::agent::provider::TRANSPORT_RATE_LIMITED,
                error::CODE_RATE_LIMITED,
            ),
            (
                crate::agent::provider::TRANSPORT_RELEASE_MISSING,
                "release-missing",
            ),
            (
                crate::agent::provider::TRANSPORT_RELEASE_UNTRUSTED,
                "release-untrusted",
            ),
            (
                crate::agent::provider::TRANSPORT_RELEASE_MISMATCH,
                "release-mismatch",
            ),
            (
                crate::agent::provider::TRANSPORT_RELEASE_DOWNGRADE,
                "release-downgrade",
            ),
            (
                crate::agent::provider::TRANSPORT_RELEASE_CONFLICT,
                "release-conflict",
            ),
            (
                crate::agent::provider::TRANSPORT_RELEASE_MIGRATION,
                "release-migration-required",
            ),
            (
                crate::agent::provider::TRANSPORT_RELEASE_STORAGE,
                "release-storage",
            ),
        ] {
            let (emitter, bridge) = bridge_and_emitter();
            bridge.agent_event(&AgentEvent::AgentStart);
            bridge.handle(&AgentSessionEvent::AgentEnd {
                messages: vec![failed_message(pi_ai::StopReason::Error, message)],
                will_retry: false,
            });
            let errors = error_events(&emitter);
            assert_eq!(errors.len(), 1, "{message}");
            assert_eq!(errors[0].code, code, "{message}");
        }
    }

    #[test]
    fn a_usage_denied_model_is_not_reported_as_signed_out_or_unavailable() {
        let (emitter, bridge) = bridge_and_emitter();
        bridge.agent_event(&AgentEvent::AgentStart);
        bridge.handle(&AgentSessionEvent::AgentEnd {
            messages: vec![failed_message(
                pi_ai::StopReason::Error,
                crate::agent::provider::TRANSPORT_USAGE_DENIED,
            )],
            will_retry: false,
        });

        let errors = error_events(&emitter);
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].code, error::CODE_USAGE_DENIED);
        assert_eq!(errors[0].message, error::MESSAGE_USAGE_DENIED);
        assert_ne!(errors[0].code, error::CODE_SIGNED_OUT);
        assert_ne!(errors[0].code, error::CODE_PROVIDER);
        assert_ne!(errors[0].code, error::CODE_RATE_LIMITED);
    }

    #[test]
    fn a_busy_model_service_is_reported_as_busy() {
        let (emitter, bridge) = bridge_and_emitter();
        bridge.agent_event(&AgentEvent::AgentStart);
        bridge.handle(&AgentSessionEvent::AgentEnd {
            messages: vec![failed_message(
                pi_ai::StopReason::Error,
                crate::agent::provider::TRANSPORT_RATE_LIMITED,
            )],
            will_retry: false,
        });

        let errors = error_events(&emitter);
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].code, error::CODE_RATE_LIMITED);
        assert_eq!(errors[0].message, error::MESSAGE_RATE_LIMITED);
        assert_eq!(
            errors[0].message,
            "The model service is busy. Try again in a moment."
        );
    }

    #[test]
    fn a_busy_prompt_reports_but_leaves_the_session_running() {
        let (emitter, bridge) = bridge_and_emitter();
        let activity = Activity::default();

        let run = activity.begin_run();
        apply_prompt_outcome(
            Err(pi_coding_agent::AgentSessionError::Busy),
            run,
            &activity,
            &bridge,
        );
        assert!(activity.running(), "the active run still owns the session");
        let errors = error_events(&emitter);
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].code, error::CODE_BUSY);

        // The active run's settle ends it.
        activity.settle_current();
        assert!(!activity.running());
    }

    #[test]
    fn a_handled_or_cancelled_prompt_settles_the_session() {
        let (emitter, bridge) = bridge_and_emitter();
        let activity = Activity::default();

        let run = activity.begin_run();
        activity.queued.store(true, Ordering::SeqCst);
        apply_prompt_outcome(Ok(PromptOutcome::Handled), run, &activity, &bridge);
        assert!(!activity.running());
        assert!(!activity.queued());
        assert!(error_events(&emitter).is_empty());

        let run = activity.begin_run();
        apply_prompt_outcome(
            Err(pi_coding_agent::AgentSessionError::Cancelled),
            run,
            &activity,
            &bridge,
        );
        assert!(!activity.running());
        assert!(error_events(&emitter).is_empty());
    }

    #[test]
    fn a_refused_prompt_reports_the_code_its_reason_deserves() {
        let (emitter, bridge) = bridge_and_emitter();
        let activity = Activity::default();

        let run = activity.begin_run();
        apply_prompt_outcome(
            Err(pi_coding_agent::AgentSessionError::NoModel),
            run,
            &activity,
            &bridge,
        );
        assert!(!activity.running(), "a refusal ends the run");
        let errors = error_events(&emitter);
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].code, error::CODE_MODEL_UNAVAILABLE);
        assert_eq!(errors[0].message, error::MESSAGE_MODEL_UNAVAILABLE);

        let run = activity.begin_run();
        apply_prompt_outcome(
            Err(pi_coding_agent::AgentSessionError::MissingSessionCwd(
                SessionCwdIssue {
                    session_file: PathBuf::from("session.jsonl"),
                    session_cwd: "/workspace".to_string(),
                    fallback_cwd: PathBuf::from("."),
                },
            )),
            run,
            &activity,
            &bridge,
        );
        assert!(!activity.running());
        let errors = error_events(&emitter);
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].code, error::CODE_WORKSPACE);
        assert_eq!(errors[0].message, error::MESSAGE_WORKSPACE);

        // Everything else stays the general failure.
        let run = activity.begin_run();
        apply_prompt_outcome(
            Err(pi_coding_agent::AgentSessionError::Failed(
                "upstream body".to_string(),
            )),
            run,
            &activity,
            &bridge,
        );
        assert!(!activity.running());
        let errors = error_events(&emitter);
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].code, error::CODE_RUN_FAILED);
        assert_eq!(errors[0].message, error::MESSAGE_RUN_FAILED);
    }

    #[test]
    fn a_logged_refusal_carries_a_variant_name_and_no_payload() {
        use pi_coding_agent::AgentSessionError;

        assert_eq!(
            prompt_error_variant(&AgentSessionError::NoModel),
            "no-model"
        );
        assert_eq!(
            prompt_error_variant(&AgentSessionError::MissingSessionCwd(SessionCwdIssue {
                session_file: PathBuf::from("session.jsonl"),
                session_cwd: "/workspace".to_string(),
                fallback_cwd: PathBuf::from("."),
            })),
            "missing-session-cwd"
        );
        assert_eq!(
            prompt_error_variant(&AgentSessionError::Failed("upstream body".to_string())),
            "failed"
        );
    }

    #[tokio::test]
    async fn an_idle_session_is_swept_and_a_running_one_is_kept() {
        let idle = crate::agent::tests::harness(Vec::new(), true, true).await;
        idle.entry
            .activity
            .backdate(IDLE_TIMEOUT + Duration::from_secs(1));
        let busy = crate::agent::tests::harness(Vec::new(), true, true).await;
        busy.entry.activity.begin_run();

        let sessions = Sessions::default();
        sessions
            .insert("idle".to_string(), idle.entry.clone())
            .await;
        sessions
            .insert("busy".to_string(), busy.entry.clone())
            .await;

        let swept = sessions.sweep_idle(Instant::now()).await;
        assert_eq!(swept.len(), 1);
        assert_eq!(swept[0].conversation_id, idle.entry.conversation_id);
        assert_eq!(sessions.len().await, 1);
        assert!(sessions.get("busy").await.is_some());
    }

    #[tokio::test]
    async fn an_exit_drains_every_session() {
        let first = crate::agent::tests::harness(Vec::new(), true, true).await;
        let second = crate::agent::tests::harness(Vec::new(), true, true).await;
        let sessions = Sessions::default();
        sessions
            .insert("one".to_string(), first.entry.clone())
            .await;
        sessions
            .insert("two".to_string(), second.entry.clone())
            .await;

        let drained = sessions.drain().await;
        assert_eq!(drained.len(), 2);
        assert_eq!(sessions.len().await, 0);
    }

    #[test]
    fn a_failed_start_removes_its_empty_directories() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("workspace");
        let output = dir.path().join("output");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&output).unwrap();

        cleanup_session_dirs(&workspace, &output, false, None);
        assert!(!workspace.exists());
        assert!(!output.exists());
    }

    #[test]
    fn a_failed_start_keeps_a_workspace_that_holds_files() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("workspace");
        let output = dir.path().join("output");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&output).unwrap();
        std::fs::write(workspace.join("notes.txt"), "keep").unwrap();

        cleanup_session_dirs(&workspace, &output, false, None);
        assert!(workspace.join("notes.txt").exists());
        assert!(!output.exists());
    }

    #[test]
    fn a_failed_start_never_removes_a_user_root() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("chosen");
        let output = dir.path().join("output");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&output).unwrap();

        cleanup_session_dirs(&root, &output, true, None);
        assert!(root.is_dir(), "the person's folder stays");
        assert!(!output.exists(), "our output directory is still ours");
    }

    #[test]
    fn an_absent_or_blank_root_keeps_the_app_managed_folder() {
        let dir = tempfile::tempdir().unwrap();
        for root in [None, Some(""), Some("   ")] {
            let (workspace, user_root) =
                resolve_workspace(dir.path(), "conversation", root).expect("the folder resolves");
            assert!(!user_root);
            // Resolution names the app folder and makes nothing; the start's
            // own directory step is what creates and canonicalises it.
            assert_eq!(
                workspace,
                dir.path().join(WORKSPACE_ROOT).join("conversation")
            );
            let made = make_session_dirs(
                plan_session_dirs(dir.path(), "conversation", None, root)
                    .expect("the start resolves"),
            )
            .expect("the start makes its tree");
            assert_eq!(
                made.workspace,
                std::fs::canonicalize(dir.path().join(WORKSPACE_ROOT).join("conversation"))
                    .unwrap()
            );
            assert!(made.workspace.is_dir(), "the app folder is created");
        }
    }

    #[test]
    fn a_chosen_root_is_used_as_canonical_and_not_created() {
        let dir = tempfile::tempdir().unwrap();
        let chosen = dir.path().join("project");
        std::fs::create_dir(&chosen).unwrap();
        let value = chosen.to_str().unwrap();

        let (workspace, user_root) =
            resolve_workspace(dir.path(), "conversation", Some(value)).expect("the root resolves");
        assert!(user_root);
        assert_eq!(workspace, std::fs::canonicalize(&chosen).unwrap());
        // The app-managed tree was never made for this conversation.
        assert!(!dir
            .path()
            .join(WORKSPACE_ROOT)
            .join("conversation")
            .exists());
    }

    #[test]
    fn an_unusable_root_is_refused_before_a_session_exists() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("notes.txt");
        std::fs::write(&file, "notes").unwrap();
        let overlong = dir
            .path()
            .join("x".repeat(workspace::MAX_WORKSPACE_ROOT_BYTES))
            .to_str()
            .unwrap()
            .to_string();
        for root in [
            "relative/folder".to_string(),
            dir.path().join("missing").to_str().unwrap().to_string(),
            file.to_str().unwrap().to_string(),
            overlong,
        ] {
            let failure = resolve_workspace(dir.path(), "conversation", Some(&root));
            assert_eq!(
                failure.err(),
                Some(error::CODE_INVALID_INPUT.to_string()),
                "{root}"
            );
        }
        // None of the refusals created the app-managed folder either.
        assert!(!dir.path().join(WORKSPACE_ROOT).exists());
    }

    #[test]
    fn agent_workspace_roots_require_process_approval_or_exact_app_managed() {
        let data_dir = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let canonical = std::fs::canonicalize(project.path()).unwrap();
        let raw = project.path().to_str().unwrap();
        let approved = ApprovedRoots::new();
        assert_eq!(
            gate_agent_workspace_root(Some(raw), "conversation", Some(data_dir.path()), &approved),
            Err(error::CODE_WORKSPACE_APPROVAL_REQUIRED.to_string())
        );
        assert_eq!(approved.approve_picked(raw), Ok(canonical.clone()));
        assert_eq!(
            gate_agent_workspace_root(Some(raw), "conversation", Some(data_dir.path()), &approved)
                .unwrap(),
            Some(canonical.clone())
        );
        assert_eq!(
            gate_agent_workspace_root(
                Some("   "),
                "conversation",
                Some(data_dir.path()),
                &approved
            )
            .unwrap(),
            None
        );
        for rejected in ["/", "/etc", "relative/folder", "../escape"] {
            assert_eq!(
                gate_agent_workspace_root(
                    Some(rejected),
                    "conversation",
                    Some(data_dir.path()),
                    &approved
                ),
                Err(error::CODE_INVALID_INPUT.to_string()),
                "{rejected}"
            );
        }
        let app_managed = data_dir.path().join(WORKSPACE_ROOT).join("conversation");
        let sibling = data_dir.path().join(WORKSPACE_ROOT).join("other");
        std::fs::create_dir_all(&app_managed).unwrap();
        std::fs::create_dir_all(&sibling).unwrap();
        let expected = std::fs::canonicalize(&app_managed).unwrap();
        assert_eq!(
            gate_agent_workspace_root(
                app_managed.to_str(),
                "conversation",
                Some(data_dir.path()),
                &ApprovedRoots::new()
            )
            .unwrap(),
            Some(expected.clone())
        );
        for rejected in [
            data_dir.path().join(WORKSPACE_ROOT),
            sibling,
            app_managed.join("nested"),
        ] {
            std::fs::create_dir_all(&rejected).unwrap();
            assert_eq!(
                gate_agent_workspace_root(
                    rejected.to_str(),
                    "conversation",
                    Some(data_dir.path()),
                    &ApprovedRoots::new()
                ),
                Err(error::CODE_WORKSPACE_APPROVAL_REQUIRED.to_string()),
                "{}",
                rejected.display()
            );
        }
        #[cfg(unix)]
        {
            let target = tempfile::tempdir().unwrap();
            let linked = data_dir
                .path()
                .join(WORKSPACE_ROOT)
                .join("symlink-conversation");
            std::os::unix::fs::symlink(target.path(), &linked).unwrap();
            assert_eq!(
                gate_agent_workspace_root(
                    linked.to_str(),
                    "symlink-conversation",
                    Some(data_dir.path()),
                    &ApprovedRoots::new()
                ),
                Err(error::CODE_WORKSPACE_APPROVAL_REQUIRED.to_string()),
                "a symlinked app-managed conversation directory is not approved"
            );

            let other_data = tempfile::tempdir().unwrap();
            let target_parent = tempfile::tempdir().unwrap();
            std::fs::create_dir_all(target_parent.path().join("conversation")).unwrap();
            std::os::unix::fs::symlink(
                target_parent.path(),
                other_data.path().join(WORKSPACE_ROOT),
            )
            .unwrap();
            let linked_parent = other_data.path().join(WORKSPACE_ROOT).join("conversation");
            assert_eq!(
                gate_agent_workspace_root(
                    linked_parent.to_str(),
                    "conversation",
                    Some(other_data.path()),
                    &ApprovedRoots::new()
                ),
                Err(error::CODE_WORKSPACE_APPROVAL_REQUIRED.to_string()),
                "a symlinked agent-workspaces parent is not approved"
            );
        }
        // No persistent trust file means a renderer cannot pre-approve a root.
        assert!(!data_dir.path().join("agent-approved-roots.json").exists());
    }

    #[tokio::test]
    async fn a_process_approval_survives_repeated_starts_and_clears_on_restart() {
        let data_dir = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let canonical = std::fs::canonicalize(project.path()).unwrap();
        let raw = project.path().to_str().unwrap();
        let approved = ApprovedRoots::new();
        approved.approve_picked(raw).unwrap();

        // First start: the real workspace gate accepts the approved root, then
        // the start fails later (an invalid model selection). The failure must
        // leave the process approval in place.
        let expected = canonical.clone();
        let failed_start = start_agent_with_workspace_approval(
            &approved,
            Some(data_dir.path()),
            "failed-start",
            Some(raw),
            |workspace_root| async move {
                assert_eq!(workspace_root.as_deref(), expected.to_str());
                let _ = parse_thinking_level(Some("not-a-level"))?;
                Ok(())
            },
        )
        .await;
        assert_eq!(failed_start, Err(error::CODE_INVALID_INPUT.to_string()));
        assert!(approved.is_approved(&canonical));

        // Second start: the same process approval lets the same saved root run
        // through a real session start, and that success keeps the approval.
        let expected = canonical.clone();
        let harness = start_agent_with_workspace_approval(
            &approved,
            Some(data_dir.path()),
            "successful-start",
            Some(raw),
            |workspace_root| async move {
                let workspace_root = workspace_root.expect("the gate resolved the saved folder");
                assert_eq!(Path::new(&workspace_root), expected);
                crate::agent::tests::try_harness_at_with_roots(
                    Path::new(&workspace_root),
                    Vec::new(),
                )
                .await
            },
        )
        .await
        .expect("an approved root still starts after a failed start");
        assert_eq!(harness.workspace, canonical);
        assert!(approved.is_approved(&canonical));
        assert!(!data_dir.path().join("agent-approved-roots.json").exists());

        // A fresh registry models a restarted app process: the same saved root
        // is refused before the start runs at all.
        let restarted = ApprovedRoots::new();
        let started = Arc::new(AtomicBool::new(false));
        let started_by_start = started.clone();
        let refused = start_agent_with_workspace_approval(
            &restarted,
            Some(data_dir.path()),
            "restarted-start",
            Some(raw),
            |_workspace_root| async move {
                started_by_start.store(true, Ordering::SeqCst);
                Ok(())
            },
        )
        .await;
        assert_eq!(
            refused,
            Err::<(), _>(error::CODE_WORKSPACE_APPROVAL_REQUIRED.to_string())
        );
        assert!(
            !started.load(Ordering::SeqCst),
            "the restart refusal happens before the start runs"
        );
    }

    #[test]
    fn configured_app_managed_workspace_accepts_sensitive_app_data_ancestor() {
        let base = tempfile::tempdir().unwrap();
        let data_dir = base.path().join("mobile/ai.cottage.app/files");
        let workspace = data_dir.join(WORKSPACE_ROOT).join("conversation");
        std::fs::create_dir_all(&workspace).unwrap();
        let raw = workspace.to_str().unwrap();

        assert!(
            workspace::user_root(raw).is_err(),
            "regular validation still treats app data as sensitive"
        );
        let expected = std::fs::canonicalize(&workspace).unwrap();
        assert_eq!(
            gate_agent_workspace_root(
                Some(raw),
                "conversation",
                Some(&data_dir),
                &ApprovedRoots::new()
            )
            .unwrap(),
            Some(expected)
        );
    }

    #[test]
    fn a_root_that_overlaps_a_session_directory_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = std::fs::canonicalize(dir.path()).unwrap();
        let output = data_dir.join(OUTPUT_ROOT).join("conversation");
        std::fs::create_dir_all(&output).unwrap();
        let inside_output = output.join("nested");
        std::fs::create_dir(&inside_output).unwrap();
        let workspace = data_dir.join(WORKSPACE_ROOT).join("conversation");
        std::fs::create_dir_all(&workspace).unwrap();

        for root in [&output, &inside_output, &data_dir, &workspace] {
            let failure =
                resolve_workspace(&data_dir, "conversation", Some(root.to_str().unwrap()));
            assert_eq!(
                failure.err(),
                Some(error::CODE_INVALID_INPUT.to_string()),
                "{}",
                root.display()
            );
        }
    }

    #[test]
    fn a_stop_never_removes_a_chosen_root() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("chosen");
        let output = dir.path().join("output");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&output).unwrap();
        std::fs::write(root.join("sentinel.txt"), "keep").unwrap();

        remove_output_dir(&output, &root, true, None);
        assert!(root.join("sentinel.txt").exists(), "the root survives");
        assert!(!output.exists(), "the session's own directory goes");
    }

    #[test]
    fn a_stop_refuses_an_output_inside_a_chosen_root() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("chosen");
        let output = root.join("output");
        std::fs::create_dir_all(&output).unwrap();
        std::fs::write(output.join("tool.txt"), "x").unwrap();
        std::fs::write(root.join("sentinel.txt"), "keep").unwrap();

        remove_output_dir(&output, &root, true, None);
        assert!(root.join("sentinel.txt").exists(), "the root survives");

        cleanup_session_dirs(&root, &output, true, None);
        assert!(root.join("sentinel.txt").exists(), "cleanup keeps the root");
        assert!(root.is_dir(), "the folder itself is never removed");
    }

    #[test]
    fn a_failed_start_never_removes_a_populated_user_root() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("chosen");
        let output = dir.path().join("output");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&output).unwrap();
        std::fs::write(root.join("sentinel.txt"), "keep").unwrap();

        cleanup_session_dirs(&root, &output, true, None);
        assert!(
            root.join("sentinel.txt").exists(),
            "the person's file stays"
        );
        assert!(!output.exists(), "our output directory is still ours");
    }

    #[test]
    fn a_stop_never_removes_a_root_used_as_its_own_output() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("chosen");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("sentinel.txt"), "keep").unwrap();

        // Degenerate overlap: the output path is the chosen root itself.
        remove_output_dir(&root, &root, true, None);
        assert!(
            root.join("sentinel.txt").exists(),
            "the person's file stays"
        );
        assert!(root.is_dir(), "the root is never removed");
    }

    #[test]
    fn a_failed_start_keeps_an_empty_output_inside_a_chosen_root() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("chosen");
        let output = root.join("empty-output");
        std::fs::create_dir_all(&output).unwrap();
        std::fs::write(root.join("sentinel.txt"), "keep").unwrap();

        cleanup_session_dirs(&root, &output, true, None);
        assert!(output.is_dir(), "the empty output inside the root stays");
        assert!(root.join("sentinel.txt").exists(), "the root is untouched");
        assert!(root.is_dir(), "the root is never removed");
    }

    #[tokio::test]
    async fn the_listing_names_the_workspace_and_an_unknown_conversation_errors() {
        let harness = crate::agent::tests::harness(Vec::new(), true, true).await;
        std::fs::write(harness.workspace.join("notes.txt"), "hi").unwrap();
        let sessions = Sessions::default();
        let entries = workspace_entries(&sessions, None, "conversation", None)
            .await
            .expect_err("no session and no registry entry");
        assert_eq!(entries, error::CODE_NOT_STARTED);

        sessions
            .insert("conversation".to_string(), harness.entry.clone())
            .await;

        let entries = workspace_entries(&sessions, None, "conversation", None)
            .await
            .expect("a live session lists");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "notes.txt");
    }

    #[tokio::test]
    async fn a_nested_folder_lists_inside_the_workspace() {
        let harness = crate::agent::tests::harness(Vec::new(), true, true).await;
        let nested = harness.workspace.join("drafts");
        std::fs::create_dir(&nested).unwrap();
        std::fs::write(nested.join("notes.txt"), "hi").unwrap();
        let sessions = Sessions::default();
        sessions
            .insert("conversation".to_string(), harness.entry.clone())
            .await;

        let entries = workspace_entries(
            &sessions,
            None,
            "conversation",
            Some(nested.to_str().unwrap()),
        )
        .await
        .expect("the nested folder lists");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "notes.txt");

        let outside = tempfile::tempdir().unwrap();
        assert_eq!(
            workspace_entries(
                &sessions,
                None,
                "conversation",
                Some(outside.path().to_str().unwrap())
            )
            .await,
            Err(error::CODE_INVALID_INPUT.to_string())
        );

        let file = harness.workspace.join("notes.txt");
        std::fs::write(&file, "hi").unwrap();
        assert_eq!(
            workspace_entries(
                &sessions,
                None,
                "conversation",
                Some(file.to_str().unwrap())
            )
            .await,
            Err(error::CODE_INVALID_INPUT.to_string())
        );
    }

    /// A registry beside the app-managed tree, as `AgentState` builds one.
    fn registry(data_dir: &Path) -> Workspaces {
        Workspaces::new(data_dir.join(workspaces::REGISTRY_FILE))
    }

    async fn started(
        sessions: &Sessions,
        registry: Option<&Workspaces>,
        workspace: &Path,
        is_user_root: bool,
        entry: Arc<SessionEntry>,
    ) -> Result<AgentStartInfo, String> {
        finish_start(
            sessions,
            registry,
            "conversation",
            Ok(entry),
            workspace,
            &workspace.join("output"),
            is_user_root,
        )
        .await
    }

    #[tokio::test]
    async fn a_started_session_records_its_app_managed_workspace() {
        let data_dir = tempfile::tempdir().unwrap();
        let registry = registry(data_dir.path());
        let made = make_session_dirs(
            plan_session_dirs(data_dir.path(), "conversation", None, None)
                .expect("the folder resolves"),
        )
        .expect("the folder is made");
        let workspace = made.workspace;
        let is_user_root = made.workspace_is_user_root;
        let harness = crate::agent::tests::harness_at(&workspace, is_user_root).await;
        let sessions = Sessions::default();

        let info = started(
            &sessions,
            Some(&registry),
            &workspace,
            is_user_root,
            harness.entry.clone(),
        )
        .await
        .expect("the start completes");

        // The start names the session that answers, so a caller can tell this
        // one from a replacement's in the events that end a run.
        assert_eq!(info.session_id, harness.entry.session_id);
        assert_eq!(registry.lookup("conversation"), Some(workspace));
        assert!(sessions.get("conversation").await.is_some());
    }

    #[tokio::test]
    async fn a_started_session_records_a_chosen_root() {
        let data_dir = tempfile::tempdir().unwrap();
        let chosen = tempfile::tempdir().unwrap();
        let registry = registry(data_dir.path());
        let (workspace, is_user_root) = resolve_workspace(
            data_dir.path(),
            "conversation",
            Some(chosen.path().to_str().unwrap()),
        )
        .expect("the folder resolves");
        assert!(is_user_root);
        let harness = crate::agent::tests::harness_at(&workspace, is_user_root).await;
        let sessions = Sessions::default();

        started(
            &sessions,
            Some(&registry),
            &workspace,
            is_user_root,
            harness.entry.clone(),
        )
        .await
        .expect("the start completes");

        assert_eq!(
            registry.lookup("conversation"),
            Some(std::fs::canonicalize(chosen.path()).unwrap())
        );
    }

    #[tokio::test]
    async fn a_failed_start_records_nothing() {
        let data_dir = tempfile::tempdir().unwrap();
        let registry = registry(data_dir.path());
        let workspace = data_dir.path().join("workspace");
        let output = data_dir.path().join("output");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&output).unwrap();
        let sessions = Sessions::default();

        let outcome = finish_start(
            &sessions,
            Some(&registry),
            "conversation",
            Err(error::CODE_UNAVAILABLE.to_string()),
            &workspace,
            &output,
            false,
        )
        .await;

        assert_eq!(outcome.err(), Some(error::CODE_UNAVAILABLE.to_string()));
        assert_eq!(
            registry.lookup("conversation"),
            None,
            "nothing was recorded"
        );
        assert!(sessions.get("conversation").await.is_none());
        assert!(!output.exists(), "the failed attempt is cleaned up");
    }

    #[tokio::test]
    async fn a_reused_session_does_not_rewrite_the_registry() {
        let data_dir = tempfile::tempdir().unwrap();
        let registry = registry(data_dir.path());
        let chosen = tempfile::tempdir().unwrap();
        let workspace = std::fs::canonicalize(chosen.path()).unwrap();
        registry.record("conversation", &workspace).unwrap();
        let path = data_dir.path().join(workspaces::REGISTRY_FILE);
        let before = std::fs::read(&path).unwrap();

        // The reuse branch returns from `agent_start` before any directory,
        // registry write, or session work, so its decision is all that runs.
        let harness = crate::agent::tests::harness_at(&workspace, false).await;
        assert!(matches!(
            start_plan(
                Some(harness.entry),
                None,
                &ModelSelection::default(),
                ThinkingLevel::Low
            ),
            StartPlan::Reuse(_)
        ));
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[tokio::test]
    async fn a_listing_falls_back_to_the_registry() {
        let data_dir = tempfile::tempdir().unwrap();
        let registry = registry(data_dir.path());
        let chosen = tempfile::tempdir().unwrap();
        let workspace = std::fs::canonicalize(chosen.path()).unwrap();
        std::fs::write(workspace.join("notes.txt"), "hi").unwrap();
        registry.record("conversation", &workspace).unwrap();
        let sessions = Sessions::default();

        let entries = workspace_entries(&sessions, Some(&registry), "conversation", None)
            .await
            .expect("the registry lists the folder");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "notes.txt");
    }

    #[tokio::test]
    async fn a_deleted_registry_root_is_unavailable() {
        let data_dir = tempfile::tempdir().unwrap();
        let registry = registry(data_dir.path());
        let chosen = tempfile::tempdir().unwrap();
        let workspace = std::fs::canonicalize(chosen.path()).unwrap();
        registry.record("conversation", &workspace).unwrap();
        std::fs::remove_dir_all(&workspace).unwrap();
        let sessions = Sessions::default();

        assert_eq!(
            workspace_entries(&sessions, Some(&registry), "conversation", None)
                .await
                .err(),
            Some(error::CODE_WORKSPACE.to_string())
        );
        assert_eq!(
            read_workspace_file(&workspace, "/missing.txt").err(),
            Some(error::CODE_WORKSPACE.to_string()),
            "the root itself is gone"
        );
    }

    fn read_text(root: &Path, name: &str, body: &[u8]) -> Result<WorkspaceFile, String> {
        std::fs::write(root.join(name), body).unwrap();
        read_workspace_file(root, root.join(name).to_str().unwrap())
    }

    #[test]
    fn a_read_returns_the_exact_text_and_its_size() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let file = read_text(&root, "notes.txt", b"hello").expect("the file reads");

        assert_eq!(file.name, "notes.txt");
        assert_eq!(file.text, "hello");
        assert_eq!(file.size, 5);
        assert!(!file.truncated);
        assert_eq!(file.path, root.join("notes.txt").to_str().unwrap());
    }

    #[test]
    fn an_empty_file_reads_as_empty_text() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let file = read_text(&root, "empty.txt", b"").expect("the file reads");

        assert_eq!(file.text, "");
        assert_eq!(file.size, 0);
        assert!(!file.truncated);
    }

    #[test]
    fn a_large_file_is_cut_at_the_cap() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let file = read_text(
            &root,
            "big.txt",
            "x".repeat(MAX_PREVIEW_BYTES + 10).as_bytes(),
        )
        .expect("the file reads");

        assert!(file.truncated);
        assert_eq!(file.text.len(), MAX_PREVIEW_BYTES);
        assert_eq!(file.size, (MAX_PREVIEW_BYTES + 10) as u64);
    }

    #[test]
    fn a_cut_lands_on_a_char_boundary() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        // One ASCII byte makes the cap divide the second byte of a two-byte
        // character, so the cut has to move back one byte.
        let body = format!("a{}", "é".repeat(MAX_PREVIEW_BYTES));
        let file = read_text(&root, "accents.txt", body.as_bytes()).expect("the file reads");

        assert!(file.truncated);
        assert_eq!(file.text.len(), MAX_PREVIEW_BYTES - 1);
        assert!(file.text.ends_with('é'), "no character is divided");
    }

    #[test]
    fn a_file_at_exactly_the_cap_is_not_truncated() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let file = read_text(&root, "exact.txt", "x".repeat(MAX_PREVIEW_BYTES).as_bytes())
            .expect("the file reads");

        assert!(!file.truncated);
        assert_eq!(file.text.len(), MAX_PREVIEW_BYTES);
    }

    #[test]
    fn a_directory_and_a_missing_file_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        std::fs::create_dir(root.join("folder")).unwrap();

        for path in [root.join("folder"), root.join("missing.txt")] {
            let outcome = read_workspace_file(&root, path.to_str().unwrap());
            assert_eq!(
                outcome.err(),
                Some(error::CODE_INVALID_INPUT.to_string()),
                "{}",
                path.display()
            );
        }
    }

    #[test]
    fn a_dotdot_escape_of_the_root_is_refused() {
        let base = tempfile::tempdir().unwrap();
        std::fs::create_dir(base.path().join("root")).unwrap();
        let root = std::fs::canonicalize(base.path().join("root")).unwrap();
        let secret = base.path().join("secret.txt");
        std::fs::write(&secret, "outside").unwrap();
        std::fs::create_dir(root.join("nested")).unwrap();

        // Both decoys exist and are readable text; only containment refuses
        // them, so a missing file cannot stand in for a refused escape.
        let escapes = [
            root.join("..").join("secret.txt"),
            root.join("nested").join("..").join("..").join("secret.txt"),
        ];
        for path in escapes {
            assert!(path.exists(), "the decoy must exist: {}", path.display());
            assert_eq!(
                std::fs::read_to_string(&path).unwrap(),
                "outside",
                "the decoy must be readable: {}",
                path.display()
            );
            assert_eq!(
                read_workspace_file(&root, path.to_str().unwrap()).err(),
                Some(error::CODE_INVALID_INPUT.to_string()),
                "{}",
                path.display()
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_fifo_inside_the_root_is_refused_without_opening_it() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let fifo = root.join("pipe");
        let made = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        if !made {
            // No `mkfifo` on this host; the directory case covers the check.
            return;
        }

        // Opening a FIFO with no writer blocks forever. The read runs on its
        // own thread so a regression fails here instead of hanging the suite.
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let outcome = read_workspace_file(&root, fifo.to_str().unwrap());
            let _ = sender.send(outcome.err());
        });
        let outcome = receiver
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("a FIFO must be refused before it is opened");
        assert_eq!(outcome, Some(error::CODE_INVALID_INPUT.to_string()));
    }

    #[test]
    fn a_preview_returns_text_inside_the_cap_and_cuts_text_past_it() {
        assert_eq!(preview(b"hello"), Ok((5, false)));

        let large = vec![b'x'; MAX_PREVIEW_BYTES + 1];
        assert_eq!(preview(&large), Ok((MAX_PREVIEW_BYTES, true)));

        assert_eq!(
            preview(&[0xff, 0x00]).err(),
            Some(error::CODE_WORKSPACE.to_string()),
            "invalid text inside the cap is refused"
        );
        let mut invalid_large = vec![0xff];
        invalid_large.extend(vec![b'x'; MAX_PREVIEW_BYTES + 1]);
        assert_eq!(
            preview(&invalid_large).err(),
            Some(error::CODE_WORKSPACE.to_string()),
            "invalid text before the cut is refused"
        );
    }

    #[test]
    fn a_relative_or_empty_path_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        for path in ["", "notes.txt", "./notes.txt"] {
            assert_eq!(
                read_workspace_file(&root, path).err(),
                Some(error::CODE_INVALID_INPUT.to_string()),
                "{path}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_link_that_escapes_the_root_is_refused_and_one_inside_it_is_read() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("workspace")).unwrap();
        let root = std::fs::canonicalize(dir.path().join("workspace")).unwrap();
        let outside = dir.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "hidden").unwrap();
        symlink(outside.join("secret.txt"), root.join("escape.txt")).unwrap();
        std::fs::write(root.join("inside.txt"), "kept").unwrap();
        symlink(root.join("inside.txt"), root.join("shortcut.txt")).unwrap();

        assert_eq!(
            read_workspace_file(&root, root.join("escape.txt").to_str().unwrap()).err(),
            Some(error::CODE_INVALID_INPUT.to_string())
        );
        let file =
            read_workspace_file(&root, root.join("shortcut.txt").to_str().unwrap()).expect("reads");
        assert_eq!(file.text, "kept");
        assert_eq!(file.name, "inside.txt", "the canonical target names it");
    }

    #[test]
    fn bytes_that_are_not_utf8_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        assert_eq!(
            read_text(&root, "binary.bin", &[0xff, 0xfe, 0x00]).err(),
            Some(error::CODE_WORKSPACE.to_string())
        );
        // Invalid text before the cap is still refused, not cut away.
        let mut body = vec![0xff];
        body.extend("x".repeat(MAX_PREVIEW_BYTES + 10).as_bytes());
        assert_eq!(
            read_text(&root, "binary-large.bin", &body).err(),
            Some(error::CODE_WORKSPACE.to_string())
        );
    }

    #[test]
    fn no_read_failure_logs_a_path_or_contents() {
        use crate::agent::workspaces::log_capture;

        assert!(log_capture::install(), "no other logger owns the process");
        let marker = "read-log-proof-marker";
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let dir_text = root.to_str().unwrap();

        std::fs::write(root.join("secret.txt"), marker).unwrap();
        // Every refusal path, each of which must stay silent.
        let _ = read_workspace_file(&root, root.join("missing.txt").to_str().unwrap());
        let _ = read_workspace_file(&root, root.join("..").join("outside.txt").to_str().unwrap());
        let _ = read_workspace_file(&root, root.to_str().unwrap());
        std::fs::write(root.join("binary.bin"), [0xff, 0xfe]).unwrap();
        let _ = read_workspace_file(&root, root.join("binary.bin").to_str().unwrap());
        let _ = read_workspace_file(
            &root.join("gone"),
            root.join("secret.txt").to_str().unwrap(),
        );

        for message in log_capture::messages() {
            assert!(!message.contains(dir_text), "{message}");
            assert!(!message.contains(marker), "{message}");
        }
    }

    #[test]
    fn a_large_tool_input_is_sent_as_a_bounded_preview() {
        use crate::agent::events::{MAX_TOOL_INPUT_CHARS, TRUNCATION_MARKER};

        let (emitter, bridge) = bridge_and_emitter();
        bridge.agent_event(&AgentEvent::ToolExecutionStart {
            tool_call_id: "call_write".to_string(),
            tool_name: "write".to_string(),
            args: serde_json::json!({
                "path": "notes.txt",
                "content": "x".repeat(MAX_TOOL_INPUT_CHARS + 500),
            }),
        });

        let events = emitter.take();
        let tool = events
            .iter()
            .find_map(|event| match event {
                AgentEventPayload::Tool(payload) => Some(payload.clone()),
                _ => None,
            })
            .expect("the start is emitted");
        assert_eq!(tool.input["truncated"], serde_json::json!(true));
        let preview = tool.input["preview"].as_str().expect("a preview");
        assert!(preview.ends_with(TRUNCATION_MARKER));
        assert!(tool.input.is_object());
    }

    #[test]
    fn large_message_and_tool_text_are_capped_and_marked() {
        use crate::agent::events::TRUNCATION_MARKER;

        let (emitter, bridge) = bridge_and_emitter();

        let mut assistant = pi_ai::AssistantMessage::empty(&model());
        assistant.content = vec![pi_ai::AssistantContent::text(
            "x".repeat(MAX_MESSAGE_CHARS + 50),
        )];
        bridge.agent_event(&AgentEvent::MessageEnd {
            message: SessionMessage::Llm(Message::Assistant(assistant)),
        });

        bridge.agent_event(&AgentEvent::ToolExecutionStart {
            tool_call_id: "call_big".to_string(),
            tool_name: "read".to_string(),
            args: serde_json::json!({ "path": "big.txt" }),
        });
        bridge.agent_event(&AgentEvent::ToolExecutionUpdate {
            tool_call_id: "call_big".to_string(),
            tool_name: "read".to_string(),
            args: serde_json::json!({ "path": "big.txt" }),
            partial_result: pi_agent_core::AgentToolResult::text(
                "y".repeat(MAX_TOOL_OUTPUT_CHARS + 50),
            ),
        });

        let events = emitter.take();
        let message = events
            .iter()
            .find_map(|event| match event {
                AgentEventPayload::Message(payload) => Some(payload.clone()),
                _ => None,
            })
            .expect("the message is emitted");
        assert!(message.text.ends_with(TRUNCATION_MARKER));
        assert_eq!(
            message.text.chars().count(),
            MAX_MESSAGE_CHARS + TRUNCATION_MARKER.chars().count()
        );

        let tool = events
            .iter()
            .filter_map(|event| match event {
                AgentEventPayload::Tool(payload) => Some(payload.clone()),
                _ => None,
            })
            .next_back()
            .expect("the tool update is emitted");
        let output = tool.output.expect("the update carries output");
        assert!(output.ends_with(TRUNCATION_MARKER));
        assert_eq!(
            output.chars().count(),
            MAX_TOOL_OUTPUT_CHARS + TRUNCATION_MARKER.chars().count()
        );
    }
    #[tokio::test]
    async fn permission_mode_set_persists_first_and_updates_the_live_session_cell() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(crate::agent::permission_modes::MODES_FILE);
        let modes = Mutex::new(PermissionModes::default());
        let sessions = Sessions::default();
        let workspace = tempfile::tempdir().unwrap();
        let harness = crate::agent::tests::harness_at(workspace.path(), false).await;
        assert_eq!(harness.entry.permission_mode.get(), PermissionMode::Ask);
        assert_eq!(
            PermissionModes::load(&path).get("conversation"),
            PermissionMode::Ask,
            "default is Ask"
        );
        sessions
            .insert("conversation".to_string(), harness.entry.clone())
            .await;

        let saved = set_permission_mode(
            &modes,
            &path,
            &sessions,
            "conversation",
            PermissionMode::Full,
        )
        .await
        .expect("the mode saves");
        assert_eq!(saved, PermissionMode::Full);
        assert_eq!(harness.entry.permission_mode.get(), PermissionMode::Full);
        assert_eq!(
            PermissionModes::load(&path).get("conversation"),
            PermissionMode::Full
        );
        assert_eq!(
            modes.lock().unwrap().get("conversation"),
            PermissionMode::Full
        );

        // A failed write leaves both the cell and the in-memory map as they were.
        let blocked_dir = dir.path().join("blocked");
        std::fs::create_dir_all(&blocked_dir).unwrap();
        let blocked_path = blocked_dir
            .join("nested")
            .join(crate::agent::permission_modes::MODES_FILE);
        std::fs::write(blocked_dir.join("nested"), "not a directory").unwrap();
        let error = set_permission_mode(
            &modes,
            &blocked_path,
            &sessions,
            "conversation",
            PermissionMode::Auto,
        )
        .await
        .expect_err("the save fails");
        assert_eq!(error, crate::agent::permission_modes::SAVE_FAILURE);
        assert_eq!(harness.entry.permission_mode.get(), PermissionMode::Full);
        assert_eq!(
            modes.lock().unwrap().get("conversation"),
            PermissionMode::Full
        );
    }
}

#[cfg(test)]
mod prompt_image_tests {
    use super::*;

    fn image(mime: &str) -> PromptImage {
        PromptImage {
            data: BASE64.encode(b"tiny image bytes"),
            mime_type: mime.to_string(),
        }
    }

    #[test]
    fn prompt_images_accept_supported_formats_and_reject_bad_input() {
        let accepted = prompt_images(Some(vec![image("image/png")])).expect("valid image");
        assert_eq!(accepted.len(), 1);
        assert_eq!(accepted[0].mime_type, "image/png");
        assert!(prompt_images(None).expect("absent").is_empty());

        let invalid = error::CODE_INVALID_INPUT.to_string();
        assert_eq!(
            prompt_images(Some(vec![image("image/gif")])),
            Err(invalid.clone())
        );
        assert_eq!(
            prompt_images(Some(vec![image("image/png"); MAX_PROMPT_IMAGES + 1])),
            Err(invalid.clone())
        );
        assert_eq!(
            prompt_images(Some(vec![PromptImage {
                data: "not base64!".to_string(),
                mime_type: "image/png".to_string(),
            }])),
            Err(invalid)
        );
    }
}

#[cfg(test)]
mod preview_dimension_tests {
    use super::*;

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = vec![
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, b'I', b'H', b'D', b'R',
        ];
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.extend_from_slice(&height.to_be_bytes());
        bytes
    }

    #[test]
    fn png_dimensions_are_read_without_decoding() {
        assert_eq!(image_dimensions(&png(1200, 800)), Some((1200, 800)));
    }

    #[test]
    fn a_declared_size_over_the_pixel_cap_is_refused_by_the_caller() {
        let (width, height) = image_dimensions(&png(100_000, 100_000)).unwrap();
        assert!(u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS);
    }

    #[test]
    fn gif_bmp_and_unrecognised_headers_are_handled() {
        let mut gif = Vec::from(*b"GIF89a");
        gif.extend_from_slice(&640u16.to_le_bytes());
        gif.extend_from_slice(&480u16.to_le_bytes());
        assert_eq!(image_dimensions(&gif), Some((640, 480)));

        let mut bmp = vec![0u8; 26];
        bmp[0] = b'B';
        bmp[1] = b'M';
        bmp[18..22].copy_from_slice(&320i32.to_le_bytes());
        bmp[22..26].copy_from_slice(&(-200i32).to_le_bytes());
        assert_eq!(image_dimensions(&bmp), Some((320, 200)));

        assert_eq!(image_dimensions(b"not an image"), None);
    }
}

#[cfg(test)]
mod release_trust_contract_tests {
    use super::AdmissionEvidence;
    use crate::agent::trust::LegacyPinRecord;

    #[test]
    fn admit_reply_serializes_exact_camel_case_keys() {
        let evidence = AdmissionEvidence {
            origin: "https://core.example".to_string(),
            sequence: "41".to_string(),
            release_id: "core-2026-12-a".to_string(),
            key_id: "core-example-2026-01-a".to_string(),
            root_id: "release-root-2026-01".to_string(),
            policy_sha256: "a".repeat(64),
            policy_bytes: "eyJ2ZXJzaW9uIjoyfQ".to_string(),
        };
        let value = serde_json::to_value(&evidence).unwrap();
        let object = value.as_object().unwrap();
        let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "keyId",
                "origin",
                "policyBytes",
                "policySha256",
                "releaseId",
                "rootId",
                "sequence",
            ]
        );
        assert!(object.get("policy_sha256").is_none());
        assert!(object.get("release_id").is_none());
        assert!(object.get("policy").is_none());
        assert_eq!(object["policyBytes"], "eyJ2ZXJzaW9uIjoyfQ");
        assert_eq!(object["sequence"], "41");
    }

    #[test]
    fn legacy_import_command_argument_shapes_match_the_contract() {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct ImportArgs {
            pins: Vec<LegacyPinRecord>,
            proxy_url: String,
        }
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct CompleteArgs {
            proxy_url: String,
        }
        let parsed: ImportArgs = serde_json::from_str(
            r#"{"pins":[{"host":"proxy.example","digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}],"proxyUrl":"https://proxy.example/"}"#,
        )
        .unwrap();
        assert_eq!(parsed.pins.len(), 1);
        assert_eq!(parsed.pins[0].host, "proxy.example");
        assert_eq!(parsed.proxy_url, "https://proxy.example/");
        let parsed: CompleteArgs =
            serde_json::from_str(r#"{"proxyUrl":"https://proxy.example/"}"#).unwrap();
        assert_eq!(parsed.proxy_url, "https://proxy.example/");
        assert!(
            serde_json::from_str::<CompleteArgs>(r#"{"proxy_url":"https://proxy.example/"}"#)
                .is_err()
        );
    }
}
