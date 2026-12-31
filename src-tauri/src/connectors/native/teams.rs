//! Microsoft Teams over Microsoft Graph with an OAuth bearer token.
//!
//! Seven actions: list teams, channels, and chats, read channel and chat
//! messages, and send a message to a channel or a chat. The token is issued by
//! the app's OAuth flow and sent as a bearer credential; nothing here performs
//! an OAuth flow or verifies the token.
//!
//! Every request goes through [`TeamsApi`] so tests run without a network, and
//! no error carries the token, the headers, or a URL with a query string.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};

use super::super::connector::{Connector, ConnectorFuture};
use super::super::types::{ActionEffect, ConnectorAction, ConnectorError, ExecCtx};

/// Base URL for the Microsoft Graph REST API.
const API_ROOT: &str = "https://graph.microsoft.com/v1.0";
/// Request timeout for one provider call.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// Media type requested from Graph.
const ACCEPT: &str = "application/json";
/// Longest provider message kept in an error.
const MAX_ERROR_MESSAGE: usize = 300;
/// Longest team, channel, or chat identifier accepted in a path.
const MAX_ID_LEN: usize = 512;
/// Longest message body accepted.
const MAX_CONTENT_CHARS: usize = 20_000;
/// Default and maximum page size for list actions.
const DEFAULT_LIMIT: u64 = 20;
const MAX_LIMIT: u64 = 50;

/// Input fields declared by each action, for the unknown-key check.
const TEAM_FIELDS: &[&str] = &["team_id"];
const LIMIT_FIELDS: &[&str] = &["limit"];
const CHANNEL_MESSAGE_LIST_FIELDS: &[&str] = &["team_id", "channel_id", "limit"];
const CHANNEL_MESSAGE_SEND_FIELDS: &[&str] = &["team_id", "channel_id", "content", "content_type"];
const CHAT_MESSAGE_LIST_FIELDS: &[&str] = &["chat_id", "limit"];
const CHAT_MESSAGE_SEND_FIELDS: &[&str] = &["chat_id", "content", "content_type"];

/// A Microsoft Teams connection backed by Microsoft Graph.
pub struct TeamsConnector {
    token: String,
    api: TeamsApi,
}

impl TeamsConnector {
    /// Builds a connector that talks to the real Graph API.
    pub fn new(token: String) -> Self {
        // The host's one client constructor, so Graph is reached with the same
        // trust decision as every other route: a bare fallback would be back on
        // Android's platform verifier. A build that fails is kept as an error
        // the first call reports, rather than swapped for an unverified client.
        let client = crate::tls::client(REQUEST_TIMEOUT).ok();
        Self {
            token,
            api: TeamsApi::Live(client),
        }
    }

    /// Builds a connector over a supplied api, so tests need no network.
    pub fn with_api(token: String, api: TeamsApi) -> Self {
        Self { token, api }
    }
}

/// Builds the Teams connector over the host's verified HTTP client.
pub fn connector(token: &str) -> Option<Arc<dyn Connector>> {
    Some(Arc::new(TeamsConnector::new(token.to_string())))
}

impl Connector for TeamsConnector {
    fn id(&self) -> &'static str {
        "microsoft_teams"
    }

    fn actions(&self) -> Vec<ConnectorAction> {
        vec![
            read_action(
                "teams_list_teams",
                "List the teams the signed-in user has joined.",
                schema(json!({}), &[]),
            ),
            read_action(
                "teams_list_channels",
                "List the channels in a team.",
                schema(
                    json!({
                        "team_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 512,
                            "description": "Identifier of the team.",
                        },
                    }),
                    &["team_id"],
                ),
            ),
            read_action(
                "teams_list_chats",
                "List the signed-in user's chats.",
                schema(
                    json!({
                        "limit": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 50,
                            "description": "Maximum number of chats to return, 1 to 50; 20 when omitted.",
                        },
                    }),
                    &[],
                ),
            ),
            read_action(
                "teams_list_channel_messages",
                "List recent messages in a channel.",
                schema(
                    json!({
                        "team_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 512,
                            "description": "Identifier of the team.",
                        },
                        "channel_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 512,
                            "description": "Identifier of the channel within the team.",
                        },
                        "limit": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 50,
                            "description": "Maximum number of messages to return, 1 to 50; 20 when omitted.",
                        },
                    }),
                    &["team_id", "channel_id"],
                ),
            ),
            write_action(
                "teams_send_channel_message",
                "Send a message to a channel.",
                schema(
                    json!({
                        "team_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 512,
                            "description": "Identifier of the team.",
                        },
                        "channel_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 512,
                            "description": "Identifier of the channel within the team.",
                        },
                        "content": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 20000,
                            "description": "Message body.",
                        },
                        "content_type": {
                            "type": "string",
                            "enum": ["text", "html"],
                            "description": "Body format; text when omitted.",
                        },
                    }),
                    &["team_id", "channel_id", "content"],
                ),
            ),
            read_action(
                "teams_list_chat_messages",
                "List recent messages in a chat.",
                schema(
                    json!({
                        "chat_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 512,
                            "description": "Identifier of the chat.",
                        },
                        "limit": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 50,
                            "description": "Maximum number of messages to return, 1 to 50; 20 when omitted.",
                        },
                    }),
                    &["chat_id"],
                ),
            ),
            write_action(
                "teams_send_chat_message",
                "Send a message to a chat.",
                schema(
                    json!({
                        "chat_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 512,
                            "description": "Identifier of the chat.",
                        },
                        "content": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 20000,
                            "description": "Message body.",
                        },
                        "content_type": {
                            "type": "string",
                            "enum": ["text", "html"],
                            "description": "Body format; text when omitted.",
                        },
                    }),
                    &["chat_id", "content"],
                ),
            ),
        ]
    }

    fn execute<'a>(
        &'a self,
        _context: &'a ExecCtx,
        action: &'a str,
        input: Value,
    ) -> ConnectorFuture<'a, Result<Value, ConnectorError>> {
        Box::pin(async move {
            let call = plan(action, &input)?;
            self.send(&call).await
        })
    }

    /// Microsoft Graph has no token-scoped revoke call for access tokens, and
    /// the whole refresh token lives at the identity platform. The app discards
    /// the credential locally, so there is nothing to call here.
    fn revoke<'a>(
        &'a self,
        _context: &'a ExecCtx,
    ) -> ConnectorFuture<'a, Result<(), ConnectorError>> {
        Box::pin(async { Ok(()) })
    }
}

