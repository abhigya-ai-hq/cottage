//! The workspace and the tool gate.
//!
//! Pi's built-in tools are not a sandbox. This module decides, before a tool
//! runs, whether its arguments stay inside the one workspace the person
//! approved, and asks for confirmation before the tools that write. It also
//! owns the cap that bounds what a single tool card can carry.
//!
//! The rules are deliberately fail-closed: an unknown tool, an argument shape
//! this gate cannot check, an unreadable parent, or a denied dialog blocks the
//! call instead of letting Pi try it.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use pi_agent_core::BeforeToolCallResult;
use pi_coding_agent::extensions::{
    DialogOptions, Extension, ExtensionApi, ExtensionContext, ToolCall,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use cottage_security::{
    Action, Effect, PermissionMode, PermissionModeCell, Rule, RuleStore, Scope,
};

use crate::agent::grants::DeviceGrants;
use crate::connectors::types::ActionEffect;

/// The tools every session may call. `bash` is added only when the local bash
/// feature is enabled; `powershell` is absent on purpose, and the gate blocks
/// both even if Pi registers them.
pub const BASE_ALLOWED_TOOLS: [&str; 6] = ["read", "edit", "write", "grep", "find", "ls"];

/// The tool names a session may call, with `bash` only when it is enabled.
pub fn allowed_tools(bash: bool) -> Vec<&'static str> {
    let mut tools = BASE_ALLOWED_TOOLS.to_vec();
    if bash {
        tools.push("bash");
    }
    tools
}

/// The tools that change a file and therefore need a confirmation.
pub const WRITE_TOOLS: [&str; 2] = ["write", "edit"];

/// The most one write or edit argument may carry, in bytes.
pub const MAX_WRITE_BYTES: usize = 512 * 1024;

/// The most lines one `read` may return.
pub const MAX_READ_LINES: u64 = 2_000;

/// The most entries `grep`, `find`, and `ls` may return.
pub const MAX_RESULT_ENTRIES: u64 = 200;

/// How long a confirmation waits for the person, in milliseconds.
pub const PERMISSION_TIMEOUT_MS: u64 = 120_000;

/// The most a device-action confirmation summary may carry.
pub const MAX_SUMMARY_CHARS: usize = 200;

/// The most one confirmed argument value may show.
const MAX_ARGUMENT_CHARS: usize = 60;

/// Whether a device action asks the person before it runs.
///
/// The order is the safety order: `Silent` is weaker than `Ask`, so a manifest
/// can be stricter than the native floor but never weaker.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolApproval {
    /// Local, reversible, or completed by the person on the surface it opens.
    Silent,
    /// Reads private data, writes outside the app, or spends money. Asked once,
    /// rememberable for the device.
    #[default]
    Ask,
}

/// A device-action tool the gate may confirm.
///
/// `keys` is the manifest's required parameters, so the summary names the
/// action and the arguments that decide it, and nothing else.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceToolPolicy {
    pub name: String,
    pub label: String,
    pub approval: ToolApproval,
    pub keys: Vec<String>,
}

impl DeviceToolPolicy {
    fn summary(&self, input: &Value) -> String {
        let mut summary = one_line(&self.label);
        for key in &self.keys {
            let Some(value) = input.get(key) else {
                continue;
            };
            let shown = shown_argument(value);
            if shown.is_empty() {
                continue;
            }
            summary.push_str(&format!(", {key} {shown}"));
        }
        summary.chars().take(MAX_SUMMARY_CHARS).collect()
    }
}

/// A connector action the gate must decide.
///
/// A read runs on its own; a write changes data in a service outside the
/// workspace, so it asks the person first.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectorToolPolicy {
    /// The provider-qualified tool name.
    pub name: String,
    /// The provider's display name, so the confirmation names it.
    pub provider: String,
    /// The confirmation sheet's button.
    pub label: String,
    /// Whether the action reads data or changes it.
    pub effect: ActionEffect,
}

impl ConnectorToolPolicy {
    fn summary(&self, input: &Value) -> String {
        let arguments = input
            .as_object()
            .map(|object| object.len())
            .unwrap_or_default();
        let summary = format!("{} · {} {arguments} arguments", self.provider, self.label);
        summary.chars().take(MAX_SUMMARY_CHARS).collect()
    }
}

/// A web tool the gate allows while the opt-in web toolset is active.
///
/// Web tools only read remote content through the sealed web routes, so they
/// run without a confirmation. The list is explicit: a name is allowed only
/// when the session passed its policy, and a session without the toolset
/// blocks both names as unknown.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebToolPolicy {
    /// The exact Pi tool name (`web_search` or `open_url`).
    pub name: String,
    /// The label the trace surface names.
    pub label: String,
    /// The arguments that describe the call.
    pub keys: Vec<String>,
}

/// A bounded, single-line rendering of one argument, so a confirmation never
/// grows a message body or a note over the whole card.
fn shown_argument(value: &Value) -> String {
    let raw = match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        Value::Bool(flag) => flag.to_string(),
        Value::Array(items) => items
            .iter()
            .take(5)
            .map(shown_argument)
            .filter(|item| !item.is_empty())
            .collect::<Vec<_>>()
            .join(", "),
        _ => String::new(),
    };
    one_line(&raw).chars().take(MAX_ARGUMENT_CHARS).collect()
}

/// Collapse every whitespace run to one space. The label is a button, but a
/// translated or hand-edited manifest must not be able to add a line break that
/// pushes the key arguments out of the bounded summary.
fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The model sees this when it called a tool the agent does not have.
pub const UNKNOWN_TOOL_REASON: &str = "That tool is not available to the Cottage agent.";
/// The model sees this when the argument shape cannot be checked.
pub const INVALID_ARGUMENT_REASON: &str =
    "The tool arguments were refused because the path or size could not be checked.";
/// The model sees this when a write happened before the person approved.
pub const CONSENT_REQUIRED_REASON: &str = "The workspace has not been approved for changes yet.";
/// The model sees this when the person declined the confirmation.
pub const PERMISSION_DENIED_REASON: &str = "The person did not approve this change.";
/// The model sees this when the path leaves the workspace.
pub const OUTSIDE_WORKSPACE_REASON: &str = "That path is outside the agent workspace.";
/// The model sees this when the path names credentials or private configuration.
pub const SENSITIVE_PATH_REASON: &str =
    "That path holds credentials, private configuration, a keychain, or a browser profile and cannot be read by the agent.";
/// The model sees this when a write is larger than the cap.
pub const TOO_LARGE_REASON: &str = "That change is larger than the agent may write at once.";

/// What the gate decided for one call.
#[derive(Clone, Debug, PartialEq)]
pub enum Decision {
    /// Run the call, with these arguments.
    Allow { input: Value },
    /// Ask the person first; run only on approval.
    Ask { summary: String },
    /// Do not run; `reason` goes back to the model as the tool error.
    Block { reason: String },
}

impl Decision {
    #[cfg(test)]
    pub fn is_blocked(&self) -> bool {
        matches!(self, Self::Block { .. })
    }
}

/// Whether a tool name is one the agent may call at all.
pub fn is_allowed_tool(name: &str, bash: bool) -> bool {
    allowed_tools(bash).contains(&name)
}

/// Whether a tool changes a file.
pub fn is_write_tool(name: &str) -> bool {
    WRITE_TOOLS.contains(&name)
}

/// When the built-in file rules were written, in RFC 3339.
const FILE_RULE_CREATED_AT: &str = "1970-01-01T00:00:00Z";

/// The built-in allow rules for the file tools that only read the workspace.
///
/// The rule engine asks for an action no rule matches, so every tool a session
/// has always run without a dialog needs an explicit allow. `read`, `grep`,
/// `find`, and `ls` get one that matches any path. `write` and `edit` get none:
/// they keep the consent and confirmation path. No rule here covers a shell
/// action, so bash stays ask or deny from `builtin_rules`.
fn file_tool_rules() -> Vec<Rule> {
    [
        ("read", Action::Read),
        ("grep", Action::Grep),
        ("find", Action::Find),
        ("ls", Action::Ls),
    ]
    .into_iter()
    .map(|(name, action)| Rule {
        id: format!("builtin.file.{name}.any"),
        scope: Scope::Builtin,
        action,
        pattern: vec!["*".to_string()],
        effect: Effect::Allow,
        note: Some("built-in allowance for a read-only file tool".to_string()),
        created_at: FILE_RULE_CREATED_AT.to_string(),
    })
    .collect()
}

/// The complete rule set the gate evaluates: the shell floor and the file floor.
fn builtin_rule_set() -> Vec<Rule> {
    let mut rules = cottage_security::builtin_rules();
    rules.extend(file_tool_rules());
    rules
}

