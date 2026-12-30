//! Bash command parsing for the shell policy.
//!
//! The parser never expands anything and never runs a shell. It turns the raw
//! command string into literal argv segments, records leading assignments, and
//! marks anything it cannot resolve as dynamic so the policy can ask.

use std::path::{Path, PathBuf};

use thiserror::Error;
use tree_sitter::{Node, Parser};

use crate::permission::PermissionMode;
use crate::rule::{evaluate, pattern_matches, Action, Decision, Effect, Rule, Scope};

/// The deepest `sh -c` nesting the parser follows; beyond this the command is
/// dynamic and cannot be auto-allowed.
const MAX_SHELL_DEPTH: usize = 3;

/// Assignments that change how the child shell resolves programs or loads
/// code. A command carrying one of these is never auto-allowed.
const DANGEROUS_ASSIGNMENTS: [&str; 9] = [
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "BASH_ENV",
    "ENV",
    "PATH",
    "SHELLOPTS",
    "IFS",
    "CDPATH",
    "GLOBIGNORE",
];

/// A file a command redirects into or out of.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Redirect {
    /// The literal target as written. Descriptor duplications such as `2>&1`
    /// are not paths and are not recorded.
    pub target: String,
}

/// A parsed command.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedCommand {
    /// Literal argv per simple command, in source order.
    pub segments: Vec<Vec<String>>,
    /// Leading `NAME=value` assignments, stripped from argv.
    pub assignments: Vec<(String, String)>,
    /// True when the command needs expansion or another construct the policy
    /// cannot resolve statically. A dynamic command is never auto-allowed.
    pub has_dynamic: bool,
    pub dynamic_reason: Option<String>,
    /// Redirection targets, excluding descriptor duplications.
    pub redirects: Vec<Redirect>,
}

impl ParsedCommand {
    fn mark_dynamic(&mut self, reason: impl Into<String>) {
        self.has_dynamic = true;
        if self.dynamic_reason.is_none() {
            self.dynamic_reason = Some(reason.into());
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ShellParseError {
    #[error("the command could not be parsed and cannot be auto-allowed")]
    Unparseable,
    #[error("the bash grammar could not be loaded")]
    Language,
}

/// Parses a raw bash command string.
pub fn parse(command: &str) -> Result<ParsedCommand, ShellParseError> {
    parse_at_depth(command, 0)
}

fn parse_at_depth(command: &str, depth: usize) -> Result<ParsedCommand, ShellParseError> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_bash::LANGUAGE.into())
        .map_err(|_| ShellParseError::Language)?;
    let tree = parser
        .parse(command, None)
        .ok_or(ShellParseError::Unparseable)?;
    let root = tree.root_node();
    if has_parse_error(root) {
        return Err(ShellParseError::Unparseable);
    }

    let mut parsed = ParsedCommand::default();
    walk(root, command.as_bytes(), depth, &mut parsed);
    Ok(parsed)
}

fn has_parse_error(node: Node<'_>) -> bool {
    if node.kind() == "ERROR" || node.is_missing() {
        return true;
    }
    let mut cursor = node.walk();
    let failed = node.children(&mut cursor).any(has_parse_error);
    failed
}

fn walk(node: Node<'_>, source: &[u8], depth: usize, parsed: &mut ParsedCommand) {
    match node.kind() {
        // Heredoc bodies are data, not commands. Their expansions are not
        // evaluated as part of the command line either.
        "heredoc_body" => return,
        "command_substitution" => parsed.mark_dynamic("command substitution"),
        "process_substitution" => parsed.mark_dynamic("process substitution"),
        "simple_expansion" | "expansion" => parsed.mark_dynamic("unresolved variable"),
        "arithmetic_expansion" => parsed.mark_dynamic("arithmetic expansion"),
        "ansi_c_string" | "translated_string" => {
            parsed.mark_dynamic("ANSI-C or translated string is not decoded")
        }
        "command" => {
            collect_command(node, source, depth, parsed);
        }
        "file_redirect" => {
            if let Some(redirect) = file_redirect(node, source) {
                parsed.redirects.push(redirect);
            }
        }
        _ => {}
    }

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk(child, source, depth, parsed);
    }
}

