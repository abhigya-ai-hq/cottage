//! Connected apps, offered to the agent as Pi tools.
//!
//! A connector publishes its own actions: a native provider a fixed list, a
//! remote MCP server the tool list it reported at connect time. This module
//! turns that list into one Pi tool per action, using the action's own JSON
//! Schema unchanged, and forwards a call to the connector that owns it.
//!
//! Every read runs on its own; every write is confirmed by
//! `policy::ToolGate`, because a connector write changes the person's data in
//! a service outside the workspace. A connector the gate does not know is
//! blocked, so this module and the gate must agree on the tool names.
//!
//! The registry is snapshotted when the session starts. A connector that is
//! added or reconnected later belongs to the next session, not this one.

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use pi_agent_core::{AgentToolResult, FnTool, ToolInvocation};
use pi_ai::Tool;
use pi_coding_agent::extensions::{Extension, ExtensionApi, ToolPrompt};
use serde_json::Value;

use crate::agent::events::{cap_text, MAX_TOOL_OUTPUT_CHARS};
use crate::agent::policy::ConnectorToolPolicy;
use crate::connectors::connector::{Connector, ConnectorRegistry};
use crate::connectors::policy as connector_policy;
use crate::connectors::registry as catalog;
use crate::connectors::types::{ActionEffect, ConnectorAction, ConnectorError, ExecCtx};

/// The most characters one failure message may carry.
pub const MAX_ERROR_CHARS: usize = 300;
/// The most characters of an action's description that the label carries.
pub const MAX_ACTION_WORDS_CHARS: usize = 60;
/// How long one connector call may run, in milliseconds.
pub const CALL_DEADLINE_MS: u64 = 30_000;
/// What the model reads instead of a credential.
const REDACTED: &str = "<redacted>";

/// One connector action, as the model sees it.
pub struct ConnectorToolSpec {
    /// The provider-qualified tool name, such as `notion_search`.
    pub name: String,
    /// The provider's display name, such as `Notion`.
    pub provider: String,
    /// The action name the connector expects.
    pub action: String,
    /// The confirmation sheet's button.
    pub label: String,
    /// What the model reads in the tool list.
    pub description: String,
    /// The provider's schema, passed through unchanged.
    pub schema: Value,
    /// Whether the action reads data or changes it.
    pub effect: ActionEffect,
}

/// The connector tools one session registers.
pub struct ConnectorToolSet {
    tools: Vec<ConnectorToolSpec>,
    connectors: HashMap<&'static str, Arc<dyn Connector>>,
}

impl ConnectorToolSet {
    /// The tool names, in catalog order.
    pub fn names(&self) -> Vec<String> {
        self.tools.iter().map(|spec| spec.name.clone()).collect()
    }

    /// What the gate needs to decide each tool.
    pub fn policies(&self) -> Vec<ConnectorToolPolicy> {
        self.tools
            .iter()
            .map(|spec| ConnectorToolPolicy {
                name: spec.name.clone(),
                provider: spec.provider.clone(),
                label: spec.label.clone(),
                effect: spec.effect,
            })
            .collect()
    }

    /// The extension that registers one Pi tool per spec.
    pub fn extension(self: &Arc<Self>) -> Arc<dyn Extension> {
        Arc::new(ConnectorToolExtension { set: self.clone() })
    }

    /// Run one spec through the connector that owns it.
    ///
    /// The context is built here, so a call carries the invocation id and a
    /// bounded deadline, and nothing from the workspace.
    async fn execute(
        &self,
        spec: &ConnectorToolSpec,
        request_id: &str,
        args: Value,
    ) -> Result<AgentToolResult, ConnectorToolFailure> {
        let Some(connector) = self.connectors.get(spec.provider.as_str()) else {
            return Err(ConnectorToolFailure::new(
                &spec.name,
                &ConnectorError::Unsupported(format!("{} is not connected", spec.provider)),
            ));
        };

        let context = ExecCtx {
            // The registry is keyed by provider and each connector owns its
            // credential, so the agent carries no separate account identity.
            account_id: String::new(),
            request_id: request_id.to_string(),
            deadline_ms: now_ms().saturating_add(CALL_DEADLINE_MS),
        };

        match connector.execute(&context, &spec.action, args).await {
            Ok(value) => Ok(AgentToolResult::text(rendered(&value))),
            Err(error) => Err(ConnectorToolFailure::new(&spec.name, &error)),
        }
    }
}

