//! Outlook mail and calendar over Microsoft Graph.
//!
//! Six actions against the v1.0 Graph API: three read mail, one sends mail, one
//! reads the calendar, and one creates an event. The token is supplied by the
//! OAuth flow and sent as a bearer credential.
//!
//! Every request goes through [`OutlookApi`] so tests run without a network, and
//! no error carries the token, the headers, or a URL with a query string.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};

use super::super::connector::{Connector, ConnectorFuture};
use super::super::types::{ActionEffect, ConnectorAction, ConnectorError, ExecCtx};

/// Base URL for the Microsoft Graph v1.0 API.
const API_ROOT: &str = "https://graph.microsoft.com/v1.0";
/// Request timeout for one provider call.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// Media type requested from Graph.
const ACCEPT: &str = "application/json";
/// Longest provider message kept in an error.
const MAX_ERROR_MESSAGE: usize = 300;
/// Longest message id accepted as a path segment.
const MAX_ID_LEN: usize = 2048;
/// Longest search query accepted.
const MAX_QUERY_LEN: usize = 256;
/// Longest email address accepted.
const MAX_EMAIL_LEN: usize = 320;
/// Longest mail subject accepted.
const MAX_SUBJECT_LEN: usize = 500;
/// Longest mail body accepted.
const MAX_MAIL_BODY_LEN: usize = 100_000;
/// Longest event location accepted.
const MAX_LOCATION_LEN: usize = 500;
/// Longest event body accepted.
const MAX_EVENT_BODY_LEN: usize = 50_000;
/// Longest event time zone name accepted.
const MAX_TIME_ZONE_LEN: usize = 64;

/// Select list for message list and search responses.
const MESSAGE_SELECT: &str =
    "id,subject,from,toRecipients,receivedDateTime,isRead,bodyPreview,webLink";
/// Select list for a single message, which adds the body and cc recipients.
const MESSAGE_DETAIL_SELECT: &str =
    "id,subject,from,toRecipients,ccRecipients,receivedDateTime,isRead,body,webLink";
/// Select list for calendar events.
const EVENT_SELECT: &str = "id,subject,start,end,location,isAllDay,organizer,attendees,webLink";
/// Ordering for message lists.
const MESSAGE_ORDER: &str = "receivedDateTime desc";
/// Ordering for event lists.
const EVENT_ORDER: &str = "start/dateTime";

/// Input fields declared by each action, for the unknown-key check.
const LIST_MESSAGE_FIELDS: &[&str] = &["folder", "limit", "unread_only"];
const SEARCH_MESSAGE_FIELDS: &[&str] = &["query", "limit"];
const READ_MESSAGE_FIELDS: &[&str] = &["message_id"];
const SEND_MAIL_FIELDS: &[&str] = &["to", "cc", "bcc", "subject", "body", "body_type"];
const LIST_EVENT_FIELDS: &[&str] = &["start", "end", "limit"];
const CREATE_EVENT_FIELDS: &[&str] = &[
    "subject",
    "start",
    "end",
    "time_zone",
    "location",
    "body",
    "attendees",
    "is_all_day",
];

/// Builds the live Outlook connector.
pub fn connector(token: &str) -> Option<Arc<dyn Connector>> {
    Some(Arc::new(OutlookConnector::new(token.to_string())))
}

/// An Outlook mail and calendar connection over Microsoft Graph.
pub struct OutlookConnector {
    token: String,
    api: OutlookApi,
}

impl OutlookConnector {
    /// Builds a connector that talks to the real Graph API.
    pub fn new(token: String) -> Self {
        // The host's one client constructor, so Graph is reached with the same
        // trust decision as every other route: a bare fallback would be back on
        // Android's platform verifier. A build that fails is kept as an error
        // the first call reports, rather than swapped for an unverified client.
        let client = crate::tls::client(REQUEST_TIMEOUT).ok();
        Self {
            token,
            api: OutlookApi::Live(client),
        }
    }

    /// Builds a connector over a supplied api, so tests need no network.
    pub fn with_api(token: String, api: OutlookApi) -> Self {
        Self { token, api }
    }
}

impl Connector for OutlookConnector {
    fn id(&self) -> &'static str {
        "outlook"
    }

    fn actions(&self) -> Vec<ConnectorAction> {
        vec![
            action(
                "outlook_list_messages",
                "List messages in a mail folder, newest first.",
                schema(
                    json!({
                        "folder": {
                            "type": "string",
                            "enum": ["inbox", "sentitems", "drafts", "archive", "deleteditems"],
                            "description": "Mail folder to list; the inbox when omitted.",
                        },
                        "limit": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 50,
                            "description": "Maximum messages to return, 1 to 50; 20 when omitted.",
                        },
                        "unread_only": {
                            "type": "boolean",
                            "description": "Only return unread messages; false when omitted.",
                        },
                    }),
                    &[],
                ),
                ActionEffect::Read,
            ),
            action(
                "outlook_search_messages",
                "Search the mailbox for messages matching a query.",
                schema(
                    json!({
                        "query": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 256,
                            "description": "Text to search for in the mailbox.",
                        },
                        "limit": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 50,
                            "description": "Maximum messages to return, 1 to 50; 20 when omitted.",
                        },
                    }),
                    &["query"],
                ),
                ActionEffect::Read,
            ),
            action(
                "outlook_read_message",
                "Read one message including its full body.",
                schema(
                    json!({
                        "message_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 2048,
                            "description": "Graph message id returned by a list or search action.",
                        },
                    }),
                    &["message_id"],
                ),
                ActionEffect::Read,
            ),
            action(
                "outlook_send_mail",
                "Send a new email message.",
                schema(
                    json!({
                        "to": {
                            "type": "array",
                            "items": {"type": "string", "format": "email"},
                            "minItems": 1,
                            "maxItems": 20,
                            "description": "Recipient email addresses, 1 to 20.",
                        },
                        "cc": {
                            "type": "array",
                            "items": {"type": "string", "format": "email"},
                            "maxItems": 20,
                            "description": "Carbon copy email addresses, up to 20.",
                        },
                        "bcc": {
                            "type": "array",
                            "items": {"type": "string", "format": "email"},
                            "maxItems": 20,
                            "description": "Blind carbon copy email addresses, up to 20.",
                        },
                        "subject": {
                            "type": "string",
                            "maxLength": 500,
                            "description": "Message subject, up to 500 characters; may be empty.",
                        },
                        "body": {
                            "type": "string",
                            "maxLength": 100000,
                            "description": "Message body, up to 100000 characters.",
                        },
                        "body_type": {
                            "type": "string",
                            "enum": ["text", "html"],
                            "description": "Body content type; plain text when omitted.",
                        },
                    }),
                    &["to", "subject", "body"],
                ),
                ActionEffect::Write,
            ),
            action(
                "outlook_list_events",
                "List calendar events, optionally within a UTC time range.",
                schema(
                    json!({
                        "start": {
                            "type": "string",
                            "description": "Range start as YYYY-MM-DDTHH:MM:SSZ; requires `end`.",
                        },
                        "end": {
                            "type": "string",
                            "description": "Range end as YYYY-MM-DDTHH:MM:SSZ; requires `start`.",
                        },
                        "limit": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 100,
                            "description": "Maximum events to return, 1 to 100; 25 when omitted.",
                        },
                    }),
                    &[],
                ),
                ActionEffect::Read,
            ),
            action(
                "outlook_create_event",
                "Create a calendar event.",
                schema(
                    json!({
                        "subject": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 500,
                            "description": "Event subject, 1 to 500 characters.",
                        },
                        "start": {
                            "type": "string",
                            "description": "Event start as YYYY-MM-DDTHH:MM:SSZ.",
                        },
                        "end": {
                            "type": "string",
                            "description": "Event end as YYYY-MM-DDTHH:MM:SSZ, after `start`.",
                        },
                        "time_zone": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 64,
                            "description": "Time zone for start and end; UTC when omitted.",
                        },
                        "location": {
                            "type": "string",
                            "maxLength": 500,
                            "description": "Event location, up to 500 characters.",
                        },
                        "body": {
                            "type": "string",
                            "maxLength": 50000,
                            "description": "Plain text event description, up to 50000 characters.",
                        },
                        "attendees": {
                            "type": "array",
                            "items": {"type": "string", "format": "email"},
                            "maxItems": 50,
                            "description": "Attendee email addresses, up to 50.",
                        },
                        "is_all_day": {
                            "type": "boolean",
                            "description": "Whether the event lasts all day; false when omitted.",
                        },
                    }),
                    &["subject", "start", "end"],
                ),
                ActionEffect::Write,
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
            let raw = self.send(&call).await?;
            shape(action, raw)
        })
    }

    /// Outlook tokens are revoked by the person in Microsoft account settings,
    /// and the app has no token-scoped revoke endpoint. There is nothing safe to
    /// call, so a successful local discard is all this can report.
    fn revoke<'a>(
        &'a self,
        _context: &'a ExecCtx,
    ) -> ConnectorFuture<'a, Result<(), ConnectorError>> {
        Box::pin(async { Ok(()) })
    }
}

impl OutlookConnector {
    /// Performs one validated call and returns the raw provider JSON.
    async fn send(&self, call: &Call) -> Result<Value, ConnectorError> {
        match &self.api {
            OutlookApi::Live(Some(client)) => {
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
                let response = request
                    .send()
                    .await
                    .map_err(|_| ConnectorError::Transport("network".to_string()))?;
                let status = response.status().as_u16();
                let body = response
                    .text()
                    .await
                    .map_err(|_| ConnectorError::Transport("network".to_string()))?;
                interpret(status, &body)
            }
            // No client was built, so no request can be made. The first call
            // reports a transport failure instead of sending unverified.
            OutlookApi::Live(None) => Err(ConnectorError::Transport("network".to_string())),
            OutlookApi::Fixed(fixed) => fixed.send(call),
        }
    }
}

/// Where requests go: the real API, or canned replies for tests.
pub(crate) enum OutlookApi {
    /// The host's verified client, or why it could not be built.
    Live(Option<reqwest::Client>),
    /// Canned replies, keyed by request line. No network.
    Fixed(FixedApi),
}

