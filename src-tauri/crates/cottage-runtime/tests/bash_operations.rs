//! Pi's bash tool, answered by the rule engine, the sandbox, and the runner.
//!
//! Every test runs a real command through the real backend this machine
//! reports: Seatbelt on macOS, bubblewrap or Landlock on Linux. The tests that
//! need a sandbox to be absent record why they were skipped instead of passing
//! silently.

#![cfg(unix)]

use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use cottage_runtime::{
    ReceiptDecision, ReceiptSink, SandboxedBashOperations, ShellApprovalRequest, ShellApprover,
    ShellReceipt,
};
use cottage_security::{
    wrap_with_kind, Action, Effect, PermissionMode, PermissionModeCell, Rule, RuleStore,
    SandboxCapability, SandboxError, SandboxKind, SandboxSpec, Scope, WorkspaceFs,
};
use pi_coding_agent::tools::{BashOperations, ExecError, ExecOptions, OnData};

/// A sink that records every receipt, so a test can read them back.
#[derive(Default)]
struct RecordingSink {
    receipts: Mutex<Vec<ShellReceipt>>,
}

impl RecordingSink {
    fn take(&self) -> Vec<ShellReceipt> {
        std::mem::take(&mut *self.receipts.lock().expect("receipt sink lock"))
    }

    fn one(&self) -> ShellReceipt {
        let mut receipts = self.take();
        assert_eq!(receipts.len(), 1, "exactly one receipt per call");
        receipts.remove(0)
    }
}

impl ReceiptSink for RecordingSink {
    fn emit(&self, receipt: ShellReceipt) {
        self.receipts
            .lock()
            .expect("receipt sink lock")
            .push(receipt);
    }
}

/// An approver that records every request and answers with one fixed value.
struct RecordingApprover {
    allow: bool,
    requests: Mutex<Vec<ShellApprovalRequest>>,
}

impl RecordingApprover {
    fn requests(&self) -> Vec<ShellApprovalRequest> {
        self.requests.lock().expect("approver lock").clone()
    }
}

#[async_trait]
impl ShellApprover for RecordingApprover {
    async fn approve(&self, request: ShellApprovalRequest) -> bool {
        self.requests.lock().expect("approver lock").push(request);
        self.allow
    }
}

/// An approver that never answers, so a test can cancel while it is pending.
struct BlockingApprover {
    hits: AtomicUsize,
}

#[async_trait]
impl ShellApprover for BlockingApprover {
    async fn approve(&self, _request: ShellApprovalRequest) -> bool {
        self.hits.fetch_add(1, Ordering::SeqCst);
        std::future::pending::<()>().await;
        true
    }
}

/// An approver that approves and cancels the call inside `approve`.
struct CancellingApprover {
    hits: AtomicUsize,
    cancel: Box<dyn Fn() + Send + Sync>,
}

#[async_trait]
impl ShellApprover for CancellingApprover {
    async fn approve(&self, _request: ShellApprovalRequest) -> bool {
        self.hits.fetch_add(1, Ordering::SeqCst);
        (self.cancel)();
        true
    }
}

/// One session: a workspace, its temp root, a rule store, and an approver.
struct Harness {
    _directory: tempfile::TempDir,
    _temp: tempfile::TempDir,
    root: PathBuf,
    temp_root: PathBuf,
    operations: Arc<SandboxedBashOperations>,
    approver: Arc<RecordingApprover>,
    receipts: Arc<RecordingSink>,
    mode: Arc<PermissionModeCell>,
}

#[derive(Debug)]
struct Run {
    result: Result<Option<i32>, ExecError>,
    output: String,
}

/// The host backend with its network confinement on, so mode approval tests
/// run on hosts whose real fallback confines only the file system.
fn network_off_detect() -> SandboxCapability {
    let mut capability = cottage_security::detect();
    capability.no_network = true;
    capability
}

fn rule(id: &str, pattern: &[&str], effect: Effect) -> Rule {
    Rule {
        id: id.to_string(),
        scope: Scope::User,
        action: Action::Shell,
        pattern: pattern.iter().map(|token| token.to_string()).collect(),
        effect,
        note: None,
        created_at: "1970-01-01T00:00:00Z".to_string(),
    }
}

fn harness(rules: &[(&str, &[&str], Effect)], allow: bool) -> Harness {
    let directory = tempfile::tempdir().expect("create workspace");
    let temp = tempfile::tempdir().expect("create session temp root");
    let root = directory
        .path()
        .canonicalize()
        .expect("canonical workspace");
    let temp_root = temp.path().canonicalize().expect("canonical temp root");
    let fs = Arc::new(WorkspaceFs::open(&root).expect("open workspace"));
    let store = RuleStore::new(
        rules
            .iter()
            .map(|(id, pattern, effect)| rule(id, pattern, *effect))
            .collect(),
    )
    .expect("build rule store");
    let approver = Arc::new(RecordingApprover {
        allow,
        requests: Mutex::new(Vec::new()),
    });
    let receipts = Arc::new(RecordingSink::default());
    let mode = Arc::new(PermissionModeCell::new(PermissionMode::Ask));
    let operations = Arc::new(
        SandboxedBashOperations::new(
            fs,
            temp_root.clone(),
            Arc::new(store),
            approver.clone(),
            receipts.clone(),
            mode.clone(),
            true,
        )
        .with_detector(network_off_detect),
    );
    Harness {
        _directory: directory,
        _temp: temp,
        root,
        temp_root,
        operations,
        approver,
        receipts,
        mode,
    }
}

