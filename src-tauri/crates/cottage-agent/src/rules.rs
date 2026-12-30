//! The daemon's live user-rule store.
//!
//! Every remote session reads its shell policy from one [`RuleStore`] shared
//! with the `rules.*` methods. A mutation clones the store, proves the write,
//! and only then swaps it in, so a failed save changes nothing in memory and a
//! running command keeps the snapshot it started with.
//!
//! The file lives at `$HOME/.cottage/rules.json`; [`RuleAdmin::load`] reads it
//! once at daemon start, before any session exists, and a corrupt file is a
//! warning rather than a failure.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::SystemTime;

use cottage_security::{
    load_rules, rules_for_command, save_rules, Effect, Rule, RuleStore, RulesError, MAX_USER_RULES,
};

use crate::session::rfc3339;

/// The user-rule store one daemon serves.
pub struct RuleAdmin {
    /// The file every mutation persists to; `None` keeps the store in memory.
    path: Option<PathBuf>,
    /// Serializes writers, so two adds cannot both read the old store.
    write: Mutex<()>,
    /// The live store; a bash call clones one snapshot per command.
    store: Arc<RwLock<RuleStore>>,
}

impl RuleAdmin {
    /// A store with the built-in floor and no user rules, kept in memory.
    ///
    /// A local caller and most tests use this: the rules are real, but nothing
    /// is written to the account's home directory.
    pub fn in_memory() -> Self {
        Self {
            path: None,
            write: Mutex::new(()),
            store: Arc::new(RwLock::new(floor(Vec::new()))),
        }
    }

    /// Loads the user rules at `path`, then keeps the store live.
    ///
    /// A missing file is empty; a corrupt, unsafe, or invalid file is empty
    /// with a warning. The daemon never fails to start over a rule file.
    pub fn load(path: PathBuf) -> Self {
        let loaded = load_rules(&path);
        if let Some(warning) = loaded.warning {
            tracing::warn!(path = %path.display(), "{warning}; starting with no user rules");
        }
        Self {
            path: Some(path),
            write: Mutex::new(()),
            store: Arc::new(RwLock::new(floor(loaded.rules))),
        }
    }

    /// The handle a session's bash tool reads per command.
    pub fn shared(&self) -> Arc<RwLock<RuleStore>> {
        Arc::clone(&self.store)
    }

    /// Every user rule, in stable order. Built-ins never cross the wire.
    pub fn user_rules(&self) -> Vec<Rule> {
        read(&self.store).user_rules()
    }

    /// Adds the rules one `rules.add` command produces.
    ///
    /// The command is parsed by the same parser the shell policy uses. A
    /// command that cannot become exact rules, or that would pass the cap,
    /// changes nothing.
    pub fn add_command(
        &self,
        command: &str,
        effect: Effect,
        origin: &str,
    ) -> Result<Vec<Rule>, RulesError> {
        let rules = rules_for_command(command, effect, origin, &rfc3339(SystemTime::now()))?;
        self.remember(rules)
    }

    /// Stores candidate rules, preserving the cap and the on-disk copy.
    ///
    /// Used by both `rules.add` and an approved remember, so the two paths
    /// cannot disagree about the cap or the file.
    pub fn remember(&self, rules: Vec<Rule>) -> Result<Vec<Rule>, RulesError> {
        let _writer = lock(&self.write);
        let mut next = read(&self.store).clone();
        for rule in rules {
            next.upsert(rule)?;
        }
        let users = next.user_rules();
        if users.len() > MAX_USER_RULES {
            return Err(RulesError::Full);
        }
        self.persist(&users)?;
        *write(&self.store) = next;
        Ok(users)
    }

    /// Removes one user rule. A built-in id, or any other scope, is untouched
    /// and reports `false`.
    pub fn revoke(&self, id: &str) -> Result<(bool, Vec<Rule>), RulesError> {
        let _writer = lock(&self.write);
        let mut next = read(&self.store).clone();
        let removed = next.revoke_user(id);
        if removed {
            let users = next.user_rules();
            self.persist(&users)?;
            *write(&self.store) = next;
        }
        Ok((removed, self.user_rules()))
    }

    fn persist(&self, rules: &[Rule]) -> Result<(), RulesError> {
        match &self.path {
            Some(path) => save_rules(path, rules),
            None => Ok(()),
        }
    }
}

/// A token that keeps one add's rule ids unique on this host.
///
/// `rules.add` and an approved remember both use it as the id's middle part.
pub fn fresh_origin() -> String {
    let mut bytes = [0u8; 8];
    if getrandom::fill(&mut bytes).is_ok() {
        let mut token = String::with_capacity(16);
        for byte in bytes {
            use std::fmt::Write as _;
            let _ = write!(token, "{byte:02x}");
        }
        return token;
    }
    // Entropy failure must not cost the person a remember answer; the counter
    // still keeps ids unique within this process.
    static NEXT: AtomicU64 = AtomicU64::new(0);
    format!("a{:x}", NEXT.fetch_add(1, Ordering::Relaxed))
}