impl TeamsConnector {
    /// Performs one validated call.
    async fn send(&self, call: &Call) -> Result<Value, ConnectorError> {
        match &self.api {
            TeamsApi::Live(Some(client)) => {
                let mut request = client
                    .request(call.method.clone(), format!("{API_ROOT}{}", call.path))
                    .timeout(REQUEST_TIMEOUT)
                    .header(
                        reqwest::header::AUTHORIZATION,
                        format!("Bearer {}", self.token),
                    )
                    .header(reqwest::header::ACCEPT, ACCEPT);
                if !call.query.is_empty() {
                    request = request.query(&call.query);
                }
                if let Some(body) = &call.body {
                    request = request.json(body);
                }

                // The error is deliberately dropped: its display includes the
                // URL, and a URL here carries the query string.
                let response = request.send().await.map_err(|_| transport_error())?;
                let status = response.status().as_u16();
                let body = response.text().await.map_err(|_| transport_error())?;
                respond(call.shape, status, &body)
            }
            // No client was built, so no request can be made. The first call
            // reports a transport failure instead of sending unverified.
            TeamsApi::Live(None) => Err(transport_error()),
            TeamsApi::Fixed(fixed) => fixed.send(call),
        }
    }
}

/// Where requests go: the real Graph API, or canned replies for tests.
pub(crate) enum TeamsApi {
    /// The host's verified client, or nothing when it could not be built.
    Live(Option<reqwest::Client>),
    /// Canned replies, keyed by request line and optional request body.
    Fixed(FixedApi),
}

impl TeamsApi {
    /// Builds a test api from canned replies. No network.
    pub(crate) fn fixed(replies: Vec<FixedCall>) -> Self {
        Self::Fixed(FixedApi {
            replies,
            requests: std::sync::Mutex::new(Vec::new()),
            bodies: std::sync::Mutex::new(Vec::new()),
        })
    }

    /// The request lines this api received, in order.
    pub(crate) fn requests(&self) -> Vec<String> {
        match self {
            Self::Live(_) => Vec::new(),
            Self::Fixed(fixed) => fixed
                .requests
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clone(),
        }
    }

    /// The request bodies this api received, in order.
    pub(crate) fn bodies(&self) -> Vec<Option<Value>> {
        match self {
            Self::Live(_) => Vec::new(),
            Self::Fixed(fixed) => fixed
                .bodies
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clone(),
        }
    }
}

/// What a canned fake request produces.
enum FixedOutcome {
    /// A provider reply with a status and raw body.
    Reply { status: u16, body: String },
    /// A transport failure before any provider response.
    TransportFailure,
}

/// One canned reply for a fake Graph api.
pub(crate) struct FixedCall {
    line: String,
    request_body: Option<Value>,
    outcome: FixedOutcome,
}

impl FixedCall {
    /// A canned reply for a request line with no body.
    pub(crate) fn json(line: &str, status: u16, body: Value) -> Self {
        Self {
            line: line.to_string(),
            request_body: None,
            outcome: FixedOutcome::Reply {
                status,
                body: body.to_string(),
            },
        }
    }

    /// A canned reply for a write request, matching both line and body.
    pub(crate) fn write(line: &str, request_body: Value, status: u16, body: Value) -> Self {
        Self {
            line: line.to_string(),
            request_body: Some(request_body),
            outcome: FixedOutcome::Reply {
                status,
                body: body.to_string(),
            },
        }
    }

    /// A canned reply with a raw body, for malformed-response cases.
    pub(crate) fn raw(line: &str, status: u16, body: &str) -> Self {
        Self {
            line: line.to_string(),
            request_body: None,
            outcome: FixedOutcome::Reply {
                status,
                body: body.to_string(),
            },
        }
    }

    /// A canned transport failure, for the send/text error mapping.
    pub(crate) fn transport_failure(line: &str) -> Self {
        Self {
            line: line.to_string(),
            request_body: None,
            outcome: FixedOutcome::TransportFailure,
        }
    }
}

/// Canned replies and the requests they received.
pub(crate) struct FixedApi {
    replies: Vec<FixedCall>,
    requests: std::sync::Mutex<Vec<String>>,
    bodies: std::sync::Mutex<Vec<Option<Value>>>,
}

impl FixedApi {
    fn send(&self, call: &Call) -> Result<Value, ConnectorError> {
        let line = call.request_line();
        self.requests
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push(line.clone());
        self.bodies
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push(call.body.clone());

        let reply = self
            .replies
            .iter()
            .find(|reply| {
                reply.line == line
                    && match &reply.request_body {
                        Some(expected) => call.body.as_ref() == Some(expected),
                        None => true,
                    }
            })
            .ok_or_else(|| ConnectorError::Provider {
                status: 0,
                message: "no canned response".to_string(),
            })?;
        match &reply.outcome {
            FixedOutcome::Reply { status, body } => respond(call.shape, *status, body),
            FixedOutcome::TransportFailure => Err(transport_error()),
        }
    }
}

/// One validated request, before it becomes an HTTP request.
struct Call {
    method: reqwest::Method,
    path: String,
    query: Vec<(String, String)>,
    body: Option<Value>,
    shape: Shape,
}

impl Call {
    fn get(path: String, shape: Shape) -> Self {
        Self {
            method: reqwest::Method::GET,
            path,
            query: Vec::new(),
            body: None,
            shape,
        }
    }

    fn post(path: String, body: Value, shape: Shape) -> Self {
        Self {
            method: reqwest::Method::POST,
            path,
            query: Vec::new(),
            body: Some(body),
            shape,
        }
    }

    fn with_query(mut self, query: Vec<(String, String)>) -> Self {
        self.query = query;
        self
    }

    /// The request line, with the query encoded. No credential is part of it.
    fn request_line(&self) -> String {
        let mut line = format!("{} {}", self.method.as_str(), self.path);
        if !self.query.is_empty() {
            let encoded = self
                .query
                .iter()
                .map(|(name, value)| {
                    format!(
                        "{}={}",
                        encode_query_component(name),
                        encode_query_component(value)
                    )
                })
                .collect::<Vec<_>>()
                .join("&");
            line.push('?');
            line.push_str(&encoded);
        }
        line
    }
}

