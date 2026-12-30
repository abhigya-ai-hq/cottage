//! Client for vendor-hosted MCP servers over Streamable HTTP.
//!
//! Each call opens a short-lived session, authenticates with a bearer token,
//! lists or calls one tool, and closes the session. Every call has a deadline.
//!
//! The token never leaves the connection: it is not logged, and no error
//! message carries it. A transport failure names the host only, because a
//! transport error string can hold the whole URL, query string included.

use std::fmt;
use std::future::Future;
use std::time::Duration;

use rmcp::model::{CallToolRequestParams, CallToolResult, ClientConfig, ProtocolVersion, Tool};
use rmcp::service::{ClientInitializeError, RoleClient, RunningService, ServiceError};
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::ServiceExt;
use serde_json::{json, Map, Value};

use super::policy::qualify;
use super::registry;
use super::types::{ActionEffect, ConnectorAction, ConnectorError};

/// Longest provider message kept in an error.
const MAX_PROVIDER_MESSAGE_CHARS: usize = 300;

/// Verbs that only read. A name or description may use any inflection.
const READ_VERBS: [&str; 14] = [
    "get", "list", "search", "read", "find", "fetch", "describe", "query", "retrieve", "lookup",
    "show", "view", "export", "download",
];

/// Verbs that can change data. A tie with a read verb resolves to write.
const WRITE_VERBS: [&str; 22] = [
    "create", "update", "delete", "send", "post", "put", "patch", "remove", "write", "upload",
    "move", "rename", "archive", "trash", "invite", "share", "comment", "reply", "publish",
    "merge", "close", "assign",
];

/// One authenticated Streamable HTTP connection.
#[derive(Clone)]
pub struct McpConnection {
    /// Endpoint of the server, as published in discovery.
    pub url: String,
    /// Bearer token for the endpoint. Never logged.
    pub bearer: String,
}

impl fmt::Debug for McpConnection {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("McpConnection")
            .field("url", &self.url)
            .field("bearer", &"<redacted>")
            .finish()
    }
}

/// Transport-only client for remote MCP servers.
pub struct McpClient;

impl McpClient {
    /// Lists every tool the server exposes, mapped to connector actions.
    ///
    /// A tool whose name the policy cannot qualify is dropped rather than
    /// failing the whole listing: one vendor tool may not take down a
    /// connection. The provider comes from the catalog entry for `conn.url`.
    pub async fn list_tools(
        conn: &McpConnection,
        timeout_ms: u64,
    ) -> Result<Vec<ConnectorAction>, ConnectorError> {
        let provider = provider_for(&conn.url)?;
        let tools = within(timeout_ms, fetch_tools(conn)).await?;

        Ok(tools
            .iter()
            .filter_map(|tool| action_from_tool(provider, tool))
            .collect())
    }

    /// Calls one tool by name and returns the full result.
    ///
    /// `name` may be the qualified action name the model sees
    /// (`notion_search`) or the server's own name (`search`): a leading
    /// `<provider>_` is dropped when the endpoint belongs to a catalog entry.
    pub async fn call_tool(
        conn: &McpConnection,
        name: &str,
        input: Value,
        timeout_ms: u64,
    ) -> Result<Value, ConnectorError> {
        let arguments = arguments(input)?;

        within(
            timeout_ms,
            call_tool(conn, server_tool_name(&conn.url, name), arguments),
        )
        .await
    }
}

/// Counts the tools a server exposes, for the connect flow.
pub async fn probe(conn: &McpConnection, timeout_ms: u64) -> Result<usize, ConnectorError> {
    let tools = within(timeout_ms, fetch_tools(conn)).await?;

    Ok(tools.len())
}

/// Opens a session, lists every tool page, and closes the session.
async fn fetch_tools(conn: &McpConnection) -> Result<Vec<Tool>, ConnectorError> {
    let service = connect(conn).await?;
    let outcome = service.peer().list_all_tools().await;
    let _ = service.cancel().await;

    outcome.map_err(|error| service_error(&conn.url, error))
}

