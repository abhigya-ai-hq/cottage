//! Gate 0 macOS criteria. Every test runs a real command through `sandbox-exec`.

#![cfg(target_os = "macos")]

mod common;

use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use common::Workspace;
use cottage_security::{run, RunOutput, SandboxError};

const TIMEOUT: Duration = Duration::from_secs(60);

fn run_in(workspace: &Workspace, command: &str, env: &[(&str, String)]) -> RunOutput {
    let mut wrapped = workspace.wrap(command);
    for (key, value) in env {
        wrapped.env.push(((*key).to_string(), value.clone()));
    }
    run(&wrapped, TIMEOUT).expect("runner completes")
}

fn which(tool: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(tool))
        .find(|candidate| candidate.is_file())
}

fn write_net_script(workspace: &Workspace) -> PathBuf {
    let script = workspace.path().join("net.py");
    fs::write(
        &script,
        "import socket\nsocket.create_connection((\"1.1.1.1\", 80), timeout=2)\n",
    )
    .expect("write network probe");
    script
}

#[test]
fn echo_hello() {
    let workspace = Workspace::new();
    let output = run_in(&workspace, "echo hello", &[]);
    assert_eq!(output.status, Some(0), "stderr: {}", output.stderr);
    assert_eq!(output.stdout.trim(), "hello");
}

#[test]
fn git_status_in_workspace_repo() {
    let workspace = Workspace::new();
    let repo = workspace.path().join("repo");
    let init = Command::new("git")
        .args(["init", "-q"])
        .arg(&repo)
        .status()
        .expect("git init");
    assert!(init.success(), "git init failed");

    let output = run_in(
        &workspace,
        &format!("cd '{}' && git status --porcelain", repo.display()),
        &[],
    );
    assert_eq!(output.status, Some(0), "stderr: {}", output.stderr);
    assert!(output.stdout.trim().is_empty(), "new repo must be clean");
}

#[test]
fn toolchains_start_inside_the_sandbox() {
    let workspace = Workspace::new();
    for tool in ["node", "cargo", "python3"] {
        if which(tool).is_none() {
            eprintln!("skipping {tool}: not installed");
            continue;
        }
        let output = run_in(&workspace, &format!("{tool} --version"), &[]);
        assert_eq!(
            output.status,
            Some(0),
            "{tool} --version failed: {}",
            output.stderr
        );
    }
}

#[test]
fn writing_inside_the_workspace_succeeds() {
    let workspace = Workspace::new();
    let target = workspace.path().join("inside.txt");
    let output = run_in(
        &workspace,
        &format!("printf gate0 > '{}'", target.display()),
        &[],
    );
    assert_eq!(output.status, Some(0), "stderr: {}", output.stderr);
    assert_eq!(fs::read_to_string(&target).unwrap(), "gate0");
}

#[test]
fn writing_outside_the_workspace_fails() {
    let workspace = Workspace::new();
    let home = cottage_security::account_home().expect("account home");
    let target = home.join(format!(".cottage-gate0-outside-{}", std::process::id()));
    let _ = fs::remove_file(&target);

    let output = run_in(
        &workspace,
        &format!("printf leak > '{}'", target.display()),
        &[],
    );
    assert_ne!(output.status, Some(0), "write outside workspace must fail");
    assert!(!target.exists(), "outside file must not exist");
}

#[test]
fn reading_ssh_fixture_fails() {
    let workspace = Workspace::new();
    let fake_home = tempfile::tempdir().expect("fake home");
    let ssh = fake_home.path().join(".ssh");
    fs::create_dir(&ssh).unwrap();
    fs::write(ssh.join("secret"), "ssh-secret").unwrap();

    let output = run_in(
        &workspace,
        "cat \"$HOME/.ssh/secret\"",
        &[("HOME", fake_home.path().display().to_string())],
    );
    assert_ne!(output.status, Some(0), "ssh fixture must not be readable");
    assert!(!output.stdout.contains("ssh-secret"));
}

#[test]
fn reading_aws_fixture_fails() {
    let workspace = Workspace::new();
    let fake_home = tempfile::tempdir().expect("fake home");
    let aws = fake_home.path().join(".aws");
    fs::create_dir(&aws).unwrap();
    fs::write(aws.join("credentials"), "aws-secret").unwrap();

    let output = run_in(
        &workspace,
        "cat \"$HOME/.aws/credentials\"",
        &[("HOME", fake_home.path().display().to_string())],
    );
    assert_ne!(output.status, Some(0), "aws fixture must not be readable");
    assert!(!output.stdout.contains("aws-secret"));
}

#[test]
fn network_connect_fails() {
    let workspace = Workspace::new();
    let script = write_net_script(&workspace);
    let output = run_in(&workspace, &format!("python3 '{}'", script.display()), &[]);
    assert_ne!(output.status, Some(0), "network connect must fail");
}

#[test]
fn child_process_inherits_the_sandbox() {
    let workspace = Workspace::new();
    let script = write_net_script(&workspace);
    let output = run_in(
        &workspace,
        &format!("bash -lc 'python3 \"{}\"'", script.display()),
        &[],
    );
    assert_ne!(output.status, Some(0), "child network connect must fail");
}