/// Which trimmed shape a success response is mapped to.
#[derive(Clone, Copy)]
enum Shape {
    Teams,
    Channels,
    Chats,
    Messages,
    SentMessage,
}

impl Shape {
    /// Keeps only the declared fields from each provider response.
    fn trim(self, value: Value, status: u16) -> Result<Value, ConnectorError> {
        match self {
            Self::Teams => list_of(
                value,
                "teams",
                &["id", "displayName", "description", "visibility"],
                status,
            ),
            Self::Channels => list_of(
                value,
                "channels",
                &[
                    "id",
                    "displayName",
                    "description",
                    "membershipType",
                    "webUrl",
                ],
                status,
            ),
            Self::Chats => list_of(
                value,
                "chats",
                &[
                    "id",
                    "topic",
                    "chatType",
                    "createdDateTime",
                    "lastUpdatedDateTime",
                ],
                status,
            ),
            Self::Messages => {
                let object = value.as_object().ok_or_else(|| malformed(status))?;
                let items = object
                    .get("value")
                    .and_then(Value::as_array)
                    .ok_or_else(|| malformed(status))?;
                let messages: Vec<Value> = items
                    .iter()
                    .map(|item| {
                        let message = item.as_object().ok_or_else(|| malformed(status))?;
                        Ok(trim_message(message))
                    })
                    .collect::<Result<_, _>>()?;
                Ok(json!({ "messages": messages }))
            }
            Self::SentMessage => {
                let object = value.as_object().ok_or_else(|| malformed(status))?;
                // Graph always returns the created message's id and timestamp;
                // a success body without either cannot be a real send receipt.
                let id = object
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|id| !id.trim().is_empty())
                    .ok_or_else(|| malformed(status))?;
                let created = object
                    .get("createdDateTime")
                    .and_then(Value::as_str)
                    .filter(|created| !created.trim().is_empty())
                    .ok_or_else(|| malformed(status))?;
                Ok(json!({ "id": id, "createdDateTime": created }))
            }
        }
    }
}

/// Builds a `{key: [...]}` list, keeping only the declared fields of each item.
fn list_of(value: Value, key: &str, fields: &[&str], status: u16) -> Result<Value, ConnectorError> {
    let object = value.as_object().ok_or_else(|| malformed(status))?;
    let items = object
        .get("value")
        .and_then(Value::as_array)
        .ok_or_else(|| malformed(status))?;
    let mut trimmed = Vec::with_capacity(items.len());
    for item in items {
        let item = item.as_object().ok_or_else(|| malformed(status))?;
        let mut mapped = Map::new();
        for field in fields {
            mapped.insert(
                (*field).to_string(),
                item.get(*field).cloned().unwrap_or(Value::Null),
            );
        }
        trimmed.push(Value::Object(mapped));
    }
    Ok(json!({ key: trimmed }))
}

/// Copies declared fields that are present and non-null.
fn pick_present(object: &Map<String, Value>, fields: &[&str]) -> Map<String, Value> {
    let mut mapped = Map::new();
    for field in fields {
        if let Some(value) = object.get(*field).filter(|value| !value.is_null()) {
            mapped.insert((*field).to_string(), value.clone());
        }
    }
    mapped
}

/// Trims one Graph message to the fields callers need, dropping raw identities.
fn trim_message(message: &Map<String, Value>) -> Value {
    let mut mapped = pick_present(
        message,
        &[
            "id",
            "replyToId",
            "messageType",
            "subject",
            "createdDateTime",
            "webUrl",
            "importance",
        ],
    );
    if let Some(from) = message.get("from").and_then(trim_from) {
        mapped.insert("from".to_string(), from);
    }
    if let Some(body) = message.get("body").and_then(trim_body) {
        mapped.insert("body".to_string(), body);
    }
    Value::Object(mapped)
}

/// Keeps only the display label and identifier of a message sender.
///
/// A user sender keeps `displayName` and `id`. An application sender has no
/// user id, so its application id is exposed as `application`; raw identity
/// sets (tenant ids, emails, device details) are never returned.
fn trim_from(value: &Value) -> Option<Value> {
    let from = value.as_object()?;
    if let Some(user) = from.get("user").and_then(Value::as_object) {
        let mut mapped = Map::new();
        if let Some(name) = user.get("displayName").and_then(Value::as_str) {
            mapped.insert("displayName".to_string(), json!(name));
        }
        if let Some(id) = user.get("id").and_then(Value::as_str) {
            mapped.insert("id".to_string(), json!(id));
        }
        if !mapped.is_empty() {
            return Some(Value::Object(mapped));
        }
    }
    if let Some(application) = from.get("application").and_then(Value::as_object) {
        let mut mapped = Map::new();
        if let Some(name) = application.get("displayName").and_then(Value::as_str) {
            mapped.insert("displayName".to_string(), json!(name));
        }
        if let Some(id) = application.get("id").and_then(Value::as_str) {
            mapped.insert("application".to_string(), json!(id));
        }
        if !mapped.is_empty() {
            return Some(Value::Object(mapped));
        }
    }
    None
}

/// Keeps only the body format and content.
fn trim_body(value: &Value) -> Option<Value> {
    let body = value.as_object()?;
    let mapped = pick_present(body, &["contentType", "content"]);
    if mapped.is_empty() {
        None
    } else {
        Some(Value::Object(mapped))
    }
}

/// Builds one read action.
fn read_action(name: &str, description: &str, input_schema: Value) -> ConnectorAction {
    action(name, description, input_schema, ActionEffect::Read)
}

/// Builds one write action.
fn write_action(name: &str, description: &str, input_schema: Value) -> ConnectorAction {
    action(name, description, input_schema, ActionEffect::Write)
}

fn action(
    name: &str,
    description: &str,
    input_schema: Value,
    effect: ActionEffect,
) -> ConnectorAction {
    ConnectorAction {
        name: name.to_string(),
        description: description.to_string(),
        input_schema,
        effect,
    }
}

/// Builds an object schema that rejects undeclared properties.
fn schema(properties: Value, required: &[&str]) -> Value {
    json!({
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": false,
    })
}