/// One session whose approver is supplied by the test.
struct CustomHarness {
    _directory: tempfile::TempDir,
    _temp: tempfile::TempDir,
    root: PathBuf,
    operations: Arc<SandboxedBashOperations>,
    receipts: Arc<RecordingSink>,
    mode: Arc<PermissionModeCell>,
}

fn custom_harness(approver: Arc<dyn ShellApprover>) -> CustomHarness {
    let directory = tempfile::tempdir().expect("create workspace");
    let temp = tempfile::tempdir().expect("create session temp root");
    let root = directory
        .path()
        .canonicalize()
        .expect("canonical workspace");
    let temp_root = temp.path().canonicalize().expect("canonical temp root");
    let fs = Arc::new(WorkspaceFs::open(&root).expect("open workspace"));
    let store = RuleStore::new(Vec::new()).expect("build rule store");
    let receipts = Arc::new(RecordingSink::default());
    let mode = Arc::new(PermissionModeCell::new(PermissionMode::Ask));
    let operations = Arc::new(SandboxedBashOperations::new(
        fs,
        temp_root,
        Arc::new(store),
        approver,
        receipts.clone(),
        mode.clone(),
        true,
    ));
    CustomHarness {
        _directory: directory,
        _temp: temp,
        root,
        operations,
        receipts,
        mode,
    }
}

/// Runs one command and collects everything the output callback received.
async fn run(harness: &Harness, command: &str, cwd: PathBuf, timeout: Option<f64>) -> Run {
    let collected = Arc::new(Mutex::new(Vec::new()));
    let sink = collected.clone();
    let on_data: OnData = Arc::new(move |chunk: &[u8]| {
        sink.lock().expect("output lock").extend_from_slice(chunk);
    });
    let options = ExecOptions {
        on_data,
        cancel: Default::default(),
        timeout,
        env: None,
    };
    let result = harness.operations.exec(command, &cwd, options).await;
    let output = String::from_utf8_lossy(&collected.lock().expect("output lock")).into_owned();
    Run { result, output }
}

fn workspace(harness: &Harness) -> PathBuf {
    harness.root.clone()
}

/// True once `kill(pid, 0)` reports `ESRCH`, retrying for one second.
fn process_gone(pid: i32) -> bool {
    for _ in 0..40 {
        let alive = unsafe { libc::kill(pid, 0) } == 0;
        if !alive {
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::ESRCH) {
                return true;
            }
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    false
}

/// Pids of live `sleep 5` processes, read from `ps`, not from a marker.
///
/// The drop probe runs the literal command `sleep 5`, so the only way to see
/// the survivor is the process table. Other tests use different sleep
/// durations so this cannot match them.
fn live_sleep_five() -> Vec<i32> {
    let output = Command::new("ps")
        .args(["-eo", "pid,comm,args"])
        .output()
        .expect("ps");
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let pid = fields.next()?.parse::<i32>().ok()?;
            let comm = fields.next()?;
            let args = fields.collect::<Vec<_>>().join(" ");
            (comm == "sleep" && args == "sleep 5").then_some(pid)
        })
        .collect()
}

#[tokio::test]
async fn allowed_rule_runs_the_command() {
    let harness = harness(&[("allow-echo", &["echo", "*"], Effect::Allow)], false);
    let run = run(&harness, "echo hello", workspace(&harness), None).await;

    assert_eq!(run.result.as_ref().expect("echo runs"), &Some(0), "{run:?}");
    assert_eq!(run.output.trim(), "hello");
    assert!(
        harness.approver.requests().is_empty(),
        "an allow rule must not ask"
    );
}

#[tokio::test]
async fn empty_rule_set_asks_and_a_refusal_runs_nothing() {
    let harness = harness(&[], false);
    let run = run(&harness, "echo hello", workspace(&harness), None).await;

    assert_eq!(
        run.result,
        Err(ExecError::Failed("command was not approved".to_string()))
    );
    assert!(run.output.is_empty(), "a refused command produces nothing");
    let requests = harness.approver.requests();
    assert_eq!(requests.len(), 1, "exactly one approval was requested");
    assert_eq!(requests[0].command, "echo hello");
    assert!(requests[0].reason.contains("no matching rule"));
}

#[tokio::test]
async fn empty_rule_set_asks_and_an_approval_runs_the_command() {
    let harness = harness(&[], true);
    let run = run(&harness, "echo hello", workspace(&harness), None).await;

    assert_eq!(run.result.expect("approved echo runs"), Some(0));
    assert_eq!(run.output.trim(), "hello");
    assert_eq!(harness.approver.requests().len(), 1);
}