fn collect_command(node: Node<'_>, source: &[u8], depth: usize, parsed: &mut ParsedCommand) {
    let mut argv: Vec<String> = Vec::new();
    let mut assignments: Vec<(String, String)> = Vec::new();

    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        match child.kind() {
            "variable_assignment" => {
                if let Some((name, value)) = assignment(child, source) {
                    if DANGEROUS_ASSIGNMENTS.contains(&name.as_str()) {
                        parsed.mark_dynamic(format!("dangerous environment assignment '{name}'"));
                    }
                    assignments.push((name, value));
                }
            }
            // Redirects are collected by the walker, which also sees the ones
            // that sit beside the command under a `redirected_statement`.
            "file_redirect" | "heredoc_redirect" | "herestring_redirect" => {}
            "command_name" => match word(child, source) {
                Some(text) => argv.push(text),
                None => parsed.mark_dynamic("command name is not literal"),
            },
            _ => match word(child, source) {
                Some(text) => argv.push(text),
                None => parsed.mark_dynamic("argument is not literal"),
            },
        }
    }

    if argv.first().is_some_and(|name| is_dynamic_builtin(name)) {
        parsed.mark_dynamic(format!("'{}' evaluates its argument", argv[0]));
    }

    // Nested expansions inside arguments mark the whole command dynamic even
    // when they do not sit in command position: the policy never guesses what
    // the expanded value would be.
    let mut child_cursor = node.walk();
    for child in node.named_children(&mut child_cursor) {
        mark_dynamic_descendants(child, parsed);
    }

    parsed.assignments.extend(assignments);

    if let Some(program) = shell_program(&argv) {
        if is_unsupported_shell(program) {
            parsed.mark_dynamic(format!(
                "'{program}' command lines are not parsed; approval required"
            ));
            parsed.segments.push(argv);
            return;
        }
        if is_supported_shell(program) {
            // Only a recognized `-c` script is inspected. A script operand,
            // `-s`, stdin, a heredoc, or a here-string is not parsed, so the
            // invocation asks; it is never auto-allowed.
            match nested_shell_script(&argv) {
                Some(NestedShell::Script(script)) => {
                    collect_nested_script(script, argv, depth, parsed);
                }
                Some(NestedShell::Unresolvable) => {
                    parsed.mark_dynamic(format!(
                        "'{program}' command flag has no recoverable script; approval required"
                    ));
                    parsed.segments.push(argv);
                }
                None => {
                    parsed.mark_dynamic(format!(
                        "'{program}' does not run a parsed -c script; approval required"
                    ));
                    parsed.segments.push(argv);
                }
            }
            return;
        }
    }

    parsed.segments.push(argv);
}

/// Parses a shell's `-c` script and merges its segments in place of the
/// wrapper.
fn collect_nested_script(
    script: String,
    argv: Vec<String>,
    depth: usize,
    parsed: &mut ParsedCommand,
) {
    if depth + 1 > MAX_SHELL_DEPTH {
        parsed.mark_dynamic("nested shell beyond depth 3");
        parsed.segments.push(argv);
        return;
    }
    match parse_at_depth(&script, depth + 1) {
        Ok(inner) => {
            if inner.has_dynamic {
                parsed.mark_dynamic(
                    inner
                        .dynamic_reason
                        .clone()
                        .unwrap_or_else(|| "nested command is dynamic".to_string()),
                );
            }
            parsed.assignments.extend(inner.assignments);
            parsed.redirects.extend(inner.redirects);
            parsed.segments.extend(inner.segments);
        }
        Err(_) => {
            parsed.mark_dynamic("nested shell script could not be parsed");
            parsed.segments.push(argv);
        }
    }
}

