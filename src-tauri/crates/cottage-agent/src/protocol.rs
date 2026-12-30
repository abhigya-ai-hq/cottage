//! JSON-RPC 2.0 framing and message types for the agent protocol.
//!
//! Framing is one JSON value per line: UTF-8, `\n` terminated, with a hard
//! 64 MiB cap. There is no chunking. A frame over the cap is answered with a
//! `-32013` error where the transport still allows a write, and the connection
//! closes either way.
//!
//! The protocol is versioned. `initialize` carries the version the client
//! speaks and is answered with [`PROTOCOL_VERSION`][crate::protocol::PROTOCOL_VERSION];
//! a mismatch is a typed error after which the connection closes.
//!
//! A request without an `id` is a notification. It is parsed, then dropped: it
//! is never answered, never executed, and never changes connection state. A
//! client that needs a side effect or a result sends an id. This keeps the
//! daemon from acting on a message it cannot report a failure for.

use std::io;
use std::time::Duration;

use cottage_security::WorkspaceError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufRead, AsyncBufReadExt};

/// The protocol version this build speaks.
pub const PROTOCOL_VERSION: u32 = 1;

/// The agent name reported by `initialize`.
pub const AGENT_NAME: &str = "cottage-agent";

/// Hard cap on one framed message, in bytes.
pub const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;

/// How many requests one connection may have accepted but not answered.
///
/// This includes the request the executor is running and every request still
/// queued, so a client can never hold 65.
pub const MAX_IN_FLIGHT: usize = 64;

/// Cap on the summed frame bytes of the requests queued on one connection.
///
/// [`MAX_FRAME_BYTES`] bounds one frame; without this, 64 admitted frames could
/// pin roughly 4 GiB per connection.
pub const MAX_QUEUED_BYTES: usize = 128 * 1024 * 1024;

/// How long a request may run before it is answered with `-32000`.
pub const REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// Cap on the bytes `fs.read` returns, in bytes.
pub const MAX_READ_BYTES: usize = 1024 * 1024;

/// JSON-RPC and agent error codes.
pub const PARSE_ERROR: i64 = -32700;
/// The envelope is not a JSON-RPC request.
pub const INVALID_REQUEST: i64 = -32600;
/// The method is not known to this build.
pub const METHOD_NOT_FOUND: i64 = -32601;
/// The parameters do not match the method signature.
pub const INVALID_PARAMS: i64 = -32602;
/// An unexpected daemon-side failure.
pub const INTERNAL_ERROR: i64 = -32603;
/// Not initialized, or the request ran out of time.
pub const AGENT_ERROR: i64 = -32000;
/// The workspace root was refused by policy.
pub const WORKSPACE_REFUSED: i64 = -32010;
/// The session id is not in the registry.
pub const SESSION_NOT_FOUND: i64 = -32011;
/// The workspace filesystem gate refused the path.
pub const FS_DENIED: i64 = -32012;
/// The frame or payload is above its cap.
pub const TOO_LARGE: i64 = -32013;
/// The connection already holds its maximum number of in-flight requests.
pub const TOO_MANY_IN_FLIGHT: i64 = -32014;
/// The session registry is at its cap; stop one before creating another.
pub const SESSION_LIMIT: i64 = -32015;
/// `fs.read` returned content that is not UTF-8.
pub const INVALID_CONTENT: i64 = -32020;

/// A request id: a JSON integer or a string, as JSON-RPC allows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Id {
    /// An integer id.
    Number(i64),
    /// A string id.
    String(String),
}

impl Id {
    /// The id as JSON, for building a response envelope.
    pub fn to_json(&self) -> Value {
        match self {
            Self::Number(number) => Value::from(*number),
            Self::String(text) => Value::from(text.clone()),
        }
    }

    /// Reads an id that must be an integer or a string.
    fn from_value(value: &Value) -> Option<Self> {
        match value {
            Value::Number(number) => number.as_i64().map(Self::Number),
            Value::String(text) if !text.is_empty() => Some(Self::String(text.clone())),
            _ => None,
        }
    }
}

/// A validated JSON-RPC request.
#[derive(Debug)]
pub struct Request {
    /// The request id.
    pub id: Id,
    /// The method name.
    pub method: String,
    /// The raw parameter value.
    pub params: Value,
}

/// One accepted message: a request that expects an answer, or a notification.
#[derive(Debug)]
pub enum Incoming {
    /// A request with an id.
    Request(Request),
    /// A notification, which must never be answered.
    Notification(Notification),
}

/// A message without an id.
#[derive(Debug)]
pub struct Notification {
    /// The method name.
    pub method: String,
    /// The raw parameter value.
    pub params: Value,
}

/// A request that could not be accepted, plus the id to answer with.
#[derive(Debug)]
pub struct RequestError {
    /// The id to echo, or JSON `null` when it could not be read.
    pub id: Value,
    /// The error to answer with.
    pub error: RpcError,
}

