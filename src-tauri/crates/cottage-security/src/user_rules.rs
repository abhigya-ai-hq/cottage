//! User shell rules: exact argv patterns and the file they live in.
//!
//! A user rule is one simple command, never a glob except for the optional
//! trailing `*` the rule model already understands. The only writer is
//! [`rules_for_command`], which asks the shell parser for literal argv and
//! refuses anything the policy could not evaluate statically.
//!
//! The file is `$HOME/.cottage/rules.json`, written as a whole via a private
//! temporary file and a rename. A corrupt or symlinked file never fails the
//! daemon: it starts with no user rules and logs a warning.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::rule::{validate_rule, Action, Effect, Rule, RuleError, Scope};
use crate::shell::parse;

/// The name of the rule file inside the runtime directory.
pub const RULES_FILE: &str = "rules.json";

/// The only rule-file version this build reads and writes.
pub const RULES_VERSION: u32 = 1;

/// The most user rules one host keeps.
pub const MAX_USER_RULES: usize = 200;

/// The most simple commands one `rules.add` may create.
pub const MAX_SEGMENTS: usize = 16;

/// The most tokens one simple command may carry.
pub const MAX_SEGMENT_TOKENS: usize = 128;

/// The most bytes one token may carry.
pub const MAX_TOKEN_BYTES: usize = 4096;

/// The runtime directory mode.
#[cfg(unix)]
const DIRECTORY_MODE: u32 = 0o700;

/// The rule-file mode: owner read and write only.
#[cfg(unix)]
const FILE_MODE: u32 = 0o600;

/// A command that cannot become an exact rule.
#[derive(Debug, Error)]
pub enum RulesError {
    /// The command names nothing.
    #[error("the command is empty")]
    Empty,
    /// The shell parser could not read it.
    #[error("the command could not be parsed")]
    Unparseable,
    /// The command needs expansion or another construct the policy cannot
    /// resolve statically.
    #[error("the command cannot be resolved statically: {0}")]
    Dynamic(String),
    /// The command has too many simple commands.
    #[error("the command has more than {MAX_SEGMENTS} simple commands")]
    TooManySegments,
    /// One simple command has too many tokens.
    #[error("a command has more than {MAX_SEGMENT_TOKENS} tokens")]
    TooManyTokens,
    /// One token is too long.
    #[error("a command token is longer than {MAX_TOKEN_BYTES} bytes")]
    TokenTooLong,
    /// A literal `*` cannot be stored as an exact argv token.
    #[error("a literal '*' cannot be stored as an exact rule")]
    Wildcard,
    /// The host already keeps the maximum number of user rules.
    #[error("the rule limit is reached: the limit is {MAX_USER_RULES}")]
    Full,
    /// The effect is not one of `allow`, `ask`, or `deny`.
    #[error("the effect '{0}' is not allow, ask, or deny")]
    Effect(String),
    /// The rule model refused the rule.
    #[error("{0}")]
    Rule(#[from] RuleError),
    /// The file could not be written.
    #[error("{0}")]
    Io(#[from] io::Error),
}

/// Parses the wire effect name.
pub fn parse_effect(value: &str) -> Result<Effect, RulesError> {
    match value {
        "allow" => Ok(Effect::Allow),
        "ask" => Ok(Effect::Ask),
        "deny" => Ok(Effect::Deny),
        other => Err(RulesError::Effect(other.to_string())),
    }
}

/// The wire name of an effect.
pub fn effect_name(effect: Effect) -> &'static str {
    match effect {
        Effect::Allow => "allow",
        Effect::Ask => "ask",
        Effect::Deny => "deny",
    }
}

/// The rules one command produces: one exact rule per simple command.
///
/// `origin` is the request id or random token that keeps ids unique across
/// hosts and runs; `created_at` is the caller's clock, already formatted. A
/// shell wrapper such as `bash -c` contributes only what the parser returns.
pub fn rules_for_command(
    command: &str,
    effect: Effect,
    origin: &str,
    created_at: &str,
) -> Result<Vec<Rule>, RulesError> {
    if command.trim().is_empty() {
        return Err(RulesError::Empty);
    }
    let parsed = parse(command).map_err(|_| RulesError::Unparseable)?;
    if parsed.has_dynamic {
        return Err(RulesError::Dynamic(
            parsed
                .dynamic_reason
                .unwrap_or_else(|| "the command depends on expansion".to_string()),
        ));
    }
    if parsed.segments.is_empty() {
        return Err(RulesError::Empty);
    }
    if parsed.segments.len() > MAX_SEGMENTS {
        return Err(RulesError::TooManySegments);
    }

    let mut rules = Vec::with_capacity(parsed.segments.len());
    for (index, argv) in parsed.segments.iter().enumerate() {
        if argv.is_empty() {
            return Err(RulesError::Empty);
        }
        if argv.len() > MAX_SEGMENT_TOKENS {
            return Err(RulesError::TooManyTokens);
        }
        if argv.iter().any(|token| token.len() > MAX_TOKEN_BYTES) {
            return Err(RulesError::TokenTooLong);
        }
        // A literal star would become a wildcard once stored, which is wider
        // than the command the person approved.
        if argv.iter().any(|token| token == "*") {
            return Err(RulesError::Wildcard);
        }
        let rule = Rule {
            id: format!("user-shell-{origin}-{index}"),
            scope: Scope::User,
            action: Action::Shell,
            pattern: argv.clone(),
            effect,
            note: Some("added from an approved remote command".to_string()),
            created_at: created_at.to_string(),
        };
        validate_rule(&rule)?;
        rules.push(rule);
    }
    Ok(rules)
}

/// The on-disk shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RulesFile {
    /// The format version.
    pub version: u32,
    /// The user rules, in their stable order.
    pub rules: Vec<Rule>,
}