/// Validates the input and maps an action to its request.
fn plan(action: &str, input: &Value) -> Result<Call, ConnectorError> {
    let input = input
        .as_object()
        .ok_or_else(|| ConnectorError::InvalidInput("input must be a JSON object".to_string()))?;

    match action {
        "teams_list_teams" => {
            reject_unknown(input, &[])?;
            Ok(Call::get("/me/joinedTeams".to_string(), Shape::Teams))
        }
        "teams_list_channels" => {
            reject_unknown(input, TEAM_FIELDS)?;
            let team_id = path_id(input, "team_id")?;
            Ok(Call::get(
                format!("/teams/{team_id}/channels"),
                Shape::Channels,
            ))
        }
        "teams_list_chats" => {
            reject_unknown(input, LIMIT_FIELDS)?;
            let limit = optional_limit(input)?;
            Ok(Call::get("/me/chats".to_string(), Shape::Chats)
                .with_query(vec![("$top".to_string(), limit.to_string())]))
        }
        "teams_list_channel_messages" => {
            reject_unknown(input, CHANNEL_MESSAGE_LIST_FIELDS)?;
            let team_id = path_id(input, "team_id")?;
            let channel_id = path_id(input, "channel_id")?;
            let limit = optional_limit(input)?;
            Ok(Call::get(
                format!("/teams/{team_id}/channels/{channel_id}/messages"),
                Shape::Messages,
            )
            .with_query(vec![("$top".to_string(), limit.to_string())]))
        }
        "teams_send_channel_message" => {
            reject_unknown(input, CHANNEL_MESSAGE_SEND_FIELDS)?;
            let team_id = path_id(input, "team_id")?;
            let channel_id = path_id(input, "channel_id")?;
            let body = message_body(input)?;
            Ok(Call::post(
                format!("/teams/{team_id}/channels/{channel_id}/messages"),
                body,
                Shape::SentMessage,
            ))
        }
        "teams_list_chat_messages" => {
            reject_unknown(input, CHAT_MESSAGE_LIST_FIELDS)?;
            let chat_id = path_id(input, "chat_id")?;
            let limit = optional_limit(input)?;
            Ok(
                Call::get(format!("/chats/{chat_id}/messages"), Shape::Messages)
                    .with_query(vec![("$top".to_string(), limit.to_string())]),
            )
        }
        "teams_send_chat_message" => {
            reject_unknown(input, CHAT_MESSAGE_SEND_FIELDS)?;
            let chat_id = path_id(input, "chat_id")?;
            let body = message_body(input)?;
            Ok(Call::post(
                format!("/chats/{chat_id}/messages"),
                body,
                Shape::SentMessage,
            ))
        }
        other => Err(ConnectorError::NotAllowed(other.to_string())),
    }
}

/// Rejects a field the action does not declare.
fn reject_unknown(input: &Map<String, Value>, declared: &[&str]) -> Result<(), ConnectorError> {
    for field in input.keys() {
        if !declared.contains(&field.as_str()) {
            return Err(invalid(field, "is not a declared property"));
        }
    }
    Ok(())
}

/// Reads a required string field.
fn required_string<'a>(
    input: &'a Map<String, Value>,
    field: &str,
) -> Result<&'a str, ConnectorError> {
    match input.get(field) {
        None => Err(invalid(field, "is required")),
        Some(Value::String(value)) => Ok(value),
        Some(_) => Err(invalid(field, "must be a string")),
    }
}

/// Reads a required identifier and turns it into one encoded path segment.
///
/// The identifier is validated against control characters, whitespace, and
/// URL delimiters so it can only ever be a single path segment, then
/// percent-encoded. The caller can never supply a host or a URL.
fn path_id(input: &Map<String, Value>, field: &str) -> Result<String, ConnectorError> {
    let value = required_string(input, field)?;
    if value.is_empty() {
        return Err(invalid(field, "must not be empty"));
    }
    if value.chars().count() > MAX_ID_LEN {
        return Err(invalid(
            field,
            &format!("is longer than {MAX_ID_LEN} characters"),
        ));
    }
    if value.chars().any(|character| {
        character.is_control() || character.is_whitespace() || matches!(character, '/' | '?' | '#')
    }) {
        return Err(invalid(
            field,
            "contains a character that is not allowed in an identifier",
        ));
    }
    if value == "." || value == ".." {
        return Err(invalid(field, "must not be a relative path segment"));
    }
    Ok(encode_path_segment(value))
}

/// Reads the optional page size, defaulting to 20.
fn optional_limit(input: &Map<String, Value>) -> Result<u64, ConnectorError> {
    match input.get("limit") {
        None => Ok(DEFAULT_LIMIT),
        Some(Value::Number(number)) => number
            .as_u64()
            .filter(|value| (1..=MAX_LIMIT).contains(value))
            .ok_or_else(|| invalid("limit", "must be an integer between 1 and 50")),
        Some(_) => Err(invalid("limit", "must be an integer between 1 and 50")),
    }
}

/// Builds the Graph message envelope from `content` and `content_type`.
fn message_body(input: &Map<String, Value>) -> Result<Value, ConnectorError> {
    let content = required_string(input, "content")?;
    if content.trim().is_empty() {
        return Err(invalid("content", "must not be empty"));
    }
    if content.chars().count() > MAX_CONTENT_CHARS {
        return Err(invalid(
            "content",
            &format!("is longer than {MAX_CONTENT_CHARS} characters"),
        ));
    }
    let content_type = match input.get("content_type") {
        None => "text",
        Some(Value::String(value)) => match value.as_str() {
            "text" => "text",
            "html" => "html",
            _ => return Err(invalid("content_type", "must be one of `text`, `html`")),
        },
        Some(_) => return Err(invalid("content_type", "must be one of `text`, `html`")),
    };
    Ok(json!({
        "body": {
            "contentType": content_type,
            "content": content,
        }
    }))
}

fn invalid(field: &str, reason: &str) -> ConnectorError {
    ConnectorError::InvalidInput(format!("`{field}` {reason}"))
}