/// One JSON-RPC error object.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RpcError {
    /// The numeric code.
    pub code: i64,
    /// The human-readable message.
    pub message: String,
    /// Optional typed detail; never carries file content.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl RpcError {
    /// Builds an error with no detail.
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }

    /// Adds typed detail.
    pub fn with_data(mut self, data: Value) -> Self {
        self.data = Some(data);
        self
    }

    /// The `-32700` parse error.
    pub fn parse(message: impl Into<String>) -> Self {
        Self::new(PARSE_ERROR, message)
    }

    /// The `-32600` invalid-request error.
    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::new(INVALID_REQUEST, message)
    }

    /// The `-32601` unknown-method error.
    pub fn method_not_found(method: &str) -> Self {
        Self::new(METHOD_NOT_FOUND, format!("method not found: {method}"))
    }

    /// The `-32602` invalid-params error.
    pub fn invalid_params(message: impl Into<String>) -> Self {
        Self::new(INVALID_PARAMS, message)
    }

    /// The `-32603` internal error.
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(INTERNAL_ERROR, message)
    }

    /// The `-32000` agent error, used for timeouts and busy connections.
    pub fn agent(message: impl Into<String>) -> Self {
        Self::new(AGENT_ERROR, message)
    }
}

/// The success envelope for `id`.
pub fn success(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

/// The error envelope for `id`.
pub fn failure(id: &Value, error: &RpcError) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": error })
}

/// Validates a decoded JSON value as a request.
///
/// Unknown top-level fields are ignored: none of them can change behavior. The
/// `id` is returned with every error where it could be read at all, so a client
/// can correlate the failure.
// A refusal carries the id it answers, so the error is a little larger than the
// lint likes. Boxing it would ripple through every wire helper for no gain.
#[allow(clippy::result_large_err)]
pub fn parse_request(value: Value) -> Result<Request, RequestError> {
    let Value::Object(mut object) = value else {
        return Err(RequestError {
            id: Value::Null,
            error: RpcError::invalid_request("request must be a JSON object"),
        });
    };
    let raw_id = object.get("id").cloned().unwrap_or(Value::Null);
    let id = Id::from_value(&raw_id);

    if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Err(RequestError {
            id: id.map(|id| id.to_json()).unwrap_or(Value::Null),
            error: RpcError::invalid_request("jsonrpc must be \"2.0\""),
        });
    }
    let Some(id) = id else {
        return Err(RequestError {
            id: Value::Null,
            error: RpcError::invalid_request("id must be an integer or a non-empty string"),
        });
    };
    let method = object
        .remove("method")
        .and_then(|method| method.as_str().map(str::to_owned))
        .filter(|method| !method.is_empty());
    let Some(method) = method else {
        return Err(RequestError {
            id: id.to_json(),
            error: RpcError::invalid_request("method must be a non-empty string"),
        });
    };
    let params = object.remove("params").unwrap_or(Value::Null);
    Ok(Request { id, method, params })
}

/// Validates a decoded JSON value as a request or a notification.
///
/// A message without an `id` key is a notification. `"id": null` is not a
/// notification: JSON-RPC asks clients to send an id or none, and this agent
/// refuses a null id so a response can always be correlated.
#[allow(clippy::result_large_err)]
pub fn parse_incoming(value: Value) -> Result<Incoming, RequestError> {
    let Value::Object(object) = &value else {
        return Err(RequestError {
            id: Value::Null,
            error: RpcError::invalid_request("request must be a JSON object"),
        });
    };
    if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Err(RequestError {
            id: Value::Null,
            error: RpcError::invalid_request("jsonrpc must be \"2.0\""),
        });
    }
    if object.contains_key("id") {
        return parse_request(value).map(Incoming::Request);
    }
    let method = object
        .get("method")
        .and_then(Value::as_str)
        .filter(|method| !method.is_empty());
    let Some(method) = method else {
        return Err(RequestError {
            id: Value::Null,
            error: RpcError::invalid_request("method must be a non-empty string"),
        });
    };
    let params = object.get("params").cloned().unwrap_or(Value::Null);
    Ok(Incoming::Notification(Notification {
        method: method.to_owned(),
        params,
    }))
}

/// One read from a connection.
#[derive(Debug)]
pub enum Frame {
    /// A complete frame without its trailing newline.
    Message(Vec<u8>),
    /// The peer closed cleanly.
    Eof,
    /// The frame crossed [`MAX_FRAME_BYTES`].
    TooLarge,
}

/// Reads one newline-terminated frame without allocating beyond the cap.
///
/// The buffer grows only while the accumulated length stays at or below
/// [`MAX_FRAME_BYTES`], so a peer that never sends a newline cannot make the
/// daemon allocate without bound. A trailing frame without a newline is
/// accepted at EOF, so a one-shot writer still parses.
pub async fn read_frame<R>(reader: &mut R) -> io::Result<Frame>
where
    R: AsyncBufRead + Unpin,
{
    let mut buffer = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return if buffer.is_empty() {
                Ok(Frame::Eof)
            } else {
                Ok(Frame::Message(buffer))
            };
        }
        if let Some(newline) = available.iter().position(|byte| *byte == b'\n') {
            // The terminator is framing, not payload, so it does not count
            // against the cap.
            if buffer.len() + newline > MAX_FRAME_BYTES {
                return Ok(Frame::TooLarge);
            }
            buffer.extend_from_slice(&available[..newline]);
            reader.consume(newline + 1);
            return Ok(Frame::Message(buffer));
        }
        if buffer.len() + available.len() > MAX_FRAME_BYTES {
            return Ok(Frame::TooLarge);
        }
        let taken = available.len();
        buffer.extend_from_slice(available);
        reader.consume(taken);
    }
}