/// Opens a session, calls one tool, and closes the session.
async fn call_tool(
    conn: &McpConnection,
    name: &str,
    arguments: Map<String, Value>,
) -> Result<Value, ConnectorError> {
    let service = connect(conn).await?;
    let params = CallToolRequestParams::new(name.to_owned()).with_arguments(arguments);
    let outcome = service.peer().call_tool(params).await;
    let _ = service.cancel().await;
    let result = outcome.map_err(|error| service_error(&conn.url, error))?;

    if result.is_error == Some(true) {
        return Err(ConnectorError::Provider {
            status: 200,
            message: error_message(&result),
        });
    }

    serde_json::to_value(&result).map_err(|_| ConnectorError::Transport(unreachable(&conn.url)))
}

/// Protocol revision this client opens a session with.
///
/// rmcp defaults to the newest revision it knows, `2026-07-28`, which dropped
/// the `initialize` handshake. A server that still opens a session answers that
/// revision with `-32601 Method not supported`; Google Workspace does, so the
/// session fails before a single tool is listed. `2025-06-18` keeps the
/// handshake every published server implements today.
const PROTOCOL_VERSION: ProtocolVersion = ProtocolVersion::V_2025_06_18;

/// Client identity offered in the session handshake.
fn client_config() -> ClientConfig {
    ClientConfig::default().with_protocol_version(PROTOCOL_VERSION)
}

/// Maximum redirects one request follows.
const MAX_REDIRECTS: usize = 10;

/// HTTP client that carries a provider session.
///
/// Same settings as the client rmcp builds for itself, except the TLS backend:
/// on Android the platform verifier rejects some production certificates, so
/// connector requests verify against the bundled Mozilla root set, like every
/// other connector client.
fn http_client() -> Result<reqwest::Client, ConnectorError> {
    let builder = reqwest::Client::builder()
        .pool_max_idle_per_host(0)
        .redirect(redirect_policy());
    super::tls::configure_connector_tls(builder)
        .and_then(|builder| {
            builder
                .build()
                .map_err(|_| "connector HTTP client".to_string())
        })
        .map_err(|_| ConnectorError::Transport("cannot build a session client".to_string()))
}

/// Follows only same-origin 307 and 308 redirects, up to [`MAX_REDIRECTS`].
///
/// Those keep the method and body, so the JSON-RPC message survives the hop.
/// A 301, 302 or 303 would drop the body, and a cross-origin redirect would
/// replay the bearer token to another host, so both stop at the redirect.
fn redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        let keeps_method = matches!(
            attempt.status(),
            reqwest::StatusCode::TEMPORARY_REDIRECT | reqwest::StatusCode::PERMANENT_REDIRECT
        );
        let same_origin = attempt
            .previous()
            .first()
            .is_some_and(|original| original.origin() == attempt.url().origin());
        if !keeps_method || !same_origin {
            attempt.stop()
        } else if attempt.previous().len() > MAX_REDIRECTS {
            attempt.error(format!("exceeded {MAX_REDIRECTS} redirects"))
        } else {
            // Paths only: the origin is unchanged and a query may carry a token.
            log::debug!(
                "session redirect {} -> {}",
                attempt.previous().last().map_or("", |url| url.path()),
                attempt.url().path()
            );
            attempt.follow()
        }
    })
}

/// Starts a Streamable HTTP session with a bearer token.
async fn connect(
    conn: &McpConnection,
) -> Result<RunningService<RoleClient, ClientConfig>, ConnectorError> {
    // The transport adds the `Bearer ` prefix itself, so the raw token goes in.
    let config = StreamableHttpClientTransportConfig::with_uri(conn.url.clone())
        .auth_header(conn.bearer.clone());
    let transport = StreamableHttpClientTransport::with_client(http_client()?, config);

    client_config()
        .serve(transport)
        .await
        .map_err(|error| initialize_error(&conn.url, error))
}

/// Runs one unit of work under the caller's deadline.
async fn within<F, T>(timeout_ms: u64, work: F) -> Result<T, ConnectorError>
where
    F: Future<Output = Result<T, ConnectorError>>,
{
    match tokio::time::timeout(Duration::from_millis(timeout_ms), work).await {
        Ok(result) => result,
        Err(_) => Err(ConnectorError::Transport("timeout".to_string())),
    }
}

/// Resolves the catalog provider for an endpoint.
fn provider_for(url: &str) -> Result<&'static str, ConnectorError> {
    registry::list()
        .iter()
        .find(|entry| entry.url == Some(url))
        .map(|entry| entry.id)
        .ok_or_else(|| ConnectorError::Unsupported(format!("no catalog entry for {url}")))
}

