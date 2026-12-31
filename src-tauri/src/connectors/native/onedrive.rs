//! OneDrive, over the Microsoft Graph REST API.
//!
//! Six fixed actions: list a folder, search, read metadata, read text, upload
//! text, and create a folder. The token is supplied by the OAuth connect flow
//! and sent as a bearer credential; nothing here performs an OAuth flow.
//!
//! Every request goes through [`OnedriveApi`] so tests run without a network,
//! and no error carries the token, the headers, or a URL with a query string.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Map, Value};

use super::super::connector::{Connector, ConnectorFuture};
use super::super::types::{ActionEffect, ConnectorAction, ConnectorError, ExecCtx};

/// Base URL for the Microsoft Graph REST API.
const API_ROOT: &str = "https://graph.microsoft.com/v1.0";
/// Request timeout for one provider call.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// Media type accepted for JSON calls and sent for folder creation.
const ACCEPT_JSON: &str = "application/json";
/// Longest provider message kept in an error.
const MAX_ERROR_MESSAGE: usize = 300;
/// Longest item or folder ID accepted.
const MAX_ID_LEN: usize = 300;
/// Longest file or folder name accepted, in characters.
const MAX_NAME_LEN: usize = 255;
/// Longest search query accepted, in characters.
const MAX_QUERY_LEN: usize = 256;
/// Longest text accepted by the upload action, in bytes.
const MAX_CONTENT_BYTES: usize = 1_048_576;
/// Largest read window accepted by the text read action, in bytes.
const MAX_READ_BYTES: u64 = 1_048_576;
/// Default read window for the text read action, in bytes.
const DEFAULT_READ_BYTES: u64 = 262_144;

/// Input fields declared by each action, for the unknown-key check.
const LIST_FIELDS: &[&str] = &["folder_id", "limit"];
const SEARCH_FIELDS: &[&str] = &["query", "limit"];
const METADATA_FIELDS: &[&str] = &["item_id"];
const READ_FIELDS: &[&str] = &["item_id", "max_bytes"];
const UPLOAD_FIELDS: &[&str] = &["filename", "content", "folder_id"];
const CREATE_FOLDER_FIELDS: &[&str] = &["name", "folder_id"];

/// A OneDrive connection backed by a Microsoft Graph token.
pub struct OneDriveConnector {
    token: String,
    api: OnedriveApi,
}

impl OneDriveConnector {
    /// Builds a connector that talks to the real Graph API.
    pub fn new(token: String) -> Self {
        // The host's one client constructor, so Graph is reached with the same
        // trust decision as every other route: a bare fallback would be back on
        // Android's platform verifier. A build that fails is kept as an error
        // the first call reports, rather than swapped for an unverified client.
        let client = crate::tls::client(REQUEST_TIMEOUT).ok();
        Self {
            token,
            api: OnedriveApi::Live(client),
        }
    }

    /// Builds a connector over a supplied api, so tests need no network.
    pub fn with_api(token: String, api: OnedriveApi) -> Self {
        Self { token, api }
    }

    /// Performs one validated call.
    async fn send(&self, call: &Call) -> Result<Value, ConnectorError> {
        match &self.api {
            OnedriveApi::Live(Some(client)) => self.send_live(client, call).await,
            // No client was built, so no request can be made. The first call
            // reports a transport failure instead of sending unverified.
            OnedriveApi::Live(None) => Err(ConnectorError::Transport("network".to_string())),
            OnedriveApi::Fixed(fixed) => fixed.send(call, &self.token),
        }
    }

    async fn send_live(
        &self,
        client: &reqwest::Client,
        call: &Call,
    ) -> Result<Value, ConnectorError> {
        match &call.response {
            ResponseKind::Json => {
                let mut request = client
                    .request(call.method.clone(), format!("{API_ROOT}{}", call.path))
                    .timeout(REQUEST_TIMEOUT)
                    .header(
                        reqwest::header::AUTHORIZATION,
                        format!("Bearer {}", self.token),
                    )
                    .header(reqwest::header::ACCEPT, ACCEPT_JSON);
                if let Some(content_type) = call.content_type {
                    request = request.header(reqwest::header::CONTENT_TYPE, content_type);
                }
                if let Some(body) = &call.body {
                    request = request.body(body.clone());
                }

                // The error is deliberately dropped: its display includes the
                // URL, and a URL here carries a query string.
                let response = request
                    .send()
                    .await
                    .map_err(|_| ConnectorError::Transport("network".to_string()))?;
                let status = response.status().as_u16();
                let body = response
                    .text()
                    .await
                    .map_err(|_| ConnectorError::Transport("network".to_string()))?;
                interpret_json(status, &body)
            }
            ResponseKind::Content { item_id, max_bytes } => {
                // Graph answers this GET with a redirect to a pre-authenticated
                // content host. The default redirect policy follows it and, as
                // reqwest strips sensitive headers on a cross-host redirect,
                // the bearer token stays on Graph. A download URL is never put
                // into an error.
                let request = client
                    .request(call.method.clone(), format!("{API_ROOT}{}", call.path))
                    .timeout(REQUEST_TIMEOUT)
                    .header(
                        reqwest::header::AUTHORIZATION,
                        format!("Bearer {}", self.token),
                    );
                let mut response = request
                    .send()
                    .await
                    .map_err(|_| ConnectorError::Transport("network".to_string()))?;
                let status = response.status().as_u16();
                if !(200..300).contains(&status) {
                    let body = response
                        .text()
                        .await
                        .map_err(|_| ConnectorError::Transport("network".to_string()))?;
                    return Err(provider_error(status, &body));
                }

                // Read at most one byte past the window so a larger file is
                // detected without downloading the rest of it.
                let mut bytes = Vec::new();
                loop {
                    if bytes.len() > *max_bytes {
                        break;
                    }
                    match response.chunk().await {
                        Ok(Some(chunk)) => {
                            let remaining = max_bytes.saturating_add(1) - bytes.len();
                            let take = chunk.len().min(remaining);
                            bytes.extend_from_slice(&chunk[..take]);
                            if take < chunk.len() || bytes.len() > *max_bytes {
                                break;
                            }
                        }
                        Ok(None) => break,
                        Err(_) => {
                            return Err(ConnectorError::Transport("network".to_string()));
                        }
                    }
                }
                let truncated = bytes.len() > *max_bytes;
                if truncated {
                    bytes.truncate(*max_bytes);
                }
                Ok(content_value(item_id, bytes, truncated))
            }
        }
    }
}