/// Percent-encodes one path segment, leaving only the unreserved set intact.
fn encode_path_segment(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                encoded.push(byte as char);
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

/// Percent-encodes one query component, leaving the unreserved set and `$` intact.
fn encode_query_component(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'$' => {
                encoded.push(byte as char);
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

/// Turns one provider response into a trimmed value or an error.
fn respond(shape: Shape, status: u16, body: &str) -> Result<Value, ConnectorError> {
    if !(200..300).contains(&status) {
        return Err(provider_error(status, body));
    }
    // 204 and empty success bodies carry no payload; report a small ack.
    if status == 204 || body.trim().is_empty() {
        return Ok(json!({ "ok": true }));
    }
    let parsed: Value = serde_json::from_str(body).map_err(|_| malformed(status))?;
    shape.trim(parsed, status)
}

fn malformed(status: u16) -> ConnectorError {
    ConnectorError::Provider {
        status,
        message: "malformed provider response".to_string(),
    }
}

/// Fixed transport failure; never carries the underlying reqwest error or URL.
fn transport_error() -> ConnectorError {
    ConnectorError::Transport("network".to_string())
}

/// Maps a failed status to the error the caller sees.
///
/// Only Graph's own `error.message` (or `error.code`) is kept from the body, so
/// a response can never echo a credential through this path.
fn provider_error(status: u16, body: &str) -> ConnectorError {
    if status == 401 {
        return ConnectorError::AuthExpired;
    }
    let message = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|value| {
            let error = value.get("error");
            error
                .and_then(|error| error.get("message"))
                .and_then(Value::as_str)
                .or_else(|| {
                    error
                        .and_then(|error| error.get("code"))
                        .and_then(Value::as_str)
                })
                .or_else(|| value.get("message").and_then(Value::as_str))
                .map(str::trim)
                .map(|message| truncate(message, MAX_ERROR_MESSAGE))
        })
        .filter(|message| !message.is_empty())
        .unwrap_or_else(|| "request failed".to_string());
    ConnectorError::Provider { status, message }
}

/// Shortens a message without splitting a character.
fn truncate(value: &str, limit: usize) -> String {
    if value.len() <= limit {
        return value.to_string();
    }
    let mut end = limit;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connectors::policy::{self, ActionPolicy};

    const TOKEN: &str = "graph_test_token_value";

    fn context() -> ExecCtx {
        ExecCtx {
            account_id: "account".to_string(),
            request_id: "request".to_string(),
            deadline_ms: 0,
        }
    }

    fn test_connector(replies: Vec<FixedCall>) -> TeamsConnector {
        TeamsConnector::with_api(TOKEN.to_string(), TeamsApi::fixed(replies))
    }

    fn message(id: &str) -> Value {
        json!({
            "id": id,
            "replyToId": null,
            "messageType": "message",
            "subject": null,
            "createdDateTime": "2026-01-02T03:04:05Z",
            "from": {
                "user": {
                    "displayName": "Ada Lovelace",
                    "id": "user-1",
                    "email": "ada@example.com",
                    "tenantId": "tenant-1",
                }
            },
            "body": {
                "contentType": "text",
                "content": "Hello team",
            },
            "webUrl": "https://teams.microsoft.com/l/message/1",
            "importance": "normal",
            "attachments": [{"id": "ignored"}],
        })
    }

    #[test]
    fn connector_dispatches_with_the_catalog_id() {
        let built = test_connector(Vec::new());
        assert_eq!(built.id(), "microsoft_teams");
        assert!(super::connector(TOKEN).is_some());
        assert_eq!(
            super::connector(TOKEN).map(|connector| connector.id()),
            Some("microsoft_teams")
        );
    }

    #[test]
    fn exposes_the_seven_actions_with_their_effects() {
        let connector = test_connector(Vec::new());
        let actions = connector.actions();
        let names: Vec<&str> = actions.iter().map(|action| action.name.as_str()).collect();

        assert_eq!(
            names,
            vec![
                "teams_list_teams",
                "teams_list_channels",
                "teams_list_chats",
                "teams_list_channel_messages",
                "teams_send_channel_message",
                "teams_list_chat_messages",
                "teams_send_chat_message",
            ]
        );
        let writes: Vec<&str> = actions
            .iter()
            .filter(|action| action.effect == ActionEffect::Write)
            .map(|action| action.name.as_str())
            .collect();
        assert_eq!(
            writes,
            vec!["teams_send_channel_message", "teams_send_chat_message"]
        );
        assert_eq!(
            actions
                .iter()
                .filter(|action| action.effect == ActionEffect::Read)
                .count(),
            5
        );
        assert!(actions.iter().all(|action| !action.description.is_empty()));
    }

    #[test]
    fn every_schema_is_a_closed_object_with_its_required_fields() {
        let connector = test_connector(Vec::new());
        let expected: [(&str, &[&str]); 7] = [
            ("teams_list_teams", &[]),
            ("teams_list_channels", &["team_id"]),
            ("teams_list_chats", &[]),
            ("teams_list_channel_messages", &["team_id", "channel_id"]),
            (
                "teams_send_channel_message",
                &["team_id", "channel_id", "content"],
            ),
            ("teams_list_chat_messages", &["chat_id"]),
            ("teams_send_chat_message", &["chat_id", "content"]),
        ];

        for (name, required) in expected {
            let action = connector
                .actions()
                .into_iter()
                .find(|action| action.name == name)
                .unwrap_or_else(|| panic!("`{name}` missing"));

            assert_eq!(action.input_schema["type"], json!("object"), "{name}");
            assert!(action.input_schema["properties"].is_object(), "{name}");
            assert_eq!(
                action.input_schema["additionalProperties"],
                json!(false),
                "{name}"
            );
            let declared: Vec<&str> = action.input_schema["required"]
                .as_array()
                .unwrap_or_else(|| panic!("`{name}` has no required list"))
                .iter()
                .filter_map(Value::as_str)
                .collect();
            assert_eq!(declared, required, "{name}");
        }
    }

    #[tokio::test]
    async fn each_read_action_reaches_its_method_path_and_query() {
        let team_page = json!({
            "value": [{
                "id": "team-1",
                "displayName": "Engineering",
                "description": null,
                "visibility": "private",
                "extra": "dropped",
            }]
        });
        let channel_page = json!({
            "value": [{
                "id": "19:channel-1",
                "displayName": "General",
                "description": "Team chat",
                "membershipType": "standard",
                "webUrl": "https://teams.microsoft.com/l/channel/1",
                "extra": "dropped",
            }]
        });
        let chat_page = json!({
            "value": [{
                "id": "19:chat-1",
                "topic": "Launch",
                "chatType": "group",
                "createdDateTime": "2026-01-01T00:00:00Z",
                "lastUpdatedDateTime": "2026-01-02T00:00:00Z",
                "extra": "dropped",
            }]
        });
        let message_page = json!({"value": [message("m-1")]});

        let cases: [(&str, Value, &str, Value, Value); 6] = [
            (
                "teams_list_teams",
                json!({}),
                "GET /me/joinedTeams",
                team_page.clone(),
                json!({
                    "teams": [{
                        "id": "team-1",
                        "displayName": "Engineering",
                        "description": null,
                        "visibility": "private",
                    }]
                }),
            ),
            (
                "teams_list_channels",
                json!({"team_id": "team-1"}),
                "GET /teams/team-1/channels",
                channel_page.clone(),
                json!({
                    "channels": [{
                        "id": "19:channel-1",
                        "displayName": "General",
                        "description": "Team chat",
                        "membershipType": "standard",
                        "webUrl": "https://teams.microsoft.com/l/channel/1",
                    }]
                }),
            ),
            (
                "teams_list_chats",
                json!({}),
                "GET /me/chats?$top=20",
                chat_page.clone(),
                json!({
                    "chats": [{
                        "id": "19:chat-1",
                        "topic": "Launch",
                        "chatType": "group",
                        "createdDateTime": "2026-01-01T00:00:00Z",
                        "lastUpdatedDateTime": "2026-01-02T00:00:00Z",
                    }]
                }),
            ),
            (
                "teams_list_chats",
                json!({"limit": 5}),
                "GET /me/chats?$top=5",
                chat_page.clone(),
                json!({
                    "chats": [{
                        "id": "19:chat-1",
                        "topic": "Launch",
                        "chatType": "group",
                        "createdDateTime": "2026-01-01T00:00:00Z",
                        "lastUpdatedDateTime": "2026-01-02T00:00:00Z",
                    }]
                }),
            ),
            (
                "teams_list_channel_messages",
                json!({"team_id": "team-1", "channel_id": "19:abc", "limit": 10}),
                "GET /teams/team-1/channels/19%3Aabc/messages?$top=10",
                message_page.clone(),
                json!({
                    "messages": [{
                        "id": "m-1",
                        "messageType": "message",
                        "createdDateTime": "2026-01-02T03:04:05Z",
                        "from": {"displayName": "Ada Lovelace", "id": "user-1"},
                        "body": {"contentType": "text", "content": "Hello team"},
                        "webUrl": "https://teams.microsoft.com/l/message/1",
                        "importance": "normal",
                    }]
                }),
            ),
            (
                "teams_list_chat_messages",
                json!({"chat_id": "19:chat-1"}),
                "GET /chats/19%3Achat-1/messages?$top=20",
                message_page,
                json!({
                    "messages": [{
                        "id": "m-1",
                        "messageType": "message",
                        "createdDateTime": "2026-01-02T03:04:05Z",
                        "from": {"displayName": "Ada Lovelace", "id": "user-1"},
                        "body": {"contentType": "text", "content": "Hello team"},
                        "webUrl": "https://teams.microsoft.com/l/message/1",
                        "importance": "normal",
                    }]
                }),
            ),
        ];

        for (action, input, line, reply, expected) in cases {
            let connector = test_connector(vec![FixedCall::json(line, 200, reply)]);
            let value = connector
                .execute(&context(), action, input)
                .await
                .unwrap_or_else(|error| panic!("`{action}` failed: {error}"));

            assert_eq!(value, expected, "{action}");
            assert_eq!(connector.api.requests(), vec![line.to_string()], "{action}");
            assert_eq!(connector.api.bodies(), vec![None], "{action}");
        }
    }

    #[tokio::test]
    async fn invalid_ids_are_rejected_before_any_request() {
        let too_long = "a".repeat(MAX_ID_LEN + 1);
        let cases: [(&str, Value, &str); 12] = [
            ("teams_list_channels", json!({}), "`team_id`"),
            ("teams_list_channels", json!({"team_id": ""}), "`team_id`"),
            ("teams_list_channels", json!({"team_id": 7}), "`team_id`"),
            (
                "teams_list_channels",
                json!({"team_id": "team 1"}),
                "`team_id`",
            ),
            (
                "teams_list_channels",
                json!({"team_id": "team/1"}),
                "`team_id`",
            ),
            (
                "teams_list_channel_messages",
                json!({"team_id": "team-1", "channel_id": "chan?x=1"}),
                "`channel_id`",
            ),
            (
                "teams_send_channel_message",
                json!({"team_id": "team#1", "channel_id": "chan-1", "content": "hi"}),
                "`team_id`",
            ),
            (
                "teams_list_chat_messages",
                json!({"chat_id": "chat\u{0007}"}),
                "`chat_id`",
            ),
            (
                "teams_send_chat_message",
                json!({"chat_id": "..", "content": "hi"}),
                "`chat_id`",
            ),
            (
                "teams_send_chat_message",
                json!({"chat_id": too_long, "content": "hi"}),
                "`chat_id`",
            ),
            (
                "teams_list_channels",
                json!({"team_id": "team-1", "extra": true}),
                "`extra`",
            ),
            ("teams_list_teams", json!({"limit": 1}), "`limit`"),
        ];

        for (action, input, field) in cases {
            let connector = test_connector(Vec::new());
            match connector.execute(&context(), action, input).await {
                Err(ConnectorError::InvalidInput(message)) => {
                    assert!(message.contains(field), "{action}: {message}")
                }
                other => panic!("`{action}` returned {other:?}"),
            }
            assert!(connector.api.requests().is_empty(), "{action}");
        }
    }

    #[tokio::test]
    async fn invalid_limits_and_content_are_rejected_before_any_request() {
        let too_long = "x".repeat(MAX_CONTENT_CHARS + 1);
        let cases: [(&str, Value, &str); 14] = [
            ("teams_list_chats", json!({"limit": 0}), "`limit`"),
            ("teams_list_chats", json!({"limit": 51}), "`limit`"),
            ("teams_list_chats", json!({"limit": "20"}), "`limit`"),
            (
                "teams_list_chat_messages",
                json!({"chat_id": "chat-1", "limit": 2.5}),
                "`limit`",
            ),
            (
                "teams_send_channel_message",
                json!({"team_id": "team-1", "channel_id": "chan-1"}),
                "`content`",
            ),
            (
                "teams_send_channel_message",
                json!({"team_id": "team-1", "channel_id": "chan-1", "content": "   "}),
                "`content`",
            ),
            (
                "teams_send_channel_message",
                json!({"team_id": "team-1", "channel_id": "chan-1", "content": 42}),
                "`content`",
            ),
            (
                "teams_send_channel_message",
                json!({"team_id": "team-1", "channel_id": "chan-1", "content": too_long}),
                "`content`",
            ),
            (
                "teams_send_channel_message",
                json!({
                    "team_id": "team-1",
                    "channel_id": "chan-1",
                    "content": "hi",
                    "content_type": "markdown"
                }),
                "`content_type`",
            ),
            (
                "teams_send_chat_message",
                json!({"chat_id": "chat-1"}),
                "`content`",
            ),
            (
                "teams_send_chat_message",
                json!({"chat_id": "chat-1", "content": ""}),
                "`content`",
            ),
            (
                "teams_send_chat_message",
                json!({"chat_id": "chat-1", "content": "hi", "content_type": 1}),
                "`content_type`",
            ),
            (
                "teams_send_chat_message",
                json!({"chat_id": "chat-1", "content": "hi", "url": "https://evil.example"}),
                "`url`",
            ),
            ("teams_send_chat_message", json!([]), "input"),
        ];

        for (action, input, field) in cases {
            let connector = test_connector(Vec::new());
            match connector.execute(&context(), action, input).await {
                Err(ConnectorError::InvalidInput(message)) => {
                    assert!(message.contains(field), "{action}: {message}")
                }
                other => panic!("`{action}` returned {other:?}"),
            }
            assert!(connector.api.requests().is_empty(), "{action}");
        }
    }

    #[tokio::test]
    async fn send_actions_post_the_graph_envelope_and_trim_the_reply() {
        let content = "Hello **team**";
        let expected_body = json!({
            "body": {"contentType": "text", "content": content}
        });
        let channel_line = "POST /teams/team-1/channels/19%3Aabc/messages";
        let chat_line = "POST /chats/19%3Achat-1/messages";
        let reply = json!({
            "id": "sent-1",
            "createdDateTime": "2026-01-03T00:00:00Z",
            "body": {"contentType": "text", "content": content},
            "from": {"user": {"id": "user-1"}},
            "webUrl": "https://teams.microsoft.com/l/message/sent-1",
        });

        let cases: [(&str, Value, &str, Value); 3] = [
            (
                "teams_send_channel_message",
                json!({"team_id": "team-1", "channel_id": "19:abc", "content": content}),
                channel_line,
                expected_body.clone(),
            ),
            (
                "teams_send_channel_message",
                json!({
                    "team_id": "team-1",
                    "channel_id": "19:abc",
                    "content": content,
                    "content_type": "html"
                }),
                channel_line,
                json!({"body": {"contentType": "html", "content": content}}),
            ),
            (
                "teams_send_chat_message",
                json!({"chat_id": "19:chat-1", "content": content}),
                chat_line,
                expected_body,
            ),
        ];

        for (action, input, line, body) in cases {
            let connector = test_connector(vec![FixedCall::write(
                line,
                body.clone(),
                201,
                reply.clone(),
            )]);
            let value = connector
                .execute(&context(), action, input)
                .await
                .unwrap_or_else(|error| panic!("`{action}` failed: {error}"));

            assert_eq!(
                value,
                json!({"id": "sent-1", "createdDateTime": "2026-01-03T00:00:00Z"}),
                "{action}"
            );
            assert_eq!(connector.api.requests(), vec![line.to_string()], "{action}");
            assert_eq!(connector.api.bodies(), vec![Some(body)], "{action}");
        }
    }

    #[tokio::test]
    async fn application_senders_and_missing_message_fields_are_trimmed() {
        let page = json!({
            "value": [
                {
                    "id": "m-app",
                    "from": {
                        "application": {
                            "displayName": "Contoso Bot",
                            "id": "app-1",
                            "identifier": "raw"
                        },
                        "user": null
                    },
                    "body": {"content": "posted by app"}
                },
                {
                    "id": "m-empty",
                    "from": {"conversation": {"id": "conv-1"}},
                }
            ]
        });
        let line = "GET /chats/chat-1/messages?$top=20";
        let connector = test_connector(vec![FixedCall::json(line, 200, page)]);
        let value = connector
            .execute(
                &context(),
                "teams_list_chat_messages",
                json!({"chat_id": "chat-1"}),
            )
            .await
            .unwrap();

        assert_eq!(
            value,
            json!({
                "messages": [
                    {
                        "id": "m-app",
                        "from": {"displayName": "Contoso Bot", "application": "app-1"},
                        "body": {"content": "posted by app"},
                    },
                    {
                        "id": "m-empty",
                    }
                ]
            })
        );
    }

    #[tokio::test]
    async fn a_no_content_success_returns_an_ack() {
        let connector = test_connector(vec![FixedCall::json(
            "GET /me/joinedTeams",
            204,
            Value::Null,
        )]);
        let value = connector
            .execute(&context(), "teams_list_teams", json!({}))
            .await
            .unwrap();
        assert_eq!(value, json!({"ok": true}));
    }

    #[tokio::test]
    async fn an_unknown_action_is_not_allowed() {
        let connector = test_connector(Vec::new());
        let result = connector
            .execute(&context(), "teams_delete_team", json!({}))
            .await;

        assert_eq!(
            result,
            Err(ConnectorError::NotAllowed("teams_delete_team".to_string()))
        );
    }

    #[tokio::test]
    async fn a_revoked_token_is_reported_as_expired() {
        let connector = test_connector(vec![FixedCall::json(
            "GET /me/joinedTeams",
            401,
            json!({"error": {"code": "InvalidAuthenticationToken", "message": "Access token has expired."}}),
        )]);
        let result = connector
            .execute(&context(), "teams_list_teams", json!({}))
            .await;

        assert_eq!(result, Err(ConnectorError::AuthExpired));
        assert!(!result.unwrap_err().to_string().contains(TOKEN));
    }

    #[tokio::test]
    async fn forbidden_missing_and_server_failures_are_provider_errors() {
        let cases: [(&str, Value, &str, u16, Value); 3] = [
            (
                "teams_list_teams",
                json!({}),
                "GET /me/joinedTeams",
                403,
                json!({"error": {"code": "AccessDenied", "message": "Missing scope ChannelMessage.Send"}}),
            ),
            (
                "teams_list_channels",
                json!({"team_id": "missing"}),
                "GET /teams/missing/channels",
                404,
                json!({"error": {"code": "NotFound", "message": "Team not found"}}),
            ),
            (
                "teams_list_chats",
                json!({}),
                "GET /me/chats?$top=20",
                500,
                json!({"error": {"code": "InternalServerError", "message": "Something went wrong"}}),
            ),
        ];

        for (action, input, line, status, body) in cases {
            let connector = test_connector(vec![FixedCall::json(line, status, body)]);
            let error = connector
                .execute(&context(), action, input)
                .await
                .expect_err("status accepted");

            match &error {
                ConnectorError::Provider {
                    status: actual,
                    message,
                } => {
                    assert_eq!(*actual, status);
                    assert!(!message.is_empty());
                    assert!(message.len() <= MAX_ERROR_MESSAGE);
                    assert!(!message.contains(TOKEN));
                }
                other => panic!("`{action}` returned {other:?}"),
            }
            assert!(!error.to_string().contains(TOKEN));
        }
    }

    #[tokio::test]
    async fn malformed_success_and_error_bodies_map_to_safe_provider_errors() {
        let line = "GET /me/joinedTeams";
        let connector = test_connector(vec![FixedCall::raw(line, 200, "not json")]);
        let error = connector
            .execute(&context(), "teams_list_teams", json!({}))
            .await
            .expect_err("malformed success accepted");
        assert_eq!(
            error,
            ConnectorError::Provider {
                status: 200,
                message: "malformed provider response".to_string(),
            }
        );

        let connector = test_connector(vec![FixedCall::raw(line, 502, "upstream gateway failure")]);
        let error = connector
            .execute(&context(), "teams_list_teams", json!({}))
            .await
            .expect_err("status accepted");
        assert_eq!(
            error,
            ConnectorError::Provider {
                status: 502,
                message: "request failed".to_string(),
            }
        );

        let connector = test_connector(vec![FixedCall::json(
            line,
            400,
            json!({"error": {"message": format!("  {}  ", "x".repeat(400))}}),
        )]);
        match connector
            .execute(&context(), "teams_list_teams", json!({}))
            .await
            .expect_err("status accepted")
        {
            ConnectorError::Provider { status, message } => {
                assert_eq!(status, 400);
                assert_eq!(message, "x".repeat(MAX_ERROR_MESSAGE));
            }
            other => panic!("returned {other:?}"),
        }
    }

    #[tokio::test]
    async fn send_receipts_without_id_or_created_time_are_malformed() {
        let line = "POST /chats/chat-1/messages";
        let request_body = json!({"body": {"contentType": "text", "content": "hi"}});
        let cases = [
            json!([]),
            json!({}),
            json!({"createdDateTime": "2026-01-03T00:00:00Z"}),
            json!({"id": "sent-1"}),
            json!({"id": 7, "createdDateTime": "2026-01-03T00:00:00Z"}),
            json!({"id": "sent-1", "createdDateTime": null}),
            json!({"id": "sent-1", "createdDateTime": 5}),
            json!({"id": "  ", "createdDateTime": "2026-01-03T00:00:00Z"}),
        ];

        for body in cases {
            let connector = test_connector(vec![FixedCall::write(
                line,
                request_body.clone(),
                201,
                body.clone(),
            )]);
            let error = connector
                .execute(
                    &context(),
                    "teams_send_chat_message",
                    json!({"chat_id": "chat-1", "content": "hi"}),
                )
                .await
                .expect_err("bad receipt accepted");

            assert_eq!(
                error,
                ConnectorError::Provider {
                    status: 201,
                    message: "malformed provider response".to_string(),
                },
                "{body}"
            );
        }
    }

    #[tokio::test]
    async fn a_connector_without_a_client_reports_a_transport_failure() {
        let connector = TeamsConnector::with_api(TOKEN.to_string(), TeamsApi::Live(None));
        let result = connector
            .execute(&context(), "teams_list_teams", json!({}))
            .await;

        assert_eq!(
            result,
            Err(ConnectorError::Transport("network".to_string()))
        );
    }

    #[tokio::test]
    async fn fake_transport_failures_report_network_without_leaking_details() {
        let read_line = "GET /me/joinedTeams";
        let connector = test_connector(vec![FixedCall::transport_failure(read_line)]);
        let error = connector
            .execute(&context(), "teams_list_teams", json!({}))
            .await
            .expect_err("transport failure accepted");

        assert_eq!(error, ConnectorError::Transport("network".to_string()));
        assert_eq!(error.to_string(), "transport error: network");
        assert!(!error.to_string().contains(TOKEN));
        assert_eq!(connector.api.requests(), vec![read_line.to_string()]);

        let write_line = "POST /chats/chat-1/messages";
        let connector = test_connector(vec![FixedCall::transport_failure(write_line)]);
        let error = connector
            .execute(
                &context(),
                "teams_send_chat_message",
                json!({"chat_id": "chat-1", "content": "hi"}),
            )
            .await
            .expect_err("transport failure accepted");

        assert_eq!(error, ConnectorError::Transport("network".to_string()));
        assert!(!error.to_string().contains(TOKEN));
        assert_eq!(connector.api.requests(), vec![write_line.to_string()]);
        assert_eq!(
            connector.api.bodies(),
            vec![Some(
                json!({"body": {"contentType": "text", "content": "hi"}})
            )]
        );
    }

    #[tokio::test]
    async fn revoke_succeeds_locally_without_a_request() {
        let connector = test_connector(Vec::new());
        assert_eq!(connector.revoke(&context()).await, Ok(()));
        assert!(connector.api.requests().is_empty());
    }

    #[test]
    fn the_actions_install_into_a_policy() {
        let connector = test_connector(Vec::new());
        let actions = connector.actions();
        let names: Vec<String> = actions.iter().map(|action| action.name.clone()).collect();
        let policy = ActionPolicy::new(names, false);

        for action in &actions {
            assert!(policy.is_allowed(&action.name), "{}", action.name);
            assert!(
                policy::qualify(connector.id(), &action.name).is_ok(),
                "{} is not a valid action segment",
                action.name
            );
        }
        assert!(!policy.is_allowed("teams_delete_team"));
        assert!(!policy.allows_write());
    }
}