fn mark_dynamic_descendants(node: Node<'_>, parsed: &mut ParsedCommand) {
    match node.kind() {
        "heredoc_body" => return,
        "command_substitution" => parsed.mark_dynamic("command substitution"),
        "process_substitution" => parsed.mark_dynamic("process substitution"),
        "simple_expansion" | "expansion" => parsed.mark_dynamic("unresolved variable"),
        "arithmetic_expansion" => parsed.mark_dynamic("arithmetic expansion"),
        "ansi_c_string" | "translated_string" => {
            parsed.mark_dynamic("ANSI-C or translated string is not decoded")
        }
        _ => {}
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        mark_dynamic_descendants(child, parsed);
    }
}

fn is_dynamic_builtin(name: &str) -> bool {
    matches!(name, "eval" | "source" | "." | "exec")
}

/// The program name of a segment, when it is a literal word.
fn shell_program(argv: &[String]) -> Option<&str> {
    Path::new(argv.first()?).file_name()?.to_str()
}

/// Shells whose command-line options this parser understands.
fn is_supported_shell(program: &str) -> bool {
    matches!(program, "bash" | "sh" | "dash" | "zsh")
}

/// Shells that can execute a command string this parser does not decode.
///
/// Their options differ per shell (`fish -C`, `pwsh -Command`, ...), so every
/// segment is dynamic: it asks and can never be auto-allowed.
fn is_unsupported_shell(program: &str) -> bool {
    matches!(
        program,
        "fish"
            | "nu"
            | "elvish"
            | "pwsh"
            | "powershell"
            | "csh"
            | "tcsh"
            | "ksh"
            | "mksh"
            | "ash"
            | "yash"
            | "oksh"
    )
}

/// The outcome of looking for a shell's `-c` command string.
enum NestedShell {
    Script(String),
    /// A command flag was present but no script argument followed.
    Unresolvable,
}

/// Returns the script passed to a shell's `-c` option, when the command is one.
///
/// Options may be clustered (`-lc`, `-ic`), carry the script in the same word
/// (`-c"git status"`), or be spelled `--command`. Options that take an argument
/// are skipped so a later `-c` is still found.
fn nested_shell_script(argv: &[String]) -> Option<NestedShell> {
    let program = shell_program(argv)?;
    if !is_supported_shell(program) {
        return None;
    }

    let mut index = 1;
    while let Some(token) = argv.get(index) {
        let token = token.as_str();
        if token == "--" {
            // End of options. A following word is a script file, so no `-c`
            // script can be recovered; treat the invocation as unresolved
            // rather than guessing what the file runs.
            return if index + 1 < argv.len() {
                Some(NestedShell::Unresolvable)
            } else {
                None
            };
        }
        if token == "--command" {
            return Some(script_at(argv, index + 1));
        }
        if matches!(token, "--rcfile" | "--init-file") {
            index += 2;
            continue;
        }
        if token.starts_with("--") {
            index += 1;
            continue;
        }
        let Some(cluster) = token.strip_prefix('-').or_else(|| token.strip_prefix('+')) else {
            // A non-option operand is the script file.
            return None;
        };
        if cluster.is_empty() {
            index += 1;
            continue;
        }

        // Walk the cluster in order. `c` names the command string and ends the
        // scan; `o`/`O` consume the rest of the word, or the next word, as the
        // option argument.
        let mut step = 1;
        for (position, character) in cluster.char_indices() {
            match character {
                'c' => {
                    let rest = &cluster[position + 1..];
                    if !rest.is_empty() {
                        return Some(NestedShell::Script(rest.to_string()));
                    }
                    return Some(script_at(argv, index + 1));
                }
                'o' | 'O' => {
                    if cluster[position + 1..].is_empty() {
                        step = 2;
                    }
                    break;
                }
                _ => {}
            }
        }
        index += step;
    }
    None
}

fn script_at(argv: &[String], index: usize) -> NestedShell {
    match argv.get(index) {
        Some(script) if !script.is_empty() => NestedShell::Script(script.clone()),
        _ => NestedShell::Unresolvable,
    }
}

fn assignment(node: Node<'_>, source: &[u8]) -> Option<(String, String)> {
    let name = node.child_by_field_name("name")?;
    let name = text(name, source);
    let value = node
        .child_by_field_name("value")
        .map(|value| word(value, source).unwrap_or_else(|| text(value, source)))
        .unwrap_or_default();
    Some((name, value))
}