impl Connector for OneDriveConnector {
    fn id(&self) -> &'static str {
        "onedrive"
    }

    fn actions(&self) -> Vec<ConnectorAction> {
        vec![
            action(
                "onedrive_list_folder",
                "List the direct children of a OneDrive folder, or the drive root when no folder is given.",
                schema(
                    json!({
                        "folder_id": {
                            "type": "string",
                            "description": "Folder item ID; omit to list the drive root.",
                            "minLength": 1,
                            "maxLength": MAX_ID_LEN,
                        },
                        "limit": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 100,
                            "default": 25,
                            "description": "Maximum number of entries to return, 1 to 100.",
                        },
                    }),
                    &[],
                ),
                ActionEffect::Read,
            ),
            action(
                "onedrive_search",
                "Search the drive for files and folders matching a query.",
                schema(
                    json!({
                        "query": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": MAX_QUERY_LEN,
                            "description": "Text to search for in the drive.",
                        },
                        "limit": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 50,
                            "default": 10,
                            "description": "Maximum number of results to return, 1 to 50.",
                        },
                    }),
                    &["query"],
                ),
                ActionEffect::Read,
            ),
            action(
                "onedrive_get_metadata",
                "Read one drive item's metadata by ID.",
                schema(
                    json!({
                        "item_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": MAX_ID_LEN,
                            "description": "Drive item ID.",
                        },
                    }),
                    &["item_id"],
                ),
                ActionEffect::Read,
            ),
            action(
                "onedrive_read_text",
                "Read a text file's content by item ID, up to a byte limit.",
                schema(
                    json!({
                        "item_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": MAX_ID_LEN,
                            "description": "Drive item ID of the text file.",
                        },
                        "max_bytes": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": MAX_READ_BYTES,
                            "default": DEFAULT_READ_BYTES,
                            "description": "Largest number of bytes to read, 1 to 1048576.",
                        },
                    }),
                    &["item_id"],
                ),
                ActionEffect::Read,
            ),
            action(
                "onedrive_upload_text",
                "Upload a plain-text file to OneDrive, replacing an existing file with the same name.",
                schema(
                    json!({
                        "filename": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": MAX_NAME_LEN,
                            "description": "File name to create or replace.",
                        },
                        "content": {
                            "type": "string",
                            "maxLength": MAX_CONTENT_BYTES,
                            "description": "UTF-8 text content to store.",
                        },
                        "folder_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": MAX_ID_LEN,
                            "description": "Parent folder item ID; omit for the drive root.",
                        },
                    }),
                    &["filename", "content"],
                ),
                ActionEffect::Write,
            ),
            action(
                "onedrive_create_folder",
                "Create a folder in OneDrive, renaming on a name conflict.",
                schema(
                    json!({
                        "name": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": MAX_NAME_LEN,
                            "description": "New folder name.",
                        },
                        "folder_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": MAX_ID_LEN,
                            "description": "Parent folder item ID; omit for the drive root.",
                        },
                    }),
                    &["name"],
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
            let value = self.send(&call).await?;
            trim_response(action, value)
        })
    }

    /// Graph access tokens are revoked by Microsoft at sign-out and the Graph
    /// API has no call-scoped revoke endpoint. There is nothing to call, so a
    /// successful local discard is all this can report.
    fn revoke<'a>(
        &'a self,
        _context: &'a ExecCtx,
    ) -> ConnectorFuture<'a, Result<(), ConnectorError>> {
        Box::pin(async { Ok(()) })
    }
}

/// Builds the OneDrive connector for the native registry.
pub fn connector(token: &str) -> Option<Arc<dyn Connector>> {
    Some(Arc::new(OneDriveConnector::new(token.to_string())))
}

/// Where requests go: the real API, or canned replies for tests.
pub(crate) enum OnedriveApi {
    /// The host's verified client, or `None` when it could not be built.
    Live(Option<reqwest::Client>),
    /// Canned replies, keyed by request line. No network.
    Fixed(FixedApi),
}

impl OnedriveApi {
    /// Builds a test api from `(request line, status, JSON body)` triples.
    pub(crate) fn fixed(replies: Vec<(&str, u16, Value)>) -> Self {
        Self::Fixed(FixedApi {
            replies: replies
                .into_iter()
                .map(|(request_line, status, body)| FixedReply {
                    request_line: request_line.to_string(),
                    status,
                    body: body.to_string().into_bytes(),
                })
                .collect(),
            requests: Mutex::new(Vec::new()),
        })
    }

    /// Builds a test api from `(request line, status, raw body)` triples.
    pub(crate) fn fixed_raw(replies: Vec<(&str, u16, Vec<u8>)>) -> Self {
        Self::Fixed(FixedApi {
            replies: replies
                .into_iter()
                .map(|(request_line, status, body)| FixedReply {
                    request_line: request_line.to_string(),
                    status,
                    body,
                })
                .collect(),
            requests: Mutex::new(Vec::new()),
        })
    }

    /// The requests this api received, in order.
    pub(crate) fn requests(&self) -> Vec<RecordedRequest> {
        match self {
            Self::Live(_) => Vec::new(),
            Self::Fixed(fixed) => fixed
                .requests
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clone(),
        }
    }
}

/// One request as the connector intended it, including the credential it adds.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct RecordedRequest {
    pub(crate) method: String,
    pub(crate) url: String,
    pub(crate) authorization: String,
    pub(crate) accept: Option<String>,
    pub(crate) content_type: Option<String>,
    pub(crate) body: Option<Vec<u8>>,
}

impl std::fmt::Debug for RecordedRequest {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Keep the credential out of any future debug print of a recorded
        // request; tests assert it directly, nobody needs it in a log.
        formatter
            .debug_struct("RecordedRequest")
            .field("method", &self.method)
            .field("url", &self.url)
            .field("authorization", &"<redacted>")
            .field("accept", &self.accept)
            .field("content_type", &self.content_type)
            .field("body", &self.body)
            .finish()
    }
}

/// Canned replies and the requests they received.
pub(crate) struct FixedApi {
    replies: Vec<FixedReply>,
    requests: Mutex<Vec<RecordedRequest>>,
}

struct FixedReply {
    request_line: String,
    status: u16,
    body: Vec<u8>,
}

impl FixedApi {
    fn send(&self, call: &Call, token: &str) -> Result<Value, ConnectorError> {
        let request_line = call.request_line();
        self.requests
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push(RecordedRequest {
                method: call.method.as_str().to_string(),
                url: format!("{API_ROOT}{}", call.path),
                authorization: format!("Bearer {token}"),
                accept: matches!(call.response, ResponseKind::Json)
                    .then(|| ACCEPT_JSON.to_string()),
                content_type: call.content_type.map(str::to_string),
                body: call.body.clone(),
            });

        let reply = self
            .replies
            .iter()
            .find(|reply| reply.request_line == request_line)
            .ok_or_else(|| ConnectorError::Provider {
                status: 0,
                message: "no canned response".to_string(),
            })?;
        // A zero status models a request that never reached the provider.
        if reply.status == 0 {
            return Err(ConnectorError::Transport("network".to_string()));
        }
        let text = String::from_utf8_lossy(&reply.body).into_owned();
        match &call.response {
            ResponseKind::Json => interpret_json(reply.status, &text),
            ResponseKind::Content { item_id, max_bytes } => {
                if !(200..300).contains(&reply.status) {
                    return Err(provider_error(reply.status, &text));
                }
                let truncated = reply.body.len() > *max_bytes;
                let bytes = if truncated {
                    reply.body[..*max_bytes].to_vec()
                } else {
                    reply.body.clone()
                };
                Ok(content_value(item_id, bytes, truncated))
            }
        }
    }
}

