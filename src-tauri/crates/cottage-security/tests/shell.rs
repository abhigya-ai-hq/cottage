//! Bash parsing and the shell policy.

use std::path::Path;

use cottage_security::{
    builtin_rules, evaluate_shell, evaluate_shell_with_mode, parse, Action, Decision, Effect,
    PermissionMode, Rule, RuleStore, Scope, ShellContext, ShellVerdict,
};

fn allow(id: &str, pattern: &[&str]) -> Rule {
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

fn ask(id: &str, pattern: &[&str]) -> Rule {
    Rule {
        effect: Effect::Ask,
        ..allow(id, pattern)
    }
}

fn deny(id: &str, pattern: &[&str]) -> Rule {
    Rule {
        effect: Effect::Deny,
        ..allow(id, pattern)
    }
}

struct Roots {
    workspace: tempfile::TempDir,
    temp: tempfile::TempDir,
}

impl Roots {
    fn new() -> Self {
        Self {
            workspace: tempfile::tempdir().expect("workspace"),
            temp: tempfile::tempdir().expect("temp root"),
        }
    }

    fn context(&self) -> ShellContext<'_> {
        ShellContext {
            workspace: self.workspace.path(),
            temp_root: self.temp.path(),
        }
    }

    fn evaluate(&self, rules: &[Rule], command: &str) -> Decision {
        let parsed = parse(command).expect("command parses");
        evaluate_shell(rules, &parsed, &self.context())
    }
}

fn quote(script: &str) -> String {
    format!("'{}'", script.replace('\'', "'\\''"))
}

fn nested_bash(levels: usize, inner: &str) -> String {
    let mut script = inner.to_string();
    for _ in 0..levels {
        script = format!("bash -c {}", quote(&script));
    }
    script
}

fn argv(tokens: &[&str]) -> Vec<String> {
    tokens.iter().map(|token| token.to_string()).collect()
}

#[test]
fn parses_a_simple_command() {
    let parsed = parse("git status").expect("parse");
    assert_eq!(parsed.segments, vec![argv(&["git", "status"])]);
    assert!(!parsed.has_dynamic);
    assert!(parsed.assignments.is_empty());
}

#[test]
fn splits_lists_into_segments() {
    let parsed = parse("git status && rm -rf /").expect("parse");
    assert_eq!(
        parsed.segments,
        vec![argv(&["git", "status"]), argv(&["rm", "-rf", "/"])]
    );
}

#[test]
fn splits_pipelines_into_segments() {
    let parsed = parse("echo hi | grep h").expect("parse");
    assert_eq!(
        parsed.segments,
        vec![argv(&["echo", "hi"]), argv(&["grep", "h"])]
    );
}

#[test]
fn records_leading_assignments_out_of_argv() {
    let parsed = parse("FOO=bar git status").expect("parse");
    assert_eq!(
        parsed.assignments,
        vec![("FOO".to_string(), "bar".to_string())]
    );
    assert_eq!(parsed.segments, vec![argv(&["git", "status"])]);
    assert!(!parsed.has_dynamic);
}

#[test]
fn dangerous_assignment_is_dynamic_and_asks() {
    let parsed = parse("LD_PRELOAD=x git status").expect("parse");
    assert!(parsed.has_dynamic);
    assert_eq!(parsed.segments, vec![argv(&["git", "status"])]);

    let roots = Roots::new();
    let rules = vec![allow("allow_git", &["git", "status"])];
    let decision = roots.evaluate(&rules, "LD_PRELOAD=x git status");
    assert!(matches!(decision, Decision::Ask { .. }), "{decision:?}");
    assert_eq!(decision.rule(), None);
}

#[test]
fn variable_in_argument_position_is_dynamic_and_asks() {
    let parsed = parse("echo $CMD").expect("parse");
    assert!(parsed.has_dynamic);
    let roots = Roots::new();
    let rules = vec![allow("allow_echo", &["echo"])];
    let decision = roots.evaluate(&rules, "echo $CMD");
    assert!(matches!(decision, Decision::Ask { .. }), "{decision:?}");
}

#[test]
fn command_substitution_is_dynamic_and_asks() {
    let parsed = parse("echo $(whoami)").expect("parse");
    assert!(parsed.has_dynamic);
    assert!(parsed
        .dynamic_reason
        .as_deref()
        .unwrap_or_default()
        .contains("command substitution"));

    let roots = Roots::new();
    let rules = vec![allow("allow_echo", &["echo"])];
    let decision = roots.evaluate(&rules, "echo $(whoami)");
    assert!(matches!(decision, Decision::Ask { .. }), "{decision:?}");
}

