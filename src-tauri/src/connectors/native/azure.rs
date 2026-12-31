//! Azure Resource Manager, read-only, over a delegated OAuth token.
//!
//! Four read actions against the ARM REST API. The token is supplied by the
//! OAuth connect flow and sent as a bearer credential; nothing here performs a
//! token exchange.
//!
//! Every request goes through [`AzureApi`] so tests run without a network, and
//! no error carries the token, the headers, or a URL with a query string.

use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use serde_json::{json, Map, Value};

use super::super::connector::{Connector, ConnectorFuture};
use super::super::types::{ActionEffect, ConnectorAction, ConnectorError, ExecCtx};

/// Base URL for Azure Resource Manager.
const API_ROOT: &str = "https://management.azure.com";
/// Request timeout for one provider call.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// Media type requested from Azure Resource Manager.
const ACCEPT: &str = "application/json";
/// Longest provider message kept in an error.
const MAX_ERROR_MESSAGE: usize = 300;
/// Longest subscription or resource group identifier accepted.
const MAX_IDENTIFIER_LEN: usize = 128;
/// Longest resource path accepted.
const MAX_RESOURCE_ID_LEN: usize = 1024;
/// Label used when the access token carries no usable claim.
const DEFAULT_LABEL: &str = "Azure account";

/// Input fields declared by each action, for the unknown-key check.
const SUBSCRIPTION_FIELDS: &[&str] = &["subscription_id"];
const RESOURCE_LIST_FIELDS: &[&str] = &["subscription_id", "resource_group"];
const RESOURCE_GET_FIELDS: &[&str] = &["resource_id", "api_version"];

/// A read-only Azure Resource Manager connection.
pub struct AzureConnector {
    token: String,
    api: AzureApi,
}

impl AzureConnector {
    /// Builds a connector that talks to the real API.
    pub fn new(token: String) -> Self {
        // The host's one client constructor, so Azure is reached with the same
        // trust decision as every other route: a bare fallback would be back on
        // Android's platform verifier. A build that fails is kept as an error
        // the first call reports, rather than swapped for an unverified client.
        let client = crate::tls::client(REQUEST_TIMEOUT).ok();
        Self {
            token,
            api: AzureApi::Live(client),
        }
    }

    /// Builds a connector over a supplied api, so tests need no network.
    pub fn with_api(token: String, api: AzureApi) -> Self {
        Self { token, api }
    }
}

/// Builds the Azure connector for a verified token.
pub fn connector(token: &str) -> Option<Arc<dyn Connector>> {
    Some(Arc::new(AzureConnector::new(token.to_string())))
}

impl Connector for AzureConnector {
    fn id(&self) -> &'static str {
        "azure"
    }

    fn actions(&self) -> Vec<ConnectorAction> {
        vec![
            action(
                "azure_list_subscriptions",
                "List the Azure subscriptions the token can read.",
                schema(json!({}), &[]),
            ),
            action(
                "azure_list_resource_groups",
                "List a subscription's resource groups.",
                schema(
                    json!({
                        "subscription_id": identifier_schema("Azure subscription ID."),
                    }),
                    &["subscription_id"],
                ),
            ),
            action(
                "azure_list_resources",
                "List resources in a subscription, optionally within one resource group.",
                schema(
                    json!({
                        "subscription_id": identifier_schema("Azure subscription ID."),
                        "resource_group": identifier_schema("Azure resource group name; omit to list across the subscription."),
                    }),
                    &["subscription_id"],
                ),
            ),
            action(
                "azure_get_resource",
                "Read one Azure resource by resource ID.",
                schema(
                    json!({
                        "resource_id": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": MAX_RESOURCE_ID_LEN,
                            "pattern": "^/subscriptions/[A-Za-z0-9/_.()~-]+$",
                            "description": "Azure resource ID starting with /subscriptions/.",
                        },
                        "api_version": {
                            "type": "string",
                            "pattern": "^[0-9]{4}-[0-9]{2}-[0-9]{2}(-preview)?$",
                            "description": "Resource provider API version, such as 2021-04-01 or 2021-04-01-preview.",
                        },
                    }),
                    &["resource_id", "api_version"],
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
            let body = self.send(&call).await?;
            map_response(action, &body)
        })
    }

    /// Azure tokens are revoked in the Microsoft account, and ARM exposes no
    /// call-scoped revoke endpoint for a delegated token. There is nothing to
    /// call, so a successful local discard is all this can report.
    fn revoke<'a>(
        &'a self,
        _context: &'a ExecCtx,
    ) -> ConnectorFuture<'a, Result<(), ConnectorError>> {
        Box::pin(async { Ok(()) })
    }
}

impl AzureConnector {
    /// Performs one validated call and returns the parsed provider body.
    async fn send(&self, call: &Call) -> Result<Value, ConnectorError> {
        let (status, body) = request(&self.api, &self.token, call).await?;
        interpret(status, &body).map_err(|error| without_token(error, &self.token))
    }
}

/// Verifies a delegated Azure token and returns the account label.
pub async fn verify(token: &str) -> Result<String, ConnectorError> {
    let client = crate::tls::client(REQUEST_TIMEOUT).ok();
    verify_with_api(token, &AzureApi::Live(client)).await
}