/// The success answer, rendered for the model and bounded.
fn rendered(value: &Value) -> String {
    let text = match value {
        Value::Null => "done.".to_string(),
        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| "done.".to_string()),
    };
    cap_text(&text, MAX_TOOL_OUTPUT_CHARS).0
}

/// What a failed connector tool returns. Pi turns the display text into the
/// tool error the model reads, so the card renders as a failure with copy.
#[derive(Debug)]
pub struct ConnectorToolFailure {
    tool: String,
    reason: String,
}

impl ConnectorToolFailure {
    pub fn new(tool: &str, error: &ConnectorError) -> Self {
        Self {
            tool: tool.to_string(),
            reason: bounded_reason(error),
        }
    }
}

impl fmt::Display for ConnectorToolFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{} failed. {}", self.tool, self.reason)
    }
}

impl std::error::Error for ConnectorToolFailure {}

/// The connector's message, safe to show and bounded.
///
/// A provider message can quote a URL, and a URL can carry a credential in its
/// query. The query and fragment are dropped, a value that follows `bearer`,
/// `token`, or `access_token` is replaced, and the result is capped.
fn bounded_reason(error: &ConnectorError) -> String {
    let text = error.to_string();
    let mut safe = String::with_capacity(text.len());
    let mut redact_next = false;
    for word in text.split_whitespace() {
        let word = word.split(['?', '#']).next().unwrap_or(word);
        let shown = if redact_next {
            redact_next = false;
            REDACTED
        } else {
            word
        };
        let name = word.trim_end_matches(':').to_ascii_lowercase();
        if matches!(name.as_str(), "bearer" | "token" | "access_token") {
            redact_next = true;
        }
        if !safe.is_empty() {
            safe.push(' ');
        }
        safe.push_str(shown);
    }
    safe.chars().take(MAX_ERROR_CHARS).collect()
}

/// Wall-clock time in milliseconds since the epoch.
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_millis() as u64)
        .unwrap_or_default()
}

/// The extension that registers every connector tool.
struct ConnectorToolExtension {
    set: Arc<ConnectorToolSet>,
}

impl Extension for ConnectorToolExtension {
    fn name(&self) -> &str {
        "cottage-connectors"
    }

    fn register(&self, api: &mut ExtensionApi<'_>) {
        for (index, spec) in self.set.tools.iter().enumerate() {
            let declaration = Tool::new(
                spec.name.clone(),
                spec.description.clone(),
                spec.schema.clone(),
            );
            let set = self.set.clone();
            let tool = FnTool::new(declaration, move |invocation: ToolInvocation| {
                let set = set.clone();
                async move {
                    match set
                        .execute(&set.tools[index], &invocation.call_id, invocation.args)
                        .await
                    {
                        Ok(result) => Ok(result),
                        Err(failure) => Err(Box::new(failure) as pi_agent_core::ToolError),
                    }
                }
            })
            .sequential()
            .shared();

            api.register_tool(
                tool,
                ToolPrompt {
                    snippet: None,
                    guidelines: vec![connection_guideline(&spec.provider)],
                },
                true,
            );
        }
    }
}

/// What the model is told about a provider's tools.
fn connection_guideline(provider: &str) -> String {
    format!(
        "These tools reach {provider} on the person's connected account. \
         An action that writes changes {provider}'s data and runs only after the person confirms it."
    )
}

/// Build the tools for a registry snapshot: `None` when there is nothing to
/// register.
pub fn prepare(connectors: &ConnectorRegistry) -> Option<Arc<ConnectorToolSet>> {
    if connectors.is_empty() {
        return None;
    }

    let mut tools = Vec::new();
    let mut registered = HashMap::new();
    for id in connectors.ids() {
        let Some(connector) = connectors.get(id) else {
            continue;
        };
        let provider = provider_name(connector.id());
        let key = provider_key(connector.id());
        if registered.contains_key(key) {
            // Two connections under one display name would route a call to the
            // wrong provider, so the later one is left out of this session.
            log::warn!("two connectors share the name `{provider}`; keeping the first");
            continue;
        }
        for action in connector.actions() {
            match spec_for(&provider, connector.id(), &action) {
                Some(spec) => tools.push(spec),
                None => {
                    // A name that cannot be qualified is not callable, and the
                    // gate would never know it; drop it and log the reason.
                    log::warn!(
                        "connector `{}` action `{}` is not a usable tool name",
                        connector.id(),
                        action.name
                    );
                }
            }
        }
        registered.insert(key, connector);
    }

    if tools.is_empty() {
        return None;
    }

    Some(Arc::new(ConnectorToolSet {
        tools,
        connectors: registered,
    }))
}

