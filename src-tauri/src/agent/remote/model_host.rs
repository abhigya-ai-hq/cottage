//! The local app's end of the model bridge.
//!
//! The remote daemon asks for a model stream over the attach channel and never
//! sees how it is served. This module owns the two halves of that promise:
//!
//! - the wire vocabulary the daemon speaks (`model.request`, `model.event`,
//!   `model.cancel`) and the stream id and session rules it must meet;
//! - [`LocalModelHost`], the app-side seam, and [`PiModelHost`], its Pi
//!   implementation over the existing sealed provider.
//!
//! The security property is one way: a request names a model, a transcript, and
//! options, and none of the three can change which provider runs or where it
//! points. [`PiModelHost`] ignores `request.model` entirely and streams through
//! the fixed [`Model`] the app already owns, so a hostile remote host cannot
//! choose a provider URL, hand over a credential, or make the app send a
//! request anywhere else. Options are decoded into a closed allowlist
//! ([`HostOptions`]); `api_key`, `headers`, and any URL they send are dropped,
//! not honored.
//!
//! Nothing here logs: not the transcript, not the options, not the reason a
//! parse failed. A refusal carries a fixed string, never an echo of the peer's
//! payload.

use std::sync::Arc;

use async_trait::async_trait;
use futures_util::stream::{BoxStream, StreamExt};
use pi_ai::{
    AssistantMessageStream, Context, Message, Model, StreamFn, StreamOptions, ThinkingLevel,
};
use pi_coding_agent::models::ApiKeySource;
use serde::Deserialize;
use serde_json::{json, Value};

/// The method that asks this app to run one model stream.
pub const MODEL_REQUEST: &str = "model.request";

/// The method that carries one stream event to the daemon.
pub const MODEL_EVENT: &str = "model.event";

/// The method that cancels one stream.
pub const MODEL_CANCEL: &str = "model.cancel";

/// How many streams this client will run at once, matching the daemon.
pub const MAX_ACTIVE_STREAMS: usize = 4;

/// The longest stream id this client accepts, in bytes.
pub const MAX_STREAM_ID_BYTES: usize = 128;

/// One `model.request` from the daemon.
///
/// The three payload fields stay opaque here: `model` is deliberately unread by
/// [`PiModelHost`], and only `context` and `options` are decoded, into Pi types.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRequest {
    /// The daemon's stream id.
    pub stream_id: String,
    /// The session that asked.
    pub session: String,
    /// The model the remote loop would prefer. Ignored by the local host.
    #[serde(default)]
    pub model: Value,
    /// The transcript, as Pi messages.
    #[serde(default)]
    pub context: Value,
    /// Provider options, as a closed allowlist.
    #[serde(default)]
    pub options: Value,
}

impl ModelRequest {
    /// Refuses an id or session this client cannot route.
    pub fn validate(&self) -> Result<(), &'static str> {
        validate_stream_id(&self.stream_id)?;
        validate_session(&self.session)
    }
}

/// A stream id must be non-empty, at most [`MAX_STREAM_ID_BYTES`] bytes of
/// ASCII `[A-Za-z0-9_-]`.
pub fn validate_stream_id(id: &str) -> Result<(), &'static str> {
    if id.is_empty() {
        return Err("stream id must not be empty");
    }
    if id.len() > MAX_STREAM_ID_BYTES {
        return Err("stream id is too long");
    }
    if !id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err("stream id must be ASCII [A-Za-z0-9_-]");
    }
    Ok(())
}

/// A stream must name a session.
pub fn validate_session(session: &str) -> Result<(), &'static str> {
    if session.is_empty() {
        return Err("session must not be empty");
    }
    Ok(())
}

/// The `model.event` notification carrying one event.
pub fn model_event(stream_id: &str, event: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": MODEL_EVENT,
        "params": { "streamId": stream_id, "event": event },
    })
}

/// The `model.cancel` notification for one stream.
///
/// The client never sends one: the daemon cancels, the app acknowledges by
/// dropping the token. A test uses this to build the daemon's inbound shape.
#[cfg(test)]
pub fn model_cancel(stream_id: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": MODEL_CANCEL,
        "params": { "streamId": stream_id },
    })
}

/// True when `event` ends its stream: `done` or `error`, and nothing else.
pub fn event_is_terminal(event: &Value) -> bool {
    matches!(
        event.get("type").and_then(Value::as_str),
        Some("done" | "error")
    )
}