impl OutlookApi {
    /// Builds a test api from `(request line, status, body)` triples.
    pub(crate) fn fixed(replies: Vec<(&str, u16, Value)>) -> Self {
        Self::Fixed(FixedApi {
            replies: replies
                .into_iter()
                .map(|(request_line, status, body)| FixedReply {
                    request_line: request_line.to_string(),
                    status,
                    body,
                })
                .collect(),
            requests: std::sync::Mutex::new(Vec::new()),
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
                .iter()
                .map(|record| record.line.clone())
                .collect(),
        }
    }

    /// The request bodies this api received, in order.
    pub(crate) fn request_bodies(&self) -> Vec<Option<Value>> {
        match self {
            Self::Live(_) => Vec::new(),
            Self::Fixed(fixed) => fixed
                .requests
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .iter()
                .map(|record| record.body.clone())
                .collect(),
        }
    }
}

/// Canned replies and the requests they received.
pub(crate) struct FixedApi {
    replies: Vec<FixedReply>,
    requests: std::sync::Mutex<Vec<RecordedRequest>>,
}

struct FixedReply {
    request_line: String,
    status: u16,
    body: Value,
}

struct RecordedRequest {
    line: String,
    body: Option<Value>,
}

impl FixedApi {
    fn send(&self, call: &Call) -> Result<Value, ConnectorError> {
        let line = call.request_line();
        self.requests
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push(RecordedRequest {
                line: line.clone(),
                body: call.body.clone(),
            });

        let reply = self
            .replies
            .iter()
            .find(|reply| reply.request_line == line)
            .ok_or_else(|| ConnectorError::Provider {
                status: 0,
                message: "no canned response".to_string(),
            })?;
        interpret(reply.status, &reply.body.to_string())
    }
}

/// One validated request, before it becomes an HTTP request.
struct Call {
    method: reqwest::Method,
    path: String,
    query: Vec<(String, String)>,
    body: Option<Value>,
}

impl Call {
    fn get(path: String) -> Self {
        Self {
            method: reqwest::Method::GET,
            path,
            query: Vec::new(),
            body: None,
        }
    }

    fn post(path: String, body: Value) -> Self {
        Self {
            method: reqwest::Method::POST,
            path,
            query: Vec::new(),
            body: Some(body),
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

/// Builds one action with its effect.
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
        "outlook_list_messages" => plan_list_messages(input),
        "outlook_search_messages" => plan_search_messages(input),
        "outlook_read_message" => plan_read_message(input),
        "outlook_send_mail" => plan_send_mail(input),
        "outlook_list_events" => plan_list_events(input),
        "outlook_create_event" => plan_create_event(input),
        other => Err(ConnectorError::NotAllowed(other.to_string())),
    }
}

fn plan_list_messages(input: &Map<String, Value>) -> Result<Call, ConnectorError> {
    reject_unknown(input, LIST_MESSAGE_FIELDS)?;
    let folder = optional_folder(input)?;
    let limit = limit(input, 20, 1, 50)?;
    let unread_only = optional_bool(input, "unread_only", false)?;

    let mut query = vec![
        pair("$top", limit),
        pair("$select", MESSAGE_SELECT),
        pair("$orderby", MESSAGE_ORDER),
    ];
    if unread_only {
        query.push(pair("$filter", "isRead eq false"));
    }
    Ok(Call::get(format!("/me/mailFolders/{folder}/messages")).with_query(query))
}

fn plan_search_messages(input: &Map<String, Value>) -> Result<Call, ConnectorError> {
    reject_unknown(input, SEARCH_MESSAGE_FIELDS)?;
    let raw_query = required_string(input, "query")?;
    let query = raw_query.trim();
    if query.is_empty() {
        return Err(invalid("query", "must not be empty"));
    }
    if query.chars().count() > MAX_QUERY_LEN {
        return Err(invalid(
            "query",
            &format!("is longer than {MAX_QUERY_LEN} characters"),
        ));
    }
    let limit = limit(input, 20, 1, 50)?;

    // Graph's $search takes a quoted phrase, so embedded quotes and backslashes
    // must be escaped before the value is percent-encoded.
    let escaped = query.replace('\\', "\\\\").replace('"', "\\\"");
    let search = format!("\"{escaped}\"");
    let query = vec![
        pair("$search", search),
        pair("$top", limit),
        pair("$select", MESSAGE_SELECT),
    ];
    Ok(Call::get("/me/messages".to_string()).with_query(query))
}

fn plan_read_message(input: &Map<String, Value>) -> Result<Call, ConnectorError> {
    reject_unknown(input, READ_MESSAGE_FIELDS)?;
    let id = message_id(input)?;
    let query = vec![pair("$select", MESSAGE_DETAIL_SELECT)];
    Ok(Call::get(format!("/me/messages/{id}")).with_query(query))
}

fn plan_send_mail(input: &Map<String, Value>) -> Result<Call, ConnectorError> {
    reject_unknown(input, SEND_MAIL_FIELDS)?;
    let to = email_list(input, "to", 1, 20)?;
    let cc = optional_email_list(input, "cc", 20)?;
    let bcc = optional_email_list(input, "bcc", 20)?;
    let subject = required_string(input, "subject")?;
    if subject.chars().count() > MAX_SUBJECT_LEN {
        return Err(invalid(
            "subject",
            &format!("is longer than {MAX_SUBJECT_LEN} characters"),
        ));
    }
    let body = required_string(input, "body")?;
    if body.chars().count() > MAX_MAIL_BODY_LEN {
        return Err(invalid(
            "body",
            &format!("is longer than {MAX_MAIL_BODY_LEN} characters"),
        ));
    }
    let content_type = optional_body_type(input)?;

    let mut message = Map::new();
    message.insert("subject".to_string(), json!(subject));
    message.insert(
        "body".to_string(),
        json!({
            "contentType": content_type,
            "content": body,
        }),
    );
    message.insert("toRecipients".to_string(), recipients(&to));
    insert_nonempty_recipients(&mut message, "ccRecipients", cc);
    insert_nonempty_recipients(&mut message, "bccRecipients", bcc);

    Ok(Call::post(
        "/me/sendMail".to_string(),
        json!({
            "message": Value::Object(message),
            "saveToSentItems": true,
        }),
    ))
}

fn plan_list_events(input: &Map<String, Value>) -> Result<Call, ConnectorError> {
    reject_unknown(input, LIST_EVENT_FIELDS)?;
    let start = optional_utc(input, "start")?;
    let end = optional_utc(input, "end")?;
    let limit = limit(input, 25, 1, 100)?;
    let tail = vec![
        pair("$top", limit),
        pair("$select", EVENT_SELECT),
        pair("$orderby", EVENT_ORDER),
    ];

    match (start, end) {
        (Some(start), Some(end)) => {
            if start >= end {
                return Err(invalid("end", "must be after `start`"));
            }
            let mut query = vec![pair("startDateTime", start), pair("endDateTime", end)];
            query.extend(tail);
            Ok(Call::get("/me/calendarView".to_string()).with_query(query))
        }
        (None, None) => Ok(Call::get("/me/events".to_string()).with_query(tail)),
        (Some(_), None) => Err(invalid("end", "is required when `start` is provided")),
        (None, Some(_)) => Err(invalid("start", "is required when `end` is provided")),
    }
}

fn plan_create_event(input: &Map<String, Value>) -> Result<Call, ConnectorError> {
    reject_unknown(input, CREATE_EVENT_FIELDS)?;
    let subject = required_string(input, "subject")?;
    if subject.trim().is_empty() {
        return Err(invalid("subject", "must not be empty"));
    }
    if subject.chars().count() > MAX_SUBJECT_LEN {
        return Err(invalid(
            "subject",
            &format!("is longer than {MAX_SUBJECT_LEN} characters"),
        ));
    }
    let start = required_utc(input, "start")?;
    let end = required_utc(input, "end")?;
    if start >= end {
        return Err(invalid("end", "must be after `start`"));
    }
    let time_zone = optional_time_zone(input)?;
    let location = optional_string(input, "location")?;
    if let Some(location) = location {
        if location.chars().count() > MAX_LOCATION_LEN {
            return Err(invalid(
                "location",
                &format!("is longer than {MAX_LOCATION_LEN} characters"),
            ));
        }
    }
    let body = optional_string(input, "body")?;
    if let Some(body) = body {
        if body.chars().count() > MAX_EVENT_BODY_LEN {
            return Err(invalid(
                "body",
                &format!("is longer than {MAX_EVENT_BODY_LEN} characters"),
            ));
        }
    }
    let attendees = match input.get("attendees") {
        None => None,
        Some(_) => Some(email_list(input, "attendees", 0, 50)?),
    };
    let is_all_day = optional_bool(input, "is_all_day", false)?;

    let mut event = Map::new();
    event.insert("subject".to_string(), json!(subject));
    event.insert(
        "start".to_string(),
        json!({
            "dateTime": start.trim_end_matches('Z'),
            "timeZone": time_zone,
        }),
    );
    event.insert(
        "end".to_string(),
        json!({
            "dateTime": end.trim_end_matches('Z'),
            "timeZone": time_zone,
        }),
    );
    event.insert("isAllDay".to_string(), json!(is_all_day));
    if let Some(location) = location {
        event.insert("location".to_string(), json!({"displayName": location}));
    }
    if let Some(body) = body {
        event.insert(
            "body".to_string(),
            json!({
                "contentType": "Text",
                "content": body,
            }),
        );
    }
    if let Some(attendees) = attendees.filter(|list| !list.is_empty()) {
        event.insert("attendees".to_string(), attendees_payload(&attendees));
    }

    Ok(Call::post("/me/events".to_string(), Value::Object(event)))
}

fn pair(name: &str, value: impl ToString) -> (String, String) {
    (name.to_string(), value.to_string())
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

/// Reads an optional string field.
fn optional_string<'a>(
    input: &'a Map<String, Value>,
    field: &str,
) -> Result<Option<&'a str>, ConnectorError> {
    match input.get(field) {
        None => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        Some(_) => Err(invalid(field, "must be a string")),
    }
}

/// Reads an optional boolean with a default.
fn optional_bool(
    input: &Map<String, Value>,
    field: &str,
    default: bool,
) -> Result<bool, ConnectorError> {
    match input.get(field) {
        None => Ok(default),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(invalid(field, "must be a boolean")),
    }
}

/// Reads the optional mail folder, which is restricted to a static allow-list
/// so it can never become a path traversal.
fn optional_folder(input: &Map<String, Value>) -> Result<&'static str, ConnectorError> {
    let error = || {
        invalid(
            "folder",
            "must be one of `inbox`, `sentitems`, `drafts`, `archive`, `deleteditems`",
        )
    };
    match input.get("folder") {
        None => Ok("inbox"),
        Some(Value::String(folder)) => match folder.as_str() {
            "inbox" => Ok("inbox"),
            "sentitems" => Ok("sentitems"),
            "drafts" => Ok("drafts"),
            "archive" => Ok("archive"),
            "deleteditems" => Ok("deleteditems"),
            _ => Err(error()),
        },
        Some(_) => Err(error()),
    }
}