/// Verifies a token against a supplied api, so tests need no network.
async fn verify_with_api(token: &str, api: &AzureApi) -> Result<String, ConnectorError> {
    let call = Call::get("/subscriptions".to_string())
        .with_query(vec![("api-version".to_string(), "2022-12-01".to_string())]);
    let (status, body) = request(api, token, &call).await?;
    if (200..300).contains(&status) {
        Ok(account_label(token))
    } else {
        Err(without_token(provider_error(status, &body), token))
    }
}

/// Scrubs the bearer token from a provider message before it reaches a caller.
///
/// Azure normally reports only its own error text, but a proxy or echo in a
/// provider message must never carry the credential back out.
fn without_token(error: ConnectorError, token: &str) -> ConnectorError {
    match error {
        ConnectorError::Provider { status, message } => ConnectorError::Provider {
            status,
            message: if token.is_empty() {
                message
            } else {
                message.replace(token, "[redacted]")
            },
        },
        other => other,
    }
}

/// Sends one request and returns its status and body without interpreting it.
async fn request(
    api: &AzureApi,
    token: &str,
    call: &Call,
) -> Result<(u16, String), ConnectorError> {
    match api {
        AzureApi::Live(Some(client)) => {
            let mut request = client
                .request(call.method.clone(), format!("{API_ROOT}{}", call.path))
                .timeout(REQUEST_TIMEOUT)
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
                .header(reqwest::header::ACCEPT, ACCEPT);
            if !call.query.is_empty() {
                request = request.query(&call.query);
            }

            // The error is deliberately dropped: its display includes the URL,
            // and a URL here carries the query string.
            let response = request
                .send()
                .await
                .map_err(|_| ConnectorError::Transport("network".to_string()))?;
            let status = response.status().as_u16();
            let body = response
                .text()
                .await
                .map_err(|_| ConnectorError::Transport("network".to_string()))?;
            Ok((status, body))
        }
        // No client was built, so no request can be made. The first call
        // reports a transport failure instead of sending unverified.
        AzureApi::Live(None) => Err(ConnectorError::Transport("network".to_string())),
        AzureApi::Fixed(fixed) => fixed.send(call),
    }
}

/// Where requests go: the real API, or canned replies for tests.
pub(crate) enum AzureApi {
    /// The host's verified client, or why it could not be built.
    Live(Option<reqwest::Client>),
    /// Canned replies, keyed by request line. No network.
    Fixed(FixedApi),
}

impl AzureApi {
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
                .clone(),
        }
    }
}

/// Canned replies and the requests they received.
pub(crate) struct FixedApi {
    replies: Vec<FixedReply>,
    requests: std::sync::Mutex<Vec<String>>,
}

struct FixedReply {
    request_line: String,
    status: u16,
    body: Value,
}

impl FixedApi {
    fn send(&self, call: &Call) -> Result<(u16, String), ConnectorError> {
        let line = call.request_line();
        self.requests
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push(line.clone());

        let reply = self
            .replies
            .iter()
            .find(|reply| reply.request_line == line)
            .ok_or_else(|| ConnectorError::Provider {
                status: 0,
                message: "no canned response".to_string(),
            })?;
        Ok((reply.status, reply.body.to_string()))
    }
}

/// One validated request, before it becomes an HTTP request.
struct Call {
    method: reqwest::Method,
    path: String,
    query: Vec<(String, String)>,
}