/// Resolves the name a server knows a tool by.
///
/// An endpoint that is not in the catalog (an address connector) keeps the
/// name it was given.
fn server_tool_name<'a>(url: &str, name: &'a str) -> &'a str {
    match provider_for(url) {
        Ok(provider) => strip_provider_prefix(provider, name),
        Err(_) => name,
    }
}

/// Maps a tool to a connector action, or explains why it cannot be mapped.
fn action_from_tool(provider: &str, tool: &Tool) -> Option<ConnectorAction> {
    let schema = Value::Object(tool.input_schema.as_ref().clone());
    let schema = if schema.as_object().is_some_and(|object| object.is_empty()) {
        None
    } else {
        Some(schema)
    };

    match build_action(
        provider,
        &tool.name,
        tool.description.as_deref().unwrap_or_default(),
        schema.as_ref(),
    ) {
        Ok(action) => Some(action),
        Err(reason) => {
            log::debug!("dropping MCP tool: {reason}");
            None
        }
    }
}

/// Builds one action from a remote name, a description, and a schema.
fn build_action(
    provider: &str,
    remote_name: &str,
    description: &str,
    schema: Option<&Value>,
) -> Result<ConnectorAction, String> {
    let name = qualify(provider, strip_provider_prefix(provider, remote_name))?;

    Ok(ConnectorAction {
        name,
        description: description.to_string(),
        input_schema: schema_value(schema),
        effect: classify(remote_name, description),
    })
}

/// Drops one leading `<provider>_`, so a server that namespaces its own tools
/// is not qualified twice.
fn strip_provider_prefix<'a>(provider: &str, remote_name: &'a str) -> &'a str {
    remote_name
        .strip_prefix(provider)
        .and_then(|rest| rest.strip_prefix('_'))
        .unwrap_or(remote_name)
}

/// Returns the server schema, or an empty object schema when it has none.
fn schema_value(schema: Option<&Value>) -> Value {
    match schema {
        Some(value @ Value::Object(map)) if !map.is_empty() => value.clone(),
        _ => json!({ "type": "object", "properties": {} }),
    }
}

/// Classifies an action. Write verbs win ties, and an unrecognized action is
/// treated as a write so an unknown tool cannot bypass a read-only policy.
fn classify(name: &str, description: &str) -> ActionEffect {
    let words = tokens(&format!("{name} {description}"));

    if words.iter().any(|word| matches_verb(word, &WRITE_VERBS)) {
        ActionEffect::Write
    } else if words.iter().any(|word| matches_verb(word, &READ_VERBS)) {
        ActionEffect::Read
    } else {
        ActionEffect::Write
    }
}

/// Splits text into lowercase words, including camelCase boundaries.
fn tokens(text: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let mut previous_was_lower = false;

    for character in text.chars() {
        if !character.is_ascii_alphanumeric() {
            if !current.is_empty() {
                words.push(std::mem::take(&mut current));
            }
            previous_was_lower = false;
            continue;
        }
        if character.is_ascii_uppercase() && previous_was_lower && !current.is_empty() {
            words.push(std::mem::take(&mut current));
        }
        current.push(character.to_ascii_lowercase());
        previous_was_lower = !character.is_ascii_uppercase();
    }

    if !current.is_empty() {
        words.push(current);
    }

    words
}

/// Reports whether a word is a verb or one of its common inflections.
fn matches_verb(word: &str, verbs: &[&str]) -> bool {
    verbs.iter().any(|verb| {
        word == *verb
            || word == format!("{verb}s")
            || word == format!("{verb}es")
            || word == format!("{verb}ed")
            || word == format!("{verb}d")
            || word == format!("{verb}ing")
            || verb
                .strip_suffix('e')
                .is_some_and(|stem| word == format!("{stem}ing") || word == format!("{stem}ed"))
            || verb
                .chars()
                .last()
                .filter(|last| !"aeiou".contains(*last))
                .is_some_and(|last| {
                    word == format!("{verb}{last}ing") || word == format!("{verb}{last}ed")
                })
    })
}