/// What a load found: the rules that may be used and a warning for the log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadedRules {
    /// The user rules, empty when the file was absent, corrupt, or refused.
    pub rules: Vec<Rule>,
    /// A fixed warning when the file was present but not usable.
    pub warning: Option<String>,
}

impl LoadedRules {
    fn empty() -> Self {
        Self {
            rules: Vec::new(),
            warning: None,
        }
    }

    fn refused(warning: impl Into<String>) -> Self {
        Self {
            rules: Vec::new(),
            warning: Some(warning.into()),
        }
    }
}

/// Loads the user rules from `path`.
///
/// An absent file is an empty set with no warning. A symlink, an unreadable or
/// corrupt file, an unknown version, or any invalid rule is an empty set with a
/// warning: the daemon keeps running and never half-loads a file.
pub fn load_rules(path: &Path) -> LoadedRules {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return LoadedRules::empty(),
        Err(_) => return LoadedRules::refused("the rules file could not be read"),
        Ok(metadata) if metadata.file_type().is_symlink() => {
            return LoadedRules::refused("the rules file is a symlink and was refused")
        }
        Ok(_) => {}
    }
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(_) => return LoadedRules::refused("the rules file could not be read"),
    };
    let file: RulesFile = match serde_json::from_slice(&bytes) {
        Ok(file) => file,
        Err(_) => return LoadedRules::refused("the rules file is corrupt and was ignored"),
    };
    if file.version != RULES_VERSION {
        return LoadedRules::refused("the rules file has an unsupported version");
    }
    if file.rules.len() > MAX_USER_RULES {
        return LoadedRules::refused("the rules file has more rules than the limit");
    }
    for rule in &file.rules {
        if rule.scope != Scope::User {
            return LoadedRules::refused("the rules file carries a rule that is not a user rule");
        }
        if rule.id.starts_with("builtin-") {
            return LoadedRules::refused("the rules file carries a reserved rule id");
        }
        if validate_rule(rule).is_err() {
            return LoadedRules::refused("the rules file carries an invalid rule");
        }
    }
    let mut ids = std::collections::HashSet::new();
    if file.rules.iter().any(|rule| !ids.insert(rule.id.clone())) {
        return LoadedRules::refused("the rules file carries a duplicate rule id");
    }
    LoadedRules {
        rules: file.rules,
        warning: None,
    }
}