/// What shape the response takes once the status is accepted.
enum ResponseKind {
    /// JSON body, trimmed per action after decoding.
    Json,
    /// Raw content stream, capped at `max_bytes`.
    Content { item_id: String, max_bytes: usize },
}

/// One validated request, before it becomes an HTTP request.
struct Call {
    method: reqwest::Method,
    /// Path relative to the Graph base; includes any query string, which is
    /// fixed or built from a validated integer, never a supplied URL.
    path: String,
    body: Option<Vec<u8>>,
    content_type: Option<&'static str>,
    response: ResponseKind,
}

impl Call {
    fn get_json(path: String) -> Self {
        Self {
            method: reqwest::Method::GET,
            path,
            body: None,
            content_type: None,
            response: ResponseKind::Json,
        }
    }

    fn get_content(path: String, item_id: String, max_bytes: usize) -> Self {
        Self {
            method: reqwest::Method::GET,
            path,
            body: None,
            content_type: None,
            response: ResponseKind::Content { item_id, max_bytes },
        }
    }

    fn put_text(path: String, body: Vec<u8>) -> Self {
        Self {
            method: reqwest::Method::PUT,
            path,
            body: Some(body),
            content_type: Some("text/plain"),
            response: ResponseKind::Json,
        }
    }

    fn post_json(path: String, body: Vec<u8>) -> Self {
        Self {
            method: reqwest::Method::POST,
            path,
            body: Some(body),
            content_type: Some(ACCEPT_JSON),
            response: ResponseKind::Json,
        }
    }

    /// The request line used by the fake api. No credential is part of it.
    fn request_line(&self) -> String {
        format!("{} {}", self.method.as_str(), self.path)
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
        "onedrive_list_folder" => {
            reject_unknown(input, LIST_FIELDS)?;
            let folder_id = optional_id(input, "folder_id")?;
            let limit = optional_bounded_integer(input, "limit", 25, 1, 100)?;
            let path = match folder_id {
                Some(id) => format!(
                    "/me/drive/items/{}/children?$top={limit}",
                    encode_path_segment(&id)
                ),
                None => format!("/me/drive/root/children?$top={limit}"),
            };
            Ok(Call::get_json(path))
        }
        "onedrive_search" => {
            reject_unknown(input, SEARCH_FIELDS)?;
            let query = required_query(input, "query")?;
            let limit = optional_bounded_integer(input, "limit", 10, 1, 50)?;
            let path = format!(
                "/me/drive/root/search(q='{}')?$top={limit}",
                encode_search_text(&query)
            );
            Ok(Call::get_json(path))
        }
        "onedrive_get_metadata" => {
            reject_unknown(input, METADATA_FIELDS)?;
            let item_id = required_id(input, "item_id")?;
            Ok(Call::get_json(format!(
                "/me/drive/items/{}",
                encode_path_segment(&item_id)
            )))
        }
        "onedrive_read_text" => {
            reject_unknown(input, READ_FIELDS)?;
            let item_id = required_id(input, "item_id")?;
            let max_bytes = optional_bounded_integer(
                input,
                "max_bytes",
                DEFAULT_READ_BYTES,
                1,
                MAX_READ_BYTES,
            )?;
            let path = format!("/me/drive/items/{}/content", encode_path_segment(&item_id));
            Ok(Call::get_content(path, item_id, max_bytes as usize))
        }
        "onedrive_upload_text" => {
            reject_unknown(input, UPLOAD_FIELDS)?;
            let filename = required_name(input, "filename", false)?;
            let content = required_content(input, "content")?;
            let folder_id = optional_id(input, "folder_id")?;
            let encoded_name = encode_path_segment(&filename);
            let path = match folder_id {
                Some(id) => format!(
                    "/me/drive/items/{}:/{encoded_name}:/content",
                    encode_path_segment(&id)
                ),
                None => format!("/me/drive/root:/{encoded_name}:/content"),
            };
            Ok(Call::put_text(path, content.into_bytes()))
        }
        "onedrive_create_folder" => {
            reject_unknown(input, CREATE_FOLDER_FIELDS)?;
            let name = required_name(input, "name", true)?;
            let folder_id = optional_id(input, "folder_id")?;
            let path = match folder_id {
                Some(id) => format!("/me/drive/items/{}/children", encode_path_segment(&id)),
                None => "/me/drive/root/children".to_string(),
            };
            // OneDrive renames on conflict so a duplicate folder call cannot
            // overwrite or merge into an existing folder.
            let body = json!({
                "name": name,
                "folder": {},
                "@microsoft.graph.conflictBehavior": "rename",
            });
            let body = serde_json::to_vec(&body).map_err(|_| {
                ConnectorError::InvalidInput("could not encode request body".to_string())
            })?;
            Ok(Call::post_json(path, body))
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

/// Validates a required item or folder ID.
fn required_id(input: &Map<String, Value>, field: &str) -> Result<String, ConnectorError> {
    let value = required_string(input, field)?;
    validate_id(value, field)
}

/// Reads an optional item or folder ID.
fn optional_id(input: &Map<String, Value>, field: &str) -> Result<Option<String>, ConnectorError> {
    match input.get(field) {
        None => Ok(None),
        Some(Value::String(value)) => validate_id(value, field).map(Some),
        Some(_) => Err(invalid(field, "must be a string")),
    }
}

/// Checks one ID before it becomes a single URL path segment.
fn validate_id(value: &str, field: &str) -> Result<String, ConnectorError> {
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
        matches!(character, '/' | '?' | '#') || character.is_control() || character.is_whitespace()
    }) {
        return Err(invalid(
            field,
            "contains a character that is not allowed in an ID",
        ));
    }
    // A bare `.` or `..` segment would be resolved by URL normalization
    // before the request reaches Graph, so it is not a real item path.
    if value.chars().all(|character| character == '.') {
        return Err(invalid(field, "must not be a relative path segment"));
    }
    Ok(value.to_string())
}

/// Reads a required search query, trimming surrounding whitespace first.
fn required_query(input: &Map<String, Value>, field: &str) -> Result<String, ConnectorError> {
    let value = required_string(input, field)?;
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(invalid(field, "must not be empty"));
    }
    if trimmed.chars().count() > MAX_QUERY_LEN {
        return Err(invalid(
            field,
            &format!("is longer than {MAX_QUERY_LEN} characters"),
        ));
    }
    Ok(trimmed.to_string())
}