/// The rule action a file tool maps to, when it is one of the six file tools.
fn file_action(name: &str) -> Option<Action> {
    Some(match name {
        "read" => Action::Read,
        "write" => Action::Write,
        "edit" => Action::Edit,
        "grep" => Action::Grep,
        "find" => Action::Find,
        "ls" => Action::Ls,
        _ => return None,
    })
}

/// Decide one call with no device tools; the file-tool tests use this shape.
#[cfg(test)]
pub fn decide(root: &Path, consented: bool, name: &str, input: &Value) -> Decision {
    decide_with_devices(root, consented, &[], name, input)
}

/// Decide one call, with the session's device tools known.
///
/// A device tool marked `Silent` runs as it is. One marked `Ask` asks unless
/// this device already allows it, whatever the workspace holds: that consent
/// covers file changes, not the phone. Its summary names the action and its
/// required arguments; the file rules are unchanged.
///
/// The connector list is empty here; the device-tool tests use this shape.
#[cfg(test)]
pub fn decide_with_devices(
    root: &Path,
    consented: bool,
    devices: &[DeviceToolPolicy],
    name: &str,
    input: &Value,
) -> Decision {
    decide_with_tools(
        root,
        consented,
        devices,
        &[],
        &DeviceGrants::default(),
        name,
        input,
    )
}

/// Decide one call, with the session's device and connector tools known.
///
/// A connector read is allowed as it is. A connector write asks first: it
/// changes the person's data at a provider, which the workspace consent does
/// not cover. A tool that is neither a file tool nor a listed device or
/// connector tool is blocked.
///
/// A silent device tool runs without asking. An asking one this device already
/// allows runs too. The list is keyed by the exact tool name, so it never covers
/// another tool, and it never covers a file write: workspace consent decides
/// those.
pub fn decide_with_tools(
    root: &Path,
    consented: bool,
    devices: &[DeviceToolPolicy],
    connectors: &[ConnectorToolPolicy],
    grants: &DeviceGrants,
    name: &str,
    input: &Value,
) -> Decision {
    if let Some(device) = devices.iter().find(|device| device.name == name) {
        if device.approval == ToolApproval::Silent || (grants.allows(name) && !is_write_tool(name))
        {
            return Decision::Allow {
                input: input.clone(),
            };
        }
        return Decision::Ask {
            summary: device.summary(input),
        };
    }

    if let Some(connector) = connectors.iter().find(|connector| connector.name == name) {
        return match connector.effect {
            ActionEffect::Read => Decision::Allow {
                input: input.clone(),
            },
            ActionEffect::Write => Decision::Ask {
                summary: connector.summary(input),
            },
        };
    }

    if !is_allowed_tool(name, false) {
        return Decision::Block {
            reason: UNKNOWN_TOOL_REASON.to_string(),
        };
    }

    decide_file_call(root, consented, name, input)
}

/// Decide one file-tool call, with the rule engine kept out of it.
///
/// Every check that protects the workspace lives here: the path gate, the write
/// size cap, the consent gate, the confirmation for a write, and the result
/// limits. A write or an edit still asks even when a rule allows the action, so
/// this lane changes no user-visible behavior for them.
fn decide_file_call(root: &Path, consented: bool, name: &str, input: &Value) -> Decision {
    decide_file_call_with_mode(root, consented, name, input, false)
}

/// Whether a write asks is the only part the approval mode changes; the path,
/// size, and consent gates always run first.
fn decide_file_call_with_mode(
    root: &Path,
    consented: bool,
    name: &str,
    input: &Value,
    allow_writes: bool,
) -> Decision {
    if input_path_is_sensitive(root, input) {
        return Decision::Block {
            reason: SENSITIVE_PATH_REASON.to_string(),
        };
    }
    let raw_path = input.get("path").and_then(Value::as_str);
    let path = match raw_path {
        Some(raw) => match resolve_path(root, Some(raw)) {
            Ok(path) => path,
            Err(_) => {
                return Decision::Block {
                    reason: OUTSIDE_WORKSPACE_REASON.to_string(),
                };
            }
        },
        None => root.to_path_buf(),
    };

    if is_write_tool(name) {
        if let Some(size) = write_size(name, input) {
            if size > MAX_WRITE_BYTES {
                return Decision::Block {
                    reason: TOO_LARGE_REASON.to_string(),
                };
            }
        } else {
            return Decision::Block {
                reason: INVALID_ARGUMENT_REASON.to_string(),
            };
        }
        if !consented {
            return Decision::Block {
                reason: CONSENT_REQUIRED_REASON.to_string(),
            };
        }
        if allow_writes {
            return Decision::Allow {
                input: input.clone(),
            };
        }
        return Decision::Ask {
            summary: summarize(name, root, &path, input),
        };
    }

    Decision::Allow {
        input: clamp_limits(name, input.clone()),
    }
}

/// Decide one call, with the session's device and connector tools and the rule
/// store's rules known.
///
/// The order is deliberate. A device or connector match decides first, an
/// unknown tool is blocked next, and the rule is then evaluated for the file
/// action the tool maps to. A `deny` blocks before anything else runs. The
/// workspace gates still run after the rule: an unconsented, oversized, or
/// outside-workspace write stays blocked even when a rule allows or asks for it.
/// Only a read-only tool can be turned into a confirmation by an `ask` rule,
/// and only once every gate has passed.
///
/// The path is matched as the raw string the model sent. Resolving it first
/// would let the rule match a different string than the one the gate checks.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub fn decide_with_rules(
    root: &Path,
    consented: bool,
    devices: &[DeviceToolPolicy],
    connectors: &[ConnectorToolPolicy],
    grants: &DeviceGrants,
    rules: &[Rule],
    bash_enabled: bool,
    name: &str,
    input: &Value,
) -> Decision {
    decide_with_rules_and_web(
        root,
        consented,
        devices,
        connectors,
        &[],
        grants,
        rules,
        bash_enabled,
        name,
        input,
    )
}

/// Decide one call with an explicit list of web tool policies.
///
/// A web tool listed in `web` is allowed; a web name absent from the list,
/// including when the session has no web toolset, is blocked as unknown.
#[allow(clippy::too_many_arguments)]
pub fn decide_with_rules_and_web(
    root: &Path,
    consented: bool,
    devices: &[DeviceToolPolicy],
    connectors: &[ConnectorToolPolicy],
    web: &[WebToolPolicy],
    grants: &DeviceGrants,
    rules: &[Rule],
    bash_enabled: bool,
    name: &str,
    input: &Value,
) -> Decision {
    decide_with_mode(
        root,
        consented,
        devices,
        connectors,
        web,
        true,
        grants,
        rules,
        bash_enabled,
        bash_enabled,
        PermissionMode::Ask,
        name,
        input,
    )
}

