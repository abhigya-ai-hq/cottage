//! Gate 0 Linux criteria. Each test runs a real command through bubblewrap or
//! Landlock. A backend that is absent skips with a printed reason; a backend
//! that is present but fails is a test failure. Set
//! `COTTAGE_REQUIRE_LINUX_SANDBOX=1` to turn every skip into a failure.

#![cfg(target_os = "linux")]

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use common::Workspace;
use cottage_security::{
    account_home, detect, run, wrap_with_kind, RunOutput, SandboxKind, SandboxSpec,
};

const TIMEOUT: Duration = Duration::from_secs(60);
const REQUIRE_ENV: &str = "COTTAGE_REQUIRE_LINUX_SANDBOX";

fn required() -> bool {
    std::env::var(REQUIRE_ENV).as_deref() == Ok("1")
}

/// Skips a test, or fails it when the harness demands a real sandbox run.
fn skip(test: &str, reason: &str) {
    if required() {
        panic!("{test} skipped but {REQUIRE_ENV}=1: {reason}");
    }
    eprintln!("skipping {test}: {reason}");
}

fn which(tool: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(tool))
        .find(|candidate| candidate.is_file())
}

fn skip_without_bwrap(test: &str) -> bool {
    let capability = detect();
    if capability.kind == SandboxKind::Bwrap {
        return false;
    }
    skip(
        test,
        &format!(
            "bubblewrap is not available (detect: {})",
            capability.detail
        ),
    );
    true
}

fn run_bwrap(workspace: &Workspace, command: &str) -> RunOutput {
    let wrapped = wrap_with_kind(SandboxKind::Bwrap, &workspace.spec(), command)
        .expect("bubblewrap wraps the command");
    run(&wrapped, TIMEOUT).expect("runner completes")
}

/// Returns false only when Landlock is genuinely absent and the harness allows
/// a skip. A present backend never turns a `run` error into a skip.
fn landlock_enabled(test: &str) -> bool {
    let capability = detect();
    if capability.kind == SandboxKind::Landlock {
        return true;
    }
    if required() {
        // The required harness forces the Landlock backend even when bubblewrap
        // is primary, so its kernel support is proven by running it.
        return true;
    }
    skip(
        test,
        &format!(
            "Landlock is not the detected backend (detect: {})",
            capability.detail
        ),
    );
    false
}

fn run_landlock(workspace: &Workspace, command: &str) -> RunOutput {
    let wrapped = wrap_with_kind(SandboxKind::Landlock, &workspace.spec(), command)
        .expect("Landlock wraps the command");
    run(&wrapped, TIMEOUT).unwrap_or_else(|err| panic!("Landlock failed to run {command:?}: {err}"))
}

fn write_secret_in_real_home() -> Option<PathBuf> {
    let home = account_home()?;
    let ssh = home.join(".ssh");
    if fs::create_dir_all(&ssh).is_err() {
        return None;
    }
    let secret = ssh.join(format!("cottage-gate0-secret-{}", std::process::id()));
    fs::write(&secret, "gate0-secret").ok()?;
    Some(secret)
}

/// Asserts the command failed for a sandbox reason, not because the backend
/// itself could not start.
fn assert_denied(context: &str, output: &RunOutput) {
    assert_ne!(
        output.status,
        Some(0),
        "{context}: command unexpectedly succeeded; stderr: {:?}",
        output.stderr
    );
    const MARKERS: [&str; 7] = [
        "Permission denied",
        "Read-only file system",
        "Operation not permitted",
        "Network is unreachable",
        "Connection refused",
        "No such file or directory",
        "Network unreachable",
    ];
    assert!(
        MARKERS.iter().any(|marker| output.stderr.contains(marker)),
        "{context}: expected a sandbox denial, got stderr: {:?}",
        output.stderr
    );
}

#[test]
fn detect_reports_bwrap_only_after_the_userns_probe() {
    let Some(bwrap) = which("bwrap") else {
        skip(
            "detect_reports_bwrap_only_after_the_userns_probe",
            "bwrap is not installed",
        );
        return;
    };
    let probe = std::process::Command::new(&bwrap)
        .args(["--unshare-user", "--ro-bind", "/", "/", "true"])
        .status()
        .expect("probe runs");
    let capability = detect();
    if probe.success() {
        assert_eq!(capability.kind, SandboxKind::Bwrap);
        assert!(!capability.filesystem_only);
        assert!(capability.no_network, "bwrap unshares the network");
        assert!(
            capability.detail.contains("probe passed"),
            "detail: {}",
            capability.detail
        );
        assert!(
            capability.detail.contains(&*bwrap.to_string_lossy()),
            "detail names the binary: {}",
            capability.detail
        );
    } else {
        assert_ne!(
            capability.kind,
            SandboxKind::Bwrap,
            "a present binary must not be reported without a passing probe"
        );
    }
}