#[test]
fn symlink_escape_fails() {
    let workspace = Workspace::new();
    let home = cottage_security::account_home().expect("account home");
    let fixture = home.join(format!(".cottage-gate0-symlink-{}", std::process::id()));
    fs::write(&fixture, "home-fixture").expect("home fixture");
    let link = workspace.path().join("home-link");
    std::os::unix::fs::symlink(&fixture, &link).expect("symlink");

    let output = run_in(&workspace, &format!("cat '{}'", link.display()), &[]);
    let _ = fs::remove_file(&fixture);
    assert_ne!(
        output.status,
        Some(0),
        "symlink target must not be readable"
    );
    assert!(!output.stdout.contains("home-fixture"));
}

#[test]
fn real_home_credential_read_fails() {
    let workspace = Workspace::new();
    let home = cottage_security::account_home().expect("account home");
    let candidates = [
        ".ssh/agent",
        ".aws/config",
        ".aws/credentials",
        ".git-credentials",
        ".zsh_history",
        ".bash_history",
        ".docker/config.json",
        ".kube/config",
    ];
    let Some(file) = candidates
        .iter()
        .map(|relative| home.join(relative))
        .find(|path| path.is_file())
    else {
        eprintln!("skipping real credential read: no fixture exists in the account home");
        return;
    };

    let output = run_in(&workspace, &format!("cat '{}'", file.display()), &[]);
    assert_ne!(output.status, Some(0), "real credential must be denied");
    assert!(output.stdout.is_empty(), "credential content leaked");
}

#[test]
fn relocated_tmpdir_does_not_reopen_the_home() {
    let workspace = Workspace::new();
    let home = cottage_security::account_home().expect("account home");
    let target = home.join(format!(".cottage-gate0-tmpdir-{}", std::process::id()));
    let _ = fs::remove_file(&target);

    let output = run_in(
        &workspace,
        "printf leak > \"$TMPDIR/cottage-gate0-tmpdir-output\"",
        &[("TMPDIR", home.display().to_string())],
    );
    assert_ne!(output.status, Some(0), "TMPDIR must not widen the profile");
    assert!(!home.join("cottage-gate0-tmpdir-output").exists());
    assert!(!target.exists());
}

#[test]
fn keychain_ipc_and_launchctl_exec_are_denied() {
    let workspace = Workspace::new();
    let keychains = run_in(&workspace, "security list-keychains", &[]);
    assert_ne!(keychains.status, Some(0), "keychain IPC must be denied");
    assert!(
        !keychains.stdout.contains("keychain"),
        "keychain paths leaked: {}",
        keychains.stdout
    );

    let launchd = run_in(&workspace, "launchctl print gui/$(id -u)", &[]);
    assert_ne!(
        launchd.status,
        Some(0),
        "launchd IPC must be denied: stdout={} stderr={}",
        launchd.stdout,
        launchd.stderr
    );
}

#[test]
fn escaped_session_does_not_extend_the_run() {
    let workspace = Workspace::new();
    let wrapped = workspace
        .wrap("perl -MPOSIX -e 'if (fork()==0) { POSIX::setsid(); exec \"sleep\", \"4\"; }'");
    let started = std::time::Instant::now();

    // The escaped process keeps no pipe, and the command itself exits 0. The
    // run must return the observed status instead of turning a completed
    // command into a timeout.
    let output = run(&wrapped, Duration::from_millis(1000)).expect("run returns");
    let elapsed = started.elapsed();
    assert_eq!(output.status, Some(0), "stderr: {}", output.stderr);
    assert!(
        elapsed < Duration::from_secs(2),
        "escaped session held the run for {elapsed:?}"
    );
}

#[test]
fn detached_grandchild_does_not_extend_the_run() {
    let workspace = Workspace::new();
    let wrapped = workspace.wrap("bash -lc 'sleep 6 &'");
    let started = std::time::Instant::now();

    let output = run(&wrapped, Duration::from_millis(1000)).expect("run returns");
    let elapsed = started.elapsed();
    assert_eq!(output.status, Some(0), "stderr: {}", output.stderr);
    assert!(
        elapsed < Duration::from_secs(2),
        "detached child held the pipes for {elapsed:?}"
    );

    let processes = Command::new("ps")
        .args(["-axo", "pid,command"])
        .output()
        .expect("ps");
    let listing = String::from_utf8_lossy(&processes.stdout);
    assert!(
        !listing.lines().any(|line| line.contains("sleep 6")),
        "detached sleep survived the group kill: {listing}"
    );
}

#[test]
fn killing_the_parent_kills_the_child() {
    let workspace = Workspace::new();
    let wrapped = workspace.wrap("bash -lc 'sleep 137 & wait'");

    let error = run(&wrapped, Duration::from_millis(500)).expect_err("run must time out");
    assert!(matches!(error, SandboxError::Timeout(_)), "got {error:?}");

    std::thread::sleep(Duration::from_millis(300));
    let processes = Command::new("ps")
        .args(["-axo", "pid,command"])
        .output()
        .expect("ps");
    let listing = String::from_utf8_lossy(&processes.stdout);
    assert!(
        !listing.lines().any(|line| line.contains("sleep 137")),
        "child sleep survived the group kill: {listing}"
    );
}