/// Decide one call with the live capability gates and approval mode explicit.
///
/// Deny rules always block before any approval. In Ask mode this is the
/// original policy. Auto allows workspace writes and edits after the same
/// path, consent, and size checks, but still asks for a device `Ask` action,
/// a connector write, and an explicit user `Ask` rule. Full bypasses every
/// ask (including user `Ask` rules, device asks, and connector writes) and
/// never bypasses a deny, the workspace boundary, consent, the size cap, or
/// the unknown-tool block. `web_enabled` and `bash_enabled` are read live on
/// every call so a capability switch applies to the next tool call.
#[allow(clippy::too_many_arguments)]
pub fn decide_with_mode(
    root: &Path,
    consented: bool,
    devices: &[DeviceToolPolicy],
    connectors: &[ConnectorToolPolicy],
    web: &[WebToolPolicy],
    web_enabled: bool,
    grants: &DeviceGrants,
    rules: &[Rule],
    bash_available: bool,
    bash_enabled: bool,
    mode: PermissionMode,
    name: &str,
    input: &Value,
) -> Decision {
    // Bash is decided only by whether the feature is registered and on. When
    // it is, `SandboxedBashOperations` parses the command, evaluates the rule
    // store under the same mode, asks the person, and wraps the run in the
    // sandbox; running those checks here as well would evaluate it twice.
    if name == "bash" {
        return if bash_available && bash_enabled {
            Decision::Allow {
                input: input.clone(),
            }
        } else {
            Decision::Block {
                reason: UNKNOWN_TOOL_REASON.to_string(),
            }
        };
    }

    if web.iter().any(|policy| policy.name == name) {
        return if web_enabled {
            Decision::Allow {
                input: input.clone(),
            }
        } else {
            Decision::Block {
                reason: UNKNOWN_TOOL_REASON.to_string(),
            }
        };
    }

    if let Some(device) = devices.iter().find(|device| device.name == name) {
        let user_ask = match rule_ask(rules, Action::DeviceAction, &[name.to_string()]) {
            Ok(ask) => ask,
            Err(reason) => {
                return Decision::Block {
                    reason: format!("Rule denied this tool call: {reason}"),
                };
            }
        };
        if mode == PermissionMode::Full {
            return Decision::Allow {
                input: input.clone(),
            };
        }
        if mode == PermissionMode::Auto {
            if let Some((reason, true)) = user_ask {
                return Decision::Ask {
                    summary: format!("Run {name}: {reason}"),
                };
            }
        }
        if device.approval == ToolApproval::Silent || (grants.allows(name) && !is_write_tool(name))
        {
            return Decision::Allow {
                input: input.clone(),
            };
        }
        return Decision::Ask {
            summary: device.summary(input),
        };
    }

    if let Some(connector) = connectors.iter().find(|connector| connector.name == name) {
        let user_ask = match rule_ask(rules, Action::Connector, &[name.to_string()]) {
            Ok(ask) => ask,
            Err(reason) => {
                return Decision::Block {
                    reason: format!("Rule denied this tool call: {reason}"),
                };
            }
        };
        return match connector.effect {
            ActionEffect::Read => {
                if mode == PermissionMode::Auto {
                    if let Some((reason, true)) = user_ask {
                        return Decision::Ask {
                            summary: format!("Run {name}: {reason}"),
                        };
                    }
                }
                Decision::Allow {
                    input: input.clone(),
                }
            }
            ActionEffect::Write => {
                if mode == PermissionMode::Full {
                    Decision::Allow {
                        input: input.clone(),
                    }
                } else {
                    Decision::Ask {
                        summary: connector.summary(input),
                    }
                }
            }
        };
    }

    if !is_allowed_tool(name, false) {
        return Decision::Block {
            reason: UNKNOWN_TOOL_REASON.to_string(),
        };
    }

    let Some(action) = file_action(name) else {
        return Decision::Block {
            reason: UNKNOWN_TOOL_REASON.to_string(),
        };
    };

    let raw_path = input.get("path").and_then(Value::as_str).unwrap_or("");
    let argv = [raw_path.to_string()];
    let ask = match cottage_security::evaluate(rules, action, &argv) {
        cottage_security::Decision::Denied { reason, .. } => {
            return Decision::Block {
                reason: format!("Rule denied this tool call: {reason}"),
            };
        }
        cottage_security::Decision::Ask { reason, rule } => Some((
            reason,
            rule.as_deref()
                .and_then(|id| rules.iter().find(|entry| entry.id == id))
                .is_some_and(|entry| entry.scope == Scope::User && entry.effect == Effect::Ask),
        )),
        cottage_security::Decision::Allowed { .. } => None,
    };

    let allow_writes = mode != PermissionMode::Ask;
    let decision = decide_file_call_with_mode(root, consented, name, input, allow_writes);
    match (ask, mode, decision) {
        // Ask mode keeps the original behavior: any ask evaluation turns an
        // otherwise allowed read into a confirmation.
        (Some((reason, _)), PermissionMode::Ask, Decision::Allow { .. }) => Decision::Ask {
            summary: format!("Run {name} on {raw_path}: {reason}"),
        },
        // Auto preserves explicit user-authored Ask rules; Full bypasses them.
        (Some((reason, true)), PermissionMode::Auto, Decision::Allow { .. }) => Decision::Ask {
            summary: format!("Run {name} on {raw_path}: {reason}"),
        },
        (_, _, decision) => decision,
    }
}

/// Evaluates one non-file rule action, keeping whether an Ask came from an
/// explicit user-authored rule. Deny is reported as an error.
fn rule_ask(
    rules: &[Rule],
    action: Action,
    argv: &[String],
) -> Result<Option<(String, bool)>, String> {
    match cottage_security::evaluate(rules, action, argv) {
        cottage_security::Decision::Denied { reason, .. } => Err(reason),
        cottage_security::Decision::Ask { rule, reason } => {
            let explicit = rule
                .as_deref()
                .and_then(|id| rules.iter().find(|entry| entry.id == id))
                .is_some_and(|entry| entry.scope == Scope::User && entry.effect == Effect::Ask);
            Ok(Some((reason, explicit)))
        }
        cottage_security::Decision::Allowed { .. } => Ok(None),
    }
}

/// `write` carries its body in `content`; `edit` carries one or more edits.
/// `None` means the shape could not be measured, which blocks.
fn write_size(name: &str, input: &Value) -> Option<usize> {
    if name == "write" {
        return input.get("content").and_then(Value::as_str).map(str::len);
    }

    let mut total = 0;
    let mut measured = false;
    if let Some(text) = input.get("newText").and_then(Value::as_str) {
        total += text.len();
        measured = true;
    }
    if let Some(edits) = input.get("edits").and_then(Value::as_array) {
        for edit in edits {
            let text = edit.get("newText").and_then(Value::as_str)?;
            total += text.len();
            measured = true;
        }
    }
    if measured {
        Some(total)
    } else {
        None
    }
}

/// Keep a search or listing bounded, and a read's window bounded, without
/// changing what the model asked for otherwise.
fn clamp_limits(name: &str, mut input: Value) -> Value {
    let limit = match name {
        "read" => MAX_READ_LINES,
        "grep" | "find" | "ls" => MAX_RESULT_ENTRIES,
        _ => return input,
    };
    if let Some(object) = input.as_object_mut() {
        let current = object.get("limit").and_then(Value::as_u64);
        if current.is_none_or(|current| current > limit) {
            object.insert("limit".to_string(), Value::from(limit));
        }
    }
    input
}

/// A bounded, human-readable summary of a pending write.
pub fn summarize(name: &str, root: &Path, path: &Path, input: &Value) -> String {
    let relative = path.strip_prefix(root).unwrap_or(path);
    let shown: String = relative.to_string_lossy().chars().take(160).collect();
    let shown = if shown.is_empty() {
        ".".to_string()
    } else {
        shown
    };
    let bytes = write_size(name, input).unwrap_or(0);
    format!("{name} {shown} ({bytes} bytes)")
}

fn input_path_is_sensitive(root: &Path, input: &Value) -> bool {
    let Some(raw) = input.get("path").and_then(Value::as_str) else {
        return false;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let path = Path::new(trimmed);
    if path.is_absolute() {
        return match path.strip_prefix(root) {
            Ok(relative) => cottage_security::is_sensitive_path(relative),
            Err(_) => cottage_security::is_sensitive_path(path),
        };
    }
    cottage_security::is_sensitive_path(path)
}

/// Why a path was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathError {
    NulByte,
    Empty,
    OutsideWorkspace,
    DeviceFile,
    Unresolvable,
}

/// Resolve a tool path against the canonical workspace.
///
/// Relative paths join the workspace; absolute paths are accepted only inside
/// it. A `..` component is refused outright, a NUL byte is refused, the
/// nearest existing parent must canonicalize inside the workspace (which is
/// what stops a symlink redirect), and an existing target must not be a device
/// or socket.
pub fn resolve_path(root: &Path, raw: Option<&str>) -> Result<PathBuf, PathError> {
    let raw = raw.unwrap_or(".");
    if raw.contains('\0') {
        return Err(PathError::NulByte);
    }
    if raw.trim().is_empty() {
        return Err(PathError::Empty);
    }
    if raw == "~" || raw.starts_with("~/") {
        return Err(PathError::OutsideWorkspace);
    }

    let raw_path = Path::new(raw);
    if raw_path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(PathError::OutsideWorkspace);
    }

    let candidate = if raw_path.is_absolute() {
        raw_path.to_path_buf()
    } else {
        root.join(raw_path)
    };
    if !candidate.starts_with(root) {
        return Err(PathError::OutsideWorkspace);
    }
    if candidate
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(PathError::OutsideWorkspace);
    }

    let existing = nearest_existing(&candidate).ok_or(PathError::Unresolvable)?;
    let canonical_parent = std::fs::canonicalize(existing).map_err(|_| PathError::Unresolvable)?;
    if !canonical_parent.starts_with(root) {
        return Err(PathError::OutsideWorkspace);
    }

    match std::fs::canonicalize(&candidate) {
        Ok(target) => {
            if !target.starts_with(root) {
                return Err(PathError::OutsideWorkspace);
            }
            reject_special_file(&target)?;
            Ok(target)
        }
        Err(_) => Ok(candidate),
    }
}

/// The nearest ancestor that exists, starting at `path` itself.
fn nearest_existing(path: &Path) -> Option<&Path> {
    let mut current = Some(path);
    while let Some(candidate) = current {
        if candidate.symlink_metadata().is_ok() {
            return Some(candidate);
        }
        current = candidate.parent();
    }
    None
}

#[cfg(unix)]
fn reject_special_file(path: &Path) -> Result<(), PathError> {
    use std::os::unix::fs::FileTypeExt;
    let metadata = std::fs::metadata(path).map_err(|_| PathError::Unresolvable)?;
    let kind = metadata.file_type();
    if kind.is_block_device() || kind.is_char_device() || kind.is_fifo() || kind.is_socket() {
        return Err(PathError::DeviceFile);
    }
    Ok(())
}

