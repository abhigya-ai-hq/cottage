//! Rule model, matching, and precedence.
//!
//! Rules are stored by scope and matched against an argv vector. Matching never
//! reads files or prompts: [`evaluate`] is pure. Precedence is deny, then ask,
//! then allow, then the implicit ask for anything unmatched.

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// The tool surface a rule governs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Shell,
    Read,
    Edit,
    Write,
    Grep,
    Find,
    Ls,
    DeviceAction,
    Connector,
}

impl Action {
    /// True for the file tools that go through the workspace gate.
    pub fn is_file_action(self) -> bool {
        matches!(
            self,
            Self::Read | Self::Edit | Self::Write | Self::Grep | Self::Find | Self::Ls
        )
    }
}

/// What a matching rule decides.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Effect {
    Allow,
    Ask,
    Deny,
}

/// Where a rule came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    Builtin,
    User,
    Device,
    Project,
    Remote,
}

/// A single stored rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rule {
    pub id: String,
    pub scope: Scope,
    pub action: Action,
    /// Token vector matched as an exact prefix of the command's argv.
    pub pattern: Vec<String>,
    pub effect: Effect,
    pub note: Option<String>,
    pub created_at: String,
}

/// The outcome of evaluating one tool call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Allowed {
        rule: Option<String>,
    },
    Ask {
        rule: Option<String>,
        reason: String,
    },
    Denied {
        rule: Option<String>,
        reason: String,
    },
}

impl Decision {
    pub fn effect(&self) -> Effect {
        match self {
            Self::Allowed { .. } => Effect::Allow,
            Self::Ask { .. } => Effect::Ask,
            Self::Denied { .. } => Effect::Deny,
        }
    }

    /// The rule that decided, when one matched.
    pub fn rule(&self) -> Option<&str> {
        match self {
            Self::Allowed { rule } | Self::Ask { rule, .. } | Self::Denied { rule, .. } => {
                rule.as_deref()
            }
        }
    }

    /// Why the decision was reached, for receipts.
    pub fn reason(&self) -> Option<&str> {
        match self {
            Self::Allowed { .. } => None,
            Self::Ask { reason, .. } | Self::Denied { reason, .. } => Some(reason),
        }
    }
}

/// A rule that cannot be stored.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum RuleError {
    #[error("rule id must not be empty")]
    EmptyId,
    #[error("rule pattern must not be empty")]
    EmptyPattern,
    #[error("rule '{0}' has a wildcard that is not the final token")]
    WildcardNotLast(String),
    #[error("rule id '{0}' is already stored")]
    DuplicateId(String),
    #[error("built-in rules cannot be created by the user")]
    BuiltinNotUserCreatable,
}

/// Validates a user-supplied rule.
///
/// Built-in rules bypass this check when the store composes the floor; a caller
/// that accepts rule input from the user must reject `Builtin` scope.
pub fn validate_rule(rule: &Rule) -> Result<(), RuleError> {
    if rule.id.trim().is_empty() {
        return Err(RuleError::EmptyId);
    }
    if rule.pattern.is_empty() {
        return Err(RuleError::EmptyPattern);
    }
    if rule.scope == Scope::Builtin {
        return Err(RuleError::BuiltinNotUserCreatable);
    }
    validate_shape(rule)
}

/// The checks that apply to every rule, whatever its scope.
///
/// A built-in rule is written by this crate, so it may carry a final wildcard;
/// the id and pattern must still be well formed.
fn validate_shape(rule: &Rule) -> Result<(), RuleError> {
    if rule.id.trim().is_empty() {
        return Err(RuleError::EmptyId);
    }
    if rule.pattern.is_empty() {
        return Err(RuleError::EmptyPattern);
    }
    if rule.pattern[..rule.pattern.len() - 1]
        .iter()
        .any(|token| token == "*")
    {
        return Err(RuleError::WildcardNotLast(rule.id.clone()));
    }
    Ok(())
}

/// True when `pattern` is an exact prefix of `argv`.
///
/// A final `*` matches zero or more remaining tokens. A `*` anywhere else, or
/// an empty pattern, matches nothing: an invalid rule is ignored, never
/// widened.
pub(crate) fn pattern_matches(pattern: &[String], argv: &[String]) -> bool {
    if pattern.is_empty() {
        return false;
    }
    let fixed = match pattern.last() {
        Some(last) if last == "*" => &pattern[..pattern.len() - 1],
        _ => pattern,
    };
    fixed.len() <= argv.len() && fixed.iter().zip(argv).all(|(want, got)| want == got)
}

/// Evaluates `action` with `argv` against every rule.
///
/// Deny wins over ask, ask wins over allow, and an unmatched call asks. No
/// action falls through to an implicit allow.
pub fn evaluate(rules: &[Rule], action: Action, argv: &[String]) -> Decision {
    let mut ask: Option<&Rule> = None;
    let mut allow: Option<&Rule> = None;

    for rule in rules {
        if rule.action != action || !pattern_matches(&rule.pattern, argv) {
            continue;
        }
        match rule.effect {
            Effect::Deny => {
                return Decision::Denied {
                    rule: Some(rule.id.clone()),
                    reason: format!("denied by rule '{}'", rule.id),
                };
            }
            Effect::Ask => ask = ask.or(Some(rule)),
            Effect::Allow => allow = allow.or(Some(rule)),
        }
    }

    if let Some(rule) = ask {
        return Decision::Ask {
            rule: Some(rule.id.clone()),
            reason: format!("rule '{}' requires approval", rule.id),
        };
    }
    if let Some(rule) = allow {
        return Decision::Allowed {
            rule: Some(rule.id.clone()),
        };
    }
    Decision::Ask {
        rule: None,
        reason: "no matching rule".to_string(),
    }
}