/// Parses tool input as a JSON object.
fn arguments(input: Value) -> Result<Map<String, Value>, ConnectorError> {
    match input {
        Value::Object(map) => Ok(map),
        Value::Null => Ok(Map::new()),
        _ => Err(ConnectorError::InvalidInput(
            "tool input must be a JSON object".to_string(),
        )),
    }
}

/// Describes a tool result that the server marked as an error.
fn error_message(result: &CallToolResult) -> String {
    if let Some(text) = result.content.iter().find_map(|block| block.as_text()) {
        return truncate(&text.text);
    }
    match &result.structured_content {
        Some(value) => truncate(&value.to_string()),
        None => "tool reported an error without a message".to_string(),
    }
}

/// Keeps the first [`MAX_PROVIDER_MESSAGE_CHARS`] characters of a message.
fn truncate(message: &str) -> String {
    message.chars().take(MAX_PROVIDER_MESSAGE_CHARS).collect()
}

/// Maps an error that arrived after the session was established.
fn service_error(url: &str, error: ServiceError) -> ConnectorError {
    match error {
        ServiceError::McpError(data) => ConnectorError::Provider {
            status: 200,
            message: truncate(&data.message),
        },
        ServiceError::Timeout { .. } => ConnectorError::Transport("timeout".to_string()),
        error if error.auth_challenge().is_some() => ConnectorError::AuthRequired,
        error => {
            log::warn!(
                "session to {} failed: {}",
                host_only(url),
                transport_detail(&format!("{error:?}"))
            );
            ConnectorError::Transport(unreachable(url))
        }
    }
}

/// Maps an error raised while the session was being established.
fn initialize_error(url: &str, error: ClientInitializeError) -> ConnectorError {
    match error {
        ClientInitializeError::JsonRpcError(data) => ConnectorError::Provider {
            status: 200,
            message: truncate(&data.message),
        },
        error if error.is_authorization_required() => ConnectorError::AuthRequired,
        error => {
            log::warn!(
                "session to {} failed: {}",
                host_only(url),
                transport_detail(&format!("{error:?}"))
            );
            ConnectorError::Transport(unreachable(url))
        }
    }
}

/// Wording for a failure that carries no provider detail. Names the host only.
fn unreachable(url: &str) -> String {
    format!("cannot reach {}", host_only(url))
}

/// Describes a transport failure without the part that may carry credentials.
///
/// The raw error can hold the whole request URL, and a query string is where a
/// provider puts its own parameters, so everything from `?` or `#` on is cut
/// before the line reaches a log. The outer wrappers only name the transport
/// type, which is the same for every connector, so the innermost cause is what
/// gets the budget.
fn transport_detail(error: &str) -> String {
    let cause = error
        .rsplit_once("error: ")
        .map_or(error, |(_, cause)| cause);
    let head = cause.split(['?', '#']).next().unwrap_or_default();
    truncate(head)
}