#[cfg(not(unix))]
fn reject_special_file(_path: &Path) -> Result<(), PathError> {
    Ok(())
}

/// The Pi extension that gates every tool call.
pub struct ToolGate {
    root: PathBuf,
    consented: Arc<AtomicBool>,
    blocked: Arc<Mutex<HashSet<String>>>,
    devices: Arc<Vec<DeviceToolPolicy>>,
    connectors: Arc<Vec<ConnectorToolPolicy>>,
    /// The web tools enabled for this session, empty when the setting is off.
    web: Arc<Vec<WebToolPolicy>>,
    /// The device allow list, shared with the settings commands so a grant or a
    /// revoke applies to a running session without a restart.
    grants: Arc<Mutex<DeviceGrants>>,
    /// The rule floor every file tool is evaluated against. Read-only so a
    /// later lane can add storage without changing this call shape.
    rules: Arc<RuleStore>,
    /// Whether Pi registered the sandboxed bash tool for this session.
    bash_available: bool,
    /// The live approval mode shared with bash operations and commands.
    mode: Arc<PermissionModeCell>,
}

impl ToolGate {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        root: impl Into<PathBuf>,
        consented: Arc<AtomicBool>,
        blocked: Arc<Mutex<HashSet<String>>>,
        devices: Vec<DeviceToolPolicy>,
        connectors: Vec<ConnectorToolPolicy>,
        web: Vec<WebToolPolicy>,
        grants: Arc<Mutex<DeviceGrants>>,
        bash_available: bool,
        mode: Arc<PermissionModeCell>,
    ) -> Self {
        let store = RuleStore::from_rules(builtin_rule_set()).expect("built-in rules are valid");
        Self {
            root: root.into(),
            consented,
            blocked,
            devices: Arc::new(devices),
            connectors: Arc::new(connectors),
            web: Arc::new(web),
            grants,
            rules: Arc::new(store),
            bash_available,
            mode,
        }
    }

    /// The same rule store the gate evaluates, so bash evaluates it once too.
    pub fn rules(&self) -> Arc<RuleStore> {
        self.rules.clone()
    }
}

impl Extension for ToolGate {
    fn name(&self) -> &str {
        "cottage-policy"
    }