#[test]
fn bash_dash_c_is_parsed_recursively_and_can_be_allowed() {
    let parsed = parse("bash -c 'git status'").expect("parse");
    assert_eq!(parsed.segments, vec![argv(&["git", "status"])]);
    assert!(!parsed.has_dynamic);

    let roots = Roots::new();
    let rules = vec![allow("allow_git_status", &["git", "status"])];
    let decision = roots.evaluate(&rules, "bash -c 'git status'");
    assert_eq!(
        decision,
        Decision::Allowed {
            rule: Some("allow_git_status".into())
        }
    );
}

#[test]
fn nested_shell_at_depth_three_can_be_allowed() {
    let command = nested_bash(3, "git status");
    let parsed = parse(&command).expect("parse");
    assert!(!parsed.has_dynamic, "{parsed:?}");

    let roots = Roots::new();
    let rules = vec![allow("allow_git_status", &["git", "status"])];
    assert!(matches!(
        roots.evaluate(&rules, &command),
        Decision::Allowed { .. }
    ));
}

#[test]
fn nested_shell_beyond_depth_three_asks() {
    let command = nested_bash(4, "git status");
    let parsed = parse(&command).expect("parse");
    assert!(parsed.has_dynamic);
    assert_eq!(
        parsed.dynamic_reason.as_deref(),
        Some("nested shell beyond depth 3")
    );

    let roots = Roots::new();
    let rules = vec![allow("allow_git_status", &["git", "status"])];
    let decision = roots.evaluate(&rules, &command);
    assert!(matches!(decision, Decision::Ask { .. }), "{decision:?}");
}

#[test]
fn unparseable_command_is_an_error_the_caller_turns_into_ask() {
    assert!(parse("if true; then").is_err());
    assert!(parse("for x in; do").is_err());
}

#[test]
fn redirection_outside_the_workspace_is_denied() {
    let roots = Roots::new();
    let rules = vec![allow("allow_echo", &["echo"])];
    let decision = roots.evaluate(&rules, "echo hi > /tmp/cottage-outside.txt");
    assert!(matches!(decision, Decision::Denied { .. }), "{decision:?}");
    assert!(decision
        .reason()
        .unwrap_or_default()
        .contains("outside the workspace"));
}

#[test]
fn redirection_inside_the_workspace_is_allowed() {
    let roots = Roots::new();
    let rules = vec![allow("allow_echo", &["echo"])];
    let decision = roots.evaluate(&rules, "echo hi > out.txt");
    assert_eq!(
        decision,
        Decision::Allowed {
            rule: Some("allow_echo".into())
        }
    );
}

#[test]
fn descriptor_duplication_is_not_a_path() {
    let parsed = parse("echo hi 2>&1").expect("parse");
    assert!(parsed.redirects.is_empty(), "{parsed:?}");

    let roots = Roots::new();
    let rules = vec![allow("allow_echo", &["echo"])];
    assert!(matches!(
        roots.evaluate(&rules, "echo hi 2>&1"),
        Decision::Allowed { .. }
    ));
}

#[test]
fn every_segment_must_pass_deny_wins() {
    let roots = Roots::new();
    let rules = vec![
        allow("allow_status", &["git", "status"]),
        deny("deny_push", &["git", "push"]),
    ];
    let decision = roots.evaluate(&rules, "git status && git push");
    assert!(matches!(decision, Decision::Denied { .. }), "{decision:?}");
    assert_eq!(decision.rule(), Some("deny_push"));
}

#[test]
fn every_segment_must_pass_ask_wins() {
    let roots = Roots::new();
    let rules = vec![
        allow("allow_status", &["git", "status"]),
        ask("ask_npm", &["npm"]),
    ];
    let decision = roots.evaluate(&rules, "git status && npm test");
    assert!(matches!(decision, Decision::Ask { .. }), "{decision:?}");
    assert_eq!(decision.rule(), Some("ask_npm"));
}

#[test]
fn empty_command_asks() {
    let roots = Roots::new();
    let parsed = parse("").expect("parse");
    assert!(parsed.segments.is_empty());
    let decision = evaluate_shell(&[], &parsed, &roots.context());
    assert!(matches!(decision, Decision::Ask { .. }), "{decision:?}");
}