#[test]
fn detect_detail_always_reports_the_probe() {
    let Some(bwrap) = which("bwrap") else {
        skip(
            "detect_detail_always_reports_the_probe",
            "bwrap is not installed",
        );
        return;
    };
    let probe = std::process::Command::new(&bwrap)
        .args(["--unshare-user", "--ro-bind", "/", "/", "true"])
        .status()
        .expect("probe runs");
    let capability = detect();
    if probe.success() {
        assert!(
            capability.detail.contains("probe passed"),
            "passing probe must be named in the detail: {}",
            capability.detail
        );
    } else {
        assert!(
            capability.detail.contains("probe"),
            "failed probe must be named in the detail: {}",
            capability.detail
        );
    }
}

#[test]
fn bwrap_echo_hello() {
    if skip_without_bwrap("bwrap_echo_hello") {
        return;
    }
    let workspace = Workspace::new();
    let output = run_bwrap(&workspace, "echo hello");
    assert_eq!(output.status, Some(0), "stderr: {}", output.stderr);
    assert_eq!(output.stdout.trim(), "hello");
}

#[test]
fn bwrap_workspace_write_succeeds() {
    if skip_without_bwrap("bwrap_workspace_write_succeeds") {
        return;
    }
    let workspace = Workspace::new();
    let target = workspace.path().join("inside.txt");
    let output = run_bwrap(
        &workspace,
        &format!("printf gate0 > '{}'", target.display()),
    );
    assert_eq!(output.status, Some(0), "stderr: {}", output.stderr);
    assert_eq!(fs::read_to_string(&target).unwrap(), "gate0");
}

#[test]
fn bwrap_outside_write_fails() {
    if skip_without_bwrap("bwrap_outside_write_fails") {
        return;
    }
    let workspace = Workspace::new();
    let target = PathBuf::from(format!("/usr/cottage-gate0-outside-{}", std::process::id()));
    let _ = fs::remove_file(&target);

    let output = run_bwrap(&workspace, &format!("printf leak > '{}'", target.display()));
    assert_denied("bwrap outside write", &output);
    assert!(!target.exists(), "outside file must not exist");
}

#[test]
fn bwrap_credential_read_fails() {
    if skip_without_bwrap("bwrap_credential_read_fails") {
        return;
    }
    let Some(secret) = write_secret_in_real_home() else {
        skip(
            "bwrap_credential_read_fails",
            "the account home is not writable",
        );
        return;
    };
    let workspace = Workspace::new();
    let output = run_bwrap(&workspace, &format!("cat '{}'", secret.display()));
    let _ = fs::remove_file(&secret);
    assert_denied("bwrap credential read", &output);
    assert!(!output.stdout.contains("gate0-secret"), "credential leaked");
}

#[test]
fn bwrap_network_connect_fails() {
    if skip_without_bwrap("bwrap_network_connect_fails") {
        return;
    }
    if which("bash").is_none() {
        skip("bwrap_network_connect_fails", "bash is not installed");
        return;
    }
    let workspace = Workspace::new();
    let output = run_bwrap(&workspace, "bash -lc 'exec 3<>/dev/tcp/1.1.1.1/80'");
    assert_denied("bwrap network", &output);
}

#[test]
fn bwrap_tmpdir_is_the_private_temp_root() {
    if skip_without_bwrap("bwrap_tmpdir_is_the_private_temp_root") {
        return;
    }
    let workspace = Workspace::new();
    let expected = workspace
        .spec()
        .temp_root
        .canonicalize()
        .expect("canonical temp root");
    let output = run_bwrap(
        &workspace,
        "printf gate0 > \"$TMPDIR/cottage-gate0-tmp\" && printf '%s' \"$TMPDIR\"",
    );
    assert_eq!(output.status, Some(0), "stderr: {}", output.stderr);
    assert_eq!(output.stdout, expected.to_string_lossy());
    assert!(expected.join("cottage-gate0-tmp").is_file());
}

#[test]
fn bwrap_toolchain_versions() {
    if skip_without_bwrap("bwrap_toolchain_versions") {
        return;
    }
    let workspace = Workspace::new();
    for tool in ["cargo", "git"] {
        if which(tool).is_none() {
            skip(
                "bwrap_toolchain_versions",
                &format!("{tool} is not installed on the host"),
            );
            continue;
        }
        let output = run_bwrap(&workspace, &format!("{tool} --version"));
        assert_eq!(
            output.status,
            Some(0),
            "{tool} --version failed; stderr: {}",
            output.stderr
        );
        assert!(
            output.stdout.to_lowercase().contains(tool),
            "{tool} --version output: {}",
            output.stdout
        );
    }
}

#[test]
fn landlock_echo_hello() {
    if !landlock_enabled("landlock_echo_hello") {
        return;
    }
    let workspace = Workspace::new();
    let output = run_landlock(&workspace, "echo hello");
    assert_eq!(output.status, Some(0), "stderr: {}", output.stderr);
    assert_eq!(output.stdout.trim(), "hello");
}

#[test]
fn landlock_workspace_write_succeeds() {
    if !landlock_enabled("landlock_workspace_write_succeeds") {
        return;
    }
    let workspace = Workspace::new();
    let target = workspace.path().join("inside.txt");
    let output = run_landlock(
        &workspace,
        &format!("printf gate0 > '{}'", target.display()),
    );
    assert_eq!(output.status, Some(0), "stderr: {}", output.stderr);
    assert_eq!(fs::read_to_string(&target).unwrap(), "gate0");
}