/// Reads the optional result limit.
fn limit(
    input: &Map<String, Value>,
    default: u64,
    min: u64,
    max: u64,
) -> Result<u64, ConnectorError> {
    match input.get("limit") {
        None => Ok(default),
        Some(Value::Number(number)) => match number.as_u64() {
            Some(value) if (min..=max).contains(&value) => Ok(value),
            _ => Err(invalid(
                "limit",
                &format!("must be an integer between {min} and {max}"),
            )),
        },
        Some(_) => Err(invalid(
            "limit",
            &format!("must be an integer between {min} and {max}"),
        )),
    }
}

/// Reads an optional UTC timestamp in the strict `YYYY-MM-DDTHH:MM:SSZ` form.
fn optional_utc(input: &Map<String, Value>, field: &str) -> Result<Option<String>, ConnectorError> {
    match input.get(field) {
        None => Ok(None),
        Some(Value::String(value)) => {
            if valid_utc(value) {
                Ok(Some(value.clone()))
            } else {
                Err(utc_error(field))
            }
        }
        Some(_) => Err(utc_error(field)),
    }
}

/// Reads a required UTC timestamp in the strict `YYYY-MM-DDTHH:MM:SSZ` form.
fn required_utc(input: &Map<String, Value>, field: &str) -> Result<String, ConnectorError> {
    match input.get(field) {
        None => Err(invalid(field, "is required")),
        Some(Value::String(value)) => {
            if valid_utc(value) {
                Ok(value.clone())
            } else {
                Err(utc_error(field))
            }
        }
        Some(_) => Err(utc_error(field)),
    }
}

fn utc_error(field: &str) -> ConnectorError {
    invalid(
        field,
        "must be a valid UTC timestamp formatted as YYYY-MM-DDTHH:MM:SSZ",
    )
}

/// Checks the strict `YYYY-MM-DDTHH:MM:SSZ` shape and calendar ranges.
fn valid_utc(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 20 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        match index {
            4 | 7 => {
                if *byte != b'-' {
                    return false;
                }
            }
            10 => {
                if *byte != b'T' {
                    return false;
                }
            }
            13 | 16 => {
                if *byte != b':' {
                    return false;
                }
            }
            19 => {
                if *byte != b'Z' {
                    return false;
                }
            }
            _ => {
                if !byte.is_ascii_digit() {
                    return false;
                }
            }
        }
    }
    let year: u32 = value[0..4].parse().unwrap_or(0);
    let month: u32 = value[5..7].parse().unwrap_or(0);
    let day: u32 = value[8..10].parse().unwrap_or(0);
    let hour: u32 = value[11..13].parse().unwrap_or(99);
    let minute: u32 = value[14..16].parse().unwrap_or(99);
    let second: u32 = value[17..19].parse().unwrap_or(99);

    year != 0
        && (1..=12).contains(&month)
        && day != 0
        && day <= days_in_month(year, month)
        && hour < 24
        && minute < 60
        && second < 60
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Reads the optional mail body type and maps it to Graph's casing.
fn optional_body_type(input: &Map<String, Value>) -> Result<&'static str, ConnectorError> {
    let error = || invalid("body_type", "must be one of `text`, `html`");
    match input.get("body_type") {
        None => Ok("Text"),
        Some(Value::String(value)) => match value.as_str() {
            "text" => Ok("Text"),
            "html" => Ok("HTML"),
            _ => Err(error()),
        },
        Some(_) => Err(error()),
    }
}

/// Reads the optional event time zone.
fn optional_time_zone(input: &Map<String, Value>) -> Result<String, ConnectorError> {
    let error = || {
        invalid(
            "time_zone",
            &format!("must be a string of 1 to {MAX_TIME_ZONE_LEN} characters"),
        )
    };
    match input.get("time_zone") {
        None => Ok("UTC".to_string()),
        Some(Value::String(value)) => {
            if value.trim().is_empty()
                || value.chars().count() > MAX_TIME_ZONE_LEN
                || value.chars().any(char::is_control)
            {
                Err(error())
            } else {
                Ok(value.clone())
            }
        }
        Some(_) => Err(error()),
    }
}

/// Reads a required, encoded message id.
///
/// Graph message ids are opaque base64url-like values that can contain `+`,
/// `=`, and `/`, so the id is percent-encoded as one path segment rather than
/// trusted as a path. Whitespace, control characters, and URLs are rejected so a
/// caller can never steer the request to another host or path.
fn message_id(input: &Map<String, Value>) -> Result<String, ConnectorError> {
    let value = required_string(input, "message_id")?;
    if value.is_empty() {
        return Err(invalid("message_id", "must not be empty"));
    }
    if value.chars().count() > MAX_ID_LEN {
        return Err(invalid(
            "message_id",
            &format!("is longer than {MAX_ID_LEN} characters"),
        ));
    }
    if value
        .chars()
        .any(|character| character.is_control() || character.is_whitespace())
    {
        return Err(invalid(
            "message_id",
            "must not contain whitespace or control characters",
        ));
    }
    if value.contains("://") || value.starts_with("//") {
        return Err(invalid("message_id", "must be an opaque id, not a URL"));
    }
    if value.chars().all(|character| character == '.') {
        return Err(invalid("message_id", "must not be a relative path segment"));
    }
    Ok(encode_path_segment(value))
}

/// Reads a required array of email addresses with a count range.
fn email_list(
    input: &Map<String, Value>,
    field: &str,
    min: usize,
    max: usize,
) -> Result<Vec<String>, ConnectorError> {
    let value = input
        .get(field)
        .ok_or_else(|| invalid(field, "is required"))?;
    let array_rule = if min == 0 {
        format!("must be an array of at most {max} email addresses")
    } else {
        format!("must be an array of {min} to {max} email addresses")
    };
    let count_rule = if min == 0 {
        format!("must contain at most {max} email addresses")
    } else {
        format!("must contain {min} to {max} email addresses")
    };
    let array = value
        .as_array()
        .ok_or_else(|| invalid(field, &array_rule))?;
    if array.len() < min || array.len() > max {
        return Err(invalid(field, &count_rule));
    }
    array
        .iter()
        .map(|item| match item {
            Value::String(raw) => normalize_email(raw).map_err(|reason| invalid(field, reason)),
            _ => Err(invalid(field, "must contain only email address strings")),
        })
        .collect()
}

/// Reads an optional array of email addresses with a count range.
fn optional_email_list(
    input: &Map<String, Value>,
    field: &str,
    max: usize,
) -> Result<Option<Vec<String>>, ConnectorError> {
    match input.get(field) {
        None => Ok(None),
        Some(_) => email_list(input, field, 0, max).map(Some),
    }
}

/// Trims and validates one email address.
fn normalize_email(raw: &str) -> Result<String, &'static str> {
    let error = "must contain a valid email address";
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_EMAIL_LEN {
        return Err(error);
    }
    if trimmed.chars().any(|character| {
        character.is_control()
            || character.is_whitespace()
            || matches!(character, '"' | '\'' | ',' | ';' | '<' | '>' | '(' | ')')
    }) {
        return Err(error);
    }
    let mut parts = trimmed.split('@');
    let local = parts.next().unwrap_or("");
    let domain = parts.next().unwrap_or("");
    if local.is_empty() || domain.is_empty() || parts.next().is_some() {
        return Err(error);
    }
    Ok(trimmed.to_string())
}

fn recipients(emails: &[String]) -> Value {
    Value::Array(
        emails
            .iter()
            .map(|email| json!({"emailAddress": {"address": email}}))
            .collect(),
    )
}

fn insert_nonempty_recipients(
    message: &mut Map<String, Value>,
    field: &str,
    emails: Option<Vec<String>>,
) {
    if let Some(emails) = emails.filter(|list| !list.is_empty()) {
        message.insert(field.to_string(), recipients(&emails));
    }
}

fn attendees_payload(emails: &[String]) -> Value {
    Value::Array(
        emails
            .iter()
            .map(|email| {
                json!({
                    "emailAddress": {"address": email},
                    "type": "required",
                })
            })
            .collect(),
    )
}

fn invalid(field: &str, reason: &str) -> ConnectorError {
    ConnectorError::InvalidInput(format!("`{field}` {reason}"))
}

/// Percent-encodes one path segment, leaving only the unreserved set intact.
fn encode_path_segment(value: &str) -> String {
    percent_encode(value)
}

/// Percent-encodes one query component, leaving only the unreserved set intact.
fn encode_query_component(value: &str) -> String {
    percent_encode(value)
}