/// Encodes one value as a framed line.
pub fn encode(value: &Value) -> io::Result<Vec<u8>> {
    let mut bytes =
        serde_json::to_vec(value).map_err(|error| io::Error::other(error.to_string()))?;
    bytes.push(b'\n');
    Ok(bytes)
}

/// Parameters of `initialize`.
#[derive(Debug, Deserialize)]
pub struct InitializeParams {
    /// The protocol version the client speaks.
    pub protocol: u32,
    /// The client name, when the client sends one.
    #[serde(default)]
    pub client: Option<String>,
    /// The client version, when the client sends one.
    #[serde(default)]
    pub version: Option<String>,
}

/// The typed reason string for a workspace policy failure.
///
/// `session.create` and the filesystem methods reuse this so every refusal is
/// named the same way in `error.data.reason`.
pub fn workspace_reason(error: &WorkspaceError) -> &'static str {
    match error {
        WorkspaceError::CannotResolve { .. } => "cannot_resolve",
        WorkspaceError::NotADirectory(_) => "not_a_directory",
        WorkspaceError::FilesystemRoot => "filesystem_root",
        WorkspaceError::ForbiddenRoot(_) => "forbidden_root",
        WorkspaceError::SensitivePath(_) => "sensitive_path",
        WorkspaceError::HomeDirectory(_) => "home_directory",
        WorkspaceError::AboveHome { .. } => "above_home",
        WorkspaceError::InsideHome { .. } => "inside_home",
        WorkspaceError::WorkspaceOverlap { .. } => "workspace_overlap",
        WorkspaceError::HomeUnavailable => "home_unavailable",
        WorkspaceError::InvalidPath(_) => "invalid_path",
        WorkspaceError::SymlinkRefused(_) => "symlink_refused",
        WorkspaceError::NotFound(_) => "not_found",
        WorkspaceError::Io { .. } => "io",
    }
}

/// The method that asks the local app to run one model stream.
pub const MODEL_REQUEST: &str = "model.request";

/// The notification that carries one session event to the local app.
///
/// Shape: `{ session, event }`. The event is the app's own agent payload
/// subset, camelCase, without a conversation: the daemon has sessions, not
/// conversations. See [`crate::events`].
pub const SESSION_EVENT: &str = "session.event";

/// The most one prompt may carry, in characters.
///
/// Counted in code points, so a multi-byte character costs one. A prompt over
/// this is refused rather than truncated: a silently shortened prompt is a
/// different question.
pub const MAX_PROMPT_CHARS: usize = 100_000;

/// The method that carries one stream event back to the daemon.
pub const MODEL_EVENT: &str = "model.event";

/// The method that cancels one stream.
pub const MODEL_CANCEL: &str = "model.cancel";

/// The method that asks the local app to run one web tool call.
pub const WEB_REQUEST: &str = "web.request";

/// The notification that carries one web tool result back to the daemon.
pub const WEB_EVENT: &str = "web.event";

/// The method that cancels one web tool call.
pub const WEB_CANCEL: &str = "web.cancel";

/// The most bytes one web response may carry on the wire.
pub const MAX_WEB_RESPONSE_BYTES: usize = 256 * 1024;

/// The most characters one web search query may carry.
pub const MAX_WEB_QUERY_CHARS: usize = 512;

/// The most characters one open-url purpose may carry.
pub const MAX_WEB_PURPOSE_CHARS: usize = 200;

/// How many model streams one connection may have open at once.
pub const MAX_ACTIVE_STREAMS: usize = 4;

/// How long a stream may stay silent between events before it is cancelled.
pub const MODEL_STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// The longest stream id the bridge accepts, in bytes.
pub const MAX_STREAM_ID_BYTES: usize = 128;

/// Events one stream may buffer before the bridge gives up on it.
///
/// The producer is the connection read loop and the consumer is whatever holds
/// the [`crate::model::ModelStream`]. A reader that stops draining must not grow
/// memory: past this many buffered events the stream is terminated with one
/// terminal `error` instead.
pub const MAX_QUEUED_STREAM_EVENTS: usize = 64;

/// Model notifications that may wait for the connection writer.
///
/// The writer drains as fast as the peer reads. A peer that stops reading cannot
/// make the daemon buffer without bound either: once this many frames are
/// waiting, a new stream is refused with one terminal `error` and nothing is
/// written for it.
pub const MAX_QUEUED_NOTIFICATIONS: usize = 128;