/// Writes `rules` to `path` atomically and privately.
///
/// The directory is created `0700`, the temporary file is created `0600` with
/// `O_EXCL`, and a successful rename is the only way the real file changes. A
/// symlinked target is refused before anything is written.
pub fn save_rules(path: &Path, rules: &[Rule]) -> Result<(), RulesError> {
    for rule in rules {
        validate_rule(rule)?;
        if rule.scope != Scope::User {
            return Err(RulesError::Rule(RuleError::BuiltinNotUserCreatable));
        }
    }
    let file = RulesFile {
        version: RULES_VERSION,
        rules: rules.to_vec(),
    };
    let bytes = serde_json::to_vec_pretty(&file).map_err(|error| {
        RulesError::Io(io::Error::other(format!(
            "the rules file is not serializable: {error}"
        )))
    })?;

    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let metadata = fs::symlink_metadata(parent)?;
    if metadata.file_type().is_symlink() {
        return Err(RulesError::Io(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "the runtime directory is a symlink",
        )));
    }
    tighten_directory(parent)?;

    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            return Err(RulesError::Io(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "the rules file is a symlink",
            )))
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(RulesError::Io(error)),
    }

    let temp = temp_path(path);
    let written = write_private(&temp, &bytes).and_then(|()| fs::rename(&temp, path));
    if written.is_err() {
        let _ = fs::remove_file(&temp);
    }
    written.map_err(RulesError::Io)
}

fn temp_path(path: &Path) -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let serial = NEXT.fetch_add(1, Ordering::Relaxed);
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| RULES_FILE.to_string());
    path.with_file_name(format!(".{name}.{}.{serial}.tmp", std::process::id()))
}

#[cfg(unix)]
fn tighten_directory(path: &Path) -> io::Result<()> {
    fs::set_permissions(path, fs::Permissions::from_mode(DIRECTORY_MODE))
}

#[cfg(not(unix))]
fn tighten_directory(_path: &Path) -> io::Result<()> {
    Ok(())
}

fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(FILE_MODE);
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    // `create_new` with `.mode` is subject to the umask; set the mode again so
    // the file is exactly 0600 whatever the process inherited.
    #[cfg(unix)]
    fs::set_permissions(path, fs::Permissions::from_mode(FILE_MODE))?;
    // Keep the handle alive until the bytes are on disk.
    drop(file);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rule::RuleStore;

    fn rule(id: &str, pattern: &[&str]) -> Rule {
        Rule {
            id: id.to_string(),
            scope: Scope::User,
            action: Action::Shell,
            pattern: pattern.iter().map(|token| token.to_string()).collect(),
            effect: Effect::Allow,
            note: None,
            created_at: "2026-12-12T10:00:00Z".to_string(),
        }
    }

    #[test]
    fn one_simple_command_becomes_one_exact_rule() {
        let rules = rules_for_command(
            "git status",
            Effect::Allow,
            "origin",
            "2026-12-12T10:00:00Z",
        )
        .expect("the command parses");
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].id, "user-shell-origin-0");
        assert_eq!(rules[0].pattern, vec!["git", "status"]);
        assert_eq!(rules[0].scope, Scope::User);
        assert_eq!(rules[0].effect, Effect::Allow);
    }

    #[test]
    fn a_compound_command_becomes_one_rule_per_segment() {
        let rules = rules_for_command(
            "git status && echo done",
            Effect::Allow,
            "origin",
            "2026-12-12T10:00:00Z",
        )
        .expect("the command parses");
        assert_eq!(rules.len(), 2);
        assert_eq!(rules[0].pattern, vec!["git", "status"]);
        assert_eq!(rules[1].pattern, vec!["echo", "done"]);
    }

    #[test]
    fn dynamic_and_unparseable_commands_are_refused() {
        assert!(matches!(
            rules_for_command("echo $HOME", Effect::Allow, "o", "t"),
            Err(RulesError::Dynamic(_))
        ));
        assert!(rules_for_command("echo $(whoami)", Effect::Allow, "o", "t").is_err());
        assert!(matches!(
            rules_for_command("   ", Effect::Allow, "o", "t"),
            Err(RulesError::Empty)
        ));
    }

    #[test]
    fn a_literal_star_is_refused() {
        assert!(matches!(
            rules_for_command("echo '*'", Effect::Allow, "o", "t"),
            Err(RulesError::Wildcard)
        ));
    }

    #[test]
    fn a_saved_and_loaded_file_round_trips() {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join(RULES_FILE);
        let rules = vec![rule("user-shell-a-0", &["ls"])];
        save_rules(&path, &rules).expect("save");
        let loaded = load_rules(&path);
        assert_eq!(loaded.rules, rules);
        assert!(loaded.warning.is_none());
        #[cfg(unix)]
        {
            let metadata = fs::metadata(&path).expect("metadata");
            assert_eq!(metadata.permissions().mode() & 0o777, FILE_MODE);
        }
        assert_eq!(
            fs::read_dir(dir.path()).expect("dir").count(),
            1,
            "no temporary file is left"
        );
        let store = RuleStore::new(loaded.rules).expect("the rules build a store");
        assert!(store.rules().iter().any(|rule| rule.id == "user-shell-a-0"));
    }

    #[test]
    fn a_corrupt_file_loads_empty_with_a_warning() {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join(RULES_FILE);
        fs::write(&path, b"not json").expect("write");
        let loaded = load_rules(&path);
        assert!(loaded.rules.is_empty());
        assert!(loaded.warning.is_some());
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_file_is_refused() {
        let dir = tempfile::tempdir().expect("temp dir");
        let target = dir.path().join("elsewhere.json");
        fs::write(&target, br#"{"version":1,"rules":[]}"#).expect("write");
        let path = dir.path().join(RULES_FILE);
        std::os::unix::fs::symlink(&target, &path).expect("symlink");
        let loaded = load_rules(&path);
        assert!(loaded.rules.is_empty());
        assert!(loaded.warning.is_some());
        assert!(save_rules(&path, &[]).is_err());
        assert!(
            fs::symlink_metadata(&path)
                .expect("metadata")
                .file_type()
                .is_symlink(),
            "the refused save did not replace the symlink"
        );
    }

    #[test]
    fn an_absent_file_loads_empty_without_a_warning() {
        let dir = tempfile::tempdir().expect("temp dir");
        let loaded = load_rules(&dir.path().join(RULES_FILE));
        assert!(loaded.rules.is_empty());
        assert!(loaded.warning.is_none());
    }

    #[test]
    fn an_over_cap_or_reserved_id_file_is_refused() {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join(RULES_FILE);
        let mut rules: Vec<Rule> = (0..=MAX_USER_RULES)
            .map(|index| rule(&format!("user-shell-{index}"), &["ls"]))
            .collect();
        fs::write(
            &path,
            serde_json::to_vec(&RulesFile {
                version: RULES_VERSION,
                rules: rules.clone(),
            })
            .expect("json"),
        )
        .expect("write");
        assert!(load_rules(&path).warning.is_some());

        rules.truncate(1);
        rules[0].id = "builtin-deny-sudo".to_string();
        fs::write(
            &path,
            serde_json::to_vec(&RulesFile {
                version: RULES_VERSION,
                rules,
            })
            .expect("json"),
        )
        .expect("write");
        assert!(load_rules(&path).warning.is_some());
    }
}