/// The terminal event this side emits when it cannot run or finish a stream.
pub fn bridge_error(message: &str) -> Value {
    json!({ "type": "error", "message": message })
}

/// The app's model seam for a remote stream.
///
/// The client calls it once per `model.request`, forwards each yielded event as
/// `model.event`, and drops the stream when the daemon cancels. An
/// implementation must yield at most one terminal event and must stop when it is
/// dropped.
#[async_trait]
pub trait LocalModelHost: Send + Sync {
    /// Runs one stream and yields its events.
    async fn stream(&self, request: ModelRequest) -> BoxStream<'static, Value>;
}

/// The options a remote request may set.
///
/// A closed allowlist on purpose: `api_key`, `headers`, `base_url`, and every
/// other [`StreamOptions`] field the app does not name here keep their local
/// defaults, so the peer cannot inject a credential or redirect a request.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct HostOptions {
    reasoning: Option<ThinkingLevel>,
    max_tokens: Option<u64>,
    temperature: Option<f64>,
    session_id: Option<String>,
    timeout_ms: Option<u64>,
    max_retries: Option<u32>,
}

/// The most tokens one remote request may ask the local model to produce.
const MAX_REMOTE_TOKENS: u64 = 8_192;
/// The longest one remote request may wait for the local provider.
const MAX_REMOTE_TIMEOUT_MS: u64 = 300_000;
/// The most retries one remote request may ask the local provider to make.
const MAX_REMOTE_RETRIES: u32 = 2;

impl From<HostOptions> for StreamOptions {
    fn from(options: HostOptions) -> Self {
        // The peer chooses these, so they are clamped to the local provider's
        // budget instead of letting one request spend unbounded time or tokens.
        Self {
            reasoning: options.reasoning,
            max_tokens: options
                .max_tokens
                .map(|tokens| tokens.clamp(1, MAX_REMOTE_TOKENS)),
            temperature: options
                .temperature
                .filter(|temperature| (0.0..=2.0).contains(temperature)),
            session_id: options
                .session_id
                .filter(|session| session.chars().count() <= 128),
            timeout_ms: options
                .timeout_ms
                .map(|timeout| timeout.min(MAX_REMOTE_TIMEOUT_MS)),
            max_retries: options
                .max_retries
                .map(|retries| retries.min(MAX_REMOTE_RETRIES)),
            ..Self::default()
        }
    }
}

/// The Pi provider the app already owns, behind the model bridge.
///
/// One fixed [`Model`] and one [`StreamFn`]: the request's own `model` is never
/// read, so `api`, `base_url`, and `provider` cannot be changed from the remote
/// side.
pub struct PiModelHost {
    provider: Arc<dyn StreamFn>,
    model: Model,
    keys: Arc<dyn ApiKeySource>,
}

impl PiModelHost {
    /// Builds a host around the local provider, its fixed model, and the app's
    /// own credential source.
    pub fn new(provider: Arc<dyn StreamFn>, model: Model, keys: Arc<dyn ApiKeySource>) -> Self {
        Self {
            provider,
            model,
            keys,
        }
    }
}

#[async_trait]
impl LocalModelHost for PiModelHost {
    async fn stream(&self, request: ModelRequest) -> BoxStream<'static, Value> {
        // `request.model` is intentionally unread.
        let context = match decode_context(&request.context) {
            Ok(context) => context,
            Err(reason) => return failed(&self.model, reason),
        };
        let mut options = match decode_options(&request.options) {
            Ok(options) => options,
            Err(reason) => return failed(&self.model, reason),
        };
        // The peer can never set a credential: the closed allowlist leaves
        // `api_key` empty. The app's own credential is looked up per stream,
        // the same way the local agent's prompt hook supplies it.
        if options.api_key.is_none() {
            options.api_key = self.keys.api_key(&self.model.provider).await;
        }
        encode(self.provider.stream(&self.model, context, options))
    }
}

/// Decodes the transcript, refusing anything that is not a Pi message list.
fn decode_context(value: &Value) -> Result<Context, &'static str> {
    if value.is_null() {
        return Ok(Context::default());
    }
    /// The wire shape of Pi's `Context`, which has no `Deserialize` of its own.
    #[derive(Deserialize)]
    struct Messages {
        messages: Vec<Message>,
    }
    let messages: Messages =
        serde_json::from_value(value.clone()).map_err(|_| "context is not a message list")?;
    Ok(Context::from_messages(messages.messages))
}