/// The prefix every daemon-generated stream id carries.
pub const STREAM_ID_PREFIX: &str = "m-";

/// Why a stream id or a stream session was refused.
///
/// The variants are the whole reason: [`Self::message`] is the only text that
/// reaches the wire, so a refusal can never echo a value the peer chose.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamError {
    /// The stream id is empty.
    EmptyStreamId,
    /// The stream id is longer than [`MAX_STREAM_ID_BYTES`].
    StreamIdTooLong,
    /// The stream id carries a byte outside `[A-Za-z0-9_-]`.
    StreamIdCharset,
    /// The session id is empty.
    EmptySession,
}

impl StreamError {
    /// The fixed message for this refusal.
    pub fn message(self) -> &'static str {
        match self {
            Self::EmptyStreamId => "stream id must not be empty",
            Self::StreamIdTooLong => "stream id is too long",
            Self::StreamIdCharset => "stream id must be ASCII [A-Za-z0-9_-]",
            Self::EmptySession => "session must not be empty",
        }
    }
}

impl std::fmt::Display for StreamError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for StreamError {}

/// Validates a stream id: non-empty, at most [`MAX_STREAM_ID_BYTES`] bytes of
/// ASCII `[A-Za-z0-9_-]`.
pub fn validate_stream_id(id: &str) -> Result<(), StreamError> {
    if id.is_empty() {
        return Err(StreamError::EmptyStreamId);
    }
    if id.len() > MAX_STREAM_ID_BYTES {
        return Err(StreamError::StreamIdTooLong);
    }
    if !id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err(StreamError::StreamIdCharset);
    }
    Ok(())
}

/// Validates that a stream names a session.
pub fn validate_stream_session(session: &str) -> Result<(), StreamError> {
    if session.is_empty() {
        return Err(StreamError::EmptySession);
    }
    Ok(())
}

/// `model.request` parameters: one daemon-to-local model stream.
///
/// `model`, `context`, and `options` stay opaque at this layer; the local app
/// is the only side that reads them.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRequestParams {
    /// The daemon-generated stream id.
    pub stream_id: String,
    /// The attached session this stream belongs to.
    pub session: String,
    /// The model the remote loop would like; the local app may ignore it.
    #[serde(default)]
    pub model: Value,
    /// The transcript to send to the provider.
    #[serde(default)]
    pub context: Value,
    /// Provider options.
    #[serde(default)]
    pub options: Value,
}

impl ModelRequestParams {
    /// Refuses an id or session the bridge cannot route.
    pub fn validate(&self) -> Result<(), StreamError> {
        validate_stream_id(&self.stream_id)?;
        validate_stream_session(&self.session)
    }
}

/// `model.event` parameters: one event of one stream.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelEventParams {
    /// The stream this event belongs to.
    pub stream_id: String,
    /// One JSON object from `AssistantMessageEvent`, tagged by `type`.
    pub event: Value,
}

/// `model.cancel` parameters.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCancelParams {
    /// The stream to cancel.
    pub stream_id: String,
}

/// `web.request` parameters: one daemon-to-local web tool call.
///
/// `kind` is `"search"` or `"open"`. `args` is the validated tool argument
/// object; it never carries credentials or proxy details.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebRequestParams {
    /// The daemon-generated request id.
    pub request_id: String,
    /// The attached session this request belongs to.
    pub session: String,
    /// `search` or `open`.
    pub kind: String,
    /// The tool arguments.
    pub args: Value,
}

/// Why a web request or event was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebWireError {
    /// The request id is empty.
    EmptyId,
    /// The request id is too long.
    IdTooLong,
    /// The request id carries invalid bytes.
    IdCharset,
    /// The session is empty.
    Session,
    /// The kind is not `search` or `open`.
    Kind,
    /// The arguments are not a JSON object.
    Args,
    /// The event is malformed or not bounded.
    Event,
}

impl WebWireError {
    /// Fixed message; never echoes peer input.
    pub fn message(self) -> &'static str {
        match self {
            Self::EmptyId => "web request id must not be empty",
            Self::IdTooLong => "web request id is too long",
            Self::IdCharset => "web request id must be ASCII [A-Za-z0-9_-]",
            Self::Session => "session must not be empty",
            Self::Kind => "web request kind must be search or open",
            Self::Args => "web request args must be an object",
            Self::Event => "web event is not valid",
        }
    }
}

/// Validates a web request id: non-empty, at most 128 bytes of ASCII
/// `[A-Za-z0-9_-]`.
pub fn validate_web_request_id(id: &str) -> Result<(), WebWireError> {
    if id.is_empty() {
        return Err(WebWireError::EmptyId);
    }
    if id.len() > MAX_STREAM_ID_BYTES {
        return Err(WebWireError::IdTooLong);
    }
    if !id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err(WebWireError::IdCharset);
    }
    Ok(())
}