/// The convenience floor: dangerous programs and wrappers.
///
/// This is not a security boundary; the sandbox is. It exists so the common
/// dangerous commands do not need a per-session approvals dialog.
pub fn builtin_rules() -> Vec<Rule> {
    let mut rules = Vec::new();

    let deny = [
        "sudo",
        "su",
        "doas",
        "pkexec",
        "ssh",
        "scp",
        "sftp",
        "nsenter",
        "unshare",
        "chroot",
        "mount",
        "umount",
        "docker",
        "podman",
        "nerdctl",
        "kubectl",
        "systemctl",
        "launchctl",
        "eval",
        "source",
        ".",
        "exec",
        "security",
        "osascript",
    ];
    for program in deny {
        rules.push(builtin_rule(
            &format!("builtin-deny-{program}"),
            vec![program.to_string()],
            Effect::Deny,
        ));
    }

    for shell in ["bash", "sh", "zsh", "dash", "fish"] {
        rules.push(builtin_rule(
            &format!("builtin-shell-{shell}-c"),
            vec![shell.to_string(), "-c".to_string()],
            Effect::Ask,
        ));
    }

    for wrapper in ["env", "command", "nohup", "time", "nice", "xargs"] {
        rules.push(builtin_rule(
            &format!("builtin-wrapper-{wrapper}"),
            vec![wrapper.to_string()],
            Effect::Ask,
        ));
    }

    for flag in ["-rf", "-fr"] {
        for root in ["/", "~"] {
            rules.push(Rule {
                id: format!("builtin-rm-{flag}-{root}"),
                scope: Scope::Builtin,
                action: Action::Shell,
                pattern: vec!["rm".to_string(), flag.to_string(), root.to_string()],
                effect: Effect::Deny,
                note: Some(format!("recursive forced removal of {root}")),
                created_at: BUILTIN_CREATED_AT.to_string(),
            });
        }
    }

    rules
}

const BUILTIN_CREATED_AT: &str = "1970-01-01T00:00:00Z";

fn builtin_rule(id: &str, pattern: Vec<String>, effect: Effect) -> Rule {
    Rule {
        id: id.to_string(),
        scope: Scope::Builtin,
        action: Action::Shell,
        pattern,
        effect,
        note: Some("built-in convenience floor; the sandbox is the boundary".to_string()),
        created_at: BUILTIN_CREATED_AT.to_string(),
    }
}

/// An in-memory rule set: built-in floor first, then user rules.
#[derive(Debug, Clone)]
pub struct RuleStore {
    rules: Vec<Rule>,
}

impl RuleStore {
    /// Builds a store from user rules and prepends the built-in floor.
    pub fn new(user_rules: Vec<Rule>) -> Result<Self, RuleError> {
        let mut store = Self {
            rules: builtin_rules(),
        };
        for rule in user_rules {
            validate_rule(&rule)?;
            if store.rules.iter().any(|existing| existing.id == rule.id) {
                return Err(RuleError::DuplicateId(rule.id));
            }
            store.rules.push(rule);
        }
        Ok(store)
    }

    /// Builds a store from a complete rule set that already carries the floor.
    ///
    /// This is for a caller that composes built-in rules itself, such as the
    /// workspace gate that adds the file-tool floor beside `builtin_rules`.
    /// Every rule is shape-checked and no id may repeat; the scope check that
    /// keeps users out of `Builtin` does not apply, because the caller is the
    /// crate's own floor rather than user input.
    pub fn from_rules(rules: Vec<Rule>) -> Result<Self, RuleError> {
        let mut store = Self {
            rules: Vec::with_capacity(rules.len()),
        };
        for rule in rules {
            validate_shape(&rule)?;
            if store.rules.iter().any(|existing| existing.id == rule.id) {
                return Err(RuleError::DuplicateId(rule.id));
            }
            store.rules.push(rule);
        }
        Ok(store)
    }

    /// Every rule, built-ins included.
    pub fn rules(&self) -> &[Rule] {
        &self.rules
    }

    /// The user-authored rules, in their stable order.
    pub fn user_rules(&self) -> Vec<Rule> {
        self.rules
            .iter()
            .filter(|rule| rule.scope == Scope::User)
            .cloned()
            .collect()
    }

    /// Removes one user rule by id. Built-ins and other scopes cannot be
    /// revoked here, and the first matching id alone is removed.
    pub fn revoke_user(&mut self, id: &str) -> bool {
        let Some(index) = self
            .rules
            .iter()
            .position(|rule| rule.id == id && rule.scope == Scope::User)
        else {
            return false;
        };
        self.rules.remove(index);
        true
    }

    /// Adds a user rule, replacing any existing rule with the same id.
    ///
    /// Built-in ids are reserved: an upsert can never shadow the floor.
    pub fn upsert(&mut self, rule: Rule) -> Result<(), RuleError> {
        validate_rule(&rule)?;
        if let Some(index) = self
            .rules
            .iter()
            .position(|existing| existing.id == rule.id)
        {
            if self.rules[index].scope == Scope::Builtin {
                return Err(RuleError::DuplicateId(rule.id));
            }
            self.rules[index] = rule;
            return Ok(());
        }
        self.rules.push(rule);
        Ok(())
    }

    /// Removes a user or project rule by id. Built-ins cannot be revoked.
    pub fn revoke(&mut self, id: &str) -> bool {
        let Some(index) = self
            .rules
            .iter()
            .position(|rule| rule.id == id && rule.scope != Scope::Builtin)
        else {
            return false;
        };
        self.rules.remove(index);
        true
    }
}