    fn register(&self, api: &mut ExtensionApi<'_>) {
        let root = self.root.clone();
        let consented = self.consented.clone();
        let blocked = self.blocked.clone();
        let devices = self.devices.clone();
        let connectors = self.connectors.clone();
        let web = self.web.clone();
        let grants = self.grants.clone();
        let rules = self.rules.clone();
        let bash_enabled = self.bash_available;
        let mode = self.mode.clone();

        api.on::<ToolCall, _, _>(move |event: ToolCall, context: ExtensionContext| {
            let root = root.clone();
            let consented = consented.clone();
            let blocked = blocked.clone();
            let devices = devices.clone();
            let connectors = connectors.clone();
            let web = web.clone();
            let grants = grants.clone();
            let rules = rules.clone();
            let mode = mode.clone();
            async move {
                let consented = consented.load(Ordering::SeqCst);
                // Live settings and mode are read on every call so a switch
                // or a new approval mode applies to the next tool call.
                let bash_enabled = bash_enabled && crate::agent::bash_settings::preference();
                let web_enabled = crate::agent::web::settings::preference();
                let mode = mode.get();
                // The guard is dropped before the confirmation below awaits, so
                // a slow answer never holds the list the settings page needs.
                let decision = {
                    let grants = grants
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    decide_with_mode(
                        &root,
                        consented,
                        &devices,
                        &connectors,
                        &web,
                        web_enabled,
                        &grants,
                        rules.rules(),
                        bash_enabled,
                        bash_enabled,
                        mode,
                        &event.tool_name,
                        &event.input,
                    )
                };
                match decision {
                    Decision::Block { reason } => {
                        let _ = blocked.lock().map(|mut set| {
                            set.insert(event.tool_call_id.clone());
                        });
                        Ok(Some(BeforeToolCallResult::block(reason)))
                    }
                    Decision::Allow { input } => {
                        if input == event.input {
                            Ok(None)
                        } else {
                            Ok(Some(BeforeToolCallResult::with_args(input)))
                        }
                    }
                    Decision::Ask { summary } => {
                        let dialog = DialogOptions {
                            cancel: context.signal(),
                            timeout_ms: Some(PERMISSION_TIMEOUT_MS),
                        };
                        let confirmed = context
                            .ui()
                            .confirm(&event.tool_name, &summary, &dialog)
                            .await;
                        if confirmed {
                            Ok(None)
                        } else {
                            let _ = blocked.lock().map(|mut set| {
                                set.insert(event.tool_call_id.clone());
                            });
                            Ok(Some(BeforeToolCallResult::block(PERMISSION_DENIED_REASON)))
                        }
                    }
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn workspace() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    fn root(dir: &tempfile::TempDir) -> PathBuf {
        std::fs::canonicalize(dir.path()).unwrap()
    }

    #[test]
    fn a_path_inside_the_workspace_is_allowed() {
        let dir = workspace();
        std::fs::create_dir_all(dir.path().join("notes")).unwrap();
        std::fs::write(dir.path().join("notes/a.txt"), "hello").unwrap();
        let root = root(&dir);

        let decision = decide(&root, true, "read", &json!({ "path": "notes/a.txt" }));
        assert!(matches!(decision, Decision::Allow { .. }));

        let decision = decide(
            &root,
            true,
            "read",
            &json!({ "path": root.join("notes/a.txt") }),
        );
        assert!(matches!(decision, Decision::Allow { .. }));

        let decision = decide(&root, true, "ls", &json!({}));
        assert!(matches!(decision, Decision::Allow { .. }));
    }

    #[test]
    fn credential_paths_are_denied_for_every_file_tool() {
        let dir = workspace();
        std::fs::create_dir_all(dir.path().join(".ssh")).unwrap();
        std::fs::create_dir_all(dir.path().join(".aws")).unwrap();
        std::fs::create_dir_all(dir.path().join(".gnupg")).unwrap();
        std::fs::create_dir_all(dir.path().join(".config")).unwrap();
        std::fs::write(dir.path().join(".ssh/id_rsa"), "secret").unwrap();
        std::fs::write(dir.path().join(".aws/credentials"), "secret").unwrap();
        std::fs::write(dir.path().join(".gnupg/key"), "secret").unwrap();
        std::fs::write(dir.path().join(".env"), "TOKEN=x").unwrap();
        std::fs::write(dir.path().join(".config/gh"), "token").unwrap();
        std::fs::write(dir.path().join("notes.txt"), "hello").unwrap();
        let root = root(&dir);

        for tool in ["read", "grep", "find", "ls"] {
            for path in [
                ".ssh/id_rsa",
                ".aws/credentials",
                ".gnupg/key",
                ".env",
                ".config/gh",
            ] {
                let decision = decide(&root, true, tool, &json!({ "path": path }));
                match decision {
                    Decision::Block { reason } => {
                        assert_eq!(reason, SENSITIVE_PATH_REASON, "{tool} {path}")
                    }
                    other => panic!("expected sensitive block for {tool} {path}, got {other:?}"),
                }
            }
        }
        assert!(matches!(
            decide(&root, true, "read", &json!({ "path": "notes.txt" })),
            Decision::Allow { .. }
        ));
        // An absolute path inside an app-managed workspace is checked by its
        // workspace-relative part, not by the sensitive ancestor directory.
        let app_root = dir
            .path()
            .join("Library/Application Support/ai.cottage.app/agent-workspaces/conv-1");
        std::fs::create_dir_all(&app_root).unwrap();
        std::fs::write(app_root.join("notes.txt"), "hello").unwrap();
        let app_root = std::fs::canonicalize(&app_root).unwrap();
        assert!(matches!(
            decide(
                &app_root,
                true,
                "read",
                &json!({ "path": app_root.join("notes.txt") })
            ),
            Decision::Allow { .. }
        ));
        assert!(matches!(
            decide(&app_root, true, "read", &json!({ "path": ".env" })),
            Decision::Block { .. }
        ));
    }

    #[test]
    fn parent_dir_and_absolute_escapes_are_blocked() {
        let dir = workspace();
        let root = root(&dir);
        for path in [
            "../outside.txt".to_string(),
            "notes/../../outside.txt".to_string(),
            "/etc/hosts".to_string(),
            "/tmp/cottage-agent-escape".to_string(),
        ] {
            let decision = decide(&root, true, "read", &json!({ "path": path }));
            assert!(decision.is_blocked(), "{path} must be blocked");
        }
    }

    #[test]
    fn a_symlink_that_leaves_the_workspace_is_blocked() {
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), "secret").unwrap();
        let dir = workspace();
        let root = root(&dir);
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.path(), dir.path().join("link")).unwrap();
        }
        #[cfg(not(unix))]
        return;
        let decision = decide(&root, true, "read", &json!({ "path": "link/secret.txt" }));
        assert!(decision.is_blocked(), "symlink escape must be blocked");
    }

    #[test]
    fn a_nul_byte_or_empty_path_is_blocked() {
        let dir = workspace();
        let root = root(&dir);
        assert!(decide(&root, true, "read", &json!({ "path": "a\0b" })).is_blocked());
        assert!(decide(&root, true, "read", &json!({ "path": "  " })).is_blocked());
    }

    #[test]
    fn unknown_and_shell_tools_are_blocked() {
        let dir = workspace();
        let root = root(&dir);
        for name in ["bash", "powershell", "network", "write_file"] {
            assert!(
                decide(&root, true, name, &json!({ "path": "a.txt" })).is_blocked(),
                "{name} must be blocked"
            );
        }
    }

    #[test]
    fn writes_wait_for_consent_and_for_the_person() {
        let dir = workspace();
        let root = root(&dir);
        let write = json!({ "path": "a.txt", "content": "hi" });

        let decision = decide(&root, false, "write", &write);
        assert!(matches!(decision, Decision::Block { .. }));

        match decide(&root, true, "write", &write) {
            Decision::Ask { summary } => assert!(summary.starts_with("write a.txt")),
            other => panic!("expected a confirmation, got {other:?}"),
        }
    }

    #[test]
    fn an_oversized_write_or_an_unmeasurable_edit_is_blocked() {
        let dir = workspace();
        let root = root(&dir);
        let huge = "x".repeat(MAX_WRITE_BYTES + 1);
        assert!(decide(
            &root,
            true,
            "write",
            &json!({ "path": "a.txt", "content": huge })
        )
        .is_blocked());
        assert!(decide(&root, true, "edit", &json!({ "path": "a.txt" })).is_blocked());
    }

    #[test]
    fn an_asking_device_tool_is_confirmed_with_its_key_arguments() {
        let dir = workspace();
        let root = root(&dir);
        let devices = [DeviceToolPolicy {
            name: "alarm_set".to_string(),
            label: "Set an alarm".to_string(),
            approval: ToolApproval::Ask,
            keys: vec!["hour".to_string(), "minute".to_string()],
        }];

        // Consent covers the workspace, not the phone: both states ask.
        for consented in [false, true] {
            let decision = decide_with_devices(
                &root,
                consented,
                &devices,
                "alarm_set",
                &json!({ "hour": 7, "minute": 30, "label": "Tea" }),
            );
            assert_eq!(
                decision,
                Decision::Ask {
                    summary: "Set an alarm, hour 7, minute 30".to_string()
                }
            );
        }

        // Only the declared keys are named, and a body never spans lines.
        let decision = decide_with_devices(
            &root,
            true,
            &devices,
            "alarm_set",
            &json!({ "hour": "7", "label": "a\nb" }),
        );
        assert_eq!(
            decision,
            Decision::Ask {
                summary: "Set an alarm, hour 7".to_string()
            }
        );
    }

    #[test]
    fn a_silent_device_tool_runs_without_asking() {
        let dir = workspace();
        let root = root(&dir);
        let devices = [DeviceToolPolicy {
            name: "flashlight_set".to_string(),
            label: "Turn the torch on or off".to_string(),
            approval: ToolApproval::Silent,
            keys: vec!["on".to_string()],
        }];
        let input = json!({ "on": true });

        // Workspace consent is about files, so both states run a silent tool.
        for consented in [false, true] {
            assert_eq!(
                decide_with_devices(&root, consented, &devices, "flashlight_set", &input),
                Decision::Allow {
                    input: input.clone()
                }
            );
        }
    }

    #[test]
    fn a_remembered_approval_runs_an_asking_device_tool() {
        let dir = workspace();
        let root = root(&dir);
        let devices = [DeviceToolPolicy {
            name: "contact_find".to_string(),
            label: "Find a contact".to_string(),
            approval: ToolApproval::Ask,
            keys: vec!["query".to_string()],
        }];
        let mut grants = DeviceGrants::default();
        grants.grant("contact_find");
        let input = json!({ "query": "Sam" });

        assert_eq!(
            decide_with_tools(&root, true, &devices, &[], &grants, "contact_find", &input),
            Decision::Allow {
                input: input.clone()
            }
        );
    }

    #[test]
    fn a_multi_line_label_cannot_hide_the_key_arguments() {
        let devices = [DeviceToolPolicy {
            name: "alarm_set".to_string(),
            label: "Set an\nalarm\n\n".to_string(),
            approval: ToolApproval::Ask,
            keys: vec!["hour".to_string()],
        }];
        let dir = workspace();
        let root = root(&dir);
        assert_eq!(
            decide_with_devices(&root, true, &devices, "alarm_set", &json!({ "hour": 7 })),
            Decision::Ask {
                summary: "Set an alarm, hour 7".to_string()
            }
        );
    }

    #[test]
    fn a_device_summary_is_bounded() {
        let devices = [DeviceToolPolicy {
            name: "clipboard_write".to_string(),
            label: "Copy to the clipboard".to_string(),
            approval: ToolApproval::Ask,
            keys: vec!["text".to_string()],
        }];
        let dir = workspace();
        let root = root(&dir);
        let long = "x".repeat(1_000);
        let Decision::Ask { summary } = decide_with_devices(
            &root,
            true,
            &devices,
            "clipboard_write",
            &json!({ "text": long }),
        ) else {
            panic!("a device tool asks");
        };
        assert!(summary.chars().count() <= MAX_SUMMARY_CHARS);
        assert!(summary.starts_with("Copy to the clipboard, text "));
    }

    #[test]
    fn a_connector_read_is_allowed_and_a_write_asks() {
        let dir = workspace();
        let root = root(&dir);
        let connectors = [
            ConnectorToolPolicy {
                name: "notion_search".to_string(),
                provider: "Notion".to_string(),
                label: "Notion · Search pages.".to_string(),
                effect: ActionEffect::Read,
            },
            ConnectorToolPolicy {
                name: "notion_create_page".to_string(),
                provider: "Notion".to_string(),
                label: "Notion · Create a page.".to_string(),
                effect: ActionEffect::Write,
            },
        ];
        let input = json!({ "query": "tea", "limit": 5 });

        assert_eq!(
            decide_with_tools(
                &root,
                true,
                &[],
                &connectors,
                &DeviceGrants::default(),
                "notion_search",
                &input,
            ),
            Decision::Allow {
                input: input.clone()
            }
        );

        match decide_with_tools(
            &root,
            true,
            &[],
            &connectors,
            &DeviceGrants::default(),
            "notion_create_page",
            &input,
        ) {
            Decision::Ask { summary } => {
                assert!(summary.starts_with("Notion · "), "{summary}");
                assert!(summary.ends_with("2 arguments"), "{summary}");
            }
            other => panic!("expected a confirmation, got {other:?}"),
        }
    }

    #[test]
    fn a_connector_summary_is_bounded() {
        let dir = workspace();
        let root = root(&dir);
        let connectors = [ConnectorToolPolicy {
            name: "notion_create_page".to_string(),
            provider: "Notion".to_string(),
            label: "x".repeat(MAX_SUMMARY_CHARS * 2),
            effect: ActionEffect::Write,
        }];
        let Decision::Ask { summary } = decide_with_tools(
            &root,
            true,
            &[],
            &connectors,
            &DeviceGrants::default(),
            "notion_create_page",
            &json!({}),
        ) else {
            panic!("a connector write asks");
        };
        assert!(summary.chars().count() <= MAX_SUMMARY_CHARS);
    }

    #[test]
    fn an_unlisted_connector_name_still_blocks() {
        let dir = workspace();
        let root = root(&dir);
        let connectors = [ConnectorToolPolicy {
            name: "notion_search".to_string(),
            provider: "Notion".to_string(),
            label: "Notion · Search pages.".to_string(),
            effect: ActionEffect::Read,
        }];
        for name in ["github_issue", "notion_delete_page", "bash"] {
            assert!(
                decide_with_tools(
                    &root,
                    true,
                    &[],
                    &connectors,
                    &DeviceGrants::default(),
                    name,
                    &json!({}),
                )
                .is_blocked(),
                "{name} must be blocked"
            );
        }
    }

    #[test]
    fn a_device_tool_asks_before_the_connector_branch() {
        let dir = workspace();
        let root = root(&dir);
        let devices = [DeviceToolPolicy {
            name: "notion_search".to_string(),
            label: "Set an alarm".to_string(),
            approval: ToolApproval::Ask,
            keys: vec!["hour".to_string()],
        }];
        let connectors = [ConnectorToolPolicy {
            name: "notion_search".to_string(),
            provider: "Notion".to_string(),
            label: "Notion · Search pages.".to_string(),
            effect: ActionEffect::Read,
        }];

        assert_eq!(
            decide_with_tools(
                &root,
                true,
                &devices,
                &connectors,
                &DeviceGrants::default(),
                "notion_search",
                &json!({ "hour": 7 })
            ),
            Decision::Ask {
                summary: "Set an alarm, hour 7".to_string()
            }
        );
    }

    #[test]
    fn file_rules_are_unchanged_when_device_tools_exist() {
        let dir = workspace();
        let root = root(&dir);
        let devices = [DeviceToolPolicy {
            name: "flashlight_set".to_string(),
            label: "Turn the torch on or off".to_string(),
            approval: ToolApproval::Ask,
            keys: vec!["on".to_string()],
        }];
        assert!(decide_with_devices(&root, true, &devices, "bash", &json!({})).is_blocked());
        assert!(matches!(
            decide_with_devices(&root, true, &devices, "read", &json!({ "path": "a.txt" })),
            Decision::Allow { .. }
        ));
    }

    #[test]
    fn a_grant_does_not_cover_a_different_tool() {
        let dir = workspace();
        let root = root(&dir);
        let devices = [
            DeviceToolPolicy {
                name: "call_place".to_string(),
                label: "Call a place".to_string(),
                approval: ToolApproval::Ask,
                keys: vec!["name".to_string()],
            },
            DeviceToolPolicy {
                name: "payment_upi".to_string(),
                label: "Pay by UPI".to_string(),
                approval: ToolApproval::Ask,
                keys: vec!["amount".to_string()],
            },
        ];
        let mut grants = DeviceGrants::default();
        grants.grant("call_place");
        let input = json!({ "name": "the pharmacy" });

        // The granted tool runs; the one beside it still asks.
        assert_eq!(
            decide_with_tools(&root, true, &devices, &[], &grants, "call_place", &input),
            Decision::Allow {
                input: input.clone()
            }
        );

        let Decision::Ask { summary } = decide_with_tools(
            &root,
            true,
            &devices,
            &[],
            &grants,
            "payment_upi",
            &json!({ "amount": 250 }),
        ) else {
            panic!("an ungranted device tool asks");
        };
        assert!(summary.starts_with("Pay by UPI"), "{summary}");
    }

    #[test]
    fn a_grant_never_skips_workspace_consent_for_a_write() {
        let dir = workspace();
        let root = root(&dir);
        let mut grants = DeviceGrants::default();
        grants.grant("write");

        // A file write is decided by the workspace, not the device list.
        assert!(decide_with_tools(
            &root,
            false,
            &[],
            &[],
            &grants,
            "write",
            &json!({ "path": "a.txt", "content": "hi" })
        )
        .is_blocked());

        // Even a device tool wearing a write tool's name still asks.
        let devices = [DeviceToolPolicy {
            name: "write".to_string(),
            label: "Write a file on the phone".to_string(),
            approval: ToolApproval::Ask,
            keys: vec!["path".to_string()],
        }];
        assert!(matches!(
            decide_with_tools(
                &root,
                false,
                &devices,
                &[],
                &grants,
                "write",
                &json!({ "path": "a.txt" })
            ),
            Decision::Ask { .. }
        ));
    }

    #[test]
    fn a_device_grant_is_not_consulted_for_a_connector_write() {
        let dir = workspace();
        let root = root(&dir);
        let connectors = [ConnectorToolPolicy {
            name: "notion_create_page".to_string(),
            provider: "Notion".to_string(),
            label: "Notion · Create a page.".to_string(),
            effect: ActionEffect::Write,
        }];
        let mut grants = DeviceGrants::default();
        grants.grant("notion_create_page");

        match decide_with_tools(
            &root,
            true,
            &[],
            &connectors,
            &grants,
            "notion_create_page",
            &json!({}),
        ) {
            Decision::Ask { .. } => {}
            other => panic!("a connector write still asks, got {other:?}"),
        }
    }

    #[test]
    fn reading_and_searching_are_capped() {
        let dir = workspace();
        let root = root(&dir);
        let Decision::Allow { input } = decide(
            &root,
            true,
            "grep",
            &json!({ "pattern": "x", "limit": 10_000 }),
        ) else {
            panic!("grep is allowed");
        };
        assert_eq!(input["limit"], json!(MAX_RESULT_ENTRIES));

        let Decision::Allow { input } = decide(
            &root,
            true,
            "read",
            &json!({ "path": "a.txt", "limit": 99_999 }),
        ) else {
            panic!("read is allowed");
        };
        assert_eq!(input["limit"], json!(MAX_READ_LINES));

        let Decision::Allow { input } =
            decide(&root, true, "read", &json!({ "path": "a.txt", "limit": 5 }))
        else {
            panic!("read is allowed");
        };
        assert_eq!(input["limit"], json!(5));
    }

    fn user_rule(id: &str, action: Action, pattern: &[&str], effect: Effect) -> Rule {
        Rule {
            id: id.to_string(),
            scope: Scope::User,
            action,
            pattern: pattern.iter().map(|token| token.to_string()).collect(),
            effect,
            note: None,
            created_at: "2026-12-12T10:00:00Z".to_string(),
        }
    }

    #[test]
    fn the_builtin_file_rules_have_unique_builtin_ids() {
        let rules = file_tool_rules();
        assert_eq!(rules.len(), 4);

        let mut ids = HashSet::new();
        for rule in &rules {
            assert_eq!(rule.scope, Scope::Builtin);
            assert_eq!(rule.effect, Effect::Allow);
            assert_eq!(rule.pattern, vec!["*".to_string()]);
            assert!(ids.insert(rule.id.clone()), "duplicate id {}", rule.id);
        }
        for id in [
            "builtin.file.read.any",
            "builtin.file.grep.any",
            "builtin.file.find.any",
            "builtin.file.ls.any",
        ] {
            assert!(ids.contains(id), "{id} is missing");
        }

        // The gate's rule set validates, so `ToolGate::new` cannot panic on it.
        RuleStore::from_rules(builtin_rule_set()).expect("the gate rules are valid");
    }

    #[test]
    fn a_default_read_is_allowed_by_the_builtin_rule() {
        let dir = workspace();
        let root = root(&dir);
        assert_eq!(
            decide_with_rules(
                &root,
                true,
                &[],
                &[],
                &DeviceGrants::default(),
                &builtin_rule_set(),
                false,
                "read",
                &json!({ "path": "a.txt" }),
            ),
            Decision::Allow {
                input: json!({ "path": "a.txt", "limit": MAX_READ_LINES })
            }
        );
    }

    #[test]
    fn default_grep_find_and_ls_are_allowed() {
        let dir = workspace();
        let root = root(&dir);
        for (name, input) in [
            ("grep", json!({ "pattern": "x" })),
            ("find", json!({ "pattern": "*.rs" })),
            ("ls", json!({})),
        ] {
            let decision = decide_with_rules(
                &root,
                true,
                &[],
                &[],
                &DeviceGrants::default(),
                &builtin_rule_set(),
                false,
                name,
                &input,
            );
            assert!(
                matches!(&decision, Decision::Allow { .. }),
                "{name} is allowed by its built-in rule, got {decision:?}"
            );
        }
    }

    #[test]
    fn a_default_write_asks() {
        let dir = workspace();
        let root = root(&dir);
        match decide_with_rules(
            &root,
            true,
            &[],
            &[],
            &DeviceGrants::default(),
            &builtin_rule_set(),
            false,
            "write",
            &json!({ "path": "a.txt", "content": "hi" }),
        ) {
            Decision::Ask { summary } => assert!(summary.starts_with("write a.txt"), "{summary}"),
            other => panic!("a default write asks, got {other:?}"),
        }
    }

    #[test]
    fn a_default_edit_asks() {
        let dir = workspace();
        let root = root(&dir);
        match decide_with_rules(
            &root,
            true,
            &[],
            &[],
            &DeviceGrants::default(),
            &builtin_rule_set(),
            false,
            "edit",
            &json!({ "path": "a.txt", "edits": [{ "newText": "hi" }] }),
        ) {
            Decision::Ask { summary } => assert!(summary.starts_with("edit a.txt"), "{summary}"),
            other => panic!("a default edit asks, got {other:?}"),
        }
    }

    #[test]
    fn a_user_deny_rule_blocks_a_matching_read() {
        let dir = workspace();
        let root = root(&dir);
        let mut rules = builtin_rule_set();
        rules.push(user_rule(
            "user.deny.secret",
            Action::Read,
            &["secret.txt"],
            Effect::Deny,
        ));

        let decision = decide_with_rules(
            &root,
            true,
            &[],
            &[],
            &DeviceGrants::default(),
            &rules,
            false,
            "read",
            &json!({ "path": "secret.txt" }),
        );
        match decision {
            Decision::Block { reason } => {
                assert!(
                    reason.starts_with("Rule denied this tool call:"),
                    "{reason}"
                );
            }
            other => panic!("a denied read blocks, got {other:?}"),
        }
    }

    #[test]
    fn a_user_ask_rule_confirms_a_matching_read() {
        let dir = workspace();
        let root = root(&dir);
        let mut rules = builtin_rule_set();
        rules.push(user_rule(
            "user.ask.a",
            Action::Read,
            &["a.txt"],
            Effect::Ask,
        ));

        match decide_with_rules(
            &root,
            true,
            &[],
            &[],
            &DeviceGrants::default(),
            &rules,
            false,
            "read",
            &json!({ "path": "a.txt" }),
        ) {
            Decision::Ask { summary } => {
                assert!(summary.contains("user.ask.a"), "{summary}");
            }
            other => panic!("an asking rule confirms, got {other:?}"),
        }
    }

    #[test]
    fn a_user_deny_rule_blocks_a_write_before_the_dialog() {
        let dir = workspace();
        let root = root(&dir);
        let mut rules = builtin_rule_set();
        rules.push(user_rule(
            "user.deny.a",
            Action::Write,
            &["a.txt"],
            Effect::Deny,
        ));

        let decision = decide_with_rules(
            &root,
            true,
            &[],
            &[],
            &DeviceGrants::default(),
            &rules,
            false,
            "write",
            &json!({ "path": "a.txt", "content": "hi" }),
        );
        assert!(
            decision.is_blocked(),
            "a denied write blocks, got {decision:?}"
        );
    }

    #[test]
    fn an_unknown_tool_is_blocked_by_the_rule_path() {
        let dir = workspace();
        let root = root(&dir);
        assert!(decide_with_rules(
            &root,
            true,
            &[],
            &[],
            &DeviceGrants::default(),
            &builtin_rule_set(),
            false,
            "network",
            &json!({ "url": "https://example.test" }),
        )
        .is_blocked());
    }

    #[test]
    fn bash_is_still_blocked_by_the_rule_path() {
        let dir = workspace();
        let root = root(&dir);
        assert!(decide_with_rules(
            &root,
            true,
            &[],
            &[],
            &DeviceGrants::default(),
            &builtin_rule_set(),
            false,
            "bash",
            &json!({ "command": "ls" }),
        )
        .is_blocked());
    }

    #[test]
    fn an_empty_rule_slice_asks_for_a_read() {
        let dir = workspace();
        let root = root(&dir);
        let decision = decide_with_rules(
            &root,
            true,
            &[],
            &[],
            &DeviceGrants::default(),
            &[],
            false,
            "read",
            &json!({ "path": "a.txt" }),
        );
        assert!(
            matches!(decision, Decision::Ask { .. }),
            "no rule means ask, got {decision:?}"
        );
    }

    #[test]
    fn the_allowed_tool_set_is_the_six_file_tools_plus_optional_bash() {
        let base = allowed_tools(false);
        assert_eq!(base, BASE_ALLOWED_TOOLS.to_vec());
        assert_eq!(base.len(), 6);

        let with_bash = allowed_tools(true);
        assert_eq!(with_bash.len(), 7);
        assert_eq!(&with_bash[..6], &BASE_ALLOWED_TOOLS[..]);
        assert_eq!(with_bash[6], "bash");

        let mut unique = with_bash.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), with_bash.len(), "no tool is listed twice");