#[test]
fn builtin_floor_denies_rm_forced_root() {
    let roots = Roots::new();
    let decision = roots.evaluate(&builtin_rules(), "git status && rm -rf /");
    assert!(matches!(decision, Decision::Denied { .. }), "{decision:?}");

    let decision = roots.evaluate(&[], "rm -fr ~");
    assert!(matches!(decision, Decision::Denied { .. }), "{decision:?}");
}

#[test]
fn dynamic_command_is_never_allowed_even_with_an_allow_rule() {
    let roots = Roots::new();
    let rules = RuleStore::new(vec![allow("allow_eval", &["eval"])]).expect("store");
    let decision = roots.evaluate(rules.rules(), "eval \"$CMD\"");
    // `eval` is on the built-in deny floor, so the dynamic path still denies.
    assert!(matches!(decision, Decision::Denied { .. }), "{decision:?}");

    // A fresh user-only rule set, no built-ins: a dynamic command still asks
    // even though the literal first token would match the allow rule.
    let user_only = vec![allow("allow_echo", &["echo"])];
    let decision = roots.evaluate(&user_only, "echo $CMD");
    assert!(matches!(decision, Decision::Ask { .. }), "{decision:?}");
}

#[test]
fn blank_segment_token_star_asks() {
    let roots = Roots::new();
    let parsed = cottage_security::ParsedCommand {
        segments: vec![argv(&["*"])],
        ..Default::default()
    };
    let decision = evaluate_shell(&[], &parsed, &roots.context());
    assert!(matches!(decision, Decision::Ask { .. }), "{decision:?}");
}

#[test]
fn parser_never_expands_shell_variables() {
    let parsed = parse("echo '$CMD'").expect("parse");
    assert_eq!(parsed.segments, vec![argv(&["echo", "$CMD"])]);
    assert!(!parsed.has_dynamic);
}

#[test]
fn heredoc_body_is_not_parsed_as_commands() {
    let parsed = parse("cat <<EOF\nrm -rf /\nEOF").expect("parse");
    assert_eq!(parsed.segments, vec![argv(&["cat"])]);
    assert!(!parsed.has_dynamic);
}

#[test]
fn workspace_and_temp_roots_are_accepted_for_redirection() {
    let roots = Roots::new();
    let temp_target = roots
        .temp
        .path()
        .canonicalize()
        .expect("canonical temp root")
        .join("scratch.txt");
    let command = format!("echo hi > {}", temp_target.display());
    let rules = vec![allow("allow_echo", &["echo"])];
    assert!(matches!(
        roots.evaluate(&rules, &command),
        Decision::Allowed { .. }
    ));
}

#[test]
fn tilde_redirection_is_never_allowed() {
    let roots = Roots::new();
    let rules = vec![allow("allow_echo", &["echo"])];
    for command in ["echo hi > ~/x", "echo hi > ~", "echo hi > ~root/x"] {
        let decision = roots.evaluate(&rules, command);
        assert!(
            matches!(decision, Decision::Ask { .. } | Decision::Denied { .. }),
            "{command}: {decision:?}"
        );
    }
}

#[test]
fn dev_null_redirection_is_inside() {
    let roots = Roots::new();
    let rules = vec![allow("allow_echo", &["echo"])];
    let decision = roots.evaluate(&rules, "echo hi 2>/dev/null");
    assert_eq!(
        decision,
        Decision::Allowed {
            rule: Some("allow_echo".into())
        }
    );
}

#[test]
fn dynamic_command_still_denies_an_absolute_outside_redirect() {
    let roots = Roots::new();
    let rules = vec![allow("allow_echo", &["echo"])];
    let decision = roots.evaluate(&rules, "echo $X > /etc/passwd");
    assert!(matches!(decision, Decision::Denied { .. }), "{decision:?}");
}

#[test]
fn redirect_through_an_in_workspace_symlink_asks() {
    let roots = Roots::new();
    let outside = tempfile::tempdir().expect("outside");
    std::os::unix::fs::symlink(outside.path(), roots.workspace.path().join("linked"))
        .expect("symlink");

    let rules = vec![allow("allow_echo", &["echo"])];
    let decision = roots.evaluate(&rules, "echo hi > linked/out.txt");
    assert!(matches!(decision, Decision::Ask { .. }), "{decision:?}");
}

#[test]
fn rm_forced_tilde_slash_is_denied_by_the_floor() {
    let roots = Roots::new();
    let decision = roots.evaluate(&[], "rm -rf ~/");
    assert!(matches!(decision, Decision::Denied { .. }), "{decision:?}");
}

