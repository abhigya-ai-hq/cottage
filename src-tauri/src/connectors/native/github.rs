//! GitHub, read-only, over a personal access token.
//!
//! Five read actions against the REST API. The token is supplied by the person
//! and sent as a bearer credential; nothing here performs an OAuth flow.
//!
//! Every request goes through [`GithubApi`] so tests run without a network, and
//! no error carries the token, the headers, or a URL with a query string.

use std::time::Duration;

use serde_json::{json, Map, Value};

use super::super::connector::{Connector, ConnectorFuture};
use super::super::types::{ActionEffect, ConnectorAction, ConnectorError, ExecCtx};

/// Base URL for the GitHub REST API.
const API_ROOT: &str = "https://api.github.com";
/// Request timeout for one provider call.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// User agent sent with every request; GitHub rejects requests without one.
const USER_AGENT: &str = "Cottage";
/// Media type that pins the response shape.
const ACCEPT: &str = "application/vnd.github+json";
/// REST API version requested from GitHub.
const API_VERSION: &str = "2022-11-28";
/// Longest provider message kept in an error.
const MAX_ERROR_MESSAGE: usize = 300;
/// Longest owner or repository name accepted in a path.
const MAX_NAME_LEN: usize = 100;
/// Longest code search query accepted.
const MAX_QUERY_LEN: usize = 256;

/// Input fields declared by each action, for the unknown-key check.
const REPOSITORY_FIELDS: &[&str] = &["owner", "repo"];
const ISSUE_LIST_FIELDS: &[&str] = &["owner", "repo", "state", "per_page"];
const ISSUE_FIELDS: &[&str] = &["owner", "repo", "number"];
const SEARCH_FIELDS: &[&str] = &["q"];

/// A read-only GitHub connection.
pub struct GithubConnector {
    token: String,
    api: GithubApi,
}

impl GithubConnector {
    /// Builds a connector that talks to the real API.
    pub fn new(token: String) -> Self {
        // The host's one client constructor, so GitHub is reached with the same
        // trust decision as every other route: a bare fallback would be back on
        // Android's platform verifier. A build that fails is kept as an error
        // the first call reports, rather than swapped for an unverified client.
        let client = crate::tls::client(REQUEST_TIMEOUT).ok();
        Self {
            token,
            api: GithubApi::Live(client),
        }
    }

    /// Builds a connector over a supplied api, so tests need no network.
    pub fn with_api(token: String, api: GithubApi) -> Self {
        Self { token, api }
    }
}

impl Connector for GithubConnector {
    fn id(&self) -> &'static str {
        "github"
    }

    fn actions(&self) -> Vec<ConnectorAction> {
        vec![
            action(
                "github_get_repository",
                "Read one repository's metadata.",
                schema(
                    json!({
                        "owner": {
                            "type": "string",
                            "description": "Account or organization that owns the repository.",
                        },
                        "repo": {
                            "type": "string",
                            "description": "Repository name.",
                        },
                    }),
                    &["owner", "repo"],
                ),
            ),
            action(
                "github_list_issues",
                "List a repository's issues, newest first.",
                schema(
                    json!({
                        "owner": {
                            "type": "string",
                            "description": "Account or organization that owns the repository.",
                        },
                        "repo": {
                            "type": "string",
                            "description": "Repository name.",
                        },
                        "state": {
                            "type": "string",
                            "enum": ["open", "closed", "all"],
                            "description": "Issue state to include; open issues when omitted.",
                        },
                        "per_page": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 100,
                            "description": "Results per page, 1 to 100.",
                        },
                    }),
                    &["owner", "repo"],
                ),
            ),
            action(
                "github_get_issue",
                "Read one issue by number.",
                schema(
                    json!({
                        "owner": {
                            "type": "string",
                            "description": "Account or organization that owns the repository.",
                        },
                        "repo": {
                            "type": "string",
                            "description": "Repository name.",
                        },
                        "number": {
                            "type": "integer",
                            "minimum": 1,
                            "description": "Issue number within the repository.",
                        },
                    }),
                    &["owner", "repo", "number"],
                ),
            ),
            action(
                "github_search_code",
                "Search code across the repositories the token can read.",
                schema(
                    json!({
                        "q": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 256,
                            "description": "Search query, using GitHub's code search qualifiers.",
                        },
                    }),
                    &["q"],
                ),
            ),
            action(
                "github_whoami",
                "Read the account that owns the token.",
                schema(json!({}), &[]),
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

    /// GitHub personal access tokens are revoked by the person in GitHub
    /// settings, and the REST API has no call-scoped way to revoke one. There is
    /// nothing to call, so a successful local discard is all this can report.
    fn revoke<'a>(
        &'a self,
        _context: &'a ExecCtx,
    ) -> ConnectorFuture<'a, Result<(), ConnectorError>> {
        Box::pin(async { Ok(()) })
    }
}