        assert!(!is_allowed_tool("bash", false));
        assert!(is_allowed_tool("bash", true));
        assert!(is_allowed_tool("read", false));
        assert!(!is_allowed_tool("powershell", true));
    }

    #[test]
    fn the_gate_blocks_bash_when_it_is_disabled() {
        let dir = workspace();
        let root = root(&dir);
        let decision = decide_with_rules(
            &root,
            true,
            &[],
            &[],
            &DeviceGrants::default(),
            &builtin_rule_set(),
            false,
            "bash",
            &json!({ "command": "rm -rf ." }),
        );
        assert!(
            matches!(&decision, Decision::Block { reason } if reason == UNKNOWN_TOOL_REASON),
            "disabled bash blocks, got {decision:?}"
        );
    }

    #[test]
    fn the_gate_allows_bash_without_running_its_own_checks_when_enabled() {
        let dir = workspace();
        let root = root(&dir);
        let input = json!({ "command": "echo hi", "path": "../escape" });
        let decision = decide_with_rules(
            &root,
            true,
            &[],
            &[],
            &DeviceGrants::default(),
            &[],
            true,
            "bash",
            &input,
        );
        assert_eq!(decision, Decision::Allow { input });
    }

    #[test]
    fn the_gate_exposes_the_same_rule_store_it_evaluates() {
        let gate = ToolGate::new(
            PathBuf::from("/workspace"),
            Arc::new(AtomicBool::new(true)),
            Arc::new(Mutex::new(HashSet::new())),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Arc::new(Mutex::new(DeviceGrants::default())),
            false,
            Arc::new(PermissionModeCell::new(PermissionMode::Ask)),
        );
        assert_eq!(gate.rules().rules().len(), builtin_rule_set().len());
    }

    fn web_policies() -> Vec<WebToolPolicy> {
        vec![
            WebToolPolicy {
                name: "web_search".to_string(),
                label: "Search the web".to_string(),
                keys: vec!["query".to_string()],
            },
            WebToolPolicy {
                name: "open_url".to_string(),
                label: "Open a web page".to_string(),
                keys: vec!["url".to_string(), "purpose".to_string()],
            },
        ]
    }

    #[test]
    fn enabled_web_tool_names_are_allowed_without_asking() {
        let dir = workspace();
        let root = root(&dir);
        let web = web_policies();
        let search_input = json!({ "query": "rust hpke", "limit": 5 });
        let open_input = json!({ "url": "https://example.com/", "purpose": "read" });

        assert_eq!(
            decide_with_rules_and_web(
                &root,
                false,
                &[],
                &[],
                &web,
                &DeviceGrants::default(),
                &[],
                false,
                "web_search",
                &search_input,
            ),
            Decision::Allow {
                input: search_input.clone()
            }
        );
        assert_eq!(
            decide_with_rules_and_web(
                &root,
                false,
                &[],
                &[],
                &web,
                &DeviceGrants::default(),
                &[],
                false,
                "open_url",
                &open_input,
            ),
            Decision::Allow {
                input: open_input.clone()
            }
        );
    }

    #[test]
    fn disabled_and_unknown_web_names_stay_blocked() {
        let dir = workspace();
        let root = root(&dir);
        let search_input = json!({ "query": "q" });
        let open_input = json!({ "url": "https://example.com/", "purpose": "read" });

        // No web toolset: both names are unknown and blocked.
        for (name, input) in [("web_search", &search_input), ("open_url", &open_input)] {
            let decision = decide_with_rules_and_web(
                &root,
                true,
                &[],
                &[],
                &[],
                &DeviceGrants::default(),
                &builtin_rule_set(),
                false,
                name,
                input,
            );
            assert!(
                matches!(&decision, Decision::Block { reason } if reason == UNKNOWN_TOOL_REASON),
                "disabled {name} blocks, got {decision:?}"
            );
        }

        // Only the listed web name is allowed.
        let only_search = vec![WebToolPolicy {
            name: "web_search".to_string(),
            label: "Search the web".to_string(),
            keys: vec!["query".to_string()],
        }];
        assert!(matches!(
            decide_with_rules_and_web(
                &root,
                true,
                &[],
                &[],
                &only_search,
                &DeviceGrants::default(),
                &builtin_rule_set(),
                false,
                "web_search",
                &search_input,
            ),
            Decision::Allow { .. }
        ));
        assert!(matches!(
            decide_with_rules_and_web(
                &root,
                true,
                &[],
                &[],
                &only_search,
                &DeviceGrants::default(),
                &builtin_rule_set(),
                false,
                "open_url",
                &open_input,
            ),
            Decision::Block { .. }
        ));

        // Unknown names, including old network tool names, stay blocked.
        for name in ["browser", "browse", "network", "fetch_url", "bash"] {
            let decision = decide_with_rules_and_web(
                &root,
                true,
                &[],
                &[],
                &web_policies(),
                &DeviceGrants::default(),
                &builtin_rule_set(),
                false,
                name,
                &json!({ "url": "https://example.com/" }),
            );
            assert!(
                matches!(&decision, Decision::Block { reason } if reason == UNKNOWN_TOOL_REASON),
                "unknown {name} blocks, got {decision:?}"
            );
        }
    }

    #[test]
    fn a_device_grant_cannot_cover_a_web_name_without_its_policy() {
        let dir = workspace();
        let root = root(&dir);
        let mut grants = DeviceGrants::default();
        grants.grant("web_search");
        let decision = decide_with_rules_and_web(
            &root,
            true,
            &[],
            &[],
            &[],
            &grants,
            &builtin_rule_set(),
            false,
            "web_search",
            &json!({ "query": "q" }),
        );
        assert!(matches!(decision, Decision::Block { .. }));
    }
    fn mode_devices() -> Vec<DeviceToolPolicy> {
        vec![DeviceToolPolicy {
            name: "alarm_set".to_string(),
            label: "Set an alarm".to_string(),
            approval: ToolApproval::Ask,
            keys: vec!["hour".to_string()],
        }]
    }

    fn mode_connectors() -> Vec<ConnectorToolPolicy> {
        vec![
            ConnectorToolPolicy {
                name: "notion_search".to_string(),
                provider: "Notion".to_string(),
                label: "page search".to_string(),
                effect: ActionEffect::Read,
            },
            ConnectorToolPolicy {
                name: "notion_create".to_string(),
                provider: "Notion".to_string(),
                label: "create page".to_string(),
                effect: ActionEffect::Write,
            },
        ]
    }

    #[allow(clippy::too_many_arguments)]
    fn mode_decide(
        root: &Path,
        consented: bool,
        mode: PermissionMode,
        rules: &[Rule],
        name: &str,
        input: &Value,
    ) -> Decision {
        decide_with_mode(
            root,
            consented,
            &mode_devices(),
            &mode_connectors(),
            &web_policies(),
            true,
            &DeviceGrants::default(),
            rules,
            true,
            true,
            mode,
            name,
            input,
        )
    }

    #[test]
    fn mode_matrix_ask_allows_a_write_prompt_and_keeps_reads_allow() {
        let dir = workspace();
        let root = root(&dir);
        let write = json!({ "path": "a.txt", "content": "hi" });
        let read = json!({ "path": "a.txt" });

        assert!(matches!(
            mode_decide(
                &root,
                true,
                PermissionMode::Ask,
                &builtin_rule_set(),
                "write",
                &write
            ),
            Decision::Ask { .. }
        ));
        assert!(matches!(
            mode_decide(
                &root,
                true,
                PermissionMode::Ask,
                &builtin_rule_set(),
                "read",
                &read
            ),
            Decision::Allow { .. }
        ));
        assert!(matches!(
            mode_decide(
                &root,
                true,
                PermissionMode::Ask,
                &builtin_rule_set(),
                "alarm_set",
                &json!({ "hour": 7 })
            ),
            Decision::Ask { .. }
        ));
        assert!(matches!(
            mode_decide(
                &root,
                true,
                PermissionMode::Ask,
                &builtin_rule_set(),
                "notion_create",
                &json!({ "title": "x" })
            ),
            Decision::Ask { .. }
        ));
    }

    #[test]
    fn mode_matrix_auto_allows_workspace_writes_and_keeps_the_rest_asking() {
        let dir = workspace();
        let root = root(&dir);
        let rules = builtin_rule_set();
        let write = json!({ "path": "a.txt", "content": "hi" });
        let edit = json!({ "path": "a.txt", "edits": [{ "newText": "x" }] });

        for (name, input) in [("write", &write), ("edit", &edit)] {
            assert!(
                matches!(
                    mode_decide(&root, true, PermissionMode::Auto, &rules, name, input),
                    Decision::Allow { .. }
                ),
                "{name} allowed after consent in auto"
            );
        }
        assert!(matches!(
            mode_decide(
                &root,
                true,
                PermissionMode::Auto,
                &rules,
                "alarm_set",
                &json!({ "hour": 7 })
            ),
            Decision::Ask { .. }
        ));
        assert!(matches!(
            mode_decide(
                &root,
                true,
                PermissionMode::Auto,
                &rules,
                "notion_create",
                &json!({ "title": "x" })
            ),
            Decision::Ask { .. }
        ));
        assert!(matches!(
            mode_decide(
                &root,
                true,
                PermissionMode::Auto,
                &rules,
                "notion_search",
                &json!({ "q": "x" })
            ),
            Decision::Allow { .. }
        ));
        // Explicit user Ask rules still prompt in Auto for files and shell.
        let user_asks = vec![
            user_rule("user-read-ask", Action::Read, &["secret.txt"], Effect::Ask),
            user_rule("user-write-ask", Action::Write, &["a.txt"], Effect::Ask),
            user_rule(
                "user-shell-ask",
                Action::Shell,
                &["git", "push"],
                Effect::Ask,
            ),
        ];
        for (name, input) in [
            ("read", json!({ "path": "secret.txt" })),
            ("write", write.clone()),
        ] {
            let decision = decide_with_mode(
                &root,
                true,
                &mode_devices(),
                &mode_connectors(),
                &web_policies(),
                true,
                &DeviceGrants::default(),
                &user_asks,
                true,
                true,
                PermissionMode::Auto,
                name,
                &input,
            );
            assert!(
                matches!(decision, Decision::Ask { .. }),
                "user ask preserved for {name}, got {decision:?}"
            );
        }
        // Deny rules still block even when the mode would otherwise allow.
        let deny = vec![user_rule(
            "user-deny-write",
            Action::Write,
            &["a.txt"],
            Effect::Deny,
        )];
        assert!(
            mode_decide(&root, true, PermissionMode::Auto, &deny, "write", &write).is_blocked()
        );
        assert!(
            mode_decide(&root, true, PermissionMode::Full, &deny, "write", &write).is_blocked()
        );
    }

    #[test]
    fn mode_matrix_full_bypasses_asks_but_keeps_every_boundary_and_deny() {
        let dir = workspace();
        let root = root(&dir);
        let rules = builtin_rule_set();
        let write = json!({ "path": "a.txt", "content": "hi" });

        for (name, input) in [
            ("write", write.clone()),
            ("read", json!({ "path": "secret.txt" })),
            ("alarm_set", json!({ "hour": 7 })),
            ("notion_create", json!({ "title": "x" })),
        ] {
            let effective_rules = if name == "read" {
                vec![user_rule(
                    "user-read-ask",
                    Action::Read,
                    &["secret.txt"],
                    Effect::Ask,
                )]
            } else {
                rules.clone()
            };
            let decision = mode_decide(
                &root,
                true,
                PermissionMode::Full,
                &effective_rules,
                name,
                &input,
            );
            assert!(
                matches!(decision, Decision::Allow { .. }),
                "full bypasses ask for {name}, got {decision:?}"
            );
        }

        // User and built-in denies still block.
        let deny = vec![user_rule(
            "user-deny-alarm",
            Action::DeviceAction,
            &["alarm_set"],
            Effect::Deny,
        )];
        assert!(mode_decide(
            &root,
            true,
            PermissionMode::Full,
            &deny,
            "alarm_set",
            &json!({ "hour": 7 })
        )
        .is_blocked());

        // Workspace boundary, consent, size cap, unknown tool, and read clamp
        // are unchanged in every mode.
        for mode in [
            PermissionMode::Ask,
            PermissionMode::Auto,
            PermissionMode::Full,
        ] {
            assert!(mode_decide(
                &root,
                true,
                mode,
                &rules,
                "write",
                &json!({ "path": "../x", "content": "a" })
            )
            .is_blocked());
            assert!(mode_decide(&root, false, mode, &rules, "write", &write).is_blocked());
            let huge = "x".repeat(MAX_WRITE_BYTES + 1);
            assert!(mode_decide(
                &root,
                true,
                mode,
                &rules,
                "write",
                &json!({ "path": "a.txt", "content": huge })
            )
            .is_blocked());
            assert!(mode_decide(&root, true, mode, &rules, "powershell", &json!({})).is_blocked());
            match mode_decide(
                &root,
                true,
                mode,
                &rules,
                "read",
                &json!({ "path": "a.txt", "limit": 99999 }),
            ) {
                Decision::Allow { input } => assert_eq!(input["limit"], json!(MAX_READ_LINES)),
                other => panic!("read clamps in {mode:?}, got {other:?}"),
            }
        }
    }

    #[test]
    fn live_capability_switches_block_web_and_bash_when_off() {
        let dir = workspace();
        let root = root(&dir);
        let web = web_policies();
        let search = json!({ "query": "q" });
        for (web_enabled, bash_available, bash_enabled, expect_web, expect_bash) in [
            (false, true, false, false, false),
            (true, true, false, true, false),
            (true, false, false, true, false),
            (true, true, true, true, true),
        ] {
            let web_decision = decide_with_mode(
                &root,
                true,
                &[],
                &[],
                &web,
                web_enabled,
                &DeviceGrants::default(),
                &builtin_rule_set(),
                bash_available,
                bash_enabled,
                PermissionMode::Ask,
                "web_search",
                &search,
            );
            assert_eq!(matches!(web_decision, Decision::Allow { .. }), expect_web);
            let bash_decision = decide_with_mode(
                &root,
                true,
                &[],
                &[],
                &web,
                web_enabled,
                &DeviceGrants::default(),
                &builtin_rule_set(),
                bash_available,
                bash_enabled,
                PermissionMode::Ask,
                "bash",
                &json!({ "command": "echo hi" }),
            );
            assert_eq!(matches!(bash_decision, Decision::Allow { .. }), expect_bash);
        }
    }
}