#[test]
fn bash_clustered_command_flag_recurses() {
    let roots = Roots::new();
    let rules = vec![allow("allow_status", &["git", "status"])];

    let decision = roots.evaluate(&rules, "bash -c\"git status\"");
    assert!(matches!(decision, Decision::Allowed { .. }), "{decision:?}");

    let decision = roots.evaluate(&rules, "bash -lc 'git status'");
    assert!(matches!(decision, Decision::Allowed { .. }), "{decision:?}");
}

#[test]
fn allow_supported_shell_does_not_permit_inner_denied_commands() {
    let roots = Roots::new();
    for shell in ["bash", "sh", "dash", "zsh"] {
        let store = RuleStore::new(vec![allow("allow_shell", &[shell])]).expect("store");

        let command = format!("{shell} -lc 'sudo id'");
        let decision = roots.evaluate(store.rules(), &command);
        assert!(
            matches!(decision, Decision::Denied { .. }),
            "{command}: {decision:?}"
        );

        let command = format!("{shell} -c\"rm -rf /tmp/x\"");
        let decision = roots.evaluate(store.rules(), &command);
        assert!(
            matches!(decision, Decision::Denied { .. }),
            "{command}: {decision:?}"
        );
    }
}

#[test]
fn file_action_argv_shapes_match_the_documented_contract() {
    // File tools pass `[path]`; grep/find/ls may pass `[tool, path]`.
    let roots = Roots::new();
    let parsed = parse("ls").expect("parse");
    assert_eq!(parsed.segments, vec![vec!["ls".to_string()]]);
    let decision = evaluate_shell(&[], &parsed, &roots.context());
    assert_eq!(decision.effect(), Effect::Ask);
    let _ = Path::new("src/lib.rs");
}

#[test]
fn dev_fd_traversal_is_denied_and_numeric_descriptor_allowed() {
    let roots = Roots::new();
    let rules = vec![allow("allow_echo", &["echo"])];

    let decision = roots.evaluate(&rules, "echo hi > /dev/fd/../../../../tmp/x");
    assert!(matches!(decision, Decision::Denied { .. }), "{decision:?}");

    let decision = roots.evaluate(&rules, "echo hi > /dev/fd/3");
    assert!(matches!(decision, Decision::Allowed { .. }), "{decision:?}");

    let decision = roots.evaluate(&rules, "echo hi > /dev/null/../x");
    assert!(matches!(decision, Decision::Denied { .. }), "{decision:?}");
}

#[test]
fn ansi_c_redirect_is_never_allowed() {
    let roots = Roots::new();
    let rules = vec![allow("allow_echo", &["echo"])];
    let command = "echo hi > $'\\x2f\\x74\\x6d\\x70\\x2f\\x78'";
    let decision = roots.evaluate(&rules, command);
    assert!(
        matches!(decision, Decision::Ask { .. } | Decision::Denied { .. }),
        "{decision:?}"
    );
}

#[test]
fn ansi_c_command_is_never_allowed() {
    let roots = Roots::new();
    // Allow both `bash` and the literal token the undecoded string produces,
    // so only the dynamic branch can keep the result from being Allowed.
    let store = RuleStore::new(vec![
        allow("allow_bash", &["bash"]),
        allow("allow_x73udo", &["x73udo"]),
    ])
    .expect("store");

    let parsed = parse("bash -c $'\\x73udo id'").expect("parse");
    assert!(parsed.has_dynamic);
    assert_eq!(parsed.segments, vec![argv(&["x73udo", "id"])]);

    let decision = roots.evaluate(store.rules(), "bash -c $'\\x73udo id'");
    assert!(matches!(decision, Decision::Ask { .. }), "{decision:?}");
    assert_ne!(decision.effect(), Effect::Allow);
}

