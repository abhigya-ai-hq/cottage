//! Action naming and per-connector allow rules.

use super::catalog::CatalogEntry;

/// Longest qualified action name the model may see.
pub const MAX_QUALIFIED_NAME_LEN: usize = 63;

/// Built-in client tools a connector action may not shadow.
const RESERVED_TOOL_NAMES: [&str; 9] = [
    "read",
    "write",
    "edit",
    "grep",
    "find",
    "ls",
    "read_image",
    "todo_write",
    "request_user_input",
];

/// Joins a provider and an action into a qualified snake_case name.
///
/// Both parts are normalised to snake_case before validation, because most MCP
/// servers publish camelCase tool names: `getJiraIssue` becomes
/// `get_jira_issue`. Acronym runs split as words, so `getURL` becomes `get_url`
/// and `parseHTTPResponse` becomes `parse_http_response`. Spaces and hyphens are
/// separators. A part that is already snake_case is unchanged.
///
/// Reserved built-in names are still refused both as the whole name and as the
/// bare action, so normalisation cannot rename a built-in.
pub fn qualify(provider: &str, action: &str) -> Result<String, String> {
    let provider = normalise(provider, "provider")?;
    let action = normalise(action, "action")?;

    if RESERVED_TOOL_NAMES.contains(&action.as_str()) {
        return Err(format!(
            "action `{action}` collides with a built-in tool name"
        ));
    }

    let qualified = format!("{provider}_{action}");
    if qualified.len() > MAX_QUALIFIED_NAME_LEN {
        return Err(format!(
            "qualified name is {} bytes, limit is {MAX_QUALIFIED_NAME_LEN}",
            qualified.len()
        ));
    }
    if RESERVED_TOOL_NAMES.contains(&qualified.as_str()) {
        return Err(format!(
            "qualified name `{qualified}` collides with a built-in tool name"
        ));
    }

    Ok(qualified)
}

/// Converts one part to snake_case ASCII and checks the result.
///
/// Errors name the part and the reason, so a dropped vendor tool is diagnosable
/// from a log line.
fn normalise(part: &str, role: &str) -> Result<String, String> {
    if part.is_empty() {
        return Err(format!("{role} is empty"));
    }
    if !part.is_ascii() {
        let bad = part
            .chars()
            .find(|character| !character.is_ascii())
            .unwrap_or_default();
        return Err(format!(
            "{role} `{part}` contains non-ASCII character `{bad}`"
        ));
    }

    let characters: Vec<char> = part.chars().collect();
    let mut separated = String::with_capacity(part.len() + 8);

    for (index, character) in characters.iter().copied().enumerate() {
        if character == '-' || character.is_ascii_whitespace() {
            separated.push('_');
            continue;
        }

        let previous = index.checked_sub(1).map(|index| characters[index]);
        let next = characters.get(index + 1).copied();
        let starts_a_word = previous.is_some_and(|previous| {
            ((previous.is_ascii_lowercase() || previous.is_ascii_digit())
                && character.is_ascii_uppercase())
                || (previous.is_ascii_uppercase()
                    && character.is_ascii_uppercase()
                    && next.is_some_and(|next| next.is_ascii_lowercase()))
        });
        if starts_a_word {
            separated.push('_');
        }

        separated.push(character.to_ascii_lowercase());
    }

    if let Some(bad) = separated.chars().find(|character| {
        !(character.is_ascii_lowercase() || character.is_ascii_digit() || *character == '_')
    }) {
        return Err(format!(
            "{role} `{part}` contains unsupported character `{bad}`"
        ));
    }

    let mut collapsed = String::with_capacity(separated.len());
    let mut previous_was_underscore = false;
    for character in separated.chars() {
        if character == '_' {
            if previous_was_underscore {
                continue;
            }
            previous_was_underscore = true;
        } else {
            previous_was_underscore = false;
        }
        collapsed.push(character);
    }
    let normalised = collapsed.trim_matches('_');

    if normalised.is_empty() {
        return Err(format!("{role} `{part}` is empty after normalisation"));
    }
    if normalised.len() > MAX_QUALIFIED_NAME_LEN {
        return Err(format!(
            "{role} `{part}` is {} bytes after normalisation, limit is {MAX_QUALIFIED_NAME_LEN}",
            normalised.len()
        ));
    }

    Ok(normalised.to_string())
}

/// Allowed actions and write permission for one connection.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ActionPolicy {
    allowed: Vec<String>,
    writes_enabled: bool,
}

impl ActionPolicy {
    /// Builds a policy from an allow list and a write switch.
    pub fn new(allowed: Vec<String>, writes_enabled: bool) -> Self {
        Self {
            allowed,
            writes_enabled,
        }
    }

    /// Reports whether the action is on the allow list.
    pub fn is_allowed(&self, action: &str) -> bool {
        self.allowed.iter().any(|allowed| allowed == action)
    }

    /// Reports whether write actions are permitted.
    pub fn allows_write(&self) -> bool {
        self.writes_enabled
    }
}