fn file_redirect(node: Node<'_>, source: &[u8]) -> Option<Redirect> {
    let raw = text(node, source);
    if is_descriptor_duplication(&raw) {
        return None;
    }
    let destination = node.child_by_field_name("destination")?;
    Some(Redirect {
        target: word(destination, source).unwrap_or_else(|| text(destination, source)),
    })
}

/// `2>&1`, `3<&0`, and `{fd}>&-` duplicate a descriptor instead of naming a
/// file.
fn is_descriptor_duplication(raw: &str) -> bool {
    let rest = raw.trim_start_matches(|c: char| c.is_ascii_digit());
    let rest = rest.strip_prefix(">&").or_else(|| rest.strip_prefix("<&"));
    match rest {
        Some(target) => {
            let target = target.trim();
            !target.is_empty() && (target == "-" || target.chars().all(|c| c.is_ascii_digit()))
        }
        None => false,
    }
}

fn word(node: Node<'_>, source: &[u8]) -> Option<String> {
    match node.kind() {
        "word" | "number" | "file_descriptor" | "command_name" | "variable_name" => {
            Some(unescape(&text(node, source)))
        }
        "raw_string" => Some(unquote(&text(node, source), '\'')),
        "ansi_c_string" => Some(unquote(&text(node, source), '\'')),
        "string" => {
            let mut value = String::new();
            let mut cursor = node.walk();
            for child in node.named_children(&mut cursor) {
                value.push_str(&word(child, source)?);
            }
            Some(value)
        }
        "concatenation" => {
            let mut value = String::new();
            let mut cursor = node.walk();
            for child in node.named_children(&mut cursor) {
                value.push_str(&word(child, source)?);
            }
            Some(value)
        }
        // Expansions keep their source text. The command is already marked
        // dynamic, so the literal text only feeds receipts.
        "simple_expansion"
        | "expansion"
        | "command_substitution"
        | "process_substitution"
        | "arithmetic_expansion" => Some(text(node, source)),
        _ => Some(text(node, source)),
    }
}

fn unquote(raw: &str, quote: char) -> String {
    let start = raw.find(quote).unwrap_or(0);
    let end = raw.rfind(quote).unwrap_or(raw.len());
    if start + 1 > end {
        return raw.to_string();
    }
    raw[start + 1..end].to_string()
}

/// Removes unquoted backslash escapes from a shell word. No expansion happens
/// here: only the backslash that quotes the next byte is dropped.
fn unescape(raw: &str) -> String {
    let mut value = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(character) = chars.next() {
        if character == '\\' {
            if let Some(escaped) = chars.next() {
                value.push(escaped);
            }
        } else {
            value.push(character);
        }
    }
    value
}

fn text(node: Node<'_>, source: &[u8]) -> String {
    String::from_utf8_lossy(&source[node.byte_range()]).into_owned()
}

/// A redirection target resolved against the session roots.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RedirectVerdict {
    Inside,
    OutsideAbsolute,
    OutsideRelative,
}

/// Classifies a redirection target against the session roots.
///
/// Relative targets resolve against the workspace, which is where segments run.
/// A target under `/dev` that names a device or descriptor stream is accepted:
/// `2>/dev/null` is an ordinary idiom, not an escape. A tilde target is treated
/// as outside because the shell expands it to the account home, which is never
/// a workspace root. Existing components inside a root are checked for
/// symlinks with `symlink_metadata`, which is advisory: it is a separate open
/// from the eventual shell write, so a link swapped after the check is caught
/// by the sandbox, not here.
pub fn classify_redirect(target: &str, workspace: &Path, temp_root: &Path) -> RedirectVerdict {
    if target.is_empty() {
        return RedirectVerdict::OutsideRelative;
    }
    if target.starts_with('~') {
        return RedirectVerdict::OutsideRelative;
    }
    if is_device_target(target) {
        return RedirectVerdict::Inside;
    }

    let workspace = canonical_or_lexical(workspace);
    let temp_root = canonical_or_lexical(temp_root);
    let path = Path::new(target);
    let resolved = if path.is_absolute() {
        lexical_normalize(path)
    } else {
        lexical_normalize(&workspace.join(path))
    };

    for root in [&workspace, &temp_root] {
        if let Ok(relative) = resolved.strip_prefix(root) {
            return if has_symlink_component(root, relative) {
                RedirectVerdict::OutsideRelative
            } else {
                RedirectVerdict::Inside
            };
        }
    }

    if path.is_absolute() {
        RedirectVerdict::OutsideAbsolute
    } else {
        RedirectVerdict::OutsideRelative
    }
}