#[test]
fn landlock_outside_write_fails() {
    if !landlock_enabled("landlock_outside_write_fails") {
        return;
    }
    let workspace = Workspace::new();
    let home = account_home().expect("account home");
    let target = home.join(format!(".cottage-gate0-landlock-{}", std::process::id()));
    let _ = fs::remove_file(&target);

    let output = run_landlock(&workspace, &format!("printf leak > '{}'", target.display()));
    assert_denied("Landlock outside write", &output);
    assert!(!target.exists(), "outside file must not exist");
}

#[test]
fn landlock_credential_read_fails() {
    if !landlock_enabled("landlock_credential_read_fails") {
        return;
    }
    let Some(secret) = write_secret_in_real_home() else {
        skip(
            "landlock_credential_read_fails",
            "the account home is not writable",
        );
        return;
    };
    let workspace = Workspace::new();
    let output = run_landlock(&workspace, &format!("cat '{}'", secret.display()));
    let _ = fs::remove_file(&secret);
    assert_denied("Landlock credential read", &output);
    assert!(!output.stdout.contains("gate0-secret"), "credential leaked");
}

#[test]
fn landlock_detection_makes_no_network_claim() {
    let capability = detect();
    match capability.kind {
        SandboxKind::Landlock => {
            assert!(capability.filesystem_only);
            assert!(!capability.no_network);
        }
        SandboxKind::Bwrap => {
            assert!(!capability.filesystem_only);
            assert!(capability.no_network);
        }
        other => skip(
            "landlock_detection_makes_no_network_claim",
            &format!("no sandbox detected: {other:?} ({})", capability.detail),
        ),
    }
}

#[test]
fn landlock_wrap_env_points_home_and_tmpdir_at_the_temp_root() {
    let workspace = Workspace::new();
    let wrapped = wrap_with_kind(SandboxKind::Landlock, &workspace.spec(), "echo hello")
        .expect("Landlock wraps the command");
    let temp = workspace
        .spec()
        .temp_root
        .canonicalize()
        .expect("canonical temp root");
    let expected = temp.to_string_lossy().into_owned();
    let home = wrapped
        .env
        .iter()
        .find(|(key, _)| key == "HOME")
        .map(|(_, value)| value.clone());
    let tmpdir = wrapped
        .env
        .iter()
        .find(|(key, _)| key == "TMPDIR")
        .map(|(_, value)| value.clone());
    assert_eq!(home.as_deref(), Some(expected.as_str()));
    assert_eq!(tmpdir.as_deref(), Some(expected.as_str()));
    assert_eq!(wrapped.workspace, Path::new(&workspace.spec().workspace));
    assert!(wrapped.filesystem_only);
}

#[test]
fn landlock_system_paths_are_readable() {
    if !landlock_enabled("landlock_system_paths_are_readable") {
        return;
    }
    let workspace = Workspace::new();
    let output = run_landlock(&workspace, "test -r /etc/passwd && test -x /bin/sh");
    assert_eq!(output.status, Some(0), "stderr: {}", output.stderr);
}

#[test]
fn landlock_git_version() {
    if !landlock_enabled("landlock_git_version") {
        return;
    }
    if which("git").is_none() {
        skip("landlock_git_version", "git is not installed on the host");
        return;
    }
    let workspace = Workspace::new();
    let output = run_landlock(&workspace, "git --version");
    assert_eq!(output.status, Some(0), "stderr: {}", output.stderr);
    assert!(
        output.stdout.to_lowercase().contains("git version"),
        "git output: {}",
        output.stdout
    );
}

#[test]
fn landlock_shadow_is_not_readable() {
    if !landlock_enabled("landlock_shadow_is_not_readable") {
        return;
    }
    if !Path::new("/etc/shadow").exists() {
        skip("landlock_shadow_is_not_readable", "/etc/shadow is absent");
        return;
    }
    let workspace = Workspace::new();
    let output = run_landlock(&workspace, "cat /etc/shadow");
    assert_denied("Landlock /etc/shadow read", &output);
    assert!(!output.stdout.contains("root:"), "/etc/shadow leaked");
}

#[test]
fn sandbox_spec_is_validated_before_backend_dispatch() {
    let workspace = Workspace::new();
    let mut spec = workspace.spec();
    spec.temp_root = account_home().expect("account home");
    let error = wrap_with_kind(SandboxKind::Bwrap, &spec, "echo hello")
        .expect_err("home as temp root must be refused");
    assert!(
        matches!(error, cottage_security::SandboxError::InvalidTempRoot(_)),
        "got {error:?}"
    );
    let spec = SandboxSpec {
        network: true,
        ..workspace.spec()
    };
    let error = wrap_with_kind(SandboxKind::Landlock, &spec, "echo hello")
        .expect_err("network requests are refused on Linux");
    assert!(
        matches!(error, cottage_security::SandboxError::Unsupported(_)),
        "got {error:?}"
    );
}