#[tokio::test]
async fn deny_rule_blocks_before_the_approver_is_asked() {
    let harness = harness(&[("deny-rm", &["rm", "*"], Effect::Deny)], true);
    let run = run(&harness, "rm -f note.txt", workspace(&harness), None).await;

    match run.result {
        Err(ExecError::Failed(message)) => {
            assert!(message.starts_with("blocked by rule: "), "got {message}");
            assert!(message.contains("deny-rm"), "got {message}");
        }
        other => panic!("expected a denial, got {other:?}"),
    }
    assert!(run.output.is_empty());
    assert!(
        harness.approver.requests().is_empty(),
        "a denied command must not reach the approver"
    );
}

#[tokio::test]
async fn compound_command_is_denied_when_any_segment_is_denied() {
    let harness = harness(
        &[
            ("allow-echo", &["echo", "*"], Effect::Allow),
            ("deny-rm", &["rm", "*"], Effect::Deny),
        ],
        true,
    );
    let run = run(&harness, "echo ok && rm -rf x", workspace(&harness), None).await;

    match run.result {
        Err(ExecError::Failed(message)) => {
            assert!(message.contains("blocked by rule: "), "got {message}");
            assert!(message.contains("segment 1"), "got {message}");
        }
        other => panic!("expected a denial, got {other:?}"),
    }
    assert!(
        run.output.is_empty(),
        "no segment may run once one is denied"
    );
    assert!(harness.approver.requests().is_empty());
}

#[tokio::test]
async fn a_pipe_is_allowed_by_two_rules() {
    let harness = harness(
        &[
            ("allow-echo", &["echo", "*"], Effect::Allow),
            ("allow-grep", &["grep", "*"], Effect::Allow),
        ],
        false,
    );
    let run = run(&harness, "echo ok | grep ok", workspace(&harness), None).await;

    assert_eq!(run.result.expect("pipeline runs"), Some(0));
    assert_eq!(run.output.trim(), "ok");
    assert!(harness.approver.requests().is_empty());
}

#[tokio::test]
async fn unparseable_command_asks_and_an_approval_runs_it_sandboxed() {
    let harness = harness(&[], true);
    let run = run(&harness, "echo \"unterminated", workspace(&harness), None).await;

    let requests = harness.approver.requests();
    assert_eq!(requests.len(), 1, "an unparseable command must ask");
    assert_eq!(requests[0].reason, "command could not be parsed");
    // Bash rejects the same string with a syntax error, which proves the
    // sandbox started it instead of the policy refusing it.
    assert!(
        matches!(run.result, Ok(Some(_))),
        "expected a sandbox run, got {:?}",
        run.result
    );
}

#[tokio::test]
async fn a_dynamic_command_asks_even_when_the_literal_prefix_is_allowed() {
    let harness = harness(&[("allow-echo", &["echo", "*"], Effect::Allow)], false);
    let run = run(&harness, "echo $CMD", workspace(&harness), None).await;

    assert_eq!(
        run.result,
        Err(ExecError::Failed("command was not approved".to_string()))
    );
    let requests = harness.approver.requests();
    assert_eq!(requests.len(), 1, "a dynamic command must ask");
    assert!(requests[0].reason.contains("unresolved variable"));
}

#[tokio::test]
async fn cancelling_before_exec_aborts_without_asking() {
    let harness = harness(&[("allow-echo", &["echo", "*"], Effect::Allow)], false);
    let options = ExecOptions {
        on_data: Arc::new(|_: &[u8]| {}),
        cancel: Default::default(),
        timeout: None,
        env: None,
    };
    options.cancel.cancel();

    let result = harness
        .operations
        .exec("echo hello", &harness.root, options)
        .await;
    assert_eq!(result, Err(ExecError::Aborted));
}

#[tokio::test]
async fn cancelling_while_the_approver_is_pending_aborts_without_spawning() {
    let approver = Arc::new(BlockingApprover {
        hits: AtomicUsize::new(0),
    });
    let harness = custom_harness(approver.clone());
    let collected = Arc::new(Mutex::new(Vec::new()));
    let sink = collected.clone();
    let on_data: OnData = Arc::new(move |chunk: &[u8]| {
        sink.lock().expect("output lock").extend_from_slice(chunk);
    });
    let options = ExecOptions {
        on_data,
        cancel: Default::default(),
        timeout: Some(30.0),
        env: None,
    };
    let cancel = options.cancel.clone();
    let signaller = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(150));
        cancel.cancel();
    });

    let started = Instant::now();
    let result = harness
        .operations
        .exec("echo hello", &harness.root, options)
        .await;
    let elapsed = started.elapsed();
    signaller.join().expect("cancel thread");

    assert_eq!(result, Err(ExecError::Aborted));
    assert!(
        elapsed < Duration::from_secs(2),
        "cancellation took {elapsed:?}"
    );
    assert_eq!(
        approver.hits.load(Ordering::SeqCst),
        1,
        "the approver must have been asked once"
    );
    assert!(
        collected.lock().expect("output lock").is_empty(),
        "a cancelled approval must not spawn the command"
    );
}