impl Call {
    fn get(path: String) -> Self {
        Self {
            method: reqwest::Method::GET,
            path,
            query: Vec::new(),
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

/// Builds one action with a read effect.
fn action(name: &str, description: &str, input_schema: Value) -> ConnectorAction {
    ConnectorAction {
        name: name.to_string(),
        description: description.to_string(),
        input_schema,
        effect: ActionEffect::Read,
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

/// Schema for a subscription or resource group identifier.
fn identifier_schema(description: &str) -> Value {
    json!({
        "type": "string",
        "minLength": 1,
        "maxLength": MAX_IDENTIFIER_LEN,
        "pattern": "^[A-Za-z0-9_-]+$",
        "description": description,
    })
}

/// Validates the input and maps an action to its request.
fn plan(action: &str, input: &Value) -> Result<Call, ConnectorError> {
    let input = input
        .as_object()
        .ok_or_else(|| ConnectorError::InvalidInput("input must be a JSON object".to_string()))?;

    match action {
        "azure_list_subscriptions" => {
            reject_unknown(input, &[])?;
            Ok(Call::get("/subscriptions".to_string())
                .with_query(vec![("api-version".to_string(), "2022-12-01".to_string())]))
        }
        "azure_list_resource_groups" => {
            reject_unknown(input, SUBSCRIPTION_FIELDS)?;
            let subscription = required_identifier(input, "subscription_id")?;
            Ok(
                Call::get(format!("/subscriptions/{subscription}/resourcegroups"))
                    .with_query(vec![("api-version".to_string(), "2021-04-01".to_string())]),
            )
        }
        "azure_list_resources" => {
            reject_unknown(input, RESOURCE_LIST_FIELDS)?;
            let subscription = required_identifier(input, "subscription_id")?;
            let path = match optional_identifier(input, "resource_group")? {
                Some(group) => {
                    format!("/subscriptions/{subscription}/resourceGroups/{group}/resources")
                }
                None => format!("/subscriptions/{subscription}/resources"),
            };
            Ok(Call::get(path)
                .with_query(vec![("api-version".to_string(), "2021-04-01".to_string())]))
        }
        "azure_get_resource" => {
            reject_unknown(input, RESOURCE_GET_FIELDS)?;
            let resource = required_resource_id(input, "resource_id")?;
            let api_version = required_api_version(input, "api_version")?;
            Ok(Call::get(resource).with_query(vec![("api-version".to_string(), api_version)]))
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

/// Reads and validates a required subscription or resource group identifier.
fn required_identifier(input: &Map<String, Value>, field: &str) -> Result<String, ConnectorError> {
    let value = required_string(input, field)?;
    validate_identifier(field, value)?;
    Ok(value.to_string())
}

/// Reads and validates an optional identifier field.
fn optional_identifier(
    input: &Map<String, Value>,
    field: &str,
) -> Result<Option<String>, ConnectorError> {
    match input.get(field) {
        None => Ok(None),
        Some(Value::String(value)) => {
            validate_identifier(field, value)?;
            Ok(Some(value.to_string()))
        }
        Some(_) => Err(invalid(field, "must be a string")),
    }
}

/// Accepts only a short ASCII identifier that needs no path encoding.
fn validate_identifier(field: &str, value: &str) -> Result<(), ConnectorError> {
    if value.is_empty() {
        return Err(invalid(field, "must not be empty"));
    }
    if value.len() > MAX_IDENTIFIER_LEN {
        return Err(invalid(
            field,
            &format!("is longer than {MAX_IDENTIFIER_LEN} bytes"),
        ));
    }
    if !value
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
    {
        return Err(invalid(
            field,
            "contains a character that is not allowed in an Azure identifier",
        ));
    }
    Ok(())
}

/// Reads and validates a required Azure resource ID.
fn required_resource_id(input: &Map<String, Value>, field: &str) -> Result<String, ConnectorError> {
    let value = required_string(input, field)?;
    if value.is_empty() {
        return Err(invalid(field, "must not be empty"));
    }
    if value.len() > MAX_RESOURCE_ID_LEN {
        return Err(invalid(
            field,
            &format!("is longer than {MAX_RESOURCE_ID_LEN} bytes"),
        ));
    }
    if !value.starts_with("/subscriptions/") {
        return Err(invalid(field, "must start with `/subscriptions/`"));
    }
    if !value.chars().all(|character| {
        character.is_ascii_alphanumeric()
            || matches!(character, '/' | '_' | '.' | '(' | ')' | '~' | '-')
    }) {
        return Err(invalid(
            field,
            "contains a character that is not allowed in an Azure resource path",
        ));
    }
    if value.ends_with('/') {
        return Err(invalid(field, "must not end with `/`"));
    }
    for segment in value.split('/').skip(1) {
        if segment.is_empty() {
            return Err(invalid(field, "must not contain empty path segments"));
        }
        if segment == "." || segment == ".." {
            return Err(invalid(field, "must not contain relative path segments"));
        }
    }
    Ok(value.to_string())
}

/// Reads and validates a required Resource Manager API version.
fn required_api_version(input: &Map<String, Value>, field: &str) -> Result<String, ConnectorError> {
    let value = required_string(input, field)?;
    if !valid_api_version(value) {
        return Err(invalid(
            field,
            "must be a date like YYYY-MM-DD, optionally followed by -preview",
        ));
    }
    Ok(value.to_string())
}

/// Checks the `YYYY-MM-DD` or `YYYY-MM-DD-preview` shape on raw bytes.
fn valid_api_version(value: &str) -> bool {
    let bytes = value.as_bytes();
    let date = |part: &[u8]| {
        part.len() == 10
            && part[0..4].iter().all(u8::is_ascii_digit)
            && part[4] == b'-'
            && part[5..7].iter().all(u8::is_ascii_digit)
            && part[7] == b'-'
            && part[8..10].iter().all(u8::is_ascii_digit)
    };
    match bytes.len() {
        10 => date(bytes),
        18 => date(&bytes[..10]) && &bytes[10..] == b"-preview",
        _ => false,
    }
}

fn invalid(field: &str, reason: &str) -> ConnectorError {
    ConnectorError::InvalidInput(format!("`{field}` {reason}"))
}

/// Percent-encodes one query component, leaving the unreserved set intact.
fn encode_query_component(value: &str) -> String {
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

/// Turns one provider response into a JSON value or an error.
fn interpret(status: u16, body: &str) -> Result<Value, ConnectorError> {
    if (200..300).contains(&status) {
        return serde_json::from_str(body).map_err(|_| ConnectorError::Provider {
            status,
            message: "malformed provider response".to_string(),
        });
    }
    Err(provider_error(status, body))
}

/// Maps a failed status to the error the caller sees.
///
/// Only Azure's own `error.message` field is kept from the body, so a response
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
                .or_else(|| value.get("message"))
                .and_then(Value::as_str)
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

/// Maps a successful provider body to the action's trimmed result.
fn map_response(action: &str, body: &Value) -> Result<Value, ConnectorError> {
    match action {
        "azure_list_subscriptions" => {
            let items = provider_items(body)?;
            let subscriptions: Vec<Value> = items
                .iter()
                .map(|item| {
                    let mut object = Map::new();
                    copy_field(item, &mut object, "id", "id");
                    copy_field(item, &mut object, "subscriptionId", "subscriptionId");
                    copy_field(item, &mut object, "displayName", "displayName");
                    copy_field(item, &mut object, "state", "state");
                    copy_field(item, &mut object, "tenantId", "tenantId");
                    Value::Object(object)
                })
                .collect();
            Ok(json!({ "subscriptions": subscriptions }))
        }
        "azure_list_resource_groups" => {
            let items = provider_items(body)?;
            let groups: Vec<Value> = items
                .iter()
                .map(|item| {
                    let mut object = Map::new();
                    copy_field(item, &mut object, "id", "id");
                    copy_field(item, &mut object, "name", "name");
                    copy_field(item, &mut object, "location", "location");
                    if let Some(state) = item
                        .get("properties")
                        .and_then(|properties| properties.get("provisioningState"))
                        .filter(|value| !value.is_null())
                    {
                        object.insert("provisioningState".to_string(), state.clone());
                    }
                    copy_field(item, &mut object, "tags", "tags");
                    copy_field(item, &mut object, "managedBy", "managedBy");
                    Value::Object(object)
                })
                .collect();
            Ok(json!({ "resourceGroups": groups }))
        }
        "azure_list_resources" => {
            let items = provider_items(body)?;
            let resources: Vec<Value> = items.iter().map(resource_summary).collect();
            Ok(json!({ "resources": resources }))
        }
        "azure_get_resource" => {
            if !body.is_object() {
                return Err(malformed());
            }
            // Only top-level metadata is copied: `properties` and `identity`
            // can carry secrets and are deliberately never returned.
            let mut object = Map::new();
            copy_field(body, &mut object, "id", "id");
            copy_field(body, &mut object, "name", "name");
            copy_field(body, &mut object, "type", "type");
            copy_field(body, &mut object, "location", "location");
            copy_field(body, &mut object, "resourceGroup", "resourceGroup");
            copy_field(body, &mut object, "kind", "kind");
            copy_field(body, &mut object, "sku", "sku");
            copy_field(body, &mut object, "tags", "tags");
            copy_field(body, &mut object, "managedBy", "managedBy");
            Ok(json!({ "resource": Value::Object(object) }))
        }
        other => Err(ConnectorError::NotAllowed(other.to_string())),
    }
}

/// Extracts the provider `value` array from a list response.
fn provider_items(body: &Value) -> Result<&[Value], ConnectorError> {
    body.get("value")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or_else(malformed)
}

/// Trims one resource entry to metadata only, never its `properties`.
fn resource_summary(item: &Value) -> Value {
    let mut object = Map::new();
    copy_field(item, &mut object, "id", "id");
    copy_field(item, &mut object, "name", "name");
    copy_field(item, &mut object, "type", "type");
    copy_field(item, &mut object, "location", "location");
    copy_field(item, &mut object, "resourceGroup", "resourceGroup");
    copy_field(item, &mut object, "kind", "kind");
    copy_field(item, &mut object, "sku", "sku");
    copy_field(item, &mut object, "tags", "tags");
    Value::Object(object)
}

/// Copies one present, non-null provider field under its output name.
fn copy_field(source: &Value, target: &mut Map<String, Value>, from: &str, to: &str) {
    if let Some(value) = source.get(from).filter(|value| !value.is_null()) {
        target.insert(to.to_string(), value.clone());
    }
}

/// Fixed error for a success response that does not match the ARM shape.
fn malformed() -> ConnectorError {
    ConnectorError::Provider {
        status: 200,
        message: "malformed provider response".to_string(),
    }
}

/// Extracts the account label from the token's JWT payload.
///
/// Claims are used only as a display label; authorization is always the
/// provider's decision. Any missing or malformed part falls back to a fixed
/// label rather than failing a verified token.
fn account_label(token: &str) -> String {
    jwt_claims(token)
        .and_then(|claims| {
            ["name", "upn", "unique_name", "oid"]
                .iter()
                .find_map(|claim| {
                    claims
                        .get(*claim)
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(str::to_string)
                })
        })
        .unwrap_or_else(|| DEFAULT_LABEL.to_string())
}

/// Decodes the middle segment of a JWT as a JSON object.
fn jwt_claims(token: &str) -> Option<Map<String, Value>> {
    let mut segments = token.split('.');
    let _header = segments.next()?;
    let payload = segments.next()?;
    let _signature = segments.next()?;
    if segments.next().is_some() {
        return None;
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    value.as_object().cloned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connectors::policy::{self, ActionPolicy};

    const TOKEN: &str = "azure_test_token_value";

    fn context() -> ExecCtx {
        ExecCtx {
            account_id: "account".to_string(),
            request_id: "request".to_string(),
            deadline_ms: 0,
        }
    }

    fn fake(replies: Vec<(&str, u16, Value)>) -> AzureConnector {
        AzureConnector::with_api(TOKEN.to_string(), AzureApi::fixed(replies))
    }

    fn jwt(claims: Value) -> String {
        let header = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(br#"{"alg":"none","typ":"JWT"}"#);
        let payload =
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(claims.to_string().as_bytes());
        format!("{header}.{payload}.signature")
    }

    #[test]
    fn connector_constructor_returns_some_and_id_is_azure() {
        let connector = connector(TOKEN).expect("azure connector");
        assert_eq!(connector.id(), "azure");
    }

    #[tokio::test]
    async fn revoke_is_a_local_no_op() {
        let connector = fake(Vec::new());
        assert_eq!(connector.revoke(&context()).await, Ok(()));
    }

    #[test]
    fn exposes_the_four_read_actions_in_order() {
        let connector = fake(Vec::new());
        let names: Vec<String> = connector
            .actions()
            .into_iter()
            .map(|action| action.name)
            .collect();

        assert_eq!(
            names,
            vec![
                "azure_list_subscriptions",
                "azure_list_resource_groups",
                "azure_list_resources",
                "azure_get_resource",
            ]
        );
        assert!(connector
            .actions()
            .iter()
            .all(|action| action.effect == ActionEffect::Read));
    }

    #[test]
    fn every_schema_is_a_closed_object_with_its_required_fields() {
        let connector = fake(Vec::new());
        let expected: [(&str, &[&str]); 4] = [
            ("azure_list_subscriptions", &[]),
            ("azure_list_resource_groups", &["subscription_id"]),
            ("azure_list_resources", &["subscription_id"]),
            ("azure_get_resource", &["resource_id", "api_version"]),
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
    async fn each_action_reaches_its_method_path_query_and_maps_the_response() {
        let subscription_item = json!({
            "id": "/subscriptions/sub-1",
            "subscriptionId": "sub-1",
            "displayName": "Main",
            "state": "Enabled",
            "tenantId": "tenant-1",
            "tags": {"drop": "me"},
            "nextLink": "https://management.azure.com/subscriptions?next"
        });
        let cases: [(&str, Value, &str, Value, Value); 5] = [
            (
                "azure_list_subscriptions",
                json!({}),
                "GET /subscriptions?api-version=2022-12-01",
                json!({"value": [
                    subscription_item,
                    {"subscriptionId": "sub-2", "displayName": "Spare"}
                ], "nextLink": "https://management.azure.com/next"}),
                json!({"subscriptions": [
                    {
                        "id": "/subscriptions/sub-1",
                        "subscriptionId": "sub-1",
                        "displayName": "Main",
                        "state": "Enabled",
                        "tenantId": "tenant-1"
                    },
                    {"subscriptionId": "sub-2", "displayName": "Spare"}
                ]}),
            ),
            (
                "azure_list_resource_groups",
                json!({"subscription_id": "sub-1"}),
                "GET /subscriptions/sub-1/resourcegroups?api-version=2021-04-01",
                json!({"value": [{
                    "id": "/subscriptions/sub-1/resourceGroups/rg-1",
                    "name": "rg-1",
                    "location": "eastus",
                    "properties": {
                        "provisioningState": "Succeeded",
                        "secret": "do-not-return"
                    },
                    "tags": {"env": "prod"},
                    "managedBy": "/subscriptions/sub-1/resourceGroups/parent"
                }]}),
                json!({"resourceGroups": [{
                    "id": "/subscriptions/sub-1/resourceGroups/rg-1",
                    "name": "rg-1",
                    "location": "eastus",
                    "provisioningState": "Succeeded",
                    "tags": {"env": "prod"},
                    "managedBy": "/subscriptions/sub-1/resourceGroups/parent"
                }]}),
            ),
            (
                "azure_list_resources",
                json!({"subscription_id": "sub-1", "resource_group": "rg-1"}),
                "GET /subscriptions/sub-1/resourceGroups/rg-1/resources?api-version=2021-04-01",
                json!({"value": [{
                    "id": "/subscriptions/sub-1/resourceGroups/rg-1/providers/Microsoft.Storage/storageAccounts/acct",
                    "name": "acct",
                    "type": "Microsoft.Storage/storageAccounts",
                    "location": "eastus",
                    "resourceGroup": "rg-1",
                    "kind": "StorageV2",
                    "sku": {"name": "Standard_LRS"},
                    "tags": {"env": "prod"},
                    "properties": {"connectionString": "do-not-return"},
                    "identity": {"type": "SystemAssigned"}
                }]}),
                json!({"resources": [{
                    "id": "/subscriptions/sub-1/resourceGroups/rg-1/providers/Microsoft.Storage/storageAccounts/acct",
                    "name": "acct",
                    "type": "Microsoft.Storage/storageAccounts",
                    "location": "eastus",
                    "resourceGroup": "rg-1",
                    "kind": "StorageV2",
                    "sku": {"name": "Standard_LRS"},
                    "tags": {"env": "prod"}
                }]}),
            ),
            (
                "azure_list_resources",
                json!({"subscription_id": "sub-1"}),
                "GET /subscriptions/sub-1/resources?api-version=2021-04-01",
                json!({"value": [{"id": "/subscriptions/sub-1/resourceGroups/rg-1", "name": "rg-1"}]}),
                json!({"resources": [{"id": "/subscriptions/sub-1/resourceGroups/rg-1", "name": "rg-1"}]}),
            ),
            (
                "azure_get_resource",
                json!({
                    "resource_id": "/subscriptions/sub-1/resourceGroups/rg-1/providers/Microsoft.KeyVault/vaults/kv-1",
                    "api_version": "2023-07-01-preview"
                }),
                "GET /subscriptions/sub-1/resourceGroups/rg-1/providers/Microsoft.KeyVault/vaults/kv-1?api-version=2023-07-01-preview",
                json!({
                    "id": "/subscriptions/sub-1/resourceGroups/rg-1/providers/Microsoft.KeyVault/vaults/kv-1",
                    "name": "kv-1",
                    "type": "Microsoft.KeyVault/vaults",
                    "location": "eastus",
                    "resourceGroup": "rg-1",
                    "kind": "vault",
                    "sku": {"name": "standard"},
                    "tags": {"env": "prod"},
                    "managedBy": "/subscriptions/sub-1/resourceGroups/parent",
                    "properties": {"vaultUri": "https://example.invalid"},
                    "identity": {"principalId": "hidden"}
                }),
                json!({"resource": {
                    "id": "/subscriptions/sub-1/resourceGroups/rg-1/providers/Microsoft.KeyVault/vaults/kv-1",
                    "name": "kv-1",
                    "type": "Microsoft.KeyVault/vaults",
                    "location": "eastus",
                    "resourceGroup": "rg-1",
                    "kind": "vault",
                    "sku": {"name": "standard"},
                    "tags": {"env": "prod"},
                    "managedBy": "/subscriptions/sub-1/resourceGroups/parent"
                }}),
            ),
        ];

        for (action, input, line, body, expected) in cases {
            let connector = fake(vec![(line, 200, body)]);
            let value = connector
                .execute(&context(), action, input)
                .await
                .unwrap_or_else(|error| panic!("`{action}` failed: {error}"));

            assert_eq!(value, expected, "{action}");
            assert_eq!(connector.api.requests(), vec![line.to_string()], "{action}");
        }
    }

    #[tokio::test]
    async fn get_resource_omits_absent_and_sensitive_fields() {
        let connector = fake(vec![(
            "GET /subscriptions/sub-1/resourcegroups/rg-1?api-version=2021-04-01",
            200,
            json!({
                "id": "/subscriptions/sub-1/resourcegroups/rg-1",
                "name": "rg-1",
                "properties": {"provisioningState": "Succeeded"}
            }),
        )]);
        let value = connector
            .execute(
                &context(),
                "azure_get_resource",
                json!({
                    "resource_id": "/subscriptions/sub-1/resourcegroups/rg-1",
                    "api_version": "2021-04-01"
                }),
            )
            .await
            .expect("mapped");

        assert_eq!(
            value,
            json!({"resource": {
                "id": "/subscriptions/sub-1/resourcegroups/rg-1",
                "name": "rg-1"
            }})
        );
        let text = value.to_string();
        assert!(!text.contains("properties"), "{text}");
        assert!(!text.contains("provisioningState"), "{text}");
    }

    #[tokio::test]
    async fn invalid_input_names_the_field_and_sends_nothing() {
        let long_id = "a".repeat(129);
        let long_resource = format!("/subscriptions/sub-1/{}", "a".repeat(1024));
        let cases: Vec<(&str, Value, &str)> = vec![
            (
                "azure_list_subscriptions",
                json!({"extra": true}),
                "`extra`",
            ),
            ("azure_list_resource_groups", json!({}), "`subscription_id`"),
            (
                "azure_list_resource_groups",
                json!({"subscription_id": 42}),
                "`subscription_id`",
            ),
            (
                "azure_list_resource_groups",
                json!({"subscription_id": ""}),
                "`subscription_id`",
            ),
            (
                "azure_list_resource_groups",
                json!({"subscription_id": "sub/1"}),
                "`subscription_id`",
            ),
            (
                "azure_list_resource_groups",
                json!({"subscription_id": ".."}),
                "`subscription_id`",
            ),
            (
                "azure_list_resource_groups",
                json!({"subscription_id": "sub 1"}),
                "`subscription_id`",
            ),
            (
                "azure_list_resource_groups",
                json!({"subscription_id": long_id}),
                "`subscription_id`",
            ),
            (
                "azure_list_resource_groups",
                json!({"subscription_id": "sub-1", "resource_group": "rg-1"}),
                "`resource_group`",
            ),
            (
                "azure_list_resources",
                json!({"subscription_id": "sub-1", "resource_group": ""}),
                "`resource_group`",
            ),
            (
                "azure_list_resources",
                json!({"subscription_id": "sub-1", "resource_group": 7}),
                "`resource_group`",
            ),
            (
                "azure_list_resources",
                json!({"subscription_id": "sub-1", "resource_group": "rg/1"}),
                "`resource_group`",
            ),
            (
                "azure_list_resources",
                json!({"subscription_id": "sub-1", "extra": "x"}),
                "`extra`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1/resourceGroups/rg-1"}),
                "`api_version`",
            ),
            (
                "azure_get_resource",
                json!({"api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": 12, "api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "", "api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/resourceGroups/rg-1", "api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "https://management.azure.com/subscriptions/sub-1", "api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions//resourceGroups/rg-1", "api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1/", "api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1/../other", "api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1/./other", "api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1?api-version=2021-04-01", "api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1#fragment", "api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1%2Fother", "api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1\\other", "api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1/resource groups", "api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1/\u{0001}", "api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": long_resource, "api_version": "2021-04-01"}),
                "`resource_id`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1", "api_version": 20210401}),
                "`api_version`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1", "api_version": ""}),
                "`api_version`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1", "api_version": "2021-4-01"}),
                "`api_version`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1", "api_version": "2021-04-01-beta"}),
                "`api_version`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1", "api_version": "2021-04-01-preview2"}),
                "`api_version`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1", "api_version": "2021/04/01"}),
                "`api_version`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1", "api_version": "2021-04-01 "}),
                "`api_version`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1", "api_version": "abcd-ef-gh"}),
                "`api_version`",
            ),
            (
                "azure_get_resource",
                json!({"resource_id": "/subscriptions/sub-1", "api_version": "2021-04-01", "extra": 1}),
                "`extra`",
            ),
            (
                "azure_get_resource",
                json!(["not", "an", "object"]),
                "object",
            ),
        ];

        for (action, input, field) in cases {
            let connector = fake(Vec::new());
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
    async fn an_unknown_action_is_not_allowed() {
        let connector = fake(Vec::new());
        let result = connector
            .execute(&context(), "azure_delete_resource_group", json!({}))
            .await;

        assert_eq!(
            result,
            Err(ConnectorError::NotAllowed(
                "azure_delete_resource_group".to_string()
            ))
        );
    }

    #[tokio::test]
    async fn a_revoked_token_is_reported_as_expired() {
        let connector = fake(vec![(
            "GET /subscriptions?api-version=2022-12-01",
            401,
            json!({"error": {"code": "InvalidAuthenticationToken", "message": "Token expired"}}),
        )]);
        let result = connector
            .execute(&context(), "azure_list_subscriptions", json!({}))
            .await;

        assert_eq!(result, Err(ConnectorError::AuthExpired));
        assert!(!result.unwrap_err().to_string().contains(TOKEN));
    }

    #[tokio::test]
    async fn forbidden_missing_and_server_errors_are_trimmed_provider_errors() {
        let long_message = format!("  {}  ", "x".repeat(500));
        let cases: [(&str, &str, u16, Value, Value); 4] = [
            (
                "azure_list_subscriptions",
                "GET /subscriptions?api-version=2022-12-01",
                403,
                json!({"error": {"code": "AuthorizationFailed", "message": "  The client does not have authorization  "}}),
                json!({}),
            ),
            (
                "azure_list_resource_groups",
                "GET /subscriptions/sub-1/resourcegroups?api-version=2021-04-01",
                404,
                json!({"error": {"code": "SubscriptionNotFound", "message": "The subscription was not found."}}),
                json!({"subscription_id": "sub-1"}),
            ),
            (
                "azure_list_resources",
                "GET /subscriptions/sub-1/resources?api-version=2021-04-01",
                500,
                json!({"error": {"message": long_message}}),
                json!({"subscription_id": "sub-1"}),
            ),
            (
                "azure_get_resource",
                "GET /subscriptions/sub-1?api-version=2021-04-01",
                400,
                json!({"error": {"message": format!("Authorization: Bearer {TOKEN}")}}),
                json!({"resource_id": "/subscriptions/sub-1", "api_version": "2021-04-01"}),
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
                    assert!(!message.starts_with(' '), "{action}");
                    assert!(!message.contains(TOKEN), "{action}");
                    if status == 403 {
                        assert_eq!(message, "The client does not have authorization");
                    }
                    if status == 500 {
                        assert_eq!(message.len(), MAX_ERROR_MESSAGE);
                    }
                }
                other => panic!("`{action}` returned {other:?}"),
            }
            assert!(!error.to_string().contains(TOKEN));
        }
    }

    #[tokio::test]
    async fn a_client_that_could_not_be_built_is_a_transport_error() {
        let connector = AzureConnector::with_api(TOKEN.to_string(), AzureApi::Live(None));
        let result = connector
            .execute(&context(), "azure_list_subscriptions", json!({}))
            .await;

        assert_eq!(
            result,
            Err(ConnectorError::Transport("network".to_string()))
        );
    }

    #[tokio::test]
    async fn a_list_response_without_a_value_array_is_malformed() {
        let connector = fake(vec![(
            "GET /subscriptions?api-version=2022-12-01",
            200,
            json!({"unexpected": true}),
        )]);
        let error = connector
            .execute(&context(), "azure_list_subscriptions", json!({}))
            .await
            .expect_err("mapping accepted");

        assert_eq!(
            error,
            ConnectorError::Provider {
                status: 200,
                message: "malformed provider response".to_string(),
            }
        );
    }

    #[test]
    fn malformed_success_json_is_a_provider_error_with_a_safe_message() {
        let error = interpret(200, "{not json").expect_err("parsed");

        assert_eq!(
            error,
            ConnectorError::Provider {
                status: 200,
                message: "malformed provider response".to_string(),
            }
        );
    }

    #[test]
    fn provider_errors_fall_back_when_the_body_has_no_message() {
        assert_eq!(
            provider_error(500, "not json"),
            ConnectorError::Provider {
                status: 500,
                message: "request failed".to_string(),
            }
        );
        assert_eq!(
            provider_error(503, r#"{"error":{}}"#),
            ConnectorError::Provider {
                status: 503,
                message: "request failed".to_string(),
            }
        );
    }

    #[test]
    fn jwt_claims_prefer_name_then_upn_then_unique_name_then_oid() {
        let all = json!({
            "name": "Ada Lovelace",
            "upn": "ada@example.test",
            "unique_name": "ada@example.test",
            "oid": "object-1"
        });
        assert_eq!(account_label(&jwt(all)), "Ada Lovelace");

        let without_name = json!({
            "upn": "ada@example.test",
            "unique_name": "ada@example.test",
            "oid": "object-1"
        });
        assert_eq!(account_label(&jwt(without_name)), "ada@example.test");

        let without_upn = json!({
            "unique_name": "ada@example.test",
            "oid": "object-1"
        });
        assert_eq!(account_label(&jwt(without_upn)), "ada@example.test");

        assert_eq!(account_label(&jwt(json!({"oid": "object-1"}))), "object-1");
    }

    #[test]
    fn jwt_claims_skip_blank_claims_and_fall_back_to_the_default_label() {
        assert_eq!(
            account_label(&jwt(json!({"name": "   ", "upn": "ada@example.test"}))),
            "ada@example.test"
        );
        assert_eq!(account_label(&jwt(json!({"name": ""}))), DEFAULT_LABEL);
        assert_eq!(account_label(&jwt(json!({}))), DEFAULT_LABEL);
        assert_eq!(account_label(&jwt(json!({"name": 42}))), DEFAULT_LABEL);
        assert_eq!(
            account_label(&jwt(json!(["not", "an", "object"]))),
            DEFAULT_LABEL
        );
    }

    #[test]
    fn malformed_tokens_fall_back_to_the_default_label() {
        assert_eq!(account_label(""), DEFAULT_LABEL);
        assert_eq!(account_label("no-dots"), DEFAULT_LABEL);
        assert_eq!(account_label("header.payload"), DEFAULT_LABEL);
        assert_eq!(
            account_label("header.payload.signature.extra"),
            DEFAULT_LABEL
        );
        assert_eq!(account_label("header.!!!.signature"), DEFAULT_LABEL);

        let bad_json = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b"{not json");
        assert_eq!(
            account_label(&format!("header.{bad_json}.sig")),
            DEFAULT_LABEL
        );

        let not_utf8 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([0xff, 0xfe]);
        assert_eq!(
            account_label(&format!("header.{not_utf8}.sig")),
            DEFAULT_LABEL
        );
    }

    #[tokio::test]
    async fn verify_returns_the_token_label_and_uses_the_subscriptions_endpoint() {
        let token = jwt(json!({"name": "Ada Lovelace", "oid": "object-1"}));
        let api = AzureApi::fixed(vec![(
            "GET /subscriptions?api-version=2022-12-01",
            200,
            json!({"value": []}),
        )]);

        assert_eq!(
            verify_with_api(&token, &api).await,
            Ok("Ada Lovelace".to_string())
        );
        assert_eq!(
            api.requests(),
            vec!["GET /subscriptions?api-version=2022-12-01".to_string()]
        );
    }

    #[tokio::test]
    async fn verify_falls_back_to_default_label_when_claims_are_missing() {
        let api = AzureApi::fixed(vec![(
            "GET /subscriptions?api-version=2022-12-01",
            200,
            json!({"value": []}),
        )]);

        assert_eq!(
            verify_with_api("opaque-token", &api).await,
            Ok(DEFAULT_LABEL.to_string())
        );
    }

    #[tokio::test]
    async fn verify_maps_errors_like_the_connector() {
        let expired = AzureApi::fixed(vec![(
            "GET /subscriptions?api-version=2022-12-01",
            401,
            json!({"error": {"message": "Token expired"}}),
        )]);
        assert_eq!(
            verify_with_api(TOKEN, &expired).await,
            Err(ConnectorError::AuthExpired)
        );

        let forbidden = AzureApi::fixed(vec![(
            "GET /subscriptions?api-version=2022-12-01",
            403,
            json!({"error": {"message": "  Insufficient privileges  "}}),
        )]);
        assert_eq!(
            verify_with_api(TOKEN, &forbidden).await,
            Err(ConnectorError::Provider {
                status: 403,
                message: "Insufficient privileges".to_string(),
            })
        );

        let unavailable = verify_with_api(TOKEN, &AzureApi::Live(None)).await;
        assert_eq!(
            unavailable,
            Err(ConnectorError::Transport("network".to_string()))
        );
    }

    #[test]
    fn the_actions_install_into_a_policy() {
        let connector = fake(Vec::new());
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
        assert!(!policy.is_allowed("azure_delete_resource_group"));
        assert!(!policy.allows_write());
    }
}