#[test]
fn unsupported_shells_always_ask_under_an_allow_rule() {
    let roots = Roots::new();
    let shells = [
        "fish",
        "nu",
        "elvish",
        "pwsh",
        "powershell",
        "csh",
        "tcsh",
        "ksh",
        "mksh",
        "ash",
        "yash",
        "oksh",
    ];
    for shell in shells {
        let store = RuleStore::new(vec![allow("allow_shell", &[shell])]).expect("store");
        for command in [format!("{shell} -c 'sudo id'"), format!("{shell} script.x")] {
            let parsed = parse(&command).expect("parse");
            assert!(parsed.has_dynamic, "{command}: {parsed:?}");
            let decision = roots.evaluate(store.rules(), &command);
            assert!(
                matches!(decision, Decision::Ask { .. } | Decision::Denied { .. }),
                "{command}: {decision:?}"
            );
            assert_ne!(decision.effect(), Effect::Allow, "{command}");
        }
    }

    // Fish runs its init-command flags as shell input.
    let store = RuleStore::new(vec![allow("allow_fish", &["fish"])]).expect("store");
    for command in [
        "fish -C 'sudo id'",
        "fish --init-command 'sudo id'",
        "fish -c 'sudo id'",
    ] {
        let decision = roots.evaluate(store.rules(), command);
        assert!(
            matches!(decision, Decision::Ask { .. } | Decision::Denied { .. }),
            "{command}: {decision:?}"
        );
    }
}

#[test]
fn supported_shells_without_a_parsed_command_script_ask() {
    let roots = Roots::new();
    for shell in ["bash", "sh", "dash", "zsh"] {
        let store = RuleStore::new(vec![allow("allow_shell", &[shell])]).expect("store");
        let commands = [
            format!("{shell} s.sh"),
            format!("{shell} < s.sh"),
            format!("{shell} <<< 'sudo id'"),
            format!("{shell} -s <<< 'sudo id'"),
            format!("{shell} <<EOF\nsudo id\nEOF"),
            shell.to_string(),
        ];
        for command in commands {
            let parsed = parse(&command).expect("parse");
            assert!(parsed.has_dynamic, "{command}: {parsed:?}");
            let decision = roots.evaluate(store.rules(), &command);
            assert!(
                matches!(decision, Decision::Ask { .. } | Decision::Denied { .. }),
                "{command}: {decision:?}"
            );
            assert_ne!(decision.effect(), Effect::Allow, "{command}");
        }
    }
}

#[test]
fn shell_option_arguments_do_not_defeat_command_detection() {
    let roots = Roots::new();
    let store = RuleStore::new(vec![allow("allow_bash", &["bash"])]).expect("store");

    for command in [
        "bash -eo pipefail -c 'sudo id'",
        "bash -euo pipefail -c 'sudo id'",
        "bash -o pipefail -c 'sudo id'",
        "bash -O extglob -c 'sudo id'",
        "bash --norc -c 'sudo id'",
        "bash -ec 'sudo id'",
    ] {
        let decision = roots.evaluate(store.rules(), command);
        assert!(
            matches!(decision, Decision::Denied { .. }),
            "{command}: {decision:?}"
        );
    }
}

#[test]
fn bash_without_a_command_script_asks() {
    let roots = Roots::new();
    let store = RuleStore::new(vec![allow("allow_bash", &["bash"])]).expect("store");
    for command in ["bash -c", "bash -lc", "bash -- -c 'sudo id'"] {
        let decision = roots.evaluate(store.rules(), command);
        assert!(
            !matches!(decision, Decision::Allowed { .. }),
            "{command}: {decision:?}"
        );
    }
}

fn verdict(
    roots: &Roots,
    rules: &[Rule],
    command: &str,
    mode: PermissionMode,
    no_network: bool,
) -> ShellVerdict {
    let parsed = parse(command).expect("command parses");
    evaluate_shell_with_mode(rules, &parsed, &roots.context(), mode, no_network)
}

#[test]
fn mode_auto_approves_unmatched_and_builtin_ask_but_preserves_user_ask() {
    let roots = Roots::new();
    let store = RuleStore::new(vec![ask("user-ask-curl", &["curl", "*"])]).expect("store");
    let rules = store.rules();

    // Unmatched: asks in Ask, approved by Auto and Full.
    assert!(matches!(
        verdict(&roots, rules, "git status", PermissionMode::Ask, true),
        ShellVerdict::Ask { .. }
    ));
    assert_eq!(
        verdict(&roots, rules, "git status", PermissionMode::Auto, true),
        ShellVerdict::ModeApproved { rule: None }
    );
    assert_eq!(
        verdict(&roots, rules, "git status", PermissionMode::Full, true),
        ShellVerdict::ModeApproved { rule: None }
    );

    // A built-in wrapper ask is converted in Auto and Full.
    assert!(matches!(
        verdict(&roots, rules, "env echo hi", PermissionMode::Ask, true),
        ShellVerdict::Ask { .. }
    ));
    assert!(matches!(
        verdict(&roots, rules, "env echo hi", PermissionMode::Auto, true),
        ShellVerdict::ModeApproved { .. }
    ));
    assert!(matches!(
        verdict(&roots, rules, "env echo hi", PermissionMode::Full, true),
        ShellVerdict::ModeApproved { .. }
    ));

    // Explicit user Ask rule: still asks in Auto, bypassed in Full.
    match verdict(
        &roots,
        rules,
        "curl https://example.test",
        PermissionMode::Auto,
        true,
    ) {
        ShellVerdict::Ask { rule, .. } => assert_eq!(rule.as_deref(), Some("user-ask-curl")),
        other => panic!("expected a preserved user ask, got {other:?}"),
    }
    assert!(matches!(
        verdict(
            &roots,
            rules,
            "curl https://example.test",
            PermissionMode::Full,
            true
        ),
        ShellVerdict::ModeApproved { .. }
    ));
}