/// The provider's display name, or its catalog id when the catalog has no row.
fn provider_name(id: &str) -> String {
    catalog::find(id)
        .map(|entry| entry.name.to_string())
        .unwrap_or_else(|| id.to_string())
}

/// The key a connector is stored under: the same name the spec and the gate
/// carry, so a call cannot drift from the confirmation.
fn provider_key(id: &'static str) -> &'static str {
    catalog::find(id).map_or(id, |entry| entry.name)
}

/// One tool spec, or `None` when the qualified name is refused.
fn spec_for(
    provider: &str,
    provider_id: &str,
    action: &ConnectorAction,
) -> Option<ConnectorToolSpec> {
    let name = match connector_policy::qualify(provider_id, &action.name) {
        Ok(name) => name,
        Err(reason) => {
            log::warn!("connector action `{}` was dropped: {reason}", action.name);
            return None;
        }
    };

    let description = action.description.trim();
    let description = if description.is_empty() {
        format!("Run the {} action on {provider}.", action.name)
    } else {
        description.to_string()
    };

    Some(ConnectorToolSpec {
        name,
        provider: provider.to_string(),
        action: action.name.clone(),
        label: format!("{provider} · {}", action_in_words(action)),
        description,
        schema: action.input_schema.clone(),
        effect: action.effect,
    })
}

/// The label's second half: the action's own words, or its name when the
/// provider gave no description.
fn action_in_words(action: &ConnectorAction) -> String {
    let words = one_line(&action.description);
    if words.is_empty() {
        return action.name.replace('_', " ");
    }
    words
        .chars()
        .take(MAX_ACTION_WORDS_CHARS)
        .collect::<String>()
        .trim_end()
        .to_string()
}

/// Collapse every whitespace run to one space, so a label stays one line.
fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connectors::connector::ConnectorFuture;
    use serde_json::json;
    use std::sync::Mutex;

    struct Stub {
        id: &'static str,
        actions: Vec<ConnectorAction>,
        reply: Result<Value, ConnectorError>,
        calls: Mutex<Vec<(String, Value)>>,
    }

    impl Stub {
        fn new(
            id: &'static str,
            actions: Vec<ConnectorAction>,
            reply: Result<Value, ConnectorError>,
        ) -> Arc<Self> {
            Arc::new(Self {
                id,
                actions,
                reply,
                calls: Mutex::new(Vec::new()),
            })
        }

        fn calls(&self) -> Vec<(String, Value)> {
            self.calls
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        }
    }

    impl Connector for Stub {
        fn id(&self) -> &'static str {
            self.id
        }

        fn actions(&self) -> Vec<ConnectorAction> {
            self.actions.clone()
        }

        fn execute<'a>(
            &'a self,
            _context: &'a ExecCtx,
            action: &'a str,
            input: Value,
        ) -> ConnectorFuture<'a, Result<Value, ConnectorError>> {
            self.calls
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push((action.to_string(), input));
            let reply = self.reply.clone();
            Box::pin(async move { reply })
        }

        fn revoke<'a>(
            &'a self,
            _context: &'a ExecCtx,
        ) -> ConnectorFuture<'a, Result<(), ConnectorError>> {
            Box::pin(async { Ok(()) })
        }
    }

    fn action(name: &str, description: &str, effect: ActionEffect) -> ConnectorAction {
        ConnectorAction {
            name: name.to_string(),
            description: description.to_string(),
            input_schema: json!({ "type": "object", "properties": {} }),
            effect,
        }
    }

    fn two_actions(prefix: &str) -> Vec<ConnectorAction> {
        vec![
            action(
                &format!("{prefix}_search"),
                "Search pages.",
                ActionEffect::Read,
            ),
            action(
                &format!("{prefix}_create"),
                "Create a page.",
                ActionEffect::Write,
            ),
        ]
    }

    fn registry(connectors: Vec<Arc<Stub>>) -> ConnectorRegistry {
        let mut registry = ConnectorRegistry::new();
        for connector in connectors {
            registry.insert(connector);
        }
        registry
    }

    #[test]
    fn an_empty_registry_registers_nothing() {
        assert!(prepare(&ConnectorRegistry::new()).is_none());
    }

    #[test]
    fn every_action_of_every_connector_becomes_one_tool() {
        let set = prepare(&registry(vec![
            Stub::new("notion", two_actions("page"), Ok(Value::Null)),
            Stub::new("github", two_actions("repo"), Ok(Value::Null)),
        ]))
        .expect("the registry has connectors");

        assert_eq!(set.tools.len(), 4);
        let mut names = set.names();
        assert_eq!(names.len(), 4);
        names.sort();
        names.dedup();
        assert_eq!(names.len(), 4, "every tool name is unique");
    }

    #[test]
    fn a_tool_name_is_qualified_and_the_label_names_the_provider() {
        let set = prepare(&registry(vec![Stub::new(
            "notion",
            two_actions("page"),
            Ok(Value::Null),
        )]))
        .expect("the registry has connectors");

        let search = set
            .tools
            .iter()
            .find(|spec| spec.action == "page_search")
            .expect("the read action exists");
        assert_eq!(search.name, "notion_page_search");
        assert_eq!(search.provider, "Notion");
        assert_eq!(search.label, "Notion · Search pages.");
        assert_eq!(search.schema, json!({ "type": "object", "properties": {} }));
    }

    #[test]
    fn an_action_without_a_description_is_named_by_its_tool() {
        let set = prepare(&registry(vec![Stub::new(
            "notion",
            vec![action("page_search", "  ", ActionEffect::Read)],
            Ok(Value::Null),
        )]))
        .expect("the registry has connectors");

        assert_eq!(set.tools[0].label, "Notion · page search");
    }

    #[test]
    fn policies_carry_the_effect_of_each_action() {
        let set = prepare(&registry(vec![Stub::new(
            "notion",
            two_actions("page"),
            Ok(Value::Null),
        )]))
        .expect("the registry has connectors");

        let policies = set.policies();
        assert_eq!(policies.len(), 2);
        assert_eq!(
            policies
                .iter()
                .find(|policy| policy.name == "notion_page_search")
                .map(|policy| policy.effect),
            Some(ActionEffect::Read)
        );
        assert_eq!(
            policies
                .iter()
                .find(|policy| policy.name == "notion_page_create")
                .map(|policy| policy.effect),
            Some(ActionEffect::Write)
        );
    }

    #[tokio::test]
    async fn a_successful_call_reaches_the_connector_and_returns_text() {
        let stub = Stub::new(
            "notion",
            two_actions("page"),
            Ok(json!({ "results": ["First"] })),
        );
        let set = prepare(&registry(vec![stub.clone()])).expect("the registry has connectors");
        let spec = set
            .tools
            .iter()
            .find(|spec| spec.effect == ActionEffect::Read)
            .expect("a read tool exists");

        let result = set
            .execute(spec, "call_1", json!({ "query": "first" }))
            .await
            .expect("the call succeeds");
        let text = pi_ai::content_text(&result.content);
        assert!(text.contains("First"), "{text}");
        assert_eq!(
            stub.calls(),
            vec![("page_search".to_string(), json!({ "query": "first" }))]
        );
    }

    #[tokio::test]
    async fn a_failure_shows_the_display_string_bounded() {
        let set = prepare(&registry(vec![Stub::new(
            "notion",
            two_actions("page"),
            Err(ConnectorError::AuthExpired),
        )]))
        .expect("the registry has connectors");
        let spec = &set.tools[0];

        let failure = set
            .execute(spec, "call_1", json!({}))
            .await
            .expect_err("the call fails");
        assert_eq!(
            failure.to_string(),
            format!("{} failed. authentication expired", spec.name)
        );

        let long = "x".repeat(MAX_ERROR_CHARS * 2);
        let failure =
            ConnectorToolFailure::new(spec.name.as_str(), &ConnectorError::Transport(long));
        let shown = failure.to_string();
        assert!(shown.chars().count() <= MAX_ERROR_CHARS + spec.name.len() + 16);
        assert!(shown.contains("transport error"));
    }

    #[test]
    fn a_url_query_and_a_bearer_value_never_reach_the_model() {
        let failure = ConnectorToolFailure::new(
            "notion_search",
            &ConnectorError::Transport(
                "GET https://api.example.com/v1/pages?access_token=abc123 failed; bearer abc123 rejected"
                    .to_string(),
            ),
        );
        let shown = failure.to_string();
        assert!(!shown.contains("abc123"), "{shown}");
        assert!(!shown.contains("access_token"), "{shown}");
        assert!(shown.contains("<redacted>"), "{shown}");
    }
}