impl GithubConnector {
    /// Performs one validated call.
    async fn send(&self, call: &Call) -> Result<Value, ConnectorError> {
        match &self.api {
            GithubApi::Live(Some(client)) => {
                let mut request = client
                    .request(call.method.clone(), format!("{API_ROOT}{}", call.path))
                    .timeout(REQUEST_TIMEOUT)
                    .header(
                        reqwest::header::AUTHORIZATION,
                        format!("Bearer {}", self.token),
                    )
                    .header(reqwest::header::ACCEPT, ACCEPT)
                    .header("X-GitHub-Api-Version", API_VERSION)
                    .header(reqwest::header::USER_AGENT, USER_AGENT);
                if !call.query.is_empty() {
                    request = request.query(&call.query);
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
            GithubApi::Live(None) => Err(ConnectorError::Transport("network".to_string())),
            GithubApi::Fixed(fixed) => fixed.send(call),
        }
    }
}

/// Where requests go: the real API, or canned replies for tests.
pub(crate) enum GithubApi {
    /// The host's verified client, or why it could not be built.
    Live(Option<reqwest::Client>),
    /// Canned replies, keyed by request line. No network.
    Fixed(FixedApi),
}

impl GithubApi {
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
    fn send(&self, call: &Call) -> Result<Value, ConnectorError> {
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
        interpret(reply.status, &reply.body.to_string())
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

/// Validates the input and maps an action to its request.
fn plan(action: &str, input: &Value) -> Result<Call, ConnectorError> {
    let input = input
        .as_object()
        .ok_or_else(|| ConnectorError::InvalidInput("input must be a JSON object".to_string()))?;

    match action {
        "github_get_repository" => {
            reject_unknown(input, REPOSITORY_FIELDS)?;
            let owner = path_segment(input, "owner")?;
            let repo = path_segment(input, "repo")?;
            Ok(Call::get(format!("/repos/{owner}/{repo}")))
        }
        "github_list_issues" => {
            reject_unknown(input, ISSUE_LIST_FIELDS)?;
            let owner = path_segment(input, "owner")?;
            let repo = path_segment(input, "repo")?;
            let mut query = Vec::new();
            if let Some(state) = optional_state(input)? {
                query.push(("state".to_string(), state.to_string()));
            }
            if let Some(per_page) = optional_per_page(input)? {
                query.push(("per_page".to_string(), per_page.to_string()));
            }
            Ok(Call::get(format!("/repos/{owner}/{repo}/issues")).with_query(query))
        }
        "github_get_issue" => {
            reject_unknown(input, ISSUE_FIELDS)?;
            let owner = path_segment(input, "owner")?;
            let repo = path_segment(input, "repo")?;
            let number = required_count(input, "number")?;
            Ok(Call::get(format!("/repos/{owner}/{repo}/issues/{number}")))
        }
        "github_search_code" => {
            reject_unknown(input, SEARCH_FIELDS)?;
            let query = required_string(input, "q")?;
            if query.is_empty() {
                return Err(invalid("q", "must not be empty"));
            }
            if query.len() > MAX_QUERY_LEN {
                return Err(invalid(
                    "q",
                    &format!("is longer than {MAX_QUERY_LEN} bytes"),
                ));
            }
            Ok(Call::get("/search/code".to_string())
                .with_query(vec![("q".to_string(), query.to_string())]))
        }
        "github_whoami" => {
            reject_unknown(input, &[])?;
            Ok(Call::get("/user".to_string()))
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

/// Reads a required string that becomes one URL path segment.
fn path_segment(input: &Map<String, Value>, field: &str) -> Result<String, ConnectorError> {
    let value = required_string(input, field)?;
    if value.is_empty() {
        return Err(invalid(field, "must not be empty"));
    }
    if value.len() > MAX_NAME_LEN {
        return Err(invalid(
            field,
            &format!("is longer than {MAX_NAME_LEN} bytes"),
        ));
    }
    if !value
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.'))
    {
        return Err(invalid(
            field,
            "contains a character that is not allowed in a GitHub name",
        ));
    }
    if value.chars().all(|character| character == '.') {
        return Err(invalid(field, "must not be a relative path segment"));
    }
    Ok(value.to_string())
}

/// Reads a required positive integer.
fn required_count(input: &Map<String, Value>, field: &str) -> Result<u64, ConnectorError> {
    match input.get(field) {
        None => Err(invalid(field, "is required")),
        Some(Value::Number(number)) => number
            .as_u64()
            .filter(|value| *value >= 1)
            .ok_or_else(|| invalid(field, "must be an integer of at least 1")),
        Some(_) => Err(invalid(field, "must be an integer of at least 1")),
    }
}

/// Reads the optional issue state.
fn optional_state(input: &Map<String, Value>) -> Result<Option<&'static str>, ConnectorError> {
    match input.get("state") {
        None => Ok(None),
        Some(Value::String(state)) => match state.as_str() {
            "open" => Ok(Some("open")),
            "closed" => Ok(Some("closed")),
            "all" => Ok(Some("all")),
            _ => Err(invalid("state", "must be one of `open`, `closed`, `all`")),
        },
        Some(_) => Err(invalid("state", "must be one of `open`, `closed`, `all`")),
    }
}

/// Reads the optional page size.
fn optional_per_page(input: &Map<String, Value>) -> Result<Option<u64>, ConnectorError> {
    let number = match input.get("per_page") {
        None => return Ok(None),
        Some(Value::Number(number)) => number,
        Some(_) => return Err(per_page_error()),
    };
    match number.as_u64() {
        Some(value) if (1..=100).contains(&value) => Ok(Some(value)),
        _ => Err(per_page_error()),
    }
}

fn per_page_error() -> ConnectorError {
    invalid("per_page", "must be an integer between 1 and 100")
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

/// Turns one provider response into a value or an error.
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
/// Only GitHub's own `message` field is kept from the body, so a response can
/// never echo a credential through this path.
fn provider_error(status: u16, body: &str) -> ConnectorError {
    if status == 401 {
        return ConnectorError::AuthExpired;
    }
    let message = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("message")
                .and_then(Value::as_str)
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

    const TOKEN: &str = "ghp_test_token_value";

    fn context() -> ExecCtx {
        ExecCtx {
            account_id: "account".to_string(),
            request_id: "request".to_string(),
            deadline_ms: 0,
        }
    }

    fn connector(replies: Vec<(&str, u16, Value)>) -> GithubConnector {
        GithubConnector::with_api(TOKEN.to_string(), GithubApi::fixed(replies))
    }

    #[test]
    fn exposes_the_five_read_actions_in_order() {
        let connector = connector(Vec::new());
        let names: Vec<String> = connector
            .actions()
            .into_iter()
            .map(|action| action.name)
            .collect();

        assert_eq!(
            names,
            vec![
                "github_get_repository",
                "github_list_issues",
                "github_get_issue",
                "github_search_code",
                "github_whoami",
            ]
        );
        assert!(connector
            .actions()
            .iter()
            .all(|action| action.effect == ActionEffect::Read));
    }

    #[test]
    fn every_schema_is_a_closed_object_with_its_required_fields() {
        let connector = connector(Vec::new());
        let expected: [(&str, &[&str]); 5] = [
            ("github_get_repository", &["owner", "repo"]),
            ("github_list_issues", &["owner", "repo"]),
            ("github_get_issue", &["owner", "repo", "number"]),
            ("github_search_code", &["q"]),
            ("github_whoami", &[]),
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
    async fn each_action_reaches_its_method_and_path() {
        let cases: [(&str, Value, &str, Value); 5] = [
            (
                "github_get_repository",
                json!({"owner": "octocat", "repo": "hello-world"}),
                "GET /repos/octocat/hello-world",
                json!({"full_name": "octocat/hello-world"}),
            ),
            (
                "github_list_issues",
                json!({"owner": "octocat", "repo": "hello-world", "state": "open", "per_page": 2}),
                "GET /repos/octocat/hello-world/issues?state=open&per_page=2",
                json!([{"number": 1}]),
            ),
            (
                "github_get_issue",
                json!({"owner": "octocat", "repo": "hello-world", "number": 7}),
                "GET /repos/octocat/hello-world/issues/7",
                json!({"number": 7}),
            ),
            (
                "github_search_code",
                json!({"q": "cottage"}),
                "GET /search/code?q=cottage",
                json!({"total_count": 0}),
            ),
            (
                "github_whoami",
                json!({}),
                "GET /user",
                json!({"login": "octocat"}),
            ),
        ];

        for (action, input, line, body) in cases {
            let connector = connector(vec![(line, 200, body.clone())]);
            let value = connector
                .execute(&context(), action, input)
                .await
                .unwrap_or_else(|error| panic!("`{action}` failed: {error}"));

            assert_eq!(value, body, "{action}");
            assert_eq!(connector.api.requests(), vec![line.to_string()], "{action}");
        }
    }

    #[tokio::test]
    async fn invalid_input_names_the_field_and_sends_nothing() {
        let cases: [(&str, Value, &str); 7] = [
            (
                "github_get_repository",
                json!({"repo": "hello-world"}),
                "`owner`",
            ),
            (
                "github_get_repository",
                json!({"owner": 42, "repo": "hello-world"}),
                "`owner`",
            ),
            (
                "github_list_issues",
                json!({"owner": "octocat", "repo": "hello-world", "per_page": 0}),
                "`per_page`",
            ),
            (
                "github_list_issues",
                json!({"owner": "octocat", "repo": "hello-world", "per_page": 101}),
                "`per_page`",
            ),
            (
                "github_get_issue",
                json!({"owner": "octocat", "repo": "hello-world", "number": 0}),
                "`number`",
            ),
            ("github_search_code", json!({"q": ""}), "`q`"),
            (
                "github_get_repository",
                json!({"owner": "octocat", "repo": "hello-world", "extra": true}),
                "`extra`",
            ),
        ];

        for (action, input, field) in cases {
            let connector = connector(Vec::new());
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
        let connector = connector(Vec::new());
        let result = connector
            .execute(&context(), "github_delete_repository", json!({}))
            .await;

        assert_eq!(
            result,
            Err(ConnectorError::NotAllowed(
                "github_delete_repository".to_string()
            ))
        );
    }

    #[tokio::test]
    async fn a_revoked_token_is_reported_as_expired() {
        let connector = connector(vec![(
            "GET /user",
            401,
            json!({"message": "Bad credentials"}),
        )]);
        let result = connector
            .execute(&context(), "github_whoami", json!({}))
            .await;

        assert_eq!(result, Err(ConnectorError::AuthExpired));
        assert!(!result.unwrap_err().to_string().contains(TOKEN));
    }

    #[tokio::test]
    async fn forbidden_and_missing_are_provider_errors_without_the_token() {
        let cases: [(&str, &str, u16, Value, Value); 3] = [
            (
                "github_whoami",
                "GET /user",
                403,
                json!({"message": "API rate limit exceeded"}),
                json!({}),
            ),
            (
                "github_get_repository",
                "GET /repos/octocat/missing",
                404,
                json!({"message": "Not Found"}),
                json!({"owner": "octocat", "repo": "missing"}),
            ),
            (
                "github_whoami",
                "GET /user",
                429,
                json!({"message": "Too many requests"}),
                json!({}),
            ),
        ];

        for (action, line, status, body, input) in cases {
            let connector = connector(vec![(line, status, body)]);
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
                    assert!(!message.contains(TOKEN));
                }
                other => panic!("`{action}` returned {other:?}"),
            }
            assert!(!error.to_string().contains(TOKEN));
        }
    }

    #[test]
    fn the_actions_install_into_a_policy() {
        let connector = connector(Vec::new());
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
        assert!(!policy.is_allowed("github_delete_repository"));
        assert!(!policy.allows_write());
    }
}