#[test]
fn mode_auto_and_full_convert_dynamic_and_redirect_asks() {
    let roots = Roots::new();
    let store = RuleStore::new(Vec::new()).expect("store");
    let rules = store.rules();

    for command in ["echo $HOME", "echo hi > ../outside.txt"] {
        assert!(
            matches!(
                verdict(&roots, rules, command, PermissionMode::Ask, true),
                ShellVerdict::Ask { .. }
            ),
            "{command}"
        );
        assert!(
            matches!(
                verdict(&roots, rules, command, PermissionMode::Auto, true),
                ShellVerdict::ModeApproved { .. }
            ),
            "{command}"
        );
        assert!(
            matches!(
                verdict(&roots, rules, command, PermissionMode::Full, true),
                ShellVerdict::ModeApproved { .. }
            ),
            "{command}"
        );
    }
}

#[test]
fn mode_never_bypasses_deny_or_the_workspace_boundary() {
    let roots = Roots::new();
    let store = RuleStore::new(vec![deny("user-deny-curl", &["curl", "evil"])]).expect("store");
    let rules = store.rules();

    for mode in [
        PermissionMode::Ask,
        PermissionMode::Auto,
        PermissionMode::Full,
    ] {
        assert!(matches!(
            verdict(&roots, rules, "sudo id", mode, true),
            ShellVerdict::Denied { .. }
        ));
        assert!(matches!(
            verdict(&roots, rules, "curl evil", mode, true),
            ShellVerdict::Denied { .. }
        ));
        assert!(matches!(
            verdict(&roots, rules, "echo hi > /etc/passwd", mode, true),
            ShellVerdict::Denied { .. }
        ));
        // A deny in a later segment still wins over an earlier ask.
        assert!(matches!(
            verdict(&roots, rules, "git status && sudo id", mode, true),
            ShellVerdict::Denied { .. }
        ));
    }

    // Dynamic commands still hit a deny on their literal segment in Auto/Full.
    for mode in [PermissionMode::Auto, PermissionMode::Full] {
        assert!(matches!(
            verdict(&roots, rules, "sudo $TARGET", mode, true),
            ShellVerdict::Denied { .. }
        ));
    }
}

#[test]
fn mode_is_disabled_without_network_off_sandbox() {
    let roots = Roots::new();
    let store = RuleStore::new(vec![ask("user-ask-curl", &["curl", "*"])]).expect("store");
    let rules = store.rules();

    for mode in [PermissionMode::Auto, PermissionMode::Full] {
        for command in [
            "git status",
            "env echo hi",
            "echo $HOME",
            "curl https://example.test",
        ] {
            let with_mode = verdict(&roots, rules, command, mode, false);
            let with_ask = verdict(&roots, rules, command, PermissionMode::Ask, true);
            let was_mode_approved = matches!(with_mode, ShellVerdict::ModeApproved { .. });
            match (with_mode, with_ask) {
                (ShellVerdict::Ask { rule: a, .. }, ShellVerdict::Ask { rule: b, .. }) => {
                    assert_eq!(a, b, "{command}")
                }
                (ShellVerdict::Allowed { rule: a }, ShellVerdict::Allowed { rule: b }) => {
                    assert_eq!(a, b, "{command}")
                }
                (ShellVerdict::Denied { rule: a, .. }, ShellVerdict::Denied { rule: b, .. }) => {
                    assert_eq!(a, b, "{command}")
                }
                other => panic!("{command}: {other:?}"),
            }
            assert!(
                !was_mode_approved,
                "{command} must not be mode-approved without network-off"
            );
        }
    }
}