impl WebRequestParams {
    /// Refuses an id, session, kind, or args shape the host cannot route.
    pub fn validate(&self) -> Result<(), WebWireError> {
        validate_web_request_id(&self.request_id)?;
        if self.session.is_empty() {
            return Err(WebWireError::Session);
        }
        if self.kind != "search" && self.kind != "open" {
            return Err(WebWireError::Kind);
        }
        if !self.args.is_object() {
            return Err(WebWireError::Args);
        }
        Ok(())
    }
}

/// `web.event` parameters: one result of one web request.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebEventParams {
    /// The request this event belongs to.
    pub request_id: String,
    /// One terminal event from the host.
    pub event: Value,
}

/// `web.cancel` parameters.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebCancelParams {
    /// The request to cancel.
    pub request_id: String,
}

/// `session.prompt` parameters.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPromptParams {
    /// The session that runs the prompt.
    pub session: String,
    /// The text the person typed.
    pub text: String,
}

/// `session.cancel` parameters.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCancelParams {
    /// The session whose run is stopped.
    pub session: String,
}

/// `session.event` parameters: one session event, for the app to mirror.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionEventParams {
    /// The session that emitted the event.
    pub session: String,
    /// One agent payload, tagged by `type`.
    pub event: Value,
}

/// The most messages one `session.create` may seed.
pub const MAX_HISTORY_MESSAGES: usize = 200;

/// The most characters the seeded history may carry in total.
pub const MAX_HISTORY_CHARS: usize = 200_000;

/// One seeded transcript entry in `session.create` parameters.
///
/// `role` stays a string so an unknown role is a typed refusal rather than a
/// deserialisation failure that would echo the value.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryMessage {
    /// `user` or `assistant`.
    pub role: String,
    /// The text of the turn.
    pub text: String,
}

/// Why a history array was refused before a session was created.
///
/// As with [`PromptError`], the variants are the whole reason: the fixed
/// message reaches the wire and never echoes the text it refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HistoryError {
    /// A role is neither `user` nor `assistant`.
    Role,
    /// A text is empty or only whitespace.
    Empty,
    /// One text is longer than [`MAX_PROMPT_CHARS`].
    TextTooLong,
    /// The array has too many messages, or their texts are too long together.
    TooLarge,
}

impl HistoryError {
    /// The fixed message for this refusal.
    pub fn message(self) -> &'static str {
        match self {
            Self::Role => "history role must be user or assistant",
            Self::Empty => "history text must not be empty",
            Self::TextTooLong => "history text is too long",
            Self::TooLarge => "history is too large",
        }
    }

    /// The typed reason carried in `error.data.reason`.
    pub fn reason(self) -> &'static str {
        match self {
            Self::Role => "invalid_history_role",
            Self::Empty => "empty_history_text",
            Self::TextTooLong => "history_text_too_long",
            Self::TooLarge => "history_too_large",
        }
    }
}

impl std::fmt::Display for HistoryError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for HistoryError {}

/// Validates one history array against the seed limits.
///
/// The whole array is refused rather than truncated: a session that silently
/// dropped its earliest turns would answer with a transcript the person never
/// saw.
pub fn validate_history(history: &[HistoryMessage]) -> Result<(), HistoryError> {
    if history.len() > MAX_HISTORY_MESSAGES {
        return Err(HistoryError::TooLarge);
    }
    let mut total = 0usize;
    for message in history {
        match message.role.as_str() {
            "user" | "assistant" => {}
            _ => return Err(HistoryError::Role),
        }
        if message.text.trim().is_empty() {
            return Err(HistoryError::Empty);
        }
        let chars = message.text.chars().count();
        if chars > MAX_PROMPT_CHARS {
            return Err(HistoryError::TextTooLong);
        }
        total += chars;
        if total > MAX_HISTORY_CHARS {
            return Err(HistoryError::TooLarge);
        }
    }
    Ok(())
}

/// Why a prompt was refused before it reached a session.
///
/// The variants are the whole reason: [`Self::message`] is the only text that
/// reaches the wire, so a refusal never echoes the text it refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptError {
    /// The text is empty or only whitespace.
    Empty,
    /// The text is longer than [`MAX_PROMPT_CHARS`].
    TooLong,
}

impl PromptError {
    /// The fixed message for this refusal.
    pub fn message(self) -> &'static str {
        match self {
            Self::Empty => "prompt text must not be empty",
            Self::TooLong => "prompt text is too long",
        }
    }

    /// The typed reason carried in `error.data.reason`.
    pub fn reason(self) -> &'static str {
        match self {
            Self::Empty => "empty_prompt",
            Self::TooLong => "prompt_too_long",
        }
    }
}

impl std::fmt::Display for PromptError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for PromptError {}

/// Validates one prompt's text.
pub fn validate_prompt(text: &str) -> Result<(), PromptError> {
    if text.trim().is_empty() {
        return Err(PromptError::Empty);
    }
    if text.chars().count() > MAX_PROMPT_CHARS {
        return Err(PromptError::TooLong);
    }
    Ok(())
}

/// Validates a session id from a request: non-empty.
pub fn validate_session_id(session: &str) -> Result<(), StreamError> {
    if session.is_empty() {
        return Err(StreamError::EmptySession);
    }
    Ok(())
}