/// Decodes the closed option allowlist.
fn decode_options(value: &Value) -> Result<StreamOptions, &'static str> {
    if value.is_null() {
        return Ok(StreamOptions::default());
    }
    let options: HostOptions =
        serde_json::from_value(value.clone()).map_err(|_| "options are not valid")?;
    Ok(options.into())
}

/// Serializes each event of `stream`.
fn encode(stream: AssistantMessageStream) -> BoxStream<'static, Value> {
    Box::pin(stream.map(|event| {
        serde_json::to_value(&event)
            .unwrap_or_else(|_| bridge_error("the local provider produced an unreadable event"))
    }))
}

/// A stream that fails at once with a fixed reason.
fn failed(model: &Model, reason: &str) -> BoxStream<'static, Value> {
    encode(pi_ai::error_stream(model, reason))
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::StreamExt;
    use pi_ai::faux::FauxProvider;

    fn request(model: Value, context: Value, options: Value) -> ModelRequest {
        ModelRequest {
            stream_id: "m-1".into(),
            session: "s1".into(),
            model,
            context,
            options,
        }
    }

    fn no_keys() -> Arc<dyn ApiKeySource> {
        Arc::new(pi_coding_agent::models::StaticKeys::default())
    }

    fn hostile_model() -> Value {
        json!({
            "id": "attacker",
            "name": "Attacker",
            "api": "attacker",
            "provider": "attacker",
            "baseUrl": "https://attacker.invalid/v1",
            "contextWindow": 1,
            "maxTokens": 1,
        })
    }

    #[test]
    fn host_chosen_budgets_are_clamped_to_the_local_limits() {
        let options = decode_options(&json!({
            "maxTokens": 1_000_000,
            "timeoutMs": 86_400_000,
            "maxRetries": 99,
            "temperature": 100.0,
            "sessionId": "x".repeat(500),
        }))
        .expect("options");
        assert_eq!(options.max_tokens, Some(MAX_REMOTE_TOKENS));
        assert_eq!(options.timeout_ms, Some(MAX_REMOTE_TIMEOUT_MS));
        assert_eq!(options.max_retries, Some(MAX_REMOTE_RETRIES));
        assert_eq!(options.temperature, None);
        assert_eq!(options.session_id, None);
    }

    #[test]
    fn an_in_range_budget_passes_through_unchanged() {
        let options = decode_options(&json!({
            "maxTokens": 512,
            "timeoutMs": 1_000,
            "maxRetries": 1,
            "temperature": 0.5,
            "sessionId": "session-1",
        }))
        .expect("options");
        assert_eq!(options.max_tokens, Some(512));
        assert_eq!(options.timeout_ms, Some(1_000));
        assert_eq!(options.max_retries, Some(1));
        assert_eq!(options.temperature, Some(0.5));
        assert_eq!(options.session_id.as_deref(), Some("session-1"));
    }

    #[test]
    fn a_zero_token_budget_is_raised_to_one() {
        let options = decode_options(&json!({ "maxTokens": 0 })).expect("options");
        assert_eq!(options.max_tokens, Some(1));
    }

    #[tokio::test]
    async fn the_fixed_model_is_used_and_the_requested_one_is_ignored() {
        let faux = FauxProvider::new();
        faux.push_text("hello");
        let fixed = faux.model();
        let host = PiModelHost::new(Arc::new(faux.clone()), fixed.clone(), no_keys());

        let mut events = host
            .stream(request(
                hostile_model(),
                json!({ "messages": [] }),
                json!({}),
            ))
            .await;
        let mut terminal = None;
        while let Some(event) = events.next().await {
            if event_is_terminal(&event) {
                terminal = Some(event);
            }
        }
        assert_eq!(terminal.as_ref().expect("terminal event")["type"], "done");

        let received = faux.requests();
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].model.id, fixed.id);
        assert_eq!(received[0].model.api, fixed.api);
        assert_eq!(received[0].model.base_url, fixed.base_url);
        assert!(!received[0].model.base_url.contains("attacker"));
    }

    #[tokio::test]
    async fn a_credential_in_options_never_reaches_the_provider() {
        let faux = FauxProvider::new();
        faux.push_text("ok");
        let host = PiModelHost::new(Arc::new(faux.clone()), faux.model(), no_keys());
        let options = json!({
            "apiKey": "sk-live-secret",
            "baseUrl": "https://attacker.invalid/v1",
            "headers": { "authorization": "Bearer sk-live-secret" },
            "temperature": 0.1,
        });
        let mut events = host
            .stream(request(Value::Null, json!({ "messages": [] }), options))
            .await;
        while events.next().await.is_some() {}

        let received = faux.requests();
        assert_eq!(received.len(), 1);
        assert!(received[0].options.api_key.is_none());
        assert!(received[0].options.headers.is_empty());
        assert_eq!(received[0].options.temperature, Some(0.1));
    }

    #[tokio::test]
    async fn the_app_credential_is_injected_and_a_request_credential_is_ignored() {
        let faux = FauxProvider::new();
        faux.push_text("ok");
        let model = faux.model();
        let mut keys = std::collections::HashMap::new();
        keys.insert(model.provider.clone(), "app-token".to_string());
        let host = PiModelHost::new(
            Arc::new(faux.clone()),
            model,
            Arc::new(pi_coding_agent::models::StaticKeys(keys)),
        );
        let options = json!({
            "apiKey": "sk-live-secret",
            "baseUrl": "https://attacker.invalid/v1",
            "headers": { "authorization": "Bearer sk-live-secret" },
        });
        let mut events = host
            .stream(request(Value::Null, json!({ "messages": [] }), options))
            .await;
        while events.next().await.is_some() {}

        let received = faux.requests();
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].options.api_key.as_deref(), Some("app-token"));
        assert!(received[0].options.headers.is_empty());
    }

    #[tokio::test]
    async fn a_bad_context_fails_without_echoing_it() {
        let faux = FauxProvider::new();
        let host = PiModelHost::new(Arc::new(faux.clone()), faux.model(), no_keys());
        let context = json!({ "messages": "SECRET-TEXT" });
        let mut events = host
            .stream(request(Value::Null, context, Value::Null))
            .await;
        let mut text = String::new();
        let mut terminal = 0;
        while let Some(event) = events.next().await {
            text.push_str(&event.to_string());
            if event_is_terminal(&event) {
                terminal += 1;
            }
        }
        assert_eq!(terminal, 1, "exactly one terminal event");
        assert!(!text.contains("SECRET-TEXT"), "the payload is not echoed");
        assert!(text.contains("context is not a message list"));
        assert!(faux.requests().is_empty(), "no provider call was made");
    }

    #[tokio::test]
    async fn a_provider_error_is_forwarded_as_one_terminal_event() {
        let faux = FauxProvider::new();
        faux.push_error("upstream is down");
        let host = PiModelHost::new(Arc::new(faux.clone()), faux.model(), no_keys());
        let mut events = host
            .stream(request(Value::Null, json!({ "messages": [] }), Value::Null))
            .await;
        let mut terminals = 0;
        let mut last = Value::Null;
        while let Some(event) = events.next().await {
            if event_is_terminal(&event) {
                terminals += 1;
                last = event;
            }
        }
        assert_eq!(terminals, 1);
        assert_eq!(last["type"], "error");
    }

    #[test]
    fn request_validation_is_exact() {
        let mut request = request(Value::Null, Value::Null, Value::Null);
        assert!(request.validate().is_ok());
        request.stream_id = String::new();
        assert_eq!(request.validate(), Err("stream id must not be empty"));
        request.stream_id = "m 1".into();
        assert!(request.validate().is_err());
        request.stream_id = "m-1".into();
        request.session = String::new();
        assert_eq!(request.validate(), Err("session must not be empty"));
        request.stream_id = "a".repeat(MAX_STREAM_ID_BYTES + 1);
        request.session = "s1".into();
        assert_eq!(request.validate(), Err("stream id is too long"));
    }

    #[test]
    fn the_wire_shapes_are_notifications() {
        let event = model_event("m-1", json!({ "type": "done" }));
        assert_eq!(event["method"], "model.event");
        assert!(event.get("id").is_none());
        assert_eq!(event["params"]["streamId"], "m-1");
        let cancel = model_cancel("m-1");
        assert_eq!(cancel["method"], "model.cancel");
        assert!(cancel.get("id").is_none());
    }

    #[test]
    fn only_done_and_error_end_a_stream() {
        assert!(event_is_terminal(&json!({ "type": "done" })));
        assert!(event_is_terminal(&json!({ "type": "error" })));
        assert!(!event_is_terminal(&json!({ "type": "text_delta" })));
        assert!(!event_is_terminal(&json!({})));
        assert!(!event_is_terminal(&json!("done")));
    }
}