/// The floor with `users` applied, falling back to the floor alone rather than
/// refusing to start.
fn floor(users: Vec<Rule>) -> RuleStore {
    RuleStore::new(users).unwrap_or_else(|_| {
        RuleStore::new(Vec::new()).expect("the built-in rule floor is always valid")
    })
}

/// A write guard that survives a panicked writer.
fn lock(mutex: &Mutex<()>) -> MutexGuard<'_, ()> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn read(store: &RwLock<RuleStore>) -> RwLockReadGuard<'_, RuleStore> {
    store
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn write(store: &RwLock<RuleStore>) -> RwLockWriteGuard<'_, RuleStore> {
    store
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use cottage_security::{builtin_rules, Scope};

    fn rule(id: &str, pattern: &[&str]) -> Rule {
        rules_for_command(
            &pattern.join(" "),
            Effect::Allow,
            id,
            "2026-12-12T10:00:00Z",
        )
        .expect("the command builds rules")
        .remove(0)
    }

    #[test]
    fn an_in_memory_store_starts_with_the_floor_alone() {
        let admin = RuleAdmin::in_memory();
        assert!(admin.user_rules().is_empty());
        assert_eq!(
            read(&admin.store).rules().len(),
            builtin_rules().len(),
            "the floor is present"
        );
    }

    #[test]
    fn adding_a_command_stores_exact_rules_and_lists_only_users() {
        let admin = RuleAdmin::in_memory();
        let rules = admin
            .add_command("git status", Effect::Allow, "abc")
            .expect("the command parses");
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].id, "user-shell-abc-0");
        assert_eq!(rules[0].scope, Scope::User);
        assert_eq!(admin.user_rules(), rules);
    }

    #[test]
    fn a_failed_add_changes_nothing() {
        let admin = RuleAdmin::in_memory();
        assert!(admin
            .add_command("echo $HOME", Effect::Allow, "abc")
            .is_err());
        assert!(admin.user_rules().is_empty());
    }

    #[test]
    fn revoking_a_builtin_removes_nothing() {
        let admin = RuleAdmin::in_memory();
        let builtin = builtin_rules().remove(0);
        let (removed, rules) = admin.revoke(&builtin.id).expect("no write is needed");
        assert!(!removed);
        assert!(rules.is_empty());
        assert!(read(&admin.store)
            .rules()
            .iter()
            .any(|rule| rule.id == builtin.id));
    }

    #[test]
    fn effects_round_trip_and_deny_wins() {
        use cottage_security::{evaluate, Action};

        let admin = RuleAdmin::in_memory();
        admin
            .add_command("echo ok", Effect::Ask, "ask")
            .expect("the command parses");
        let rules = admin.shared();
        let store = read(&rules);
        assert!(matches!(
            evaluate(store.rules(), Action::Shell, &argv(&["echo", "ok"])),
            cottage_security::Decision::Ask { .. }
        ));
        drop(store);

        admin
            .add_command("echo ok", Effect::Deny, "deny")
            .expect("the command parses");
        let rules = admin.shared();
        let store = read(&rules);
        assert!(matches!(
            evaluate(store.rules(), Action::Shell, &argv(&["echo", "ok"])),
            cottage_security::Decision::Denied { .. }
        ));
    }

    fn argv(tokens: &[&str]) -> Vec<String> {
        tokens.iter().map(|token| token.to_string()).collect()
    }

    #[test]
    fn the_cap_refuses_the_two_hundred_and_first_rule() {
        let admin = RuleAdmin::in_memory();
        let rules: Vec<Rule> = (0..MAX_USER_RULES)
            .map(|index| rule(&format!("user-shell-cap-{index}"), &["echo", "ok"]))
            .collect();
        admin.remember(rules).expect("the first two hundred fit");
        assert_eq!(admin.user_rules().len(), MAX_USER_RULES);
        let extra = rule("user-shell-cap-extra", &["echo", "no"]);
        assert!(matches!(admin.remember(vec![extra]), Err(RulesError::Full)));
        assert_eq!(admin.user_rules().len(), MAX_USER_RULES);
    }

    #[test]
    fn a_saved_store_reloads_from_disk() {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("rules.json");
        let admin = RuleAdmin::load(path.clone());
        let added = admin
            .add_command("git status", Effect::Ask, "abc")
            .expect("the command parses");
        assert_eq!(added.len(), 1);

        let reloaded = RuleAdmin::load(path);
        assert_eq!(reloaded.user_rules(), added);
    }
}