/// The exact device and descriptor paths a redirect may name.
///
/// The path is normalized first: `..` never survives, so
/// `/dev/fd/../../etc/x` is not a device target. `/dev/fd/<digits>` accepts
/// only a single numeric component.
fn is_device_target(target: &str) -> bool {
    let path = Path::new(target);
    if !path.is_absolute() {
        return false;
    }
    let normalized = lexical_normalize(path);
    let Some(normalized) = normalized.to_str() else {
        return false;
    };
    if matches!(
        normalized,
        "/dev/null"
            | "/dev/zero"
            | "/dev/full"
            | "/dev/random"
            | "/dev/urandom"
            | "/dev/tty"
            | "/dev/stdin"
            | "/dev/stdout"
            | "/dev/stderr"
    ) {
        return true;
    }
    let Some(descriptor) = normalized.strip_prefix("/dev/fd/") else {
        return false;
    };
    !descriptor.is_empty()
        && descriptor
            .chars()
            .all(|character| character.is_ascii_digit())
}

fn canonical_or_lexical(path: &Path) -> PathBuf {
    path.canonicalize()
        .unwrap_or_else(|_| lexical_normalize(path))
}

/// True when an existing component of `relative` under `root` is a symlink.
fn has_symlink_component(root: &Path, relative: &Path) -> bool {
    let mut prefix = root.to_path_buf();
    for component in relative.components() {
        prefix.push(component.as_os_str());
        match std::fs::symlink_metadata(&prefix) {
            Ok(metadata) if metadata.file_type().is_symlink() => return true,
            Ok(_) => {}
            // A missing tail means the rest does not exist yet; the parent
            // components have already been checked.
            Err(_) => return false,
        }
    }
    false
}