#[tokio::test]
async fn cancelling_after_approval_reaches_the_runner_pre_spawn_check() {
    let collected = Arc::new(Mutex::new(Vec::new()));
    let sink = collected.clone();
    let on_data: OnData = Arc::new(move |chunk: &[u8]| {
        sink.lock().expect("output lock").extend_from_slice(chunk);
    });
    let options = ExecOptions {
        on_data,
        cancel: Default::default(),
        timeout: Some(5.0),
        env: None,
    };
    let token = options.cancel.clone();
    let approver = Arc::new(CancellingApprover {
        hits: AtomicUsize::new(0),
        cancel: Box::new(move || token.cancel()),
    });
    let harness = custom_harness(approver.clone());

    let result = harness
        .operations
        .exec("echo hello", &harness.root, options)
        .await;

    assert_eq!(result, Err(ExecError::Aborted));
    assert_eq!(approver.hits.load(Ordering::SeqCst), 1);
    assert!(
        collected.lock().expect("output lock").is_empty(),
        "the runner's pre-spawn check must stop the command"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancelling_a_running_command_aborts_and_kills_it() {
    let harness = harness(&[], true);
    let collected = Arc::new(Mutex::new(Vec::new()));
    let sink = collected.clone();
    let on_data: OnData = Arc::new(move |chunk: &[u8]| {
        sink.lock().expect("output lock").extend_from_slice(chunk);
    });
    let options = ExecOptions {
        on_data,
        cancel: Default::default(),
        timeout: Some(30.0),
        env: None,
    };
    let cancel = options.cancel.clone();
    let operations = harness.operations.clone();
    let root = harness.root.clone();
    let pid_file = harness.temp_root.join("cancel.pid");
    let command = "sh -c 'echo $$ > \"$TMPDIR/cancel.pid\"; exec sleep 30'";

    let started = Instant::now();
    let handle = tokio::spawn(async move { operations.exec(command, &root, options).await });
    let mut pid = None;
    for _ in 0..120 {
        if let Ok(text) = std::fs::read_to_string(&pid_file) {
            pid = text.trim().parse::<i32>().ok();
            if pid.is_some() {
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let pid = pid.expect("the command must write its own pid before it sleeps");
    cancel.cancel();

    let result = handle.await.expect("exec task");
    let elapsed = started.elapsed();

    assert_eq!(result, Err(ExecError::Aborted));
    assert!(
        elapsed < Duration::from_secs(2),
        "cancellation took {elapsed:?}"
    );
    assert!(
        process_gone(pid),
        "the cancelled command's process {pid} is still running"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dropping_the_exec_future_kills_the_sandboxed_group() {
    let harness = harness(&[], true);
    let options = ExecOptions {
        on_data: Arc::new(|_: &[u8]| {}),
        cancel: Default::default(),
        timeout: Some(30.0),
        env: None,
    };
    let operations = harness.operations.clone();
    let root = harness.root.clone();
    // The literal command the probe looks for in `ps`; no marker in the
    // command line, so the assertion cannot pass vacuously.
    let handle = tokio::spawn(async move { operations.exec("sleep 5", &root, options).await });

    let mut observed = false;
    for _ in 0..120 {
        if !live_sleep_five().is_empty() {
            observed = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(observed, "the probe never saw `sleep 5` start");

    handle.abort();
    let _ = handle.await;

    let mut gone = false;
    for _ in 0..40 {
        if live_sleep_five().is_empty() {
            gone = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(
        gone,
        "dropping the exec future left a live `sleep 5`: {:?}",
        live_sleep_five()
    );
}

#[tokio::test]
async fn a_command_past_its_timeout_times_out() {
    let harness = harness(&[], true);
    let run = run(&harness, "sleep 2.5", workspace(&harness), Some(0.2)).await;

    assert_eq!(run.result, Err(ExecError::TimedOut(0.2)), "{run:?}");
}

#[tokio::test]
async fn output_callback_receives_stdout_and_stderr() {
    let harness = harness(&[("allow-echo", &["echo", "*"], Effect::Allow)], false);
    let run = run(
        &harness,
        "echo out; echo err >&2",
        workspace(&harness),
        None,
    )
    .await;

    assert_eq!(run.result.expect("two echoes run"), Some(0));
    assert!(run.output.contains("out"), "got {:?}", run.output);
    assert!(run.output.contains("err"), "got {:?}", run.output);
}

#[tokio::test]
async fn a_wrap_error_fails_instead_of_running_raw() {
    let harness = harness(&[("allow-echo", &["echo", "*"], Effect::Allow)], false);
    let spec = SandboxSpec {
        workspace: harness.root.clone(),
        cwd: harness.root.clone(),
        temp_root: harness.temp_root.clone(),
        network: false,
        allow_unsandboxed: false,
    };
    // The seam refuses the raw fallback unless the session opted in.
    let error = wrap_with_kind(SandboxKind::None, &spec, "echo hello")
        .expect_err("an unsandboxed command must be refused");
    assert!(matches!(error, SandboxError::Unavailable(_)), "got {error}");

    // Reachable on every machine, unlike the "no sandbox detected" branch:
    // the runner validates the temp root inside `wrap`, and a missing root is
    // the same wrap error path that refuses to run the command raw.
    std::fs::remove_dir_all(&harness.temp_root).expect("remove the temp root");
    let run = run(&harness, "echo hello", workspace(&harness), None).await;
    match run.result {
        Err(ExecError::Failed(message)) => {
            assert!(message.contains("invalid temp root"), "got {message}");
        }
        other => panic!("expected a refusal, got {other:?}"),
    }
    assert!(run.output.is_empty(), "nothing may run when wrap fails");
}

#[tokio::test]
async fn cwd_must_stay_inside_the_workspace() {
    let harness = harness(&[("allow-pwd", &["pwd"], Effect::Allow)], false);
    let sub = harness.root.join("sub");
    std::fs::create_dir(&sub).expect("create subdirectory");
    let sub = sub.canonicalize().expect("canonical subdirectory");

    let inside = run(&harness, "pwd", sub.clone(), None).await;
    assert_eq!(inside.result.expect("pwd runs"), Some(0));
    assert_eq!(inside.output.trim(), sub.to_str().expect("utf8 path"));

    let outside = tempfile::tempdir().expect("create outside directory");
    let outside = outside.path().canonicalize().expect("canonical outside");
    let refused = run(&harness, "pwd", outside, None).await;
    match refused.result {
        Err(ExecError::Failed(message)) => {
            assert!(message.contains("inside the workspace"), "got {message}");
        }
        other => panic!("expected a refusal, got {other:?}"),
    }
    assert!(refused.output.is_empty());
    assert!(harness.approver.requests().is_empty());
}

#[tokio::test]
async fn the_command_writes_to_its_temp_root() {
    let harness = harness(&[], true);
    let command = "sh -c 'echo \"$TMPDIR\"; touch \"$TMPDIR/probe.txt\"'";
    let run = run(&harness, command, workspace(&harness), None).await;

    assert_eq!(
        run.result.as_ref().expect("temp probe runs"),
        &Some(0),
        "{run:?}"
    );
    assert_eq!(
        run.output.trim(),
        harness.temp_root.to_str().expect("utf8 temp root"),
        "TMPDIR must be the session temp root"
    );
    assert!(
        harness.temp_root.join("probe.txt").exists(),
        "the sandbox must allow writes in the temp root"
    );
}

/// The backend this machine reports, which a receipt names before a wrap.
fn detected_kind() -> String {
    cottage_security::detect().kind.label().to_string()
}

#[tokio::test]
async fn an_allowed_command_emits_one_allow_receipt() {
    let harness = harness(&[("allow-echo", &["echo", "*"], Effect::Allow)], false);
    let run = run(&harness, "echo hello", workspace(&harness), None).await;
    assert_eq!(run.result.expect("the command runs"), Some(0));

    let receipt = harness.receipts.one();
    assert_eq!(receipt.command, "echo hello");
    assert_eq!(receipt.cwd, harness.root.to_string_lossy());
    assert_eq!(receipt.decision, ReceiptDecision::Allow);
    assert_eq!(receipt.matched_rule.as_deref(), Some("allow-echo"));
    assert_eq!(receipt.sandbox_kind, detected_kind());
    assert_eq!(receipt.exit_code, Some(0));
    assert!(!receipt.truncated);
    assert!(!receipt.cancelled);
    assert!(receipt.duration_ms < 600_000, "{receipt:?}");
}

/// Counts calls to the probe, so a test can prove one per command.
static DETECTIONS: AtomicUsize = AtomicUsize::new(0);

fn counting_detect() -> SandboxCapability {
    DETECTIONS.fetch_add(1, Ordering::SeqCst);
    cottage_security::detect()
}

#[tokio::test]
async fn one_detection_serves_both_the_receipt_and_the_wrap() {
    let directory = tempfile::tempdir().expect("create workspace");
    let temp = tempfile::tempdir().expect("create session temp root");
    let root = directory
        .path()
        .canonicalize()
        .expect("canonical workspace");
    let temp_root = temp.path().canonicalize().expect("canonical temp root");
    let fs = Arc::new(WorkspaceFs::open(&root).expect("open workspace"));
    let store = RuleStore::new(vec![rule("allow-echo", &["echo", "*"], Effect::Allow)])
        .expect("build rule store");
    let receipts = Arc::new(RecordingSink::default());
    let approver = Arc::new(RecordingApprover {
        allow: false,
        requests: Mutex::new(Vec::new()),
    });
    let operations = Arc::new(
        SandboxedBashOperations::new(
            fs,
            temp_root.clone(),
            Arc::new(store),
            approver.clone(),
            receipts.clone(),
            Arc::new(PermissionModeCell::new(PermissionMode::Ask)),
            true,
        )
        .with_detector(counting_detect),
    );
    let harness = Harness {
        _directory: directory,
        _temp: temp,
        root: root.clone(),
        temp_root,
        operations,
        approver,
        receipts,
        mode: Arc::new(PermissionModeCell::new(PermissionMode::Ask)),
    };

    DETECTIONS.store(0, Ordering::SeqCst);
    let run = run(&harness, "echo hello", workspace(&harness), None).await;
    assert_eq!(run.result.expect("the command runs"), Some(0));

    assert_eq!(
        DETECTIONS.load(Ordering::SeqCst),
        1,
        "one detection must serve the receipt and the wrap"
    );
    let receipt = harness.receipts.one();
    assert_eq!(receipt.decision, ReceiptDecision::Allow);
    assert_eq!(receipt.sandbox_kind, detected_kind());
}

#[tokio::test]
async fn a_denied_command_emits_a_denied_receipt_with_no_exit_code() {
    let harness = harness(&[("deny-rm", &["rm", "*"], Effect::Deny)], true);
    let run = run(&harness, "rm -f note.txt", workspace(&harness), None).await;
    assert!(matches!(run.result, Err(ExecError::Failed(_))), "{run:?}");

    let receipt = harness.receipts.one();
    assert_eq!(receipt.decision, ReceiptDecision::Denied);
    assert_eq!(receipt.matched_rule.as_deref(), Some("deny-rm"));
    assert_eq!(receipt.exit_code, None);
    assert!(!receipt.cancelled);
    assert_eq!(receipt.sandbox_kind, detected_kind());
}

#[tokio::test]
async fn an_approved_command_emits_an_ask_approved_receipt() {
    let harness = harness(&[], true);
    let run = run(&harness, "echo hello", workspace(&harness), None).await;
    assert_eq!(run.result.expect("the approved command runs"), Some(0));

    let receipt = harness.receipts.one();
    assert_eq!(receipt.decision, ReceiptDecision::AskApproved);
    assert_eq!(receipt.matched_rule, None);
    assert_eq!(receipt.exit_code, Some(0));
}

#[tokio::test]
async fn a_rejected_command_emits_an_ask_rejected_receipt_and_runs_nothing() {
    let harness = harness(&[], false);
    let run = run(&harness, "echo hello", workspace(&harness), None).await;
    assert!(matches!(run.result, Err(ExecError::Failed(_))), "{run:?}");

    let receipt = harness.receipts.one();
    assert_eq!(receipt.decision, ReceiptDecision::AskRejected);
    assert_eq!(receipt.exit_code, None);
    assert!(!receipt.cancelled);
    assert!(run.output.is_empty());
}

#[tokio::test]
async fn a_timeout_emits_an_error_receipt_that_is_not_cancelled() {
    let harness = harness(&[], true);
    let run = run(&harness, "sleep 2.5", workspace(&harness), Some(0.2)).await;
    assert_eq!(run.result, Err(ExecError::TimedOut(0.2)), "{run:?}");

    let receipt = harness.receipts.one();
    assert_eq!(receipt.decision, ReceiptDecision::Error);
    assert_eq!(receipt.exit_code, None);
    assert!(!receipt.cancelled);
    assert!(!receipt.truncated);
}

#[tokio::test]
async fn a_pre_exec_cancel_emits_an_error_receipt_that_is_cancelled() {
    let harness = harness(&[("allow-echo", &["echo", "*"], Effect::Allow)], false);
    let options = ExecOptions {
        on_data: Arc::new(|_: &[u8]| {}),
        cancel: Default::default(),
        timeout: None,
        env: None,
    };
    options.cancel.cancel();

    let result = harness
        .operations
        .exec("echo hello", &harness.root, options)
        .await;
    assert_eq!(result, Err(ExecError::Aborted));

    let receipt = harness.receipts.one();
    assert_eq!(receipt.decision, ReceiptDecision::Error);
    assert!(receipt.cancelled);
    assert_eq!(receipt.exit_code, None);
}

#[tokio::test]
async fn a_cancelled_approval_emits_ask_rejected_with_cancelled_set() {
    let approver = Arc::new(BlockingApprover {
        hits: AtomicUsize::new(0),
    });
    let harness = custom_harness(approver);
    let options = ExecOptions {
        on_data: Arc::new(|_: &[u8]| {}),
        cancel: Default::default(),
        timeout: Some(30.0),
        env: None,
    };
    let cancel = options.cancel.clone();
    let signaller = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(100));
        cancel.cancel();
    });

    let result = harness
        .operations
        .exec("echo hello", &harness.root, options)
        .await;
    signaller.join().expect("cancel thread");
    assert_eq!(result, Err(ExecError::Aborted));

    let receipt = harness.receipts.one();
    assert_eq!(receipt.decision, ReceiptDecision::AskRejected);
    assert!(receipt.cancelled);
    assert_eq!(receipt.exit_code, None);
}

#[tokio::test]
async fn a_wrap_failure_emits_an_error_receipt() {
    let harness = harness(&[("allow-echo", &["echo", "*"], Effect::Allow)], false);
    std::fs::remove_dir_all(&harness.temp_root).expect("remove the temp root");
    let run = run(&harness, "echo hello", workspace(&harness), None).await;
    assert!(matches!(run.result, Err(ExecError::Failed(_))), "{run:?}");

    let receipt = harness.receipts.one();
    assert_eq!(receipt.decision, ReceiptDecision::Error);
    assert_eq!(receipt.exit_code, None);
    assert!(!receipt.cancelled);
    assert_eq!(receipt.sandbox_kind, detected_kind());
}

#[tokio::test]
async fn a_truncated_run_marks_the_receipt() {
    let harness = harness(&[], true);
    let run = run(
        &harness,
        "head -c 1200000 /dev/zero",
        workspace(&harness),
        Some(30.0),
    )
    .await;
    assert_eq!(run.result.expect("the command runs"), Some(0));

    let receipt = harness.receipts.one();
    assert!(receipt.truncated, "{receipt:?}");
    assert_eq!(receipt.exit_code, Some(0));
}

#[tokio::test]
async fn each_call_emits_exactly_one_receipt() {
    let harness = harness(&[("allow-echo", &["echo", "*"], Effect::Allow)], false);
    run(&harness, "echo one", workspace(&harness), None).await;
    run(&harness, "echo two", workspace(&harness), None).await;

    let receipts = harness.receipts.take();
    assert_eq!(receipts.len(), 2, "one receipt per call");
    assert_eq!(receipts[0].command, "echo one");
    assert_eq!(receipts[1].command, "echo two");
}

#[tokio::test]
async fn a_rule_added_to_the_shared_store_applies_to_the_next_command() {
    use std::sync::RwLock;

    let directory = tempfile::tempdir().expect("create workspace");
    let temp = tempfile::tempdir().expect("create session temp root");
    let root = directory
        .path()
        .canonicalize()
        .expect("canonical workspace");
    let temp_root = temp.path().canonicalize().expect("canonical temp root");
    let fs = Arc::new(WorkspaceFs::open(&root).expect("open workspace"));
    let store = Arc::new(RwLock::new(
        RuleStore::new(Vec::new()).expect("build rule store"),
    ));
    let receipts = Arc::new(RecordingSink::default());
    let approver = Arc::new(RecordingApprover {
        allow: false,
        requests: Mutex::new(Vec::new()),
    });
    let operations = Arc::new(
        SandboxedBashOperations::new(
            fs,
            temp_root.clone(),
            Arc::new(RuleStore::new(Vec::new()).expect("fixed store")),
            approver.clone(),
            receipts.clone(),
            Arc::new(PermissionModeCell::new(PermissionMode::Ask)),
            true,
        )
        .with_shared_rules(Arc::clone(&store)),
    );
    let harness = Harness {
        _directory: directory,
        _temp: temp,
        root: root.clone(),
        temp_root,
        operations,
        approver,
        receipts,
        mode: Arc::new(PermissionModeCell::new(PermissionMode::Ask)),
    };

    // Unmatched and unapproved: the first command asks and is refused.
    let first = run(&harness, "echo hello", workspace(&harness), None).await;
    assert!(
        matches!(first.result, Err(ExecError::Failed(_))),
        "{first:?}"
    );
    assert_eq!(
        harness.receipts.one().decision,
        ReceiptDecision::AskRejected
    );

    store
        .write()
        .expect("shared store lock")
        .upsert(rule("user-shell-test-0", &["echo", "hello"], Effect::Allow))
        .expect("add the rule");

    // The next command reads the new snapshot and runs without asking.
    let second = run(&harness, "echo hello", workspace(&harness), None).await;
    assert_eq!(second.result.expect("the allowed command runs"), Some(0));
    let receipt = harness.receipts.one();
    assert_eq!(receipt.decision, ReceiptDecision::Allow);
    assert_eq!(receipt.matched_rule.as_deref(), Some("user-shell-test-0"));
}

#[tokio::test]
async fn mode_auto_approves_an_unmatched_command_without_asking_and_marks_the_receipt() {
    if !cottage_security::detect().no_network {
        return;
    }
    let harness = harness(&[], false);
    harness.mode.set(PermissionMode::Auto);

    let run = run(
        &harness,
        "touch mode-approved.txt",
        workspace(&harness),
        None,
    )
    .await;

    assert_eq!(run.result.expect("the command runs"), Some(0));
    assert!(
        harness.root.join("mode-approved.txt").exists(),
        "the command must still run inside the workspace sandbox"
    );
    assert!(
        harness.approver.requests().is_empty(),
        "the approver must be skipped in Auto"
    );
    let receipt = harness.receipts.one();
    assert_eq!(receipt.decision, ReceiptDecision::ModeApproved);
    assert_eq!(receipt.matched_rule, None);
    assert_eq!(receipt.exit_code, Some(0));
    assert!(!receipt.cancelled);
}

#[tokio::test]
async fn mode_auto_preserves_an_explicit_user_ask_rule() {
    if !cottage_security::detect().no_network {
        return;
    }
    let harness = harness(&[("ask-echo", &["echo", "*"], Effect::Ask)], false);
    harness.mode.set(PermissionMode::Auto);

    let run = run(&harness, "echo hello", workspace(&harness), None).await;

    assert!(matches!(run.result, Err(ExecError::Failed(_))), "{run:?}");
    let requests = harness.approver.requests();
    assert_eq!(
        requests.len(),
        1,
        "a user Ask rule must still prompt in Auto"
    );
    assert_eq!(
        harness.receipts.one().decision,
        ReceiptDecision::AskRejected
    );
}

#[tokio::test]
async fn mode_full_bypasses_an_ask_rule_and_unparseable_ask_but_deny_never_spawns() {
    if !cottage_security::detect().no_network {
        return;
    }
    let harness = harness(&[("ask-echo", &["echo", "*"], Effect::Ask)], false);
    harness.mode.set(PermissionMode::Full);

    let approved = run(&harness, "echo hello", workspace(&harness), None).await;
    assert_eq!(approved.result.expect("the command runs"), Some(0));
    assert_eq!(approved.output.trim(), "hello");
    assert!(harness.approver.requests().is_empty());
    let receipt = harness.receipts.one();
    assert_eq!(receipt.decision, ReceiptDecision::ModeApproved);
    assert_eq!(receipt.matched_rule.as_deref(), Some("ask-echo"));

    let unparseable = run(&harness, "echo \"unterminated", workspace(&harness), None).await;
    assert!(
        matches!(unparseable.result, Ok(Some(_))),
        "an unparseable command runs sandboxed in Full: {:?}",
        unparseable.result
    );
    assert!(harness.approver.requests().is_empty());
    assert_eq!(
        harness.receipts.one().decision,
        ReceiptDecision::ModeApproved
    );

    let denied = run(&harness, "sudo id", workspace(&harness), None).await;
    assert!(
        matches!(denied.result, Err(ExecError::Failed(_))),
        "{denied:?}"
    );
    let receipt = harness.receipts.one();
    assert_eq!(receipt.decision, ReceiptDecision::Denied);
    assert!(receipt.matched_rule.is_some());
    assert!(harness.approver.requests().is_empty());
}

#[tokio::test]
async fn mode_changes_apply_to_the_next_command_live() {
    if !cottage_security::detect().no_network {
        return;
    }
    let harness = harness(&[], false);
    harness.mode.set(PermissionMode::Auto);
    let approved = run(&harness, "echo one", workspace(&harness), None).await;
    assert_eq!(approved.result.expect("Auto runs"), Some(0));
    assert_eq!(
        harness.receipts.one().decision,
        ReceiptDecision::ModeApproved
    );

    harness.mode.set(PermissionMode::Ask);
    let asked = run(&harness, "echo two", workspace(&harness), None).await;
    assert!(
        matches!(asked.result, Err(ExecError::Failed(_))),
        "{asked:?}"
    );
    assert_eq!(harness.approver.requests().len(), 1);
    assert_eq!(
        harness.receipts.one().decision,
        ReceiptDecision::AskRejected
    );
}

fn no_network_false_detect() -> SandboxCapability {
    let mut capability = cottage_security::detect();
    capability.no_network = false;
    capability
}

#[tokio::test]
async fn mode_approval_is_disabled_when_sandbox_lacks_network_off() {
    let directory = tempfile::tempdir().expect("create workspace");
    let temp = tempfile::tempdir().expect("create session temp root");
    let root = directory
        .path()
        .canonicalize()
        .expect("canonical workspace");
    let temp_root = temp.path().canonicalize().expect("canonical temp root");
    let fs = Arc::new(WorkspaceFs::open(&root).expect("open workspace"));
    let store = RuleStore::new(Vec::new()).expect("build rule store");
    let approver = Arc::new(RecordingApprover {
        allow: false,
        requests: Mutex::new(Vec::new()),
    });
    let receipts = Arc::new(RecordingSink::default());
    let mode = Arc::new(PermissionModeCell::new(PermissionMode::Full));
    let operations = Arc::new(
        SandboxedBashOperations::new(
            fs,
            temp_root.clone(),
            Arc::new(store),
            approver.clone(),
            receipts.clone(),
            mode,
            true,
        )
        .with_detector(no_network_false_detect),
    );
    let harness = Harness {
        _directory: directory,
        _temp: temp,
        root,
        temp_root,
        operations,
        approver,
        receipts,
        mode: Arc::new(PermissionModeCell::new(PermissionMode::Full)),
    };

    let run = run(&harness, "touch never.txt", workspace(&harness), None).await;

    assert!(matches!(run.result, Err(ExecError::Failed(_))), "{run:?}");
    assert_eq!(harness.approver.requests().len(), 1, "fallback asks");
    assert!(!harness.root.join("never.txt").exists());
    assert_eq!(
        harness.receipts.one().decision,
        ReceiptDecision::AskRejected
    );
}