/// Validates a file or folder name.
fn required_name(
    input: &Map<String, Value>,
    field: &str,
    folder: bool,
) -> Result<String, ConnectorError> {
    let value = required_string(input, field)?;
    if value.is_empty() {
        return Err(invalid(field, "must not be empty"));
    }
    if value.trim() != value {
        return Err(invalid(
            field,
            "must not have leading or trailing whitespace",
        ));
    }
    if value.chars().count() > MAX_NAME_LEN {
        return Err(invalid(
            field,
            &format!("is longer than {MAX_NAME_LEN} characters"),
        ));
    }
    if value
        .chars()
        .any(|character| character == '/' || character == '\\')
    {
        return Err(invalid(field, "must not contain a path separator"));
    }
    if value.chars().any(char::is_control) {
        return Err(invalid(field, "must not contain control characters"));
    }
    if value.contains("..") {
        return Err(invalid(field, "must not contain `..`"));
    }
    // A colon is Graph's path delimiter in `/root:/name:/content`, so it is
    // refused even though percent-encoding could represent it.
    if value.contains(':') {
        return Err(invalid(field, "must not contain `:`"));
    }
    if folder && value.chars().all(|character| character == '.') {
        return Err(invalid(field, "must not be dot-only"));
    }
    Ok(value.to_string())
}

/// Reads the upload content as UTF-8 bytes.
fn required_content(input: &Map<String, Value>, field: &str) -> Result<String, ConnectorError> {
    let value = required_string(input, field)?;
    if value.len() > MAX_CONTENT_BYTES {
        return Err(invalid(
            field,
            &format!("is longer than {MAX_CONTENT_BYTES} bytes"),
        ));
    }
    Ok(value.to_string())
}

/// Reads an optional bounded integer field.
fn optional_bounded_integer(
    input: &Map<String, Value>,
    field: &str,
    default: u64,
    minimum: u64,
    maximum: u64,
) -> Result<u64, ConnectorError> {
    let error = || {
        invalid(
            field,
            &format!("must be an integer between {minimum} and {maximum}"),
        )
    };
    match input.get(field) {
        None => Ok(default),
        Some(Value::Number(number)) => match number.as_u64() {
            Some(value) if (minimum..=maximum).contains(&value) => Ok(value),
            _ => Err(error()),
        },
        Some(_) => Err(error()),
    }
}

fn invalid(field: &str, reason: &str) -> ConnectorError {
    ConnectorError::InvalidInput(format!("`{field}` {reason}"))
}

/// Percent-encodes one path segment, leaving the unreserved set intact.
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

/// Percent-encodes search text for OData, doubling single quotes as `''`.
///
/// The doubled quote is kept literal in the query because OData parses the
/// decoded text; every other reserved or non-ASCII character is percent-encoded.
fn encode_search_text(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for character in value.chars() {
        if character == '\'' {
            encoded.push_str("''");
        } else if character.is_ascii_alphanumeric() || matches!(character, '-' | '.' | '_' | '~') {
            encoded.push(character);
        } else {
            let mut buffer = [0u8; 4];
            for byte in character.encode_utf8(&mut buffer).bytes() {
                encoded.push_str(&format!("%{byte:02X}"));
            }
        }
    }
    encoded
}

/// Turns one provider JSON response into a value or an error.
fn interpret_json(status: u16, body: &str) -> Result<Value, ConnectorError> {
    if (200..300).contains(&status) {
        return serde_json::from_str(body).map_err(|_| malformed(status));
    }
    Err(provider_error(status, body))
}

fn malformed(status: u16) -> ConnectorError {
    ConnectorError::Provider {
        status,
        message: "malformed provider response".to_string(),
    }
}

/// Maps a failed status to the error the caller sees.
///
/// Only Graph's own `error.message` (or a flat `message`) is kept, so a
/// response can never echo a credential through this path.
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
                .map(|message| truncate(message.trim(), MAX_ERROR_MESSAGE))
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

/// Builds the text read result from already-capped bytes.
fn content_value(item_id: &str, bytes: Vec<u8>, truncated: bool) -> Value {
    let bytes_read = bytes.len();
    let content = String::from_utf8_lossy(&bytes).into_owned();
    json!({
        "item_id": item_id,
        "content": content,
        "truncated": truncated,
        "bytes_read": bytes_read,
    })
}

/// Trims a decoded provider response to the fields the action returns.
fn trim_response(action: &str, value: Value) -> Result<Value, ConnectorError> {
    match action {
        "onedrive_list_folder" | "onedrive_search" => trim_list_response(&value),
        "onedrive_get_metadata" => trim_metadata(&value),
        "onedrive_upload_text" => trim_upload(&value),
        "onedrive_create_folder" => trim_created_folder(&value),
        _ => Ok(value),
    }
}

/// Trims a collection response to `{ "items": [...] }`.
fn trim_list_response(value: &Value) -> Result<Value, ConnectorError> {
    let items = value
        .get("value")
        .and_then(Value::as_array)
        .ok_or_else(|| malformed(200))?;
    let trimmed: Vec<Value> = items.iter().filter_map(trim_list_item).collect();
    Ok(json!({ "items": trimmed }))
}

/// Trims one item in a list or search result.
fn trim_list_item(item: &Value) -> Option<Value> {
    let item = item.as_object()?;
    let mut out = Map::new();
    copy_fields(
        item,
        &mut out,
        &["id", "name", "size", "webUrl", "lastModifiedDateTime"],
    );
    copy_folder_file(item, &mut out);
    if let Some(remote) = item.get("remoteItem").filter(|value| !value.is_null()) {
        out.insert("remoteItem".to_string(), trim_remote_item(remote));
    }
    Some(Value::Object(out))
}

/// Trims one drive item's metadata.
fn trim_metadata(value: &Value) -> Result<Value, ConnectorError> {
    let item = value.as_object().ok_or_else(|| malformed(200))?;
    let mut out = Map::new();
    copy_fields(
        item,
        &mut out,
        &[
            "id",
            "name",
            "size",
            "webUrl",
            "createdDateTime",
            "lastModifiedDateTime",
        ],
    );
    copy_folder_file(item, &mut out);
    if let Some(parent) = item
        .get("parentReference")
        .filter(|value| value.is_object())
    {
        out.insert("parentReference".to_string(), trim_parent_reference(parent));
    }
    Ok(Value::Object(out))
}

/// Trims the drive item returned by a text upload.
fn trim_upload(value: &Value) -> Result<Value, ConnectorError> {
    let item = value.as_object().ok_or_else(|| malformed(200))?;
    let mut out = Map::new();
    copy_fields(
        item,
        &mut out,
        &["id", "name", "size", "webUrl", "lastModifiedDateTime"],
    );
    Ok(Value::Object(out))
}