/// Default policy for a freshly catalogued connector: reads only, writes off.
///
/// The catalog carries no action list. For MCP entries the action list is
/// populated from the server during the connect handshake, so the allow list
/// starts empty and is filled at connect time; until then nothing is callable.
/// Address entries have no catalogued actions at all.
pub fn default_policy(entry: &CatalogEntry) -> ActionPolicy {
    debug_assert!(!entry.id.is_empty(), "catalog entry has no id");

    ActionPolicy::new(Vec::new(), false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connectors::catalog::Category;
    use crate::connectors::types::{AuthKind, ConnectorKind, Registration};

    #[test]
    fn qualifies_provider_and_action() {
        assert_eq!(qualify("notion", "search").as_deref(), Ok("notion_search"));
    }

    #[test]
    fn rejects_action_colliding_with_a_builtin() {
        assert!(qualify("notion", "read").is_err());
        assert!(qualify("read", "image").is_err());
        assert!(qualify("tool", "todo_write").is_err());
    }

    #[test]
    fn normalises_camel_case_tool_names() {
        assert_eq!(
            qualify("atlassian", "getJiraIssue").as_deref(),
            Ok("atlassian_get_jira_issue")
        );
        assert_eq!(
            qualify("gitlab", "listPullRequests").as_deref(),
            Ok("gitlab_list_pull_requests")
        );
    }

    #[test]
    fn normalises_acronym_runs() {
        assert_eq!(qualify("notion", "getURL").as_deref(), Ok("notion_get_url"));
        assert_eq!(
            qualify("notion", "parseHTTPResponse").as_deref(),
            Ok("notion_parse_http_response")
        );
        assert_eq!(
            qualify("notion", "HTTPGet").as_deref(),
            Ok("notion_http_get")
        );
    }

    #[test]
    fn leaves_snake_case_unchanged() {
        assert_eq!(qualify("notion", "search").as_deref(), Ok("notion_search"));
        assert_eq!(
            qualify("notion", "get_page").as_deref(),
            Ok("notion_get_page")
        );
    }

    #[test]
    fn normalises_separators() {
        assert_eq!(
            qualify("notion", "get-issue").as_deref(),
            Ok("notion_get_issue")
        );
        assert_eq!(
            qualify("notion", "get issue").as_deref(),
            Ok("notion_get_issue")
        );
        assert_eq!(
            qualify("notion", "get__issue").as_deref(),
            Ok("notion_get_issue")
        );
        assert_eq!(
            qualify("notion", "  get issue  ").as_deref(),
            Ok("notion_get_issue")
        );
        assert_eq!(
            qualify("notion", "_get_issue_").as_deref(),
            Ok("notion_get_issue")
        );
    }

    #[test]
    fn keeps_an_all_caps_part() {
        assert_eq!(qualify("notion", "ABC").as_deref(), Ok("notion_abc"));
        assert_eq!(normalise("ABC", "action").as_deref(), Ok("abc"));
        assert_eq!(
            normalise("___", "action"),
            Err("action `___` is empty after normalisation".to_string())
        );
    }

    #[test]
    fn rejects_names_longer_than_63_bytes() {
        let provider = "a".repeat(50);
        let action = "b".repeat(20);
        let error = qualify(&provider, &action).expect_err("long name accepted");
        assert!(error.contains("limit is 63"), "unexpected error: {error}");

        let provider = "a".repeat(10);
        let sixty_three = format!("{provider}_{}", "b".repeat(52));
        assert_eq!(sixty_three.len(), 63);
        assert!(qualify(&provider, &"b".repeat(52)).is_ok());

        let provider = "a".repeat(10);
        let sixty_four = format!("{provider}_{}", "b".repeat(53));
        assert_eq!(sixty_four.len(), 64);
        let error = qualify(&provider, &"b".repeat(53)).expect_err("64-byte name accepted");
        assert!(error.contains("limit is 63"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_a_part_longer_than_63_bytes() {
        let action = "a".repeat(64);
        let error = qualify("notion", &action).expect_err("long part accepted");
        assert!(error.contains("limit is 63"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_unusable_characters() {
        assert!(qualify("notion", "get.issue").is_err());
        assert!(qualify("notion", "get/issue").is_err());
    }

    #[test]
    fn rejects_empty_parts() {
        assert!(qualify("", "search").is_err());
        assert!(qualify("notion", "").is_err());
        assert!(qualify("", "").is_err());
    }

    #[test]
    fn rejects_non_ascii_parts() {
        assert!(qualify("notion", "recherché").is_err());
        assert!(normalise("recherché", "action")
            .expect_err("non-ASCII accepted")
            .contains("non-ASCII"));
    }

    #[test]
    fn default_policy_is_read_only_and_empty() {
        let entry = CatalogEntry {
            id: "notion",
            name: "Notion",
            category: Category::Productivity,
            kind: ConnectorKind::RemoteMcp,
            auth: AuthKind::McpDcr,
            url: Some("https://mcp.notion.com/mcp"),
            registration: Registration::Dynamic,
            scopes: &[],
            summary: "Workspace pages, databases, and search.",
        };
        let policy = default_policy(&entry);

        assert!(!policy.allows_write());
        assert!(policy.allowed.is_empty());
        assert!(!policy.is_allowed("notion_search"));
    }

    #[test]
    fn action_policy_reports_allow_list_and_writes() {
        let policy = ActionPolicy::new(vec!["notion_search".to_string()], false);

        assert!(policy.is_allowed("notion_search"));
        assert!(!policy.is_allowed("notion_create_page"));
        assert!(!policy.allows_write());
    }
}