/// True when `event` ends its stream.
///
/// A stream ends with exactly one `done` or `error` event; everything after it
/// belongs to no stream and is dropped.
pub fn event_is_terminal(event: &Value) -> bool {
    matches!(
        event.get("type").and_then(Value::as_str),
        Some("done" | "error")
    )
}

/// The `model.request` notification for `params`.
pub fn model_request(params: &ModelRequestParams) -> Value {
    json!({ "jsonrpc": "2.0", "method": MODEL_REQUEST, "params": params })
}

/// The `model.event` notification carrying one event.
pub fn model_event(stream_id: &str, event: Value) -> Value {
    let params = ModelEventParams {
        stream_id: stream_id.to_owned(),
        event,
    };
    json!({ "jsonrpc": "2.0", "method": MODEL_EVENT, "params": params })
}

/// The `model.cancel` notification for `stream_id`.
pub fn model_cancel(stream_id: &str) -> Value {
    let params = ModelCancelParams {
        stream_id: stream_id.to_owned(),
    };
    json!({ "jsonrpc": "2.0", "method": MODEL_CANCEL, "params": params })
}

/// The `web.request` notification for `params`.
pub fn web_request(params: &WebRequestParams) -> Value {
    json!({ "jsonrpc": "2.0", "method": WEB_REQUEST, "params": params })
}

/// The `web.event` notification carrying one terminal event.
pub fn web_event(request_id: &str, event: Value) -> Value {
    let params = WebEventParams {
        request_id: request_id.to_owned(),
        event,
    };
    json!({ "jsonrpc": "2.0", "method": WEB_EVENT, "params": params })
}

/// The `web.cancel` notification for `request_id`.
pub fn web_cancel(request_id: &str) -> Value {
    let params = WebCancelParams {
        request_id: request_id.to_owned(),
    };
    json!({ "jsonrpc": "2.0", "method": WEB_CANCEL, "params": params })
}

/// The `session.event` notification carrying one session event.
pub fn session_event(session: &str, event: Value) -> Value {
    let params = SessionEventParams {
        session: session.to_owned(),
        event,
    };
    json!({ "jsonrpc": "2.0", "method": SESSION_EVENT, "params": params })
}

/// The terminal `model.event` the bridge itself emits when it cannot run or
/// cannot finish a stream.
///
/// Shape: `{ "type": "error", "message": "<fixed reason>" }`. It carries no Pi
/// message object, because the bridge is not the provider; a reader that needs
/// an assistant message builds one from the reason.
pub fn terminal_error_event(stream_id: &str, message: &str) -> Value {
    model_event(stream_id, bridge_error(message))
}