/// Resolves `.` and `..` without touching the file system.
pub fn lexical_normalize(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if !normalized.pop() {
                    normalized.push("..");
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

/// The session roots a shell command may touch.
pub struct ShellContext<'a> {
    pub workspace: &'a Path,
    pub temp_root: &'a Path,
}

/// Decides a parsed shell command.
///
/// Every segment must pass. A deny in any segment wins over an ask, and an ask
/// wins over an allow. A dynamic command asks and is never auto-allowed; the
/// only exception is a built-in deny on its literal first segment.
pub fn evaluate_shell(
    rules: &[Rule],
    parsed: &ParsedCommand,
    context: &ShellContext<'_>,
) -> Decision {
    let mut redirect_denied: Option<String> = None;
    let mut redirect_ask: Option<String> = None;
    for redirect in &parsed.redirects {
        match classify_redirect(&redirect.target, context.workspace, context.temp_root) {
            RedirectVerdict::Inside => {}
            RedirectVerdict::OutsideAbsolute => {
                redirect_denied = Some(format!(
                    "redirection target '{}' is outside the workspace and temp root",
                    redirect.target
                ));
            }
            RedirectVerdict::OutsideRelative => {
                redirect_ask = Some(format!(
                    "redirection target '{}' leaves the workspace",
                    redirect.target
                ));
            }
        }
    }
    if let Some(reason) = redirect_denied {
        return Decision::Denied { rule: None, reason };
    }

    if parsed.has_dynamic {
        if let Some(denied) = builtin_deny(rules, parsed.segments.first()) {
            return denied;
        }
        return Decision::Ask {
            rule: None,
            reason: redirect_ask.unwrap_or_else(|| {
                parsed
                    .dynamic_reason
                    .clone()
                    .unwrap_or_else(|| "command cannot be resolved statically".to_string())
            }),
        };
    }

    if parsed.segments.is_empty() {
        return Decision::Ask {
            rule: None,
            reason: "no command to evaluate".to_string(),
        };
    }

    let mut first_ask: Option<(usize, Option<String>, String)> = None;
    let mut allowed_rule: Option<String> = None;

    for (index, argv) in parsed.segments.iter().enumerate() {
        if argv.is_empty() || argv[0].is_empty() {
            first_ask = first_ask.or(Some((
                index,
                None,
                "segment has no literal command name".to_string(),
            )));
            continue;
        }
        if argv[0] == "*" {
            first_ask = first_ask.or(Some((
                index,
                None,
                "segment expands to an unknown command".to_string(),
            )));
            continue;
        }
        if let Some(target) = rm_floor_target(argv) {
            return Decision::Denied {
                rule: Some("builtin-rm-floor".to_string()),
                reason: format!(
                    "segment {index}: recursive forced removal of '{target}' is denied"
                ),
            };
        }
        match evaluate(rules, Action::Shell, argv) {
            Decision::Denied { rule, reason } => {
                return Decision::Denied {
                    rule,
                    reason: format!("segment {index}: {reason}"),
                };
            }
            Decision::Ask { rule, reason } => {
                first_ask = first_ask.or(Some((index, rule, reason)));
            }
            Decision::Allowed { rule } => {
                allowed_rule = allowed_rule.or(rule);
            }
        }
    }

    if let Some(reason) = redirect_ask {
        return Decision::Ask { rule: None, reason };
    }
    if let Some((index, rule, reason)) = first_ask {
        return Decision::Ask {
            rule,
            reason: format!("segment {index}: {reason}"),
        };
    }
    Decision::Allowed { rule: allowed_rule }
}

/// The outcome of evaluating a shell command under an approval mode.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShellVerdict {
    /// A rule allowed the command without asking.
    Allowed { rule: Option<String> },
    /// The approval mode allowed a command that would otherwise ask.
    ModeApproved { rule: Option<String> },
    /// The policy asks and the mode does not approve.
    Ask {
        rule: Option<String>,
        reason: String,
    },
    /// A deny rule or boundary refused the command; deny always wins.
    Denied {
        rule: Option<String>,
        reason: String,
    },
}

/// Decides a parsed shell command under `mode`.
///
/// `no_network` is the detected sandbox's network-off capability: when it is
/// false (the Landlock-only fallback), mode-based approval is disabled and
/// this is exactly [`evaluate_shell`]. Deny always wins and is checked before
/// any ask is converted. In `Auto`, built-in and default asks become
/// `ModeApproved` but an explicit user-authored `Ask` rule still asks. In
/// `Full`, every ask becomes `ModeApproved`, including user asks, dynamic
/// commands, parse-shaped asks, and redirect asks.
pub fn evaluate_shell_with_mode(
    rules: &[Rule],
    parsed: &ParsedCommand,
    context: &ShellContext<'_>,
    mode: PermissionMode,
    no_network: bool,
) -> ShellVerdict {
    if mode == PermissionMode::Ask || !no_network {
        return verdict_from_decision(evaluate_shell(rules, parsed, context));
    }

    if let Some((rule, reason)) = deny_anywhere(rules, parsed, context) {
        return ShellVerdict::Denied { rule, reason };
    }

    let decision = evaluate_shell(rules, parsed, context);
    match decision {
        Decision::Allowed { rule } => ShellVerdict::Allowed { rule },
        Decision::Denied { rule, reason } => ShellVerdict::Denied { rule, reason },
        Decision::Ask { rule, reason: _ } => {
            if mode == PermissionMode::Auto {
                if let Some((ask_rule, ask_reason)) = explicit_user_ask(rules, parsed, &rule) {
                    return ShellVerdict::Ask {
                        rule: ask_rule,
                        reason: ask_reason,
                    };
                }
            }
            ShellVerdict::ModeApproved { rule }
        }
    }
}

fn verdict_from_decision(decision: Decision) -> ShellVerdict {
    match decision {
        Decision::Allowed { rule } => ShellVerdict::Allowed { rule },
        Decision::Ask { rule, reason } => ShellVerdict::Ask { rule, reason },
        Decision::Denied { rule, reason } => ShellVerdict::Denied { rule, reason },
    }
}