/// Trims the folder item returned by folder creation.
fn trim_created_folder(value: &Value) -> Result<Value, ConnectorError> {
    let item = value.as_object().ok_or_else(|| malformed(200))?;
    let mut out = Map::new();
    copy_fields(item, &mut out, &["id", "name", "webId", "webUrl"]);
    if let Some(parent) = item
        .get("parentReference")
        .filter(|value| value.is_object())
    {
        out.insert("parentReference".to_string(), trim_parent_reference(parent));
    }
    Ok(Value::Object(out))
}

/// Copies the listed provider fields when present and non-null.
fn copy_fields(source: &Map<String, Value>, target: &mut Map<String, Value>, fields: &[&str]) {
    for field in fields {
        if let Some(value) = source.get(*field).filter(|value| !value.is_null()) {
            target.insert((*field).to_string(), value.clone());
        }
    }
}

/// Copies only the useful subset of a `folder` or `file` facet.
fn copy_folder_file(source: &Map<String, Value>, target: &mut Map<String, Value>) {
    if let Some(folder) = source.get("folder").and_then(Value::as_object) {
        let mut trimmed = Map::new();
        if let Some(count) = folder.get("childCount").filter(|value| !value.is_null()) {
            trimmed.insert("childCount".to_string(), count.clone());
        }
        target.insert("folder".to_string(), Value::Object(trimmed));
    }
    if let Some(file) = source.get("file").and_then(Value::as_object) {
        let mut trimmed = Map::new();
        if let Some(mime) = file.get("mimeType").filter(|value| !value.is_null()) {
            trimmed.insert("mimeType".to_string(), mime.clone());
        }
        target.insert("file".to_string(), Value::Object(trimmed));
    }
}

/// Keeps only the useful `remoteItem` markers.
fn trim_remote_item(value: &Value) -> Value {
    let Some(remote) = value.as_object() else {
        return json!({});
    };
    let mut out = Map::new();
    copy_fields(remote, &mut out, &["id", "name", "size", "webUrl"]);
    Value::Object(out)
}