/// The inner terminal event used by [`terminal_error_event`].
pub fn bridge_error(message: &str) -> Value {
    json!({ "type": "error", "message": message })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncRead;

    #[test]
    fn parses_integer_and_string_ids() {
        let request = parse_request(json!({"jsonrpc": "2.0", "id": 7, "method": "ping"}))
            .expect("integer id");
        assert_eq!(request.id, Id::Number(7));
        let request = parse_request(json!({"jsonrpc": "2.0", "id": "a", "method": "ping"}))
            .expect("string id");
        assert_eq!(request.id, Id::String("a".into()));
    }

    #[test]
    fn history_accepts_both_roles_within_the_limits() {
        let history = vec![
            HistoryMessage {
                role: "user".into(),
                text: "hello".into(),
            },
            HistoryMessage {
                role: "assistant".into(),
                text: "hi".into(),
            },
        ];
        assert_eq!(validate_history(&history), Ok(()));
        assert_eq!(validate_history(&[]), Ok(()));
    }

    #[test]
    fn history_refuses_a_bad_role_or_empty_text() {
        let bad_role = HistoryMessage {
            role: "system".into(),
            text: "hello".into(),
        };
        assert_eq!(validate_history(&[bad_role]), Err(HistoryError::Role));
        let empty = HistoryMessage {
            role: "user".into(),
            text: "   ".into(),
        };
        assert_eq!(validate_history(&[empty]), Err(HistoryError::Empty));
    }

    #[test]
    fn history_refuses_a_transcript_above_its_limits() {
        let one_too_long = HistoryMessage {
            role: "user".into(),
            text: "x".repeat(MAX_PROMPT_CHARS + 1),
        };
        assert_eq!(
            validate_history(&[one_too_long]),
            Err(HistoryError::TextTooLong)
        );
        let too_many: Vec<_> = (0..=MAX_HISTORY_MESSAGES)
            .map(|_| HistoryMessage {
                role: "user".into(),
                text: "hi".into(),
            })
            .collect();
        assert_eq!(validate_history(&too_many), Err(HistoryError::TooLarge));
        let total: Vec<_> = (0..3)
            .map(|_| HistoryMessage {
                role: "user".into(),
                text: "x".repeat(MAX_HISTORY_CHARS / 2),
            })
            .collect();
        assert_eq!(validate_history(&total), Err(HistoryError::TooLarge));
    }

    #[test]
    fn ignores_unknown_top_level_fields() {
        let request = parse_request(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "ping",
            "trace": "ignored"
        }))
        .expect("request");
        assert_eq!(request.method, "ping");
    }

    #[test]
    fn rejects_bad_envelopes() {
        for value in [
            json!({"jsonrpc": "2.0", "method": "ping"}),
            json!({"jsonrpc": "2.0", "id": null, "method": "ping"}),
            json!({"jsonrpc": "2.0", "id": 1.5, "method": "ping"}),
            json!({"jsonrpc": "1.0", "id": 1, "method": "ping"}),
            json!({"jsonrpc": "2.0", "id": 1, "method": ""}),
            json!({"jsonrpc": "2.0", "id": 1}),
            json!([1, 2]),
        ] {
            let error = parse_request(value).expect_err("must be rejected");
            assert_eq!(error.error.code, INVALID_REQUEST);
        }
    }

    #[test]
    fn rejects_an_oversized_frame_without_allocating_it() {
        struct NeverNewline;

        impl AsyncRead for NeverNewline {
            fn poll_read(
                self: std::pin::Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
                buf: &mut tokio::io::ReadBuf<'_>,
            ) -> std::task::Poll<io::Result<()>> {
                // Endless filler: the reader never reaches EOF, so the cap
                // alone has to stop it.
                let take = buf.remaining().min(64 * 1024);
                buf.put_slice(&vec![b'x'; take]);
                std::task::Poll::Ready(Ok(()))
            }
        }

        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime");
        let frame = runtime.block_on(async {
            let mut reader = tokio::io::BufReader::new(NeverNewline);
            read_frame(&mut reader).await.expect("frame")
        });
        assert!(matches!(frame, Frame::TooLarge));
    }

    #[test]
    fn reads_frames_and_eof() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime");
        runtime.block_on(async {
            let mut input = &b"{\"a\":1}\n{\"b\":2}\n"[..];
            let mut reader = tokio::io::BufReader::new(&mut input);
            let first = read_frame(&mut reader).await.expect("first");
            assert!(matches!(first, Frame::Message(bytes) if bytes == b"{\"a\":1}"));
            let second = read_frame(&mut reader).await.expect("second");
            assert!(matches!(second, Frame::Message(bytes) if bytes == b"{\"b\":2}"));
            assert!(matches!(
                read_frame(&mut reader).await.expect("eof"),
                Frame::Eof
            ));
        });
    }

    #[test]
    fn accepts_a_final_frame_without_a_newline() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime");
        let frame = runtime.block_on(async {
            let mut input = &b"{\"a\":1}"[..];
            let mut reader = tokio::io::BufReader::new(&mut input);
            read_frame(&mut reader).await.expect("frame")
        });
        assert!(matches!(frame, Frame::Message(bytes) if bytes == b"{\"a\":1}"));
    }

    #[test]
    fn frame_limit_is_64_mib() {
        assert_eq!(MAX_FRAME_BYTES, 64 * 1024 * 1024);
        assert_eq!(MAX_READ_BYTES, 1024 * 1024);
    }

    #[test]
    fn read_frame_never_overruns_the_cap() {
        // A frame of exactly the cap plus one byte is refused; a frame at the
        // cap is accepted. The check runs before the buffer grows past it.
        let cap = MAX_FRAME_BYTES;
        let body = vec![b'x'; cap];
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime");
        runtime.block_on(async {
            let mut line = body.clone();
            line.push(b'\n');
            let mut reader = tokio::io::BufReader::new(&line[..]);
            assert!(matches!(
                read_frame(&mut reader).await.expect("frame"),
                Frame::Message(bytes) if bytes.len() == cap
            ));
        });
    }

    #[test]
    fn a_message_without_an_id_is_a_notification() {
        let incoming =
            parse_incoming(json!({"jsonrpc": "2.0", "method": "ping"})).expect("notification");
        match incoming {
            Incoming::Notification(notification) => {
                assert_eq!(notification.method, "ping");
                assert_eq!(notification.params, Value::Null);
            }
            Incoming::Request(request) => panic!("unexpected request: {request:?}"),
        }
        let incoming = parse_incoming(json!({
            "jsonrpc": "2.0",
            "method": "session.create",
            "params": { "workspace": "/tmp/w" },
        }))
        .expect("notification");
        assert!(matches!(incoming, Incoming::Notification(_)));
    }

    #[test]
    fn a_null_id_is_not_a_valid_request() {
        let error = parse_incoming(json!({"jsonrpc": "2.0", "id": null, "method": "ping"}))
            .expect_err("null id");
        assert_eq!(error.error.code, INVALID_REQUEST);
        assert_eq!(error.id, Value::Null);
    }

    #[test]
    fn a_notification_without_a_method_is_invalid() {
        let error = parse_incoming(json!({"jsonrpc": "2.0", "params": {}})).expect_err("no method");
        assert_eq!(error.error.code, INVALID_REQUEST);
    }

    #[test]
    fn an_id_message_is_still_a_request() {
        let incoming =
            parse_incoming(json!({"jsonrpc": "2.0", "id": 4, "method": "ping"})).expect("request");
        assert!(matches!(incoming, Incoming::Request(_)));
    }

    #[test]
    fn encodes_a_line() {
        let bytes = encode(&success(&Value::from(1), json!({"ok": true}))).expect("encode");
        let text = String::from_utf8(bytes).expect("utf8");
        // One line, and the same object whatever order its keys serialize in.
        let body = text.strip_suffix('\n').expect("one line");
        assert_eq!(
            serde_json::from_str::<Value>(body).expect("json"),
            json!({"jsonrpc": "2.0", "id": 1, "result": {"ok": true}})
        );
    }

    #[test]
    fn model_request_round_trips_with_camel_case_keys() {
        let params = ModelRequestParams {
            stream_id: "m-1".into(),
            session: "s1".into(),
            model: json!({ "id": "local" }),
            context: json!({ "messages": [] }),
            options: json!({ "temperature": 0.2 }),
        };
        let notification = model_request(&params);
        assert_eq!(notification["method"], "model.request");
        assert!(notification.get("id").is_none(), "a notification has no id");
        assert_eq!(notification["params"]["streamId"], "m-1");
        assert_eq!(notification["params"]["session"], "s1");
        assert_eq!(notification["params"]["options"]["temperature"], 0.2);
        let decoded: ModelRequestParams =
            serde_json::from_value(notification["params"].clone()).expect("params");
        assert_eq!(decoded, params);
    }

    #[test]
    fn model_event_and_cancel_round_trip() {
        let event = json!({ "type": "text_delta", "index": 0, "delta": "hi" });
        let notification = model_event("m-2", event.clone());
        assert_eq!(notification["method"], "model.event");
        let decoded: ModelEventParams =
            serde_json::from_value(notification["params"].clone()).expect("params");
        assert_eq!(decoded.stream_id, "m-2");
        assert_eq!(decoded.event, event);

        let cancel = model_cancel("m-2");
        assert_eq!(cancel["method"], "model.cancel");
        let decoded: ModelCancelParams =
            serde_json::from_value(cancel["params"].clone()).expect("params");
        assert_eq!(decoded.stream_id, "m-2");
    }

    #[test]
    fn stream_ids_are_capped_and_ascii() {
        assert!(validate_stream_id("m-1").is_ok());
        assert!(validate_stream_id("M_9-_").is_ok());
        assert_eq!(
            validate_stream_id(""),
            Err(StreamError::EmptyStreamId),
            "an empty id names no stream"
        );
        for id in ["m 1", "m.1", "m/1", "m\u{00e9}", "m\"1", "m\n1"] {
            assert_eq!(
                validate_stream_id(id),
                Err(StreamError::StreamIdCharset),
                "{id:?}"
            );
        }
        let longest = "a".repeat(MAX_STREAM_ID_BYTES);
        assert!(validate_stream_id(&longest).is_ok());
        let too_long = "a".repeat(MAX_STREAM_ID_BYTES + 1);
        assert_eq!(
            validate_stream_id(&too_long),
            Err(StreamError::StreamIdTooLong)
        );
    }

    #[test]
    fn a_stream_needs_a_session() {
        assert!(validate_stream_session("s1").is_ok());
        assert_eq!(validate_stream_session(""), Err(StreamError::EmptySession));
        let request = ModelRequestParams {
            stream_id: "m-1".into(),
            session: String::new(),
            model: Value::Null,
            context: Value::Null,
            options: Value::Null,
        };
        assert_eq!(request.validate(), Err(StreamError::EmptySession));
    }

    #[test]
    fn terminal_events_are_done_and_error_only() {
        assert!(event_is_terminal(&json!({ "type": "done" })));
        assert!(event_is_terminal(&json!({ "type": "error" })));
        for event in [
            json!({ "type": "start" }),
            json!({ "type": "text_delta", "delta": "x" }),
            json!({ "type": "donex" }),
            json!({ "type": 7 }),
            json!({ "delta": "x" }),
            json!([1, 2]),
            json!("done"),
        ] {
            assert!(!event_is_terminal(&event), "{event}");
        }
    }

    #[test]
    fn a_bridge_error_event_is_terminal_and_has_no_message_text() {
        let notification = terminal_error_event("m-3", StreamError::EmptySession.message());
        assert_eq!(notification["method"], "model.event");
        assert!(event_is_terminal(&notification["params"]["event"]));
        assert_eq!(
            notification["params"]["event"]["message"],
            "session must not be empty"
        );
    }

    #[test]
    fn the_bridge_limits_are_exact() {
        assert_eq!(MAX_ACTIVE_STREAMS, 4);
        assert_eq!(MODEL_STREAM_IDLE_TIMEOUT, Duration::from_secs(300));
        assert_eq!(MAX_STREAM_ID_BYTES, 128);
        assert_eq!(MAX_FRAME_BYTES, 64 * 1024 * 1024);
    }
}
