//! Platform-neutral security seam for Cottage's remote agent.
//!
//! The crate has three parts. The rule engine ([`evaluate`], [`RuleStore`])
//! decides tool calls from an argv vector; it is pure and never prompts. The
//! shell policy ([`parse`], [`evaluate_shell`]) turns a bash command into
//! literal argv segments and checks redirection targets. The workspace gate
//! ([`WorkspaceFs`]) opens files by descriptor so a symlink cannot be swapped
//! between a check and an open. The sandbox seam ([`detect`], [`wrap`],
//! [`run`]) confines the process that actually runs.

pub mod permission;
pub mod rule;
pub mod sandbox;
pub mod sensitive;
pub mod shell;
pub mod user_rules;
pub mod workspace;

pub use permission::{PermissionMode, PermissionModeCell};
pub use rule::{
    builtin_rules, evaluate, validate_rule, Action, Decision, Effect, Rule, RuleError, RuleStore,
    Scope,
};
pub use sandbox::{
    detect, run, run_cancellable, run_cancellable_tracked, wrap, wrap_with_kind, ChildGroup,
    ChildGroupGuard, RunOutput, SandboxCapability, SandboxError, SandboxKind, SandboxSpec,
    WrappedCommand,
};
pub use sensitive::is_sensitive_path;
pub use shell::{
    classify_redirect, evaluate_shell, evaluate_shell_with_mode, lexical_normalize, parse,
    ParsedCommand, Redirect, RedirectVerdict, ShellContext, ShellParseError, ShellVerdict,
};
pub use user_rules::{
    effect_name, load_rules, parse_effect, rules_for_command, save_rules, LoadedRules, RulesError,
    RulesFile, MAX_USER_RULES, RULES_FILE, RULES_VERSION,
};
pub use workspace::{
    account_home, validate_temp_root, validate_workspace_root,
    validate_workspace_root_with_app_roots, WorkspaceError,
};
#[cfg(unix)]
pub use workspace::{DirEntry, Metadata, WorkspaceFs};