/// Any deny across the command, literal segments included, wins before any
/// mode approval. The legacy evaluator keeps its own narrower ask behavior;
/// this scan is only used where an approval mode could otherwise convert an
/// ask into a run.
fn deny_anywhere(
    rules: &[Rule],
    parsed: &ParsedCommand,
    context: &ShellContext<'_>,
) -> Option<(Option<String>, String)> {
    for redirect in &parsed.redirects {
        if classify_redirect(&redirect.target, context.workspace, context.temp_root)
            == RedirectVerdict::OutsideAbsolute
        {
            return Some((
                None,
                format!(
                    "redirection target '{}' is outside the workspace and temp root",
                    redirect.target
                ),
            ));
        }
    }
    for (index, argv) in parsed.segments.iter().enumerate() {
        if argv.is_empty() || argv[0].is_empty() || argv[0] == "*" {
            continue;
        }
        if let Some(target) = rm_floor_target(argv) {
            return Some((
                Some("builtin-rm-floor".to_string()),
                format!("segment {index}: recursive forced removal of '{target}' is denied"),
            ));
        }
        for rule in rules {
            if rule.action == Action::Shell
                && rule.effect == Effect::Deny
                && pattern_matches(&rule.pattern, argv)
            {
                return Some((
                    Some(rule.id.clone()),
                    format!("segment {index}: denied by rule '{}'", rule.id),
                ));
            }
        }
    }
    None
}

/// An explicit user-authored Ask rule for any segment is preserved in Auto.
fn explicit_user_ask(
    rules: &[Rule],
    parsed: &ParsedCommand,
    matched: &Option<String>,
) -> Option<(Option<String>, String)> {
    if let Some(id) = matched {
        if let Some(rule) = rules
            .iter()
            .find(|rule| &rule.id == id && rule.scope == Scope::User && rule.effect == Effect::Ask)
        {
            return Some((
                Some(rule.id.clone()),
                format!("rule '{}' requires approval", rule.id),
            ));
        }
    }
    for (index, argv) in parsed.segments.iter().enumerate() {
        if argv.is_empty() {
            continue;
        }
        for rule in rules {
            if rule.scope == Scope::User
                && rule.action == Action::Shell
                && rule.effect == Effect::Ask
                && pattern_matches(&rule.pattern, argv)
            {
                return Some((
                    Some(rule.id.clone()),
                    format!("segment {index}: rule '{}' requires approval", rule.id),
                ));
            }
        }
    }
    None
}

/// Denial by a built-in rule on the literal first segment.
fn builtin_deny(rules: &[Rule], argv: Option<&Vec<String>>) -> Option<Decision> {
    let argv = argv?;
    for rule in rules {
        if rule.scope != Scope::Builtin || rule.effect != Effect::Deny {
            continue;
        }
        if pattern_matches(&rule.pattern, argv) {
            return Some(Decision::Denied {
                rule: Some(rule.id.clone()),
                reason: format!("denied by built-in rule '{}'", rule.id),
            });
        }
    }
    None
}

/// The policy-layer half of the `rm -rf /` floor: combined recursive and force
/// flags with a root-ish target. The token form is handled by the built-in
/// prefix rules.
fn rm_floor_target(argv: &[String]) -> Option<&str> {
    if argv.first().map(String::as_str) != Some("rm") {
        return None;
    }
    let mut recursive = false;
    let mut force = false;
    for token in &argv[1..] {
        if token == "--recursive" {
            recursive = true;
        } else if token == "--force" {
            force = true;
        } else if token.starts_with('-') && !token.starts_with("--") {
            recursive |= token[1..].contains('r') || token[1..].contains('R');
            force |= token[1..].contains('f');
        }
    }
    if !(recursive && force) {
        return None;
    }
    argv[1..]
        .iter()
        .find(|token| {
            let token = token.as_str();
            token == "/" || token.starts_with('/') || token.starts_with('~')
        })
        .map(String::as_str)
}