/// Keeps only the useful `parentReference` fields.
fn trim_parent_reference(value: &Value) -> Value {
    let Some(parent) = value.as_object() else {
        return json!({});
    };
    let mut out = Map::new();
    copy_fields(parent, &mut out, &["driveId", "id", "path", "name"]);
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "graph_test_token_value";

    fn context() -> ExecCtx {
        ExecCtx {
            account_id: "account".to_string(),
            request_id: "request".to_string(),
            deadline_ms: 0,
        }
    }

    fn test_connector(replies: Vec<(&str, u16, Value)>) -> OneDriveConnector {
        OneDriveConnector::with_api(TOKEN.to_string(), OnedriveApi::fixed(replies))
    }

    fn raw_connector(replies: Vec<(&str, u16, Vec<u8>)>) -> OneDriveConnector {
        OneDriveConnector::with_api(TOKEN.to_string(), OnedriveApi::fixed_raw(replies))
    }

    #[tokio::test]
    async fn exposes_six_actions_and_connects_as_onedrive() {
        let connector =
            OneDriveConnector::with_api(TOKEN.to_string(), OnedriveApi::fixed(Vec::new()));
        assert_eq!(connector.id(), "onedrive");
        assert_eq!(connector.revoke(&context()).await, Ok(()));

        let built = super::connector("token").expect("onedrive connector");
        assert_eq!(built.id(), "onedrive");

        let actions = connector.actions();
        let names: Vec<String> = actions.iter().map(|action| action.name.clone()).collect();
        assert_eq!(
            names,
            vec![
                "onedrive_list_folder",
                "onedrive_search",
                "onedrive_get_metadata",
                "onedrive_read_text",
                "onedrive_upload_text",
                "onedrive_create_folder",
            ]
        );
        let expected_effects: [(&str, ActionEffect); 6] = [
            ("onedrive_list_folder", ActionEffect::Read),
            ("onedrive_search", ActionEffect::Read),
            ("onedrive_get_metadata", ActionEffect::Read),
            ("onedrive_read_text", ActionEffect::Read),
            ("onedrive_upload_text", ActionEffect::Write),
            ("onedrive_create_folder", ActionEffect::Write),
        ];
        let expected_required: [(&str, &[&str]); 6] = [
            ("onedrive_list_folder", &[]),
            ("onedrive_search", &["query"]),
            ("onedrive_get_metadata", &["item_id"]),
            ("onedrive_read_text", &["item_id"]),
            ("onedrive_upload_text", &["filename", "content"]),
            ("onedrive_create_folder", &["name"]),
        ];

        for (index, action) in actions.iter().enumerate() {
            assert!(!action.description.is_empty(), "{}", action.name);
            assert_eq!(action.effect, expected_effects[index].1, "{}", action.name);
            assert_eq!(
                action.input_schema["type"],
                json!("object"),
                "{}",
                action.name
            );
            assert!(
                action.input_schema["properties"].is_object(),
                "{}",
                action.name
            );
            assert_eq!(
                action.input_schema["additionalProperties"],
                json!(false),
                "{}",
                action.name
            );
            let required: Vec<&str> = action.input_schema["required"]
                .as_array()
                .unwrap_or_else(|| panic!("`{}` has no required list", action.name))
                .iter()
                .filter_map(Value::as_str)
                .collect();
            assert_eq!(required, expected_required[index].1, "{}", action.name);
        }
    }

    #[tokio::test]
    async fn list_folder_builds_the_path_and_trims_items() {
        let root_body = json!({
            "value": [
                {
                    "id": "i1",
                    "name": "Doc.txt",
                    "size": 12,
                    "webUrl": "https://example.test/doc",
                    "lastModifiedDateTime": "2026-01-02T03:04:05Z",
                    "folder": {"childCount": 3, "extra": "drop"},
                    "parentReference": {"id": "parent"}
                },
                {
                    "id": "i2",
                    "name": "Remote",
                    "file": {"mimeType": "text/plain", "hashes": {}},
                    "remoteItem": {
                        "id": "r1",
                        "name": "Remote",
                        "size": 9,
                        "webUrl": "https://remote.test/item",
                        "parentReference": {}
                    }
                }
            ]
        });
        let root_line = "GET /me/drive/root/children?$top=25";
        let connector = test_connector(vec![(root_line, 200, root_body)]);
        let value = connector
            .execute(&context(), "onedrive_list_folder", json!({}))
            .await
            .unwrap();

        assert_eq!(
            value,
            json!({
                "items": [
                    {
                        "id": "i1",
                        "name": "Doc.txt",
                        "size": 12,
                        "webUrl": "https://example.test/doc",
                        "lastModifiedDateTime": "2026-01-02T03:04:05Z",
                        "folder": {"childCount": 3}
                    },
                    {
                        "id": "i2",
                        "name": "Remote",
                        "file": {"mimeType": "text/plain"},
                        "remoteItem": {
                            "id": "r1",
                            "name": "Remote",
                            "size": 9,
                            "webUrl": "https://remote.test/item"
                        }
                    }
                ]
            })
        );
        let requests = connector.api.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].method, "GET");
        assert_eq!(
            requests[0].url,
            format!("{API_ROOT}/me/drive/root/children?$top=25")
        );
        assert_eq!(requests[0].authorization, format!("Bearer {TOKEN}"));
        let debug = format!("{:?}", requests[0]);
        assert!(debug.contains("<redacted>"), "{debug}");
        assert!(!debug.contains(TOKEN), "{debug}");
        assert_eq!(requests[0].accept.as_deref(), Some("application/json"));
        assert_eq!(requests[0].content_type, None);
        assert_eq!(requests[0].body, None);

        let folder_line = "GET /me/drive/items/folder%21id/children?$top=2";
        let connector = test_connector(vec![(folder_line, 200, json!({"value": []}))]);
        let value = connector
            .execute(
                &context(),
                "onedrive_list_folder",
                json!({"folder_id": "folder!id", "limit": 2}),
            )
            .await
            .unwrap();
        assert_eq!(value, json!({"items": []}));
        assert_eq!(
            connector.api.requests()[0].url,
            format!("{API_ROOT}/me/drive/items/folder%21id/children?$top=2")
        );
    }

    #[tokio::test]
    async fn search_and_metadata_encode_and_trim_their_responses() {
        let search_line = "GET /me/drive/root/search(q='quarterly%20''26%20report')?$top=5";
        let search_body = json!({
            "value": [
                {
                    "id": "s1",
                    "name": "quarterly report.txt",
                    "size": 7,
                    "file": {"mimeType": "text/plain"},
                    "parentReference": {"id": "drop"}
                }
            ],
            "@odata.count": 1
        });
        let connector = test_connector(vec![(search_line, 200, search_body)]);
        let value = connector
            .execute(
                &context(),
                "onedrive_search",
                json!({"query": "  quarterly '26 report  ", "limit": 5}),
            )
            .await
            .unwrap();
        assert_eq!(
            value,
            json!({
                "items": [{
                    "id": "s1",
                    "name": "quarterly report.txt",
                    "size": 7,
                    "file": {"mimeType": "text/plain"}
                }]
            })
        );
        let requests = connector.api.requests();
        assert_eq!(requests[0].authorization, format!("Bearer {TOKEN}"));
        assert_eq!(
            requests[0].url,
            format!("{API_ROOT}/me/drive/root/search(q='quarterly%20''26%20report')?$top=5")
        );

        let metadata_line = "GET /me/drive/items/item%211";
        let metadata_body = json!({
            "id": "item!1",
            "name": "Report.txt",
            "size": 42,
            "webUrl": "https://example.test/report",
            "createdDateTime": "2026-01-01T00:00:00Z",
            "lastModifiedDateTime": "2026-01-02T00:00:00Z",
            "folder": {"childCount": 0},
            "file": {"mimeType": "text/plain"},
            "parentReference": {
                "driveId": "d1",
                "id": "p1",
                "path": "/drive/root:",
                "name": "root",
                "shareId": "drop"
            },
            "@microsoft.graph.downloadUrl": "https://download.test/secret",
            "shared": {}
        });
        let connector = test_connector(vec![(metadata_line, 200, metadata_body)]);
        let value = connector
            .execute(
                &context(),
                "onedrive_get_metadata",
                json!({"item_id": "item!1"}),
            )
            .await
            .unwrap();
        assert_eq!(
            value,
            json!({
                "id": "item!1",
                "name": "Report.txt",
                "size": 42,
                "webUrl": "https://example.test/report",
                "createdDateTime": "2026-01-01T00:00:00Z",
                "lastModifiedDateTime": "2026-01-02T00:00:00Z",
                "folder": {"childCount": 0},
                "file": {"mimeType": "text/plain"},
                "parentReference": {
                    "driveId": "d1",
                    "id": "p1",
                    "path": "/drive/root:",
                    "name": "root"
                }
            })
        );
        assert_eq!(
            connector.api.requests()[0].url,
            format!("{API_ROOT}/me/drive/items/item%211")
        );
    }

    #[tokio::test]
    async fn read_text_caps_bytes_and_reports_truncation() {
        let line = "GET /me/drive/items/item%211/content";

        let connector = raw_connector(vec![(line, 200, b"hello world".to_vec())]);
        let value = connector
            .execute(
                &context(),
                "onedrive_read_text",
                json!({"item_id": "item!1", "max_bytes": 5}),
            )
            .await
            .unwrap();
        assert_eq!(
            value,
            json!({
                "item_id": "item!1",
                "content": "hello",
                "truncated": true,
                "bytes_read": 5
            })
        );
        let requests = connector.api.requests();
        assert_eq!(requests[0].method, "GET");
        assert_eq!(
            requests[0].url,
            format!("{API_ROOT}/me/drive/items/item%211/content")
        );
        assert_eq!(requests[0].authorization, format!("Bearer {TOKEN}"));
        assert_eq!(requests[0].accept, None);
        assert_eq!(requests[0].body, None);

        let connector = raw_connector(vec![(line, 200, b"hello".to_vec())]);
        let value = connector
            .execute(
                &context(),
                "onedrive_read_text",
                json!({"item_id": "item!1", "max_bytes": 5}),
            )
            .await
            .unwrap();
        assert_eq!(
            value,
            json!({
                "item_id": "item!1",
                "content": "hello",
                "truncated": false,
                "bytes_read": 5
            })
        );

        let connector = raw_connector(vec![(line, 200, vec![0xff, b'a', 0xfe])]);
        let value = connector
            .execute(
                &context(),
                "onedrive_read_text",
                json!({"item_id": "item!1"}),
            )
            .await
            .unwrap();
        assert_eq!(
            value,
            json!({
                "item_id": "item!1",
                "content": "\u{fffd}a\u{fffd}",
                "truncated": false,
                "bytes_read": 3
            })
        );

        // Truncating inside a multi-byte character still yields lossy UTF-8
        // and counts the stored bytes, not characters.
        let connector = raw_connector(vec![(line, 200, "éx".as_bytes().to_vec())]);
        let value = connector
            .execute(
                &context(),
                "onedrive_read_text",
                json!({"item_id": "item!1", "max_bytes": 1}),
            )
            .await
            .unwrap();
        assert_eq!(
            value,
            json!({
                "item_id": "item!1",
                "content": "\u{fffd}",
                "truncated": true,
                "bytes_read": 1
            })
        );

        let connector = raw_connector(vec![(
            line,
            401,
            br#"{"error":{"code":"InvalidAuthenticationToken","message":"Token expired."}}"#
                .to_vec(),
        )]);
        let error = connector
            .execute(
                &context(),
                "onedrive_read_text",
                json!({"item_id": "item!1"}),
            )
            .await
            .unwrap_err();
        assert_eq!(error, ConnectorError::AuthExpired);
        assert!(!error.to_string().contains(TOKEN));

        let connector = raw_connector(vec![(
            line,
            404,
            br#"{"error":{"code":"itemNotFound","message":"Item not found."}}"#.to_vec(),
        )]);
        let error = connector
            .execute(
                &context(),
                "onedrive_read_text",
                json!({"item_id": "item!1"}),
            )
            .await
            .unwrap_err();
        assert_eq!(
            error,
            ConnectorError::Provider {
                status: 404,
                message: "Item not found.".to_string()
            }
        );
        assert!(!error.to_string().contains(TOKEN));
    }

    #[tokio::test]
    async fn upload_and_create_folder_send_expected_methods_bodies_and_trim_responses() {
        let upload_root = "PUT /me/drive/root:/notes%201%272.txt:/content";
        let upload_body = json!({
            "id": "up1",
            "name": "notes 1'2.txt",
            "size": 5,
            "webUrl": "https://example.test/notes",
            "lastModifiedDateTime": "2026-01-03T00:00:00Z",
            "parentReference": {"id": "drop"}
        });
        let connector = test_connector(vec![(upload_root, 201, upload_body)]);
        let value = connector
            .execute(
                &context(),
                "onedrive_upload_text",
                json!({"filename": "notes 1'2.txt", "content": "hello"}),
            )
            .await
            .unwrap();
        assert_eq!(
            value,
            json!({
                "id": "up1",
                "name": "notes 1'2.txt",
                "size": 5,
                "webUrl": "https://example.test/notes",
                "lastModifiedDateTime": "2026-01-03T00:00:00Z"
            })
        );
        let requests = connector.api.requests();
        assert_eq!(requests[0].method, "PUT");
        assert_eq!(
            requests[0].url,
            format!("{API_ROOT}/me/drive/root:/notes%201%272.txt:/content")
        );
        assert_eq!(requests[0].authorization, format!("Bearer {TOKEN}"));
        assert_eq!(requests[0].content_type.as_deref(), Some("text/plain"));
        assert_eq!(requests[0].accept.as_deref(), Some("application/json"));
        assert_eq!(requests[0].body.as_deref(), Some(b"hello".as_slice()));

        let upload_folder = "PUT /me/drive/items/folder%211:/a.txt:/content";
        let connector = test_connector(vec![(
            upload_folder,
            200,
            json!({"id": "up2", "name": "a.txt"}),
        )]);
        let value = connector
            .execute(
                &context(),
                "onedrive_upload_text",
                json!({"filename": "a.txt", "content": "x", "folder_id": "folder!1"}),
            )
            .await
            .unwrap();
        assert_eq!(value, json!({"id": "up2", "name": "a.txt"}));
        assert_eq!(
            connector.api.requests()[0].url,
            format!("{API_ROOT}/me/drive/items/folder%211:/a.txt:/content")
        );

        let create_root = "POST /me/drive/root/children";
        let folder_body = json!({
            "id": "f1",
            "name": "Reports 2026",
            "webId": "web-1",
            "webUrl": "https://example.test/reports",
            "parentReference": {"driveId": "d1", "id": "root", "path": "/drive/root:", "name": "root", "extra": 1},
            "folder": {"childCount": 0}
        });
        let connector = test_connector(vec![(create_root, 201, folder_body)]);
        let value = connector
            .execute(
                &context(),
                "onedrive_create_folder",
                json!({"name": "Reports 2026"}),
            )
            .await
            .unwrap();
        assert_eq!(
            value,
            json!({
                "id": "f1",
                "name": "Reports 2026",
                "webId": "web-1",
                "webUrl": "https://example.test/reports",
                "parentReference": {
                    "driveId": "d1",
                    "id": "root",
                    "path": "/drive/root:",
                    "name": "root"
                }
            })
        );
        let requests = connector.api.requests();
        assert_eq!(requests[0].method, "POST");
        assert_eq!(
            requests[0].url,
            format!("{API_ROOT}/me/drive/root/children")
        );
        assert_eq!(requests[0].authorization, format!("Bearer {TOKEN}"));
        assert_eq!(
            requests[0].content_type.as_deref(),
            Some("application/json")
        );
        assert_eq!(requests[0].accept.as_deref(), Some("application/json"));
        let body: Value = serde_json::from_slice(requests[0].body.as_deref().unwrap()).unwrap();
        assert_eq!(
            body,
            json!({
                "name": "Reports 2026",
                "folder": {},
                "@microsoft.graph.conflictBehavior": "rename"
            })
        );

        let create_folder = "POST /me/drive/items/folder%211/children";
        let connector = test_connector(vec![(
            create_folder,
            201,
            json!({"id": "f2", "name": "Q1"}),
        )]);
        let value = connector
            .execute(
                &context(),
                "onedrive_create_folder",
                json!({"name": "Q1", "folder_id": "folder!1"}),
            )
            .await
            .unwrap();
        assert_eq!(value, json!({"id": "f2", "name": "Q1"}));
        assert_eq!(
            connector.api.requests()[0].url,
            format!("{API_ROOT}/me/drive/items/folder%211/children")
        );
    }

    #[tokio::test]
    async fn invalid_input_is_rejected_without_sending() {
        let connector = test_connector(Vec::new());
        let oversize_content = "x".repeat(MAX_CONTENT_BYTES + 1);
        let long_query = "q".repeat(MAX_QUERY_LEN + 1);
        let cases: Vec<(&str, Value, &str)> = vec![
            ("onedrive_list_folder", json!({"extra": true}), "`extra`"),
            (
                "onedrive_list_folder",
                json!({"folder_id": ""}),
                "`folder_id`",
            ),
            (
                "onedrive_list_folder",
                json!({"folder_id": "a/b"}),
                "`folder_id`",
            ),
            (
                "onedrive_list_folder",
                json!({"folder_id": "a?b"}),
                "`folder_id`",
            ),
            (
                "onedrive_list_folder",
                json!({"folder_id": "a#b"}),
                "`folder_id`",
            ),
            (
                "onedrive_list_folder",
                json!({"folder_id": 7}),
                "`folder_id`",
            ),
            (
                "onedrive_list_folder",
                json!({"folder_id": ".."}),
                "`folder_id`",
            ),
            (
                "onedrive_get_metadata",
                json!({"item_id": "."}),
                "`item_id`",
            ),
            (
                "onedrive_get_metadata",
                json!({"item_id": ".."}),
                "`item_id`",
            ),
            ("onedrive_list_folder", json!({"limit": 0}), "`limit`"),
            ("onedrive_list_folder", json!({"limit": 101}), "`limit`"),
            ("onedrive_list_folder", json!({"limit": "25"}), "`limit`"),
            ("onedrive_search", json!({}), "`query`"),
            ("onedrive_search", json!({"query": "   "}), "`query`"),
            ("onedrive_search", json!({"query": long_query}), "`query`"),
            (
                "onedrive_search",
                json!({"query": "ok", "limit": 51}),
                "`limit`",
            ),
            ("onedrive_get_metadata", json!({}), "`item_id`"),
            (
                "onedrive_get_metadata",
                json!({"item_id": "a/b"}),
                "`item_id`",
            ),
            (
                "onedrive_get_metadata",
                json!({"item_id": "a?b"}),
                "`item_id`",
            ),
            (
                "onedrive_get_metadata",
                json!({"item_id": "a#b"}),
                "`item_id`",
            ),
            (
                "onedrive_get_metadata",
                json!({"item_id": "a\rb"}),
                "`item_id`",
            ),
            (
                "onedrive_read_text",
                json!({"item_id": "ok", "max_bytes": 0}),
                "`max_bytes`",
            ),
            (
                "onedrive_read_text",
                json!({"item_id": "ok", "max_bytes": MAX_READ_BYTES + 1}),
                "`max_bytes`",
            ),
            (
                "onedrive_read_text",
                json!({"item_id": "ok", "max_bytes": "5"}),
                "`max_bytes`",
            ),
            (
                "onedrive_upload_text",
                json!({"filename": "a.txt", "content": oversize_content}),
                "`content`",
            ),
            (
                "onedrive_upload_text",
                json!({"filename": "a.txt"}),
                "`content`",
            ),
            (
                "onedrive_upload_text",
                json!({"filename": "", "content": "x"}),
                "`filename`",
            ),
            (
                "onedrive_upload_text",
                json!({"filename": "a/b", "content": "x"}),
                "`filename`",
            ),
            (
                "onedrive_upload_text",
                json!({"filename": "a\\b", "content": "x"}),
                "`filename`",
            ),
            (
                "onedrive_upload_text",
                json!({"filename": "..", "content": "x"}),
                "`filename`",
            ),
            (
                "onedrive_upload_text",
                json!({"filename": "a..b", "content": "x"}),
                "`filename`",
            ),
            (
                "onedrive_upload_text",
                json!({"filename": "a\nb", "content": "x"}),
                "`filename`",
            ),
            (
                "onedrive_upload_text",
                json!({"filename": " a", "content": "x"}),
                "`filename`",
            ),
            (
                "onedrive_upload_text",
                json!({"filename": "a ", "content": "x"}),
                "`filename`",
            ),
            (
                "onedrive_upload_text",
                json!({"filename": "a.txt", "content": "x", "folder_id": "a/b"}),
                "`folder_id`",
            ),
            ("onedrive_create_folder", json!({}), "`name`"),
            ("onedrive_create_folder", json!({"name": "."}), "`name`"),
            ("onedrive_create_folder", json!({"name": "..."}), "`name`"),
            ("onedrive_create_folder", json!({"name": "a/b"}), "`name`"),
            ("onedrive_create_folder", json!({"name": "a\\b"}), "`name`"),
            (
                "onedrive_create_folder",
                json!({"name": "ok", "extra": true}),
                "`extra`",
            ),
        ];

        for (action, input, field) in cases {
            match connector.execute(&context(), action, input).await {
                Err(ConnectorError::InvalidInput(message)) => {
                    assert!(message.contains(field), "{action}: {message}")
                }
                other => panic!("`{action}` returned {other:?}"),
            }
        }

        match connector
            .execute(&context(), "onedrive_list_folder", json!([]))
            .await
        {
            Err(ConnectorError::InvalidInput(message)) => {
                assert!(message.contains("object"), "{message}")
            }
            other => panic!("non-object returned {other:?}"),
        }
        assert!(connector.api.requests().is_empty());
    }

    #[tokio::test]
    async fn statuses_and_malformed_success_map_to_safe_errors() {
        let line = "GET /me/drive/root/children?$top=25";

        let connector = test_connector(vec![(
            line,
            401,
            json!({"error": {"code": "InvalidAuthenticationToken", "message": "Token expired."}}),
        )]);
        let error = connector
            .execute(&context(), "onedrive_list_folder", json!({}))
            .await
            .unwrap_err();
        assert_eq!(error, ConnectorError::AuthExpired);
        assert!(!error.to_string().contains(TOKEN));

        let long_message = "x".repeat(400);
        let connector = test_connector(vec![(
            line,
            403,
            json!({"error": {"code": "AccessDenied", "message": long_message}}),
        )]);
        let error = connector
            .execute(&context(), "onedrive_list_folder", json!({}))
            .await
            .unwrap_err();
        match &error {
            ConnectorError::Provider { status, message } => {
                assert_eq!(*status, 403);
                assert!(!message.is_empty());
                assert!(message.len() <= MAX_ERROR_MESSAGE);
                assert!(!message.contains(TOKEN));
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(!error.to_string().contains(TOKEN));
        assert!(!error.to_string().contains("graph.microsoft.com"));

        let connector = test_connector(vec![(
            line,
            404,
            json!({"error": {"code": "itemNotFound", "message": "Item not found."}}),
        )]);
        let error = connector
            .execute(&context(), "onedrive_list_folder", json!({}))
            .await
            .unwrap_err();
        assert_eq!(
            error,
            ConnectorError::Provider {
                status: 404,
                message: "Item not found.".to_string()
            }
        );

        let connector = test_connector(vec![(line, 500, json!("boom"))]);
        let error = connector
            .execute(&context(), "onedrive_list_folder", json!({}))
            .await
            .unwrap_err();
        assert_eq!(
            error,
            ConnectorError::Provider {
                status: 500,
                message: "request failed".to_string()
            }
        );

        let connector = test_connector(vec![(line, 200, json!("not an object"))]);
        let error = connector
            .execute(&context(), "onedrive_list_folder", json!({}))
            .await
            .unwrap_err();
        assert_eq!(
            error,
            ConnectorError::Provider {
                status: 200,
                message: "malformed provider response".to_string()
            }
        );
        assert!(!error.to_string().contains(TOKEN));
    }

    #[tokio::test]
    async fn transport_failures_and_unknown_actions_are_reported() {
        let line = "GET /me/drive/root/children?$top=25";
        let connector = test_connector(vec![(line, 0, json!({}))]);
        let error = connector
            .execute(&context(), "onedrive_list_folder", json!({}))
            .await
            .unwrap_err();
        assert_eq!(error, ConnectorError::Transport("network".to_string()));
        assert_eq!(connector.api.requests().len(), 1);

        let missing_client =
            OneDriveConnector::with_api(TOKEN.to_string(), OnedriveApi::Live(None));
        let error = missing_client
            .execute(&context(), "onedrive_list_folder", json!({}))
            .await
            .unwrap_err();
        assert_eq!(error, ConnectorError::Transport("network".to_string()));

        let connector = test_connector(Vec::new());
        let error = connector
            .execute(&context(), "onedrive_delete_item", json!({}))
            .await
            .unwrap_err();
        assert_eq!(
            error,
            ConnectorError::NotAllowed("onedrive_delete_item".to_string())
        );
        assert!(connector.api.requests().is_empty());
    }
}