fn percent_encode(value: &str) -> String {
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

/// Turns one provider response into a value or an error.
fn interpret(status: u16, body: &str) -> Result<Value, ConnectorError> {
    if (200..300).contains(&status) {
        if body.trim().is_empty() {
            return Ok(Value::Null);
        }
        return serde_json::from_str(body).map_err(|_| ConnectorError::Provider {
            status,
            message: "malformed provider response".to_string(),
        });
    }
    Err(provider_error(status, body))
}

/// Maps a failed status to the error the caller sees.
///
/// Only Graph's own `error.message` field is kept from the body, so a response
/// can never echo a credential through this path.
fn provider_error(status: u16, body: &str) -> ConnectorError {
    if status == 401 {
        return ConnectorError::AuthExpired;
    }
    let message = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("error")
                .and_then(|error| error.get("message"))
                .and_then(Value::as_str)
                .or_else(|| value.get("message").and_then(Value::as_str))
                .map(|message| {
                    truncate(message.trim(), MAX_ERROR_MESSAGE)
                        .trim()
                        .to_string()
                })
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

/// Maps the raw provider response to the trimmed action output.
fn shape(action: &str, raw: Value) -> Result<Value, ConnectorError> {
    match action {
        "outlook_list_messages" | "outlook_search_messages" => {
            Ok(json!({"messages": collection(&raw, map_message)?}))
        }
        "outlook_read_message" => map_read_message(&raw),
        "outlook_send_mail" => Ok(json!({"sent": true})),
        "outlook_list_events" => Ok(json!({"events": collection(&raw, map_event)?})),
        "outlook_create_event" => map_created_event(&raw),
        other => Err(ConnectorError::NotAllowed(other.to_string())),
    }
}

fn malformed() -> ConnectorError {
    ConnectorError::Provider {
        status: 200,
        message: "malformed provider response".to_string(),
    }
}

/// Extracts and trims the items of a Graph collection response.
fn collection(raw: &Value, map: fn(&Value) -> Value) -> Result<Vec<Value>, ConnectorError> {
    let items = raw
        .get("value")
        .and_then(Value::as_array)
        .ok_or_else(malformed)?;
    Ok(items
        .iter()
        .filter(|item| item.is_object())
        .map(map)
        .collect())
}

fn string_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn copy_string(value: &Value, source: &str, target: &str, out: &mut Map<String, Value>) {
    if let Some(text) = string_field(value, source) {
        out.insert(target.to_string(), json!(text));
    }
}

/// Maps a Graph email address holder to `{name, address}`.
fn map_email_address(container: &Value) -> Option<Value> {
    let email = container.get("emailAddress")?;
    let mut out = Map::new();
    if let Some(name) = string_field(email, "name") {
        out.insert("name".to_string(), json!(name));
    }
    if let Some(address) = string_field(email, "address") {
        out.insert("address".to_string(), json!(address));
    }
    Some(Value::Object(out))
}

fn map_recipients(value: &Value, source: &str, target: &str, out: &mut Map<String, Value>) {
    let Some(array) = value.get(source).and_then(Value::as_array) else {
        return;
    };
    let mapped: Vec<Value> = array.iter().filter_map(map_email_address).collect();
    out.insert(target.to_string(), Value::Array(mapped));
}

/// Maps the fields shared by list, search, and read message responses.
fn map_message(value: &Value) -> Value {
    let mut out = Map::new();
    copy_string(value, "id", "id", &mut out);
    copy_string(value, "subject", "subject", &mut out);
    if let Some(from) = value.get("from").and_then(map_email_address) {
        out.insert("from".to_string(), from);
    }
    map_recipients(value, "toRecipients", "to", &mut out);
    copy_string(value, "receivedDateTime", "receivedAt", &mut out);
    if let Some(is_read) = value.get("isRead").and_then(Value::as_bool) {
        out.insert("isRead".to_string(), json!(is_read));
    }
    copy_string(value, "bodyPreview", "preview", &mut out);
    copy_string(value, "webLink", "webLink", &mut out);
    Value::Object(out)
}

fn map_read_message(value: &Value) -> Result<Value, ConnectorError> {
    if !value.is_object() {
        return Err(malformed());
    }
    let mut out = match map_message(value) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    map_recipients(value, "ccRecipients", "cc", &mut out);
    if let Some(body) = value.get("body").and_then(Value::as_object) {
        let mut mapped = Map::new();
        if let Some(content_type) = body.get("contentType").and_then(Value::as_str) {
            mapped.insert("contentType".to_string(), json!(content_type));
        }
        if let Some(content) = body.get("content").and_then(Value::as_str) {
            mapped.insert("content".to_string(), json!(content));
        }
        out.insert("body".to_string(), Value::Object(mapped));
    }
    Ok(Value::Object(out))
}

fn map_event_time(value: &Value, key: &str, out: &mut Map<String, Value>) {
    let Some(parts) = value.get(key).and_then(Value::as_object) else {
        return;
    };
    let mut mapped = Map::new();
    if let Some(date_time) = parts.get("dateTime").and_then(Value::as_str) {
        mapped.insert("dateTime".to_string(), json!(date_time));
    }
    if let Some(time_zone) = parts.get("timeZone").and_then(Value::as_str) {
        mapped.insert("timeZone".to_string(), json!(time_zone));
    }
    out.insert(key.to_string(), Value::Object(mapped));
}

fn map_event(value: &Value) -> Value {
    let mut out = Map::new();
    copy_string(value, "id", "id", &mut out);
    copy_string(value, "subject", "subject", &mut out);
    map_event_time(value, "start", &mut out);
    map_event_time(value, "end", &mut out);
    if let Some(location) = value.get("location") {
        let name = location
            .as_str()
            .or_else(|| string_field(location, "displayName"));
        if let Some(name) = name {
            out.insert("location".to_string(), json!(name));
        }
    }
    if let Some(is_all_day) = value.get("isAllDay").and_then(Value::as_bool) {
        out.insert("isAllDay".to_string(), json!(is_all_day));
    }
    copy_string(value, "webLink", "webLink", &mut out);
    if let Some(organizer) = value.get("organizer").and_then(map_email_address) {
        out.insert("organizer".to_string(), organizer);
    }
    let attendee_count = value
        .get("attendees")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    out.insert("attendeeCount".to_string(), json!(attendee_count));
    Value::Object(out)
}

fn map_created_event(value: &Value) -> Result<Value, ConnectorError> {
    if !value.is_object() {
        return Err(malformed());
    }
    let mut out = Map::new();
    copy_string(value, "id", "id", &mut out);
    copy_string(value, "subject", "subject", &mut out);
    map_event_time(value, "start", &mut out);
    map_event_time(value, "end", &mut out);
    copy_string(value, "webLink", "webLink", &mut out);
    Ok(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connectors::policy::{self, ActionPolicy};

    const TOKEN: &str = "eyJ_test_outlook_token_value";

    fn context() -> ExecCtx {
        ExecCtx {
            account_id: "account".to_string(),
            request_id: "request".to_string(),
            deadline_ms: 0,
        }
    }

    fn fake(replies: Vec<(&str, u16, Value)>) -> OutlookConnector {
        OutlookConnector::with_api(TOKEN.to_string(), OutlookApi::fixed(replies))
    }

    /// Builds an expected request line with the same percent-encoding rules.
    fn line(method: &str, path: &str, query: &[(&str, &str)]) -> String {
        if query.is_empty() {
            return format!("{method} {path}");
        }
        let encoded = query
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
        format!("{method} {path}?{encoded}")
    }

    fn message_item() -> Value {
        json!({
            "id": "AAMk+AG==/msg",
            "subject": "Quarterly plan",
            "from": {"emailAddress": {"name": "Ada Lovelace", "address": "ada@example.com"}},
            "toRecipients": [
                {"emailAddress": {"name": "Grace Hopper", "address": "grace@example.com"}},
                {"emailAddress": {"name": "Alan Turing", "address": "alan@example.com"}}
            ],
            "receivedDateTime": "2026-01-02T03:04:05Z",
            "isRead": false,
            "bodyPreview": "Short preview text",
            "webLink": "https://outlook.office.com/mail/id/1",
            "@odata.etag": "drop-me"
        })
    }

    fn message_shape() -> Value {
        json!({
            "id": "AAMk+AG==/msg",
            "subject": "Quarterly plan",
            "from": {"name": "Ada Lovelace", "address": "ada@example.com"},
            "to": [
                {"name": "Grace Hopper", "address": "grace@example.com"},
                {"name": "Alan Turing", "address": "alan@example.com"}
            ],
            "receivedAt": "2026-01-02T03:04:05Z",
            "isRead": false,
            "preview": "Short preview text",
            "webLink": "https://outlook.office.com/mail/id/1"
        })
    }

    fn event_item() -> Value {
        json!({
            "id": "event-1",
            "subject": "Standup",
            "start": {"dateTime": "2026-03-04T09:00:00.0000000", "timeZone": "UTC"},
            "end": {"dateTime": "2026-03-04T09:30:00.0000000", "timeZone": "UTC"},
            "location": {"displayName": "Room 4"},
            "isAllDay": false,
            "organizer": {"emailAddress": {"name": "Ada Lovelace", "address": "ada@example.com"}},
            "attendees": [
                {"emailAddress": {"name": "Grace Hopper", "address": "grace@example.com"}},
                {"emailAddress": {"name": "Alan Turing", "address": "alan@example.com"}}
            ],
            "webLink": "https://outlook.office.com/calendar/item/1",
            "@odata.etag": "drop-me"
        })
    }

    fn event_shape() -> Value {
        json!({
            "id": "event-1",
            "subject": "Standup",
            "start": {"dateTime": "2026-03-04T09:00:00.0000000", "timeZone": "UTC"},
            "end": {"dateTime": "2026-03-04T09:30:00.0000000", "timeZone": "UTC"},
            "location": "Room 4",
            "isAllDay": false,
            "webLink": "https://outlook.office.com/calendar/item/1",
            "organizer": {"name": "Ada Lovelace", "address": "ada@example.com"},
            "attendeeCount": 2
        })
    }

    #[test]
    fn connector_builds_with_the_outlook_id() {
        let connector = connector(TOKEN).expect("outlook connector missing");
        assert_eq!(connector.id(), "outlook");
    }

    #[test]
    fn exposes_six_actions_with_expected_effects() {
        let connector = fake(Vec::new());
        assert_eq!(connector.id(), "outlook");
        let actions = connector.actions();
        let names: Vec<&str> = actions.iter().map(|action| action.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "outlook_list_messages",
                "outlook_search_messages",
                "outlook_read_message",
                "outlook_send_mail",
                "outlook_list_events",
                "outlook_create_event",
            ]
        );
        let effects: Vec<ActionEffect> = actions.iter().map(|action| action.effect).collect();
        assert_eq!(
            effects,
            vec![
                ActionEffect::Read,
                ActionEffect::Read,
                ActionEffect::Read,
                ActionEffect::Write,
                ActionEffect::Read,
                ActionEffect::Write,
            ]
        );
        for action in &actions {
            assert!(!action.description.is_empty(), "{}", action.name);
            assert!(action.description.len() <= 80, "{}", action.name);
        }
    }

    #[test]
    fn every_schema_is_a_closed_object_with_its_required_fields() {
        let connector = fake(Vec::new());
        let expected: [(&str, &[&str]); 6] = [
            ("outlook_list_messages", &[]),
            ("outlook_search_messages", &["query"]),
            ("outlook_read_message", &["message_id"]),
            ("outlook_send_mail", &["to", "subject", "body"]),
            ("outlook_list_events", &[]),
            ("outlook_create_event", &["subject", "start", "end"]),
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

    #[test]
    fn list_messages_plans_defaults_and_options() {
        let default_call = plan("outlook_list_messages", &json!({})).unwrap();
        assert_eq!(default_call.method, reqwest::Method::GET);
        assert_eq!(default_call.path, "/me/mailFolders/inbox/messages");
        assert_eq!(
            default_call.query,
            vec![
                pair("$top", 20),
                pair("$select", MESSAGE_SELECT),
                pair("$orderby", MESSAGE_ORDER),
            ]
        );

        let unread = plan(
            "outlook_list_messages",
            &json!({"folder": "sentitems", "limit": 5, "unread_only": true}),
        )
        .unwrap();
        assert_eq!(unread.method, reqwest::Method::GET);
        assert_eq!(unread.path, "/me/mailFolders/sentitems/messages");
        assert_eq!(
            unread.query,
            vec![
                pair("$top", 5),
                pair("$select", MESSAGE_SELECT),
                pair("$orderby", MESSAGE_ORDER),
                pair("$filter", "isRead eq false"),
            ]
        );

        for folder in ["inbox", "sentitems", "drafts", "archive", "deleteditems"] {
            let call = plan("outlook_list_messages", &json!({"folder": folder})).unwrap();
            assert_eq!(call.path, format!("/me/mailFolders/{folder}/messages"));
        }
        let erased = plan(
            "outlook_list_messages",
            &json!({"unread_only": false, "limit": 50}),
        )
        .unwrap();
        assert_eq!(erased.query.len(), 3);
    }

    #[tokio::test]
    async fn list_messages_maps_the_response_and_records_the_request() {
        let expected_line = line(
            "GET",
            "/me/mailFolders/inbox/messages",
            &[
                ("$top", "20"),
                ("$select", MESSAGE_SELECT),
                ("$orderby", MESSAGE_ORDER),
            ],
        );
        let connector = fake(vec![(
            &expected_line,
            200,
            json!({"value": [message_item(), {"id": "second", "subject": "No extras"}]}),
        )]);

        let value = connector
            .execute(&context(), "outlook_list_messages", json!({}))
            .await
            .unwrap();

        assert_eq!(
            value,
            json!({
                "messages": [
                    message_shape(),
                    {"id": "second", "subject": "No extras"}
                ]
            })
        );
        assert_eq!(connector.api.requests(), vec![expected_line]);
        assert_eq!(connector.api.request_bodies(), vec![None]);
    }

    #[test]
    fn search_plans_escaping_and_limits() {
        let call = plan(
            "outlook_search_messages",
            &json!({"query": "  cottage launch  "}),
        )
        .unwrap();
        assert_eq!(call.method, reqwest::Method::GET);
        assert_eq!(call.path, "/me/messages");
        assert_eq!(
            call.query,
            vec![
                pair("$search", "\"cottage launch\""),
                pair("$top", 20),
                pair("$select", MESSAGE_SELECT),
            ]
        );

        let escaped = plan(
            "outlook_search_messages",
            &json!({"query": "say \"hi\" \\ ok", "limit": 7}),
        )
        .unwrap();
        assert_eq!(
            escaped.query,
            vec![
                pair("$search", "\"say \\\"hi\\\" \\\\ ok\""),
                pair("$top", 7),
                pair("$select", MESSAGE_SELECT),
            ]
        );
        assert_eq!(
            escaped.request_line(),
            "GET /me/messages?%24search=%22say%20%5C%22hi%5C%22%20%5C%5C%20ok%22&%24top=7&%24select=id%2Csubject%2Cfrom%2CtoRecipients%2CreceivedDateTime%2CisRead%2CbodyPreview%2CwebLink"
        );
    }

    #[tokio::test]
    async fn search_messages_maps_the_response() {
        let expected_line = line(
            "GET",
            "/me/messages",
            &[
                ("$search", "\"quarterly\""),
                ("$top", "20"),
                ("$select", MESSAGE_SELECT),
            ],
        );
        let connector = fake(vec![(
            &expected_line,
            200,
            json!({"value": [message_item()]}),
        )]);

        let value = connector
            .execute(
                &context(),
                "outlook_search_messages",
                json!({"query": "quarterly"}),
            )
            .await
            .unwrap();

        assert_eq!(value, json!({"messages": [message_shape()]}));
        assert_eq!(connector.api.requests(), vec![expected_line]);
    }

    #[test]
    fn read_message_encodes_the_id_as_one_segment() {
        let call = plan(
            "outlook_read_message",
            &json!({"message_id": "AAMk+AG==/x"}),
        )
        .unwrap();
        assert_eq!(call.method, reqwest::Method::GET);
        assert_eq!(call.path, "/me/messages/AAMk%2BAG%3D%3D%2Fx");
        assert_eq!(call.query, vec![pair("$select", MESSAGE_DETAIL_SELECT)]);
        assert_eq!(
            call.request_line(),
            "GET /me/messages/AAMk%2BAG%3D%3D%2Fx?%24select=id%2Csubject%2Cfrom%2CtoRecipients%2CccRecipients%2CreceivedDateTime%2CisRead%2Cbody%2CwebLink"
        );
    }

    #[tokio::test]
    async fn read_message_maps_full_body_and_trims_absent_fields() {
        let expected_line = line(
            "GET",
            "/me/messages/AAMk%2BAG%3D%3D%2Fx",
            &[("$select", MESSAGE_DETAIL_SELECT)],
        );
        let full_connector = fake(vec![(&expected_line, 200, full_message())]);
        let value = full_connector
            .execute(
                &context(),
                "outlook_read_message",
                json!({"message_id": "AAMk+AG==/x"}),
            )
            .await
            .unwrap();
        assert_eq!(value, full_read_shape());
        assert_eq!(full_connector.api.requests(), vec![expected_line.clone()]);

        let sparse_line = line(
            "GET",
            "/me/messages/sparse",
            &[("$select", MESSAGE_DETAIL_SELECT)],
        );
        let sparse_connector = fake(vec![(
            &sparse_line,
            200,
            json!({"id": "sparse", "subject": "Only two fields"}),
        )]);
        let sparse = sparse_connector
            .execute(
                &context(),
                "outlook_read_message",
                json!({"message_id": "sparse"}),
            )
            .await
            .unwrap();
        assert_eq!(
            sparse,
            json!({"id": "sparse", "subject": "Only two fields"})
        );
    }

    fn full_message() -> Value {
        json!({
            "id": "AAMk+AG==/x",
            "subject": "Quarterly plan",
            "from": {"emailAddress": {"name": "Ada Lovelace", "address": "ada@example.com"}},
            "toRecipients": [
                {"emailAddress": {"name": "Grace Hopper", "address": "grace@example.com"}}
            ],
            "ccRecipients": [
                {"emailAddress": {"name": "Alan Turing", "address": "alan@example.com"}}
            ],
            "receivedDateTime": "2026-01-02T03:04:05Z",
            "isRead": true,
            "body": {"contentType": "html", "content": "<p>Hello</p>"},
            "webLink": "https://outlook.office.com/mail/id/1",
            "@odata.etag": "drop-me"
        })
    }

    fn full_read_shape() -> Value {
        json!({
            "id": "AAMk+AG==/x",
            "subject": "Quarterly plan",
            "from": {"name": "Ada Lovelace", "address": "ada@example.com"},
            "to": [{"name": "Grace Hopper", "address": "grace@example.com"}],
            "receivedAt": "2026-01-02T03:04:05Z",
            "isRead": true,
            "webLink": "https://outlook.office.com/mail/id/1",
            "cc": [{"name": "Alan Turing", "address": "alan@example.com"}],
            "body": {"contentType": "html", "content": "<p>Hello</p>"}
        })
    }

    #[test]
    fn send_mail_plans_plain_and_html_messages() {
        let plain = plan(
            "outlook_send_mail",
            &json!({
                "to": [" grace@example.com ", "alan@example.com"],
                "subject": "",
                "body": "Hello there"
            }),
        )
        .unwrap();
        assert_eq!(plain.method, reqwest::Method::POST);
        assert_eq!(plain.path, "/me/sendMail");
        assert!(plain.query.is_empty());
        assert_eq!(
            plain.body,
            Some(json!({
                "message": {
                    "subject": "",
                    "body": {"contentType": "Text", "content": "Hello there"},
                    "toRecipients": [
                        {"emailAddress": {"address": "grace@example.com"}},
                        {"emailAddress": {"address": "alan@example.com"}}
                    ]
                },
                "saveToSentItems": true
            }))
        );

        let html = plan(
            "outlook_send_mail",
            &json!({
                "to": ["grace@example.com"],
                "cc": ["ada@example.com"],
                "bcc": ["alan@example.com", "bob@example.com"],
                "subject": "HTML update",
                "body": "<b>Hello</b>",
                "body_type": "html"
            }),
        )
        .unwrap();
        assert_eq!(
            html.body,
            Some(json!({
                "message": {
                    "subject": "HTML update",
                    "body": {"contentType": "HTML", "content": "<b>Hello</b>"},
                    "toRecipients": [
                        {"emailAddress": {"address": "grace@example.com"}}
                    ],
                    "ccRecipients": [
                        {"emailAddress": {"address": "ada@example.com"}}
                    ],
                    "bccRecipients": [
                        {"emailAddress": {"address": "alan@example.com"}},
                        {"emailAddress": {"address": "bob@example.com"}}
                    ]
                },
                "saveToSentItems": true
            }))
        );

        let empty_cc = plan(
            "outlook_send_mail",
            &json!({
                "to": ["grace@example.com"],
                "cc": [],
                "subject": "No copies",
                "body": "Body"
            }),
        )
        .unwrap();
        let message = &empty_cc.body.as_ref().unwrap()["message"];
        assert!(message.get("ccRecipients").is_none());
        assert!(message.get("bccRecipients").is_none());
    }

    #[tokio::test]
    async fn send_mail_posts_the_body_and_reports_sent() {
        let connector = fake(vec![("POST /me/sendMail", 202, Value::Null)]);
        let value = connector
            .execute(
                &context(),
                "outlook_send_mail",
                json!({
                    "to": ["grace@example.com"],
                    "subject": "Hi",
                    "body": "<p>Hi</p>",
                    "body_type": "html"
                }),
            )
            .await
            .unwrap();

        assert_eq!(value, json!({"sent": true}));
        assert_eq!(connector.api.requests(), vec!["POST /me/sendMail"]);
        let bodies = connector.api.request_bodies();
        assert_eq!(bodies.len(), 1);
        assert_eq!(
            bodies[0],
            Some(json!({
                "message": {
                    "subject": "Hi",
                    "body": {"contentType": "HTML", "content": "<p>Hi</p>"},
                    "toRecipients": [{"emailAddress": {"address": "grace@example.com"}}]
                },
                "saveToSentItems": true
            }))
        );
    }

    #[test]
    fn list_events_plans_without_and_with_a_range() {
        let plain = plan("outlook_list_events", &json!({})).unwrap();
        assert_eq!(plain.method, reqwest::Method::GET);
        assert_eq!(plain.path, "/me/events");
        assert_eq!(
            plain.query,
            vec![
                pair("$top", 25),
                pair("$select", EVENT_SELECT),
                pair("$orderby", EVENT_ORDER),
            ]
        );

        let ranged = plan(
            "outlook_list_events",
            &json!({
                "start": "2026-03-01T00:00:00Z",
                "end": "2026-03-08T00:00:00Z",
                "limit": 100
            }),
        )
        .unwrap();
        assert_eq!(ranged.method, reqwest::Method::GET);
        assert_eq!(ranged.path, "/me/calendarView");
        assert_eq!(
            ranged.query,
            vec![
                pair("startDateTime", "2026-03-01T00:00:00Z"),
                pair("endDateTime", "2026-03-08T00:00:00Z"),
                pair("$top", 100),
                pair("$select", EVENT_SELECT),
                pair("$orderby", EVENT_ORDER),
            ]
        );
    }

    #[tokio::test]
    async fn list_events_maps_the_response_and_handles_sparse_events() {
        let expected_line = line(
            "GET",
            "/me/events",
            &[
                ("$top", "25"),
                ("$select", EVENT_SELECT),
                ("$orderby", EVENT_ORDER),
            ],
        );
        let connector = fake(vec![(
            &expected_line,
            200,
            json!({
                "value": [
                    event_item(),
                    {
                        "id": "event-2",
                        "subject": "Sparse",
                        "start": {"dateTime": "2026-03-05T10:00:00.0000000", "timeZone": "UTC"},
                        "end": {"dateTime": "2026-03-05T11:00:00.0000000", "timeZone": "UTC"}
                    }
                ],
                "@odata.nextLink": "drop-me"
            }),
        )]);

        let value = connector
            .execute(&context(), "outlook_list_events", json!({}))
            .await
            .unwrap();

        assert_eq!(
            value,
            json!({
                "events": [
                    event_shape(),
                    {
                        "id": "event-2",
                        "subject": "Sparse",
                        "start": {"dateTime": "2026-03-05T10:00:00.0000000", "timeZone": "UTC"},
                        "end": {"dateTime": "2026-03-05T11:00:00.0000000", "timeZone": "UTC"},
                        "attendeeCount": 0
                    }
                ]
            })
        );
        assert_eq!(connector.api.requests(), vec![expected_line]);
    }

    #[tokio::test]
    async fn list_events_ranged_request_is_recorded() {
        let expected_line = line(
            "GET",
            "/me/calendarView",
            &[
                ("startDateTime", "2026-03-01T00:00:00Z"),
                ("endDateTime", "2026-03-02T00:00:00Z"),
                ("$top", "10"),
                ("$select", EVENT_SELECT),
                ("$orderby", EVENT_ORDER),
            ],
        );
        let connector = fake(vec![(&expected_line, 200, json!({"value": []}))]);
        let value = connector
            .execute(
                &context(),
                "outlook_list_events",
                json!({
                    "start": "2026-03-01T00:00:00Z",
                    "end": "2026-03-02T00:00:00Z",
                    "limit": 10
                }),
            )
            .await
            .unwrap();

        assert_eq!(value, json!({"events": []}));
        assert_eq!(connector.api.requests(), vec![expected_line]);
    }

    #[test]
    fn create_event_plans_defaults_and_all_fields() {
        let minimal = plan(
            "outlook_create_event",
            &json!({
                "subject": "Standup",
                "start": "2026-03-04T09:00:00Z",
                "end": "2026-03-04T09:30:00Z"
            }),
        )
        .unwrap();
        assert_eq!(minimal.method, reqwest::Method::POST);
        assert_eq!(minimal.path, "/me/events");
        assert!(minimal.query.is_empty());
        assert_eq!(
            minimal.body,
            Some(json!({
                "subject": "Standup",
                "start": {"dateTime": "2026-03-04T09:00:00", "timeZone": "UTC"},
                "end": {"dateTime": "2026-03-04T09:30:00", "timeZone": "UTC"},
                "isAllDay": false
            }))
        );

        let full = plan(
            "outlook_create_event",
            &json!({
                "subject": "Planning",
                "start": "2026-03-04T09:00:00Z",
                "end": "2026-03-04T10:00:00Z",
                "time_zone": "Pacific Standard Time",
                "location": "Room 4",
                "body": "Bring notes",
                "attendees": [" grace@example.com ", "alan@example.com"],
                "is_all_day": true
            }),
        )
        .unwrap();
        assert_eq!(
            full.body,
            Some(json!({
                "subject": "Planning",
                "start": {"dateTime": "2026-03-04T09:00:00", "timeZone": "Pacific Standard Time"},
                "end": {"dateTime": "2026-03-04T10:00:00", "timeZone": "Pacific Standard Time"},
                "isAllDay": true,
                "location": {"displayName": "Room 4"},
                "body": {"contentType": "Text", "content": "Bring notes"},
                "attendees": [
                    {"emailAddress": {"address": "grace@example.com"}, "type": "required"},
                    {"emailAddress": {"address": "alan@example.com"}, "type": "required"}
                ]
            }))
        );
    }

    #[tokio::test]
    async fn create_event_posts_the_body_and_maps_the_created_event() {
        let response = json!({
            "id": "event-9",
            "subject": "Standup",
            "start": {"dateTime": "2026-03-04T09:00:00.0000000", "timeZone": "UTC"},
            "end": {"dateTime": "2026-03-04T09:30:00.0000000", "timeZone": "UTC"},
            "webLink": "https://outlook.office.com/calendar/item/9",
            "location": {"displayName": "ignored"},
            "attendees": []
        });
        let connector = fake(vec![("POST /me/events", 201, response)]);
        let value = connector
            .execute(
                &context(),
                "outlook_create_event",
                json!({
                    "subject": "Standup",
                    "start": "2026-03-04T09:00:00Z",
                    "end": "2026-03-04T09:30:00Z",
                    "location": "Room 4",
                    "attendees": ["grace@example.com"]
                }),
            )
            .await
            .unwrap();

        assert_eq!(
            value,
            json!({
                "id": "event-9",
                "subject": "Standup",
                "start": {"dateTime": "2026-03-04T09:00:00.0000000", "timeZone": "UTC"},
                "end": {"dateTime": "2026-03-04T09:30:00.0000000", "timeZone": "UTC"},
                "webLink": "https://outlook.office.com/calendar/item/9"
            })
        );
        assert_eq!(connector.api.requests(), vec!["POST /me/events"]);
        let bodies = connector.api.request_bodies();
        assert_eq!(
            bodies[0],
            Some(json!({
                "subject": "Standup",
                "start": {"dateTime": "2026-03-04T09:00:00", "timeZone": "UTC"},
                "end": {"dateTime": "2026-03-04T09:30:00", "timeZone": "UTC"},
                "isAllDay": false,
                "location": {"displayName": "Room 4"},
                "attendees": [
                    {"emailAddress": {"address": "grace@example.com"}, "type": "required"}
                ]
            }))
        );
    }

    #[tokio::test]
    async fn invalid_input_names_the_field_and_sends_nothing() {
        let long_subject = "s".repeat(501);
        let long_body = "b".repeat(100_001);
        let long_location = "l".repeat(501);
        let long_event_body = "e".repeat(50_001);
        let long_id = "i".repeat(2049);
        let long_query = "q".repeat(257);
        let long_zone = "z".repeat(65);
        let recipients_21: Vec<String> = (0..21).map(|i| format!("user{i}@example.com")).collect();
        let attendees_51: Vec<String> = (0..51).map(|i| format!("user{i}@example.com")).collect();

        let cases: Vec<(&str, Value, &str)> = vec![
            ("outlook_list_messages", json!([]), "input"),
            ("outlook_list_messages", json!({"extra": true}), "`extra`"),
            (
                "outlook_list_messages",
                json!({"folder": "junk"}),
                "`folder`",
            ),
            (
                "outlook_list_messages",
                json!({"folder": "inbox/../sentitems"}),
                "`folder`",
            ),
            ("outlook_list_messages", json!({"folder": 1}), "`folder`"),
            ("outlook_list_messages", json!({"limit": 0}), "`limit`"),
            ("outlook_list_messages", json!({"limit": 51}), "`limit`"),
            ("outlook_list_messages", json!({"limit": 2.5}), "`limit`"),
            ("outlook_list_messages", json!({"limit": "10"}), "`limit`"),
            (
                "outlook_list_messages",
                json!({"unread_only": "yes"}),
                "`unread_only`",
            ),
            ("outlook_search_messages", json!({}), "`query`"),
            (
                "outlook_search_messages",
                json!({"query": "   "}),
                "`query`",
            ),
            (
                "outlook_search_messages",
                json!({"query": long_query}),
                "`query`",
            ),
            ("outlook_search_messages", json!({"query": 5}), "`query`"),
            (
                "outlook_search_messages",
                json!({"query": "ok", "limit": 51}),
                "`limit`",
            ),
            (
                "outlook_search_messages",
                json!({"query": "ok", "extra": 1}),
                "`extra`",
            ),
            ("outlook_read_message", json!({}), "`message_id`"),
            (
                "outlook_read_message",
                json!({"message_id": ""}),
                "`message_id`",
            ),
            (
                "outlook_read_message",
                json!({"message_id": long_id}),
                "`message_id`",
            ),
            (
                "outlook_read_message",
                json!({"message_id": "has space"}),
                "`message_id`",
            ),
            (
                "outlook_read_message",
                json!({"message_id": "line\nbreak"}),
                "`message_id`",
            ),
            (
                "outlook_read_message",
                json!({"message_id": "https://evil.example/messages/1"}),
                "`message_id`",
            ),
            (
                "outlook_read_message",
                json!({"message_id": ".."}),
                "`message_id`",
            ),
            (
                "outlook_read_message",
                json!({"message_id": 12}),
                "`message_id`",
            ),
            (
                "outlook_read_message",
                json!({"message_id": "ok", "extra": true}),
                "`extra`",
            ),
            (
                "outlook_send_mail",
                json!({"subject": "s", "body": "b"}),
                "`to`",
            ),
            (
                "outlook_send_mail",
                json!({"to": [], "subject": "s", "body": "b"}),
                "`to`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["ok@example.com", 4], "subject": "s", "body": "b"}),
                "`to`",
            ),
            (
                "outlook_send_mail",
                json!({"to": recipients_21.clone(), "subject": "s", "body": "b"}),
                "`to`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["not-an-email"], "subject": "s", "body": "b"}),
                "`to`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["a@b@c"], "subject": "s", "body": "b"}),
                "`to`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["@example.com"], "subject": "s", "body": "b"}),
                "`to`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["user@"], "subject": "s", "body": "b"}),
                "`to`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["a b@example.com"], "subject": "s", "body": "b"}),
                "`to`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["a\"b@example.com"], "subject": "s", "body": "b"}),
                "`to`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["a\tb@example.com"], "subject": "s", "body": "b"}),
                "`to`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["ok@example.com"], "cc": ["bad"], "subject": "s", "body": "b"}),
                "`cc`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["ok@example.com"], "cc": recipients_21.clone(), "subject": "s", "body": "b"}),
                "`cc`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["ok@example.com"], "bcc": ["bad"], "subject": "s", "body": "b"}),
                "`bcc`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["ok@example.com"], "bcc": recipients_21, "subject": "s", "body": "b"}),
                "`bcc`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["ok@example.com"], "body": "b"}),
                "`subject`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["ok@example.com"], "subject": 1, "body": "b"}),
                "`subject`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["ok@example.com"], "subject": long_subject, "body": "b"}),
                "`subject`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["ok@example.com"], "subject": "s"}),
                "`body`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["ok@example.com"], "subject": "s", "body": 1}),
                "`body`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["ok@example.com"], "subject": "s", "body": long_body}),
                "`body`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["ok@example.com"], "subject": "s", "body": "b", "body_type": "markdown"}),
                "`body_type`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["ok@example.com"], "subject": "s", "body": "b", "body_type": 1}),
                "`body_type`",
            ),
            (
                "outlook_send_mail",
                json!({"to": ["ok@example.com"], "subject": "s", "body": "b", "extra": true}),
                "`extra`",
            ),
            (
                "outlook_list_events",
                json!({"start": "2026-03-01T00:00:00Z"}),
                "`end`",
            ),
            (
                "outlook_list_events",
                json!({"end": "2026-03-01T00:00:00Z"}),
                "`start`",
            ),
            (
                "outlook_list_events",
                json!({"start": "2026-03-01", "end": "2026-03-02T00:00:00Z"}),
                "`start`",
            ),
            (
                "outlook_list_events",
                json!({"start": "2026-03-01T00:00:00", "end": "2026-03-02T00:00:00Z"}),
                "`start`",
            ),
            (
                "outlook_list_events",
                json!({"start": "2026-03-01t00:00:00z", "end": "2026-03-02T00:00:00Z"}),
                "`start`",
            ),
            (
                "outlook_list_events",
                json!({"start": "2026-13-01T00:00:00Z", "end": "2026-03-02T00:00:00Z"}),
                "`start`",
            ),
            (
                "outlook_list_events",
                json!({"start": "2026-02-30T00:00:00Z", "end": "2026-03-02T00:00:00Z"}),
                "`start`",
            ),
            (
                "outlook_list_events",
                json!({"start": "2026-03-01T24:00:00Z", "end": "2026-03-02T00:00:00Z"}),
                "`start`",
            ),
            (
                "outlook_list_events",
                json!({"start": "2026-03-01T00:60:00Z", "end": "2026-03-02T00:00:00Z"}),
                "`start`",
            ),
            (
                "outlook_list_events",
                json!({"start": "2026-03-01T00:00:60Z", "end": "2026-03-02T00:00:00Z"}),
                "`start`",
            ),
            (
                "outlook_list_events",
                json!({"start": "2026-03-02T00:00:00Z", "end": "2026-03-01T00:00:00Z"}),
                "`end`",
            ),
            (
                "outlook_list_events",
                json!({"start": "2026-03-01T00:00:00Z", "end": "2026-03-01T00:00:00Z"}),
                "`end`",
            ),
            ("outlook_list_events", json!({"limit": 0}), "`limit`"),
            ("outlook_list_events", json!({"limit": 101}), "`limit`"),
            ("outlook_list_events", json!({"limit": 1.5}), "`limit`"),
            ("outlook_list_events", json!({"extra": true}), "`extra`"),
            (
                "outlook_create_event",
                json!({"start": "2026-03-01T00:00:00Z", "end": "2026-03-01T01:00:00Z"}),
                "`subject`",
            ),
            (
                "outlook_create_event",
                json!({"subject": "   ", "start": "2026-03-01T00:00:00Z", "end": "2026-03-01T01:00:00Z"}),
                "`subject`",
            ),
            (
                "outlook_create_event",
                json!({"subject": long_subject, "start": "2026-03-01T00:00:00Z", "end": "2026-03-01T01:00:00Z"}),
                "`subject`",
            ),
            (
                "outlook_create_event",
                json!({"subject": "s", "end": "2026-03-01T01:00:00Z"}),
                "`start`",
            ),
            (
                "outlook_create_event",
                json!({"subject": "s", "start": "not-a-date", "end": "2026-03-01T01:00:00Z"}),
                "`start`",
            ),
            (
                "outlook_create_event",
                json!({"subject": "s", "start": "2026-03-01T00:00:00Z"}),
                "`end`",
            ),
            (
                "outlook_create_event",
                json!({"subject": "s", "start": "2026-03-01T02:00:00Z", "end": "2026-03-01T01:00:00Z"}),
                "`end`",
            ),
            (
                "outlook_create_event",
                json!({"subject": "s", "start": "2026-03-01T00:00:00Z", "end": "2026-03-01T01:00:00Z", "time_zone": ""}),
                "`time_zone`",
            ),
            (
                "outlook_create_event",
                json!({"subject": "s", "start": "2026-03-01T00:00:00Z", "end": "2026-03-01T01:00:00Z", "time_zone": long_zone}),
                "`time_zone`",
            ),
            (
                "outlook_create_event",
                json!({"subject": "s", "start": "2026-03-01T00:00:00Z", "end": "2026-03-01T01:00:00Z", "time_zone": 5}),
                "`time_zone`",
            ),
            (
                "outlook_create_event",
                json!({"subject": "s", "start": "2026-03-01T00:00:00Z", "end": "2026-03-01T01:00:00Z", "location": long_location}),
                "`location`",
            ),
            (
                "outlook_create_event",
                json!({"subject": "s", "start": "2026-03-01T00:00:00Z", "end": "2026-03-01T01:00:00Z", "body": long_event_body}),
                "`body`",
            ),
            (
                "outlook_create_event",
                json!({"subject": "s", "start": "2026-03-01T00:00:00Z", "end": "2026-03-01T01:00:00Z", "attendees": attendees_51}),
                "`attendees`",
            ),
            (
                "outlook_create_event",
                json!({"subject": "s", "start": "2026-03-01T00:00:00Z", "end": "2026-03-01T01:00:00Z", "attendees": ["bad"]}),
                "`attendees`",
            ),
            (
                "outlook_create_event",
                json!({"subject": "s", "start": "2026-03-01T00:00:00Z", "end": "2026-03-01T01:00:00Z", "is_all_day": "true"}),
                "`is_all_day`",
            ),
            (
                "outlook_create_event",
                json!({"subject": "s", "start": "2026-03-01T00:00:00Z", "end": "2026-03-01T01:00:00Z", "extra": 1}),
                "`extra`",
            ),
        ];

        for (action, input, field) in cases {
            let connector = fake(Vec::new());
            match connector.execute(&context(), action, input).await {
                Err(ConnectorError::InvalidInput(message)) => {
                    assert!(
                        message.contains(field),
                        "{action}: expected {field} in {message}"
                    );
                }
                other => panic!("`{action}` with {field} returned {other:?}"),
            }
            assert!(connector.api.requests().is_empty(), "{action}");
        }
    }

    #[tokio::test]
    async fn an_unknown_action_is_not_allowed() {
        let connector = fake(Vec::new());
        let result = connector
            .execute(&context(), "outlook_delete_message", json!({}))
            .await;

        assert_eq!(
            result,
            Err(ConnectorError::NotAllowed(
                "outlook_delete_message".to_string()
            ))
        );
    }

    #[tokio::test]
    async fn a_revoked_token_is_reported_as_expired() {
        let connector = fake(vec![(
            "GET /me/mailFolders/inbox/messages?%24top=20&%24select=id%2Csubject%2Cfrom%2CtoRecipients%2CreceivedDateTime%2CisRead%2CbodyPreview%2CwebLink&%24orderby=receivedDateTime%20desc",
            401,
            json!({"error": {"code": "InvalidAuthenticationToken", "message": "Access token has expired."}}),
        )]);
        let result = connector
            .execute(&context(), "outlook_list_messages", json!({}))
            .await;

        assert_eq!(result, Err(ConnectorError::AuthExpired));
        let connector = fake(vec![(
            "POST /me/sendMail",
            401,
            json!({"error": {"message": "expired"}}),
        )]);
        assert_eq!(
            connector
                .execute(
                    &context(),
                    "outlook_send_mail",
                    json!({"to": ["a@example.com"], "subject": "s", "body": "b"})
                )
                .await,
            Err(ConnectorError::AuthExpired)
        );
    }

    #[tokio::test]
    async fn provider_errors_keep_status_and_trimmed_message_only() {
        let cases: [(&str, &str, u16, Value, Value); 4] = [
            (
                "outlook_list_messages",
                "GET /me/mailFolders/inbox/messages?%24top=20&%24select=id%2Csubject%2Cfrom%2CtoRecipients%2CreceivedDateTime%2CisRead%2CbodyPreview%2CwebLink&%24orderby=receivedDateTime%20desc",
                403,
                json!({"error": {"code": "ErrorAccessDenied", "message": "Access is denied. Check credentials and try again."}}),
                json!({}),
            ),
            (
                "outlook_read_message",
                "GET /me/messages/missing?%24select=id%2Csubject%2Cfrom%2CtoRecipients%2CccRecipients%2CreceivedDateTime%2CisRead%2Cbody%2CwebLink",
                404,
                json!({"error": {"code": "ErrorItemNotFound", "message": "The specified object was not found in the store."}}),
                json!({"message_id": "missing"}),
            ),
            (
                "outlook_list_events",
                "GET /me/events?%24top=25&%24select=id%2Csubject%2Cstart%2Cend%2Clocation%2CisAllDay%2Corganizer%2Cattendees%2CwebLink&%24orderby=start%2FdateTime",
                500,
                json!({"error": {"code": "InternalServerError", "message": "Something went wrong."}}),
                json!({}),
            ),
            (
                "outlook_create_event",
                "POST /me/events",
                503,
                json!({"error": {"message": format!("{} {}", "x".repeat(400), TOKEN)}}),
                json!({"subject": "s", "start": "2026-03-01T00:00:00Z", "end": "2026-03-01T01:00:00Z"}),
            ),
        ];

        for (action, line, status, body, input) in cases {
            let connector = fake(vec![(line, status, body)]);
            let error = connector
                .execute(&context(), action, input)
                .await
                .expect_err("status accepted");

            match &error {
                ConnectorError::Provider {
                    status: actual,
                    message,
                } => {
                    assert_eq!(*actual, status, "{action}");
                    assert!(!message.is_empty(), "{action}");
                    assert!(message.len() <= MAX_ERROR_MESSAGE, "{action}");
                    assert!(!message.contains(TOKEN), "{action}");
                }
                other => panic!("`{action}` returned {other:?}"),
            }
            assert!(!error.to_string().contains(TOKEN), "{action}");
        }
    }

    #[test]
    fn response_interpretation_handles_empty_malformed_and_missing_messages() {
        assert_eq!(interpret(202, ""), Ok(Value::Null));
        assert_eq!(interpret(204, "  "), Ok(Value::Null));
        assert_eq!(
            interpret(200, "not json"),
            Err(ConnectorError::Provider {
                status: 200,
                message: "malformed provider response".to_string(),
            })
        );
        assert_eq!(interpret(401, ""), Err(ConnectorError::AuthExpired));
        assert_eq!(
            interpret(500, "oops"),
            Err(ConnectorError::Provider {
                status: 500,
                message: "request failed".to_string(),
            })
        );
        assert_eq!(
            provider_error(
                400,
                &json!({"error": {"message": "  bad request  "}}).to_string()
            ),
            ConnectorError::Provider {
                status: 400,
                message: "bad request".to_string(),
            }
        );
        assert_eq!(
            provider_error(400, &json!({"message": "legacy"}).to_string()),
            ConnectorError::Provider {
                status: 400,
                message: "legacy".to_string(),
            }
        );
        let marker = "y".repeat(500);
        match provider_error(400, &json!({"error": {"message": marker}}).to_string()) {
            ConnectorError::Provider { message, .. } => {
                assert_eq!(message.len(), MAX_ERROR_MESSAGE)
            }
            other => panic!("{other:?}"),
        }
    }

    #[tokio::test]
    async fn malformed_success_shapes_become_provider_errors() {
        let events_line = line(
            "GET",
            "/me/events",
            &[
                ("$top", "25"),
                ("$select", EVENT_SELECT),
                ("$orderby", EVENT_ORDER),
            ],
        );
        let connector = fake(vec![(&events_line, 200, json!({"notValue": []}))]);
        match connector
            .execute(&context(), "outlook_list_events", json!({}))
            .await
        {
            Err(ConnectorError::Provider { status, message }) => {
                assert_eq!(status, 200);
                assert_eq!(message, "malformed provider response");
            }
            other => panic!("{other:?}"),
        }

        let read_line = line(
            "GET",
            "/me/messages/m1",
            &[("$select", MESSAGE_DETAIL_SELECT)],
        );
        let connector = fake(vec![(&read_line, 200, json!([1, 2, 3]))]);
        assert_eq!(
            connector
                .execute(
                    &context(),
                    "outlook_read_message",
                    json!({"message_id": "m1"})
                )
                .await,
            Err(ConnectorError::Provider {
                status: 200,
                message: "malformed provider response".to_string(),
            })
        );
    }

    #[tokio::test]
    async fn a_missing_client_is_a_transport_error() {
        let connector = OutlookConnector::with_api(TOKEN.to_string(), OutlookApi::Live(None));
        for (action, input) in [
            ("outlook_list_messages", json!({})),
            ("outlook_search_messages", json!({"query": "q"})),
            ("outlook_read_message", json!({"message_id": "m1"})),
            (
                "outlook_send_mail",
                json!({"to": ["a@example.com"], "subject": "s", "body": "b"}),
            ),
            ("outlook_list_events", json!({})),
            (
                "outlook_create_event",
                json!({"subject": "s", "start": "2026-03-01T00:00:00Z", "end": "2026-03-01T01:00:00Z"}),
            ),
        ] {
            assert_eq!(
                connector.execute(&context(), action, input).await,
                Err(ConnectorError::Transport("network".to_string())),
                "{action}"
            );
        }
    }

    #[tokio::test]
    async fn an_unexpected_request_is_reported_without_a_canned_reply() {
        let connector = fake(Vec::new());
        let error = connector
            .execute(&context(), "outlook_list_messages", json!({}))
            .await
            .expect_err("unexpected request accepted");
        assert_eq!(
            error,
            ConnectorError::Provider {
                status: 0,
                message: "no canned response".to_string(),
            }
        );
    }

    #[tokio::test]
    async fn revoke_is_a_local_no_op() {
        let connector = fake(Vec::new());
        assert_eq!(connector.revoke(&context()).await, Ok(()));
        assert!(connector.api.requests().is_empty());
    }

    #[test]
    fn the_actions_install_into_a_policy() {
        let connector = fake(Vec::new());
        let actions = connector.actions();
        let names: Vec<String> = actions.iter().map(|action| action.name.clone()).collect();
        let policy = ActionPolicy::new(names, true);

        for action in &actions {
            assert!(policy.is_allowed(&action.name), "{}", action.name);
            assert!(
                policy::qualify(connector.id(), &action.name).is_ok(),
                "{} is not a valid action segment",
                action.name
            );
        }
        assert!(!policy.is_allowed("outlook_delete_message"));
        assert!(policy.allows_write());
    }

    #[test]
    fn utc_timestamp_validation_is_strict() {
        assert!(valid_utc("2026-03-01T00:00:00Z"));
        assert!(valid_utc("2024-02-29T23:59:59Z"));
        assert!(!valid_utc("2025-02-29T00:00:00Z"));
        assert!(!valid_utc("2026-00-01T00:00:00Z"));
        assert!(!valid_utc("0000-01-01T00:00:00Z"));
        assert!(!valid_utc("2026-01-01T00:00:00+00:00"));
        assert!(!valid_utc("2026-01-01 00:00:00Z"));
        assert!(!valid_utc("2026-01-01T00:00:00"));
        assert!(!valid_utc("2026-01-01T00:00:00.000Z"));
        assert!(!valid_utc("2026-01-01T00:00:00z"));
    }

    #[test]
    fn optional_email_limit_errors_do_not_name_a_zero_minimum() {
        let attendees: Vec<String> = (0..51).map(|i| format!("user{i}@example.com")).collect();
        let input = json!({"attendees": attendees});
        let error = email_list(input.as_object().unwrap(), "attendees", 0, 50)
            .expect_err("too many attendees accepted");
        assert_eq!(
            error,
            ConnectorError::InvalidInput(
                "`attendees` must contain at most 50 email addresses".to_string()
            )
        );

        let input = json!({"attendees": "not-an-array"});
        let error = email_list(input.as_object().unwrap(), "attendees", 0, 50)
            .expect_err("non-array attendees accepted");
        assert_eq!(
            error,
            ConnectorError::InvalidInput(
                "`attendees` must be an array of at most 50 email addresses".to_string()
            )
        );
    }

    #[test]
    fn email_validation_trims_and_rejects_bad_addresses() {
        assert_eq!(
            normalize_email("  ada@example.com  "),
            Ok("ada@example.com".to_string())
        );
        for bad in [
            "",
            "   ",
            "ada",
            "@example.com",
            "ada@",
            "a@b@c",
            "a b@example.com",
            "a\"b@example.com",
            "a'b@example.com",
            "a<b@example.com",
            "a,b@example.com",
        ] {
            assert!(normalize_email(bad).is_err(), "{bad:?}");
        }
    }
}
