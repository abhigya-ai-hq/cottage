//! Rule matching, precedence, validation, and the built-in floor.
//!
//! File tools pass their target as `[path]` (read, write, edit) or as
//! `[tool, path]` when the rule names a subcommand (grep, find, ls). The tests
//! below use the single-token shape; the engine treats both as plain argv.

use cottage_security::{
    builtin_rules, evaluate, validate_rule, Action, Decision, Effect, Rule, RuleError, RuleStore,
    Scope,
};

fn rule(id: &str, scope: Scope, action: Action, pattern: &[&str], effect: Effect) -> Rule {
    Rule {
        id: id.to_string(),
        scope,
        action,
        pattern: pattern.iter().map(|token| token.to_string()).collect(),
        effect,
        note: None,
        created_at: "2026-12-12T10:00:00Z".to_string(),
    }
}

fn argv(tokens: &[&str]) -> Vec<String> {
    tokens.iter().map(|token| token.to_string()).collect()
}

fn effect(decision: &Decision) -> Effect {
    decision.effect()
}

#[test]
fn empty_rule_set_asks_for_shell_and_file_actions() {
    assert_eq!(
        effect(&evaluate(&[], Action::Shell, &argv(&["ls"]))),
        Effect::Ask
    );
    for action in [
        Action::Read,
        Action::Edit,
        Action::Write,
        Action::Grep,
        Action::Find,
        Action::Ls,
    ] {
        let decision = evaluate(&[], action, &argv(&["src/lib.rs"]));
        assert_eq!(decision.effect(), Effect::Ask, "{action:?} must ask");
        assert_eq!(decision.reason(), Some("no matching rule"));
    }
}

#[test]
fn allow_matches_an_exact_prefix() {
    let rules = vec![rule(
        "r_allow",
        Scope::User,
        Action::Shell,
        &["git", "status"],
        Effect::Allow,
    )];
    let decision = evaluate(&rules, Action::Shell, &argv(&["git", "status", "-s"]));
    assert_eq!(
        decision,
        Decision::Allowed {
            rule: Some("r_allow".into())
        }
    );
    assert_eq!(
        effect(&evaluate(&rules, Action::Shell, &argv(&["git", "log"]))),
        Effect::Ask
    );
}

#[test]
fn final_wildcard_matches_remaining_tokens() {
    let rules = vec![rule(
        "r_git",
        Scope::User,
        Action::Shell,
        &["git", "*"],
        Effect::Allow,
    )];
    assert_eq!(
        effect(&evaluate(&rules, Action::Shell, &argv(&["git"]))),
        Effect::Allow
    );
    assert_eq!(
        effect(&evaluate(
            &rules,
            Action::Shell,
            &argv(&["git", "push", "origin"])
        )),
        Effect::Allow
    );
    assert_eq!(
        effect(&evaluate(&rules, Action::Shell, &argv(&["gitu"]))),
        Effect::Ask
    );
}

#[test]
fn wildcard_in_the_middle_is_rejected() {
    let invalid = rule(
        "r_mid",
        Scope::User,
        Action::Shell,
        &["git", "*", "push"],
        Effect::Allow,
    );
    assert_eq!(
        validate_rule(&invalid),
        Err(RuleError::WildcardNotLast("r_mid".into()))
    );
    // An invalid pattern matches nothing rather than widening.
    assert_eq!(
        effect(&evaluate(
            &[invalid],
            Action::Shell,
            &argv(&["git", "x", "push"])
        )),
        Effect::Ask
    );
}

#[test]
fn deny_beats_allow() {
    let rules = vec![
        rule(
            "r_allow",
            Scope::User,
            Action::Shell,
            &["rm"],
            Effect::Allow,
        ),
        rule("r_deny", Scope::User, Action::Shell, &["rm"], Effect::Deny),
    ];
    let decision = evaluate(&rules, Action::Shell, &argv(&["rm", "notes.txt"]));
    assert!(matches!(decision, Decision::Denied { .. }), "{decision:?}");
    assert_eq!(decision.rule(), Some("r_deny"));
}

#[test]
fn ask_beats_allow() {
    let rules = vec![
        rule("r_ask", Scope::User, Action::Shell, &["npm"], Effect::Ask),
        rule(
            "r_allow",
            Scope::User,
            Action::Shell,
            &["npm"],
            Effect::Allow,
        ),
    ];
    let decision = evaluate(&rules, Action::Shell, &argv(&["npm", "test"]));
    assert!(matches!(decision, Decision::Ask { .. }), "{decision:?}");
    assert_eq!(decision.rule(), Some("r_ask"));
}

#[test]
fn deny_from_a_lower_precedence_scope_still_wins() {
    let store = RuleStore::new(vec![
        rule(
            "u_allow_git",
            Scope::User,
            Action::Shell,
            &["git"],
            Effect::Allow,
        ),
        rule(
            "p_deny_push",
            Scope::Project,
            Action::Shell,
            &["git", "push"],
            Effect::Deny,
        ),
    ])
    .expect("store");

    let decision = evaluate(store.rules(), Action::Shell, &argv(&["git", "push"]));
    assert!(matches!(decision, Decision::Denied { .. }), "{decision:?}");
    assert_eq!(decision.rule(), Some("p_deny_push"));

    let read_only = evaluate(store.rules(), Action::Shell, &argv(&["git", "status"]));
    assert_eq!(read_only.rule(), Some("u_allow_git"));
}