/// Returns the authority of a URL, without scheme, user information, path, or
/// query string.
fn host_only(url: &str) -> String {
    let authority = url.split_once("://").map_or(url, |(_, rest)| rest);
    let authority = authority.split(['/', '?', '#']).next().unwrap_or_default();
    let authority = authority.rsplit('@').next().unwrap_or_default();

    if authority.is_empty() {
        "<unknown host>".to_string()
    } else {
        authority.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOTION_URL: &str = "https://mcp.notion.com/mcp";
    const TOKEN: &str = "test-bearer-token";

    #[test]
    fn handshake_names_a_version_that_still_initializes() {
        let config = client_config();

        assert_eq!(config.protocol_version, PROTOCOL_VERSION);
        assert!(
            config.protocol_version.has_initialize(),
            "a session handshake needs a revision that still has initialize"
        );
    }

    fn connection(url: &str) -> McpConnection {
        McpConnection {
            url: url.to_string(),
            bearer: TOKEN.to_string(),
        }
    }

    #[test]
    fn classifies_names_by_effect() {
        let cases = [
            ("get_page", ActionEffect::Read),
            ("list_pages", ActionEffect::Read),
            ("search_workspace", ActionEffect::Read),
            ("read_file", ActionEffect::Read),
            ("find_user", ActionEffect::Read),
            ("fetch_issue", ActionEffect::Read),
            ("describe_table", ActionEffect::Read),
            ("query_database", ActionEffect::Read),
            ("retrieve_document", ActionEffect::Read),
            ("lookup_contact", ActionEffect::Read),
            ("show_board", ActionEffect::Read),
            ("export_report", ActionEffect::Read),
            ("download_attachment", ActionEffect::Read),
            ("create_page", ActionEffect::Write),
            ("update_task", ActionEffect::Write),
            ("delete_record", ActionEffect::Write),
            ("send_message", ActionEffect::Write),
            ("post_update", ActionEffect::Write),
            ("patch_issue", ActionEffect::Write),
            ("remove_member", ActionEffect::Write),
            ("upload_file", ActionEffect::Write),
            ("rename_board", ActionEffect::Write),
            ("share_page", ActionEffect::Write),
            ("archive_card", ActionEffect::Write),
            ("assign_issue", ActionEffect::Write),
            ("update_search_index", ActionEffect::Write),
            ("list_then_delete", ActionEffect::Write),
            ("frobnicate", ActionEffect::Write),
            ("", ActionEffect::Write),
        ];

        for (name, expected) in cases {
            assert_eq!(classify(name, ""), expected, "name `{name}`");
        }
    }

    #[test]
    fn classifies_by_description() {
        assert_eq!(
            classify("pages", "Lists pages in a workspace"),
            ActionEffect::Read
        );
        assert_eq!(
            classify("pages", "Retrieves one page by id"),
            ActionEffect::Read
        );
        assert_eq!(
            classify("pages", "Deletes the given page"),
            ActionEffect::Write
        );
        assert_eq!(
            classify("pages", "Searches pages and then removes them"),
            ActionEffect::Write
        );
        assert_eq!(classify("pages", "Works with a page"), ActionEffect::Write);
    }

    #[test]
    fn qualifies_remote_names_without_doubling_the_provider() {
        let action = build_action("notion", "search", "", None).expect("search not mapped");
        assert_eq!(action.name, "notion_search");

        let action = build_action("notion", "notion_search", "", None).expect("search not mapped");
        assert_eq!(action.name, "notion_search");
    }

    #[test]
    fn drops_only_the_first_provider_prefix() {
        assert_eq!(strip_provider_prefix("notion", "notion_search"), "search");
        assert_eq!(
            strip_provider_prefix("notion", "notion_notion_search"),
            "notion_search"
        );
        assert_eq!(strip_provider_prefix("notion", "search"), "search");
        assert_eq!(strip_provider_prefix("notion", "notions"), "notions");
        assert_eq!(strip_provider_prefix("notion", "notion"), "notion");
    }

    #[test]
    fn refuses_names_the_policy_cannot_carry() {
        let error = build_action("notion", "read", "", None).expect_err("reserved name accepted");
        assert!(error.contains("built-in"), "unexpected reason: {error}");

        let error = build_action("notion", "Read", "", None).expect_err("reserved name accepted");
        assert!(error.contains("built-in"), "unexpected reason: {error}");
    }

    #[test]
    fn maps_a_camel_case_vendor_tool() {
        let mut tool = Tool::default();
        tool.name = "getJiraIssue".into();
        tool.description = Some("Get a Jira issue".into());

        let action = action_from_tool("atlassian", &tool).expect("camelCase tool dropped");

        assert_eq!(action.name, "atlassian_get_jira_issue");
        assert_eq!(action.effect, ActionEffect::Read);
    }

    #[test]
    fn calls_a_tool_by_its_qualified_or_remote_name() {
        assert_eq!(server_tool_name(NOTION_URL, "notion_search"), "search");
        assert_eq!(server_tool_name(NOTION_URL, "search"), "search");
        assert_eq!(
            server_tool_name("https://example.com/mcp", "search"),
            "search"
        );
    }

    #[test]
    fn missing_schema_becomes_an_object_schema() {
        let action = build_action("notion", "search", "Search pages", None).expect("not mapped");
        assert_eq!(
            action.input_schema,
            json!({ "type": "object", "properties": {} })
        );

        let action =
            build_action("notion", "search", "Search pages", Some(&json!({}))).expect("not mapped");
        assert_eq!(
            action.input_schema,
            json!({ "type": "object", "properties": {} })
        );
    }

    #[test]
    fn preserves_a_full_input_schema() {
        let schema = json!({
            "type": "object",
            "properties": {
                "query": { "type": "string", "description": "Search text" },
                "filter": {
                    "type": "object",
                    "properties": { "owner": { "type": "string" } }
                }
            },
            "required": ["query"]
        });

        let action =
            build_action("notion", "search", "Search pages", Some(&schema)).expect("not mapped");

        assert_eq!(action.input_schema, schema);
        assert_eq!(action.description, "Search pages");
    }

    #[test]
    fn maps_a_typed_tool_with_its_description() {
        let mut tool = Tool::default();
        tool.name = "search".into();
        tool.description = Some("Search pages".into());

        let action = action_from_tool("notion", &tool).expect("not mapped");

        assert_eq!(action.name, "notion_search");
        assert_eq!(action.description, "Search pages");
        assert_eq!(action.effect, ActionEffect::Read);
        assert_eq!(
            action.input_schema,
            json!({ "type": "object", "properties": {} })
        );
    }

    #[test]
    fn an_absent_description_maps_to_an_empty_string() {
        let mut tool = Tool::default();
        tool.name = "list_pages".into();
        tool.description = None;

        let action = action_from_tool("notion", &tool).expect("not mapped");

        assert_eq!(action.description, "");
        assert_eq!(action.effect, ActionEffect::Read);
    }

    #[test]
    fn debug_redacts_the_bearer() {
        let rendered = format!("{:?}", connection(NOTION_URL));

        assert!(
            rendered.contains("<redacted>"),
            "missing marker: {rendered}"
        );
        assert!(rendered.contains(NOTION_URL));
        assert!(!rendered.contains(TOKEN), "token leaked: {rendered}");
    }

    #[test]
    fn resolves_the_provider_from_the_catalog() {
        assert_eq!(provider_for(NOTION_URL), Ok("notion"));
        assert_eq!(provider_for("https://mcp.linear.app/mcp"), Ok("linear"));
    }

    #[test]
    fn an_unknown_endpoint_names_the_url() {
        let url = "https://example.com/not-a-connector";
        let error = provider_for(url).expect_err("unknown endpoint accepted");

        assert_eq!(
            error,
            ConnectorError::Unsupported(format!("no catalog entry for {url}"))
        );
    }

    #[test]
    fn transport_errors_name_the_host_only() {
        assert_eq!(
            host_only("https://mcp.notion.com/mcp?token=secret"),
            "mcp.notion.com"
        );
        assert_eq!(host_only("https://mcp.notion.com"), "mcp.notion.com");
        assert_eq!(host_only("mcp.notion.com/mcp"), "mcp.notion.com");
        assert_eq!(
            host_only("https://user:pass@mcp.notion.com/mcp"),
            "mcp.notion.com"
        );
        assert_eq!(host_only(""), "<unknown host>");

        let message = unreachable("https://mcp.notion.com/mcp?token=secret");
        assert_eq!(message, "cannot reach mcp.notion.com");
        assert!(!message.contains("secret"));
    }

    #[test]
    fn transport_detail_drops_a_query_string() {
        let detail = transport_detail("request to https://host/mcp?code=secret failed");

        assert_eq!(detail, "request to https://host/mcp");
    }

    #[test]
    fn transport_detail_keeps_the_innermost_cause() {
        let detail = transport_detail(
            "TransportSend(DynamicTransportError { transport_name: \"worker\", error: \
             UnexpectedServerResponse(\"{\\\"error\\\":\\\"Method not supported\\\"}\") })",
        );

        assert_eq!(
            detail,
            "UnexpectedServerResponse(\"{\\\"error\\\":\\\"Method not supported\\\"}\") })"
        );
    }

    #[test]
    fn truncates_a_long_provider_message() {
        let message = "é".repeat(MAX_PROVIDER_MESSAGE_CHARS + 50);
        let truncated = truncate(&message);

        assert_eq!(truncated.chars().count(), MAX_PROVIDER_MESSAGE_CHARS);
        assert!(truncate("short").eq("short"));
    }

    #[test]
    fn rejects_tool_input_that_is_not_an_object() {
        assert!(arguments(json!({ "query": "x" })).is_ok());
        assert!(arguments(Value::Null).is_ok());
        assert_eq!(
            arguments(json!("x")),
            Err(ConnectorError::InvalidInput(
                "tool input must be a JSON object".to_string()
            ))
        );
    }
}