#[test]
fn duplicate_id_is_rejected() {
    let duplicate = rule("same", Scope::User, Action::Shell, &["ls"], Effect::Allow);
    let error = RuleStore::new(vec![duplicate.clone(), duplicate]).expect_err("duplicate id");
    assert_eq!(error, RuleError::DuplicateId("same".into()));
}

#[test]
fn revoke_removes_only_the_matching_id() {
    let mut store = RuleStore::new(vec![
        rule("r1", Scope::User, Action::Shell, &["ls"], Effect::Allow),
        rule("r2", Scope::User, Action::Shell, &["pwd"], Effect::Allow),
    ])
    .expect("store");

    assert!(store.revoke("r1"));
    assert!(!store.rules().iter().any(|rule| rule.id == "r1"));
    assert!(store.rules().iter().any(|rule| rule.id == "r2"));
    assert!(!store.revoke("r1"), "second revoke is a no-op");

    let builtin_id = store
        .rules()
        .iter()
        .find(|rule| rule.scope == Scope::Builtin)
        .expect("built-in rule")
        .id
        .clone();
    assert!(!store.revoke(&builtin_id), "built-ins cannot be revoked");
    assert!(store.rules().iter().any(|rule| rule.id == builtin_id));
}

#[test]
fn builtin_floor_denies_dangerous_programs() {
    let rules = builtin_rules();
    for program in ["sudo", "ssh", "docker"] {
        let decision = evaluate(&rules, Action::Shell, &argv(&[program, "x"]));
        assert!(
            matches!(decision, Decision::Denied { .. }),
            "{program}: {decision:?}"
        );
    }
}

#[test]
fn builtin_floor_asks_for_shell_dash_c() {
    let rules = builtin_rules();
    for shell in ["bash", "sh", "zsh", "dash", "fish"] {
        let decision = evaluate(&rules, Action::Shell, &argv(&[shell, "-c", "echo hi"]));
        assert!(
            matches!(decision, Decision::Ask { .. }),
            "{shell}: {decision:?}"
        );
    }
    // A plain interactive shell is not the `-c` shape.
    assert_eq!(
        effect(&evaluate(&rules, Action::Shell, &argv(&["bash"]))),
        Effect::Ask
    );
}

#[test]
fn user_cannot_create_a_builtin_rule() {
    let forged = rule(
        "forged",
        Scope::Builtin,
        Action::Shell,
        &["rm"],
        Effect::Deny,
    );
    assert_eq!(
        validate_rule(&forged),
        Err(RuleError::BuiltinNotUserCreatable)
    );
    assert_eq!(
        RuleStore::new(vec![forged]).err(),
        Some(RuleError::BuiltinNotUserCreatable)
    );
}

#[test]
fn builtin_deny_beats_a_user_allow_for_the_same_program() {
    let store = RuleStore::new(vec![rule(
        "u_allow_sudo",
        Scope::User,
        Action::Shell,
        &["sudo"],
        Effect::Allow,
    )])
    .expect("store");

    let decision = evaluate(store.rules(), Action::Shell, &argv(&["sudo", "id"]));
    assert!(matches!(decision, Decision::Denied { .. }), "{decision:?}");
    assert_eq!(decision.rule(), Some("builtin-deny-sudo"));
}

#[test]
fn builtin_ids_cannot_be_upserted_or_reused() {
    let forged = rule(
        "builtin-deny-sudo",
        Scope::User,
        Action::Shell,
        &["safe"],
        Effect::Allow,
    );

    let mut store = RuleStore::new(Vec::new()).expect("store");
    assert_eq!(
        store.upsert(forged.clone()),
        Err(RuleError::DuplicateId("builtin-deny-sudo".into()))
    );

    assert_eq!(
        RuleStore::new(vec![forged]).err(),
        Some(RuleError::DuplicateId("builtin-deny-sudo".into()))
    );
}

#[test]
fn empty_and_invalid_patterns_never_match() {
    let empty = rule("empty", Scope::User, Action::Shell, &[], Effect::Allow);
    assert_eq!(validate_rule(&empty), Err(RuleError::EmptyPattern));
    assert_eq!(
        effect(&evaluate(&[empty], Action::Shell, &argv(&["ls"]))),
        Effect::Ask
    );

    let blank_id = rule("", Scope::User, Action::Shell, &["ls"], Effect::Allow);
    assert_eq!(validate_rule(&blank_id), Err(RuleError::EmptyId));
}

#[test]
fn rules_use_stable_lowercase_serde_names() {
    let stored = rule(
        "r_01",
        Scope::Project,
        Action::DeviceAction,
        &["camera"],
        Effect::Ask,
    );
    let json = serde_json::to_value(&stored).expect("serialize rule");
    assert_eq!(json["scope"], "project");
    assert_eq!(json["action"], "device_action");
    assert_eq!(json["effect"], "ask");

    let decoded: Rule = serde_json::from_value(json).expect("deserialize rule");
    assert_eq!(decoded, stored);

    for (action, name) in [
        (Action::Shell, "shell"),
        (Action::Grep, "grep"),
        (Action::Connector, "connector"),
    ] {
        assert_eq!(
            serde_json::to_value(action).expect("action"),
            serde_json::Value::String(name.to_string())
        );
    }
    for (scope, name) in [(Scope::Builtin, "builtin"), (Scope::Remote, "remote")] {
        assert_eq!(
            serde_json::to_value(scope).expect("scope"),
            serde_json::Value::String(name.to_string())
        );
    }

    let denied = Decision::Denied {
        rule: Some("r_01".into()),
        reason: "test".into(),
    };
    let json = serde_json::to_value(&denied).expect("serialize decision");
    assert_eq!(json["denied"]["rule"], "r_01");
}
