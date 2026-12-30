//! Pi's bash tool, executed through the rule engine and the sandbox seam.
//!
//! [`SandboxedBashOperations`] decides a command before anything starts: it
//! parses the string, evaluates every segment against the rule store, and asks
//! the approver when the policy says so. Only an allowed command reaches the
//! sandbox, and the command is wrapped for the detected backend, never started
//! raw. The run is bounded by a timeout, cancellable through Pi's token, and
//! streamed to the caller's output sink.
//!
//! The environment is not the caller's: the runner clears it and supplies only
//! the sandbox's base variables and the session temp root. `ExecOptions::env`
//! is deliberately ignored; a command cannot widen its own environment.

use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use cottage_security::{
    evaluate_shell_with_mode, parse, sandbox, ChildGroup, PermissionMode, PermissionModeCell,
    RuleStore, SandboxCapability, SandboxError, SandboxSpec, ShellContext, ShellVerdict,
    WorkspaceFs,
};
use pi_coding_agent::tools::{BashOperations, ExecError, ExecOptions};
use tokio_util::sync::CancellationToken;

use crate::receipt::{ReceiptDecision, ReceiptSink, ShellReceipt};

/// The longest a single command may run.
const MAX_TIMEOUT_SECONDS: f64 = 600.0;

/// The timeout when the caller asks for none.
const DEFAULT_TIMEOUT_SECONDS: f64 = 600.0;

/// What the approver is asked to decide.
#[derive(Clone, Debug)]
pub struct ShellApprovalRequest {
    /// The command exactly as the model wrote it.
    pub command: String,
    /// The workspace directory it would run in, already resolved.
    pub cwd: PathBuf,
    /// Why the policy could not decide on its own.
    pub reason: String,
    /// The call's cancellation. The approver passes it to the dialog, so
    /// closing it or pressing Stop ends the wait and the command.
    pub cancel: CancellationToken,
}

/// Asks the user whether a command may run.
#[async_trait]
pub trait ShellApprover: Send + Sync {
    /// True when the command may run.
    // `async_trait` boxes the future and repeats the method's `must_use` on it.
    #[allow(clippy::double_must_use)]
    async fn approve(&self, request: ShellApprovalRequest) -> bool;
}

/// Where a session's rules come from.
///
/// A local caller hands over a fixed store. The daemon hands over the live
/// store it also serves `rules.list` and `rules.add` from, so a rule added
/// while a command runs applies to the next command, not the running one: every
/// `exec` clones one snapshot before it decides.
enum RulesSource {
    Fixed(Arc<RuleStore>),
    Shared(Arc<RwLock<RuleStore>>),
}

impl RulesSource {
    /// One consistent rule set for this call.
    ///
    /// A poisoned lock is recovered, never a panic: the rules are inert data,
    /// and a panic in this path would end the daemon.
    fn snapshot(&self) -> Arc<RuleStore> {
        match self {
            Self::Fixed(store) => Arc::clone(store),
            Self::Shared(store) => match store.read() {
                Ok(guard) => Arc::new(guard.clone()),
                Err(poisoned) => Arc::new(poisoned.into_inner().clone()),
            },
        }
    }
}

/// Pi's `BashOperations`, answered by the policy and the sandbox.
pub struct SandboxedBashOperations {
    workspace: Arc<WorkspaceFs>,
    temp_root: PathBuf,
    rules: RulesSource,
    approver: Arc<dyn ShellApprover>,
    receipts: Arc<dyn ReceiptSink>,
    /// The live approval mode, shared with the tool gate and the command.
    mode: Arc<PermissionModeCell>,
    /// The host capability's network-off fact, ANDed with the per-call probe.
    no_network: bool,
    /// The capability probe, held as a field so a test can count detections.
    detect: fn() -> SandboxCapability,
    /// An optional invariant the temp root must still satisfy per command.
    ///
    /// The daemon uses it to refuse a session whose output folder stopped being
    /// owner-only after the session was built.
    temp_root_check: Option<fn(&Path) -> bool>,
}

impl SandboxedBashOperations {
    /// Builds the operations for one session.
    ///
    /// `temp_root` is the session's private temp directory: the sandbox grants
    /// read-write there and the runner sets it as `TMPDIR`. `receipts` receives
    /// exactly one receipt per `exec` call, on every path.
    pub fn new(
        workspace: Arc<WorkspaceFs>,
        temp_root: PathBuf,
        rules: Arc<RuleStore>,
        approver: Arc<dyn ShellApprover>,
        receipts: Arc<dyn ReceiptSink>,
        mode: Arc<PermissionModeCell>,
        no_network: bool,
    ) -> Self {
        Self {
            workspace,
            temp_root,
            rules: RulesSource::Fixed(rules),
            approver,
            receipts,
            mode,
            no_network,
            detect: sandbox::detect,
            temp_root_check: None,
        }
    }

    /// Shares the rule store the daemon also serves `rules.list` and
    /// `rules.add` from.
    ///
    /// Each `exec` takes one snapshot, so adding a rule never changes the
    /// command already running.
    pub fn with_shared_rules(mut self, rules: Arc<RwLock<RuleStore>>) -> Self {
        self.rules = RulesSource::Shared(rules);
        self
    }

    /// Replaces the capability probe. A test uses this to count detections; a
    /// session always keeps the real one.
    #[doc(hidden)]
    pub fn with_detector(mut self, detect: fn() -> SandboxCapability) -> Self {
        self.detect = detect;
        self
    }

    /// Requires the temp root to satisfy `check` on every `exec`.
    ///
    /// A root that fails is refused before parsing, approval, or a wrap, so a
    /// folder replaced after the session was built cannot widen the reach of a
    /// command.
    pub fn with_temp_root_check(mut self, check: fn(&Path) -> bool) -> Self {
        self.temp_root_check = Some(check);
        self
    }

    async fn request_approval(
        &self,
        command: &str,
        cwd: &Path,
        reason: String,
        cancel: CancellationToken,
    ) -> bool {
        self.approver
            .approve(ShellApprovalRequest {
                command: command.to_string(),
                cwd: cwd.to_path_buf(),
                reason,
                cancel,
            })
            .await
    }
}

#[async_trait]
impl BashOperations for SandboxedBashOperations {
    async fn exec(
        &self,
        command: &str,
        cwd: &Path,
        options: ExecOptions,
    ) -> Result<Option<i32>, ExecError> {
        let started = Instant::now();
        // One probe per call: the same capability seeds the receipt and picks
        // the backend to wrap for. On Linux the probe spawns a real process.
        let capability = (self.detect)();
        // Mode-based approval requires a network-off sandbox. On a fallback
        // that confines only the file system the effective mode is Ask, so the
        // command is still sandboxed and still asks.
        let confined = self.no_network && capability.no_network;
        let mode = if confined {
            self.mode.get()
        } else {
            PermissionMode::Ask
        };
        let mut receipt = ShellReceipt {
            command: command.to_string(),
            cwd: cwd.to_string_lossy().into_owned(),
            decision: ReceiptDecision::Error,
            matched_rule: None,
            sandbox_kind: capability.kind.label().to_string(),
            filesystem_only: capability.filesystem_only,
            exit_code: None,
            duration_ms: 0,
            truncated: false,
            cancelled: false,
        };
        // Every return below goes through this, so one call is one receipt. A
        // path that never reaches the sandbox still reports what the policy
        // decided and which backend would have run it.
        macro_rules! finish {
            ($result:expr) => {{
                receipt.duration_ms =
                    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                self.receipts.emit(receipt);
                return $result;
            }};
        }

        if options.cancel.is_cancelled() {
            receipt.cancelled = true;
            finish!(Err(ExecError::Aborted));
        }
        if let Some(check) = self.temp_root_check {
            if !check(&self.temp_root) {
                receipt.decision = ReceiptDecision::Error;
                finish!(Err(ExecError::Failed(
                    "the session temp root is not an owner-only directory".to_string()
                )));
            }
        }
        let root = self.workspace.root();
        let cwd = match workspace_cwd(root, cwd) {
            Ok(cwd) => {
                receipt.cwd = cwd.to_string_lossy().into_owned();
                cwd
            }
            Err(error) => finish!(Err(error)),
        };
        let timeout = match bounded_timeout(options.timeout) {
            Ok(timeout) => timeout,
            Err(error) => finish!(Err(error)),
        };

        match parse(command) {
            Ok(parsed) => {
                // One snapshot per `exec`: a rule added while this command
                // runs cannot change its decision.
                let rules = self.rules.snapshot();
                let context = ShellContext {
                    workspace: root,
                    temp_root: &self.temp_root,
                };
                match evaluate_shell_with_mode(rules.rules(), &parsed, &context, mode, confined) {
                    ShellVerdict::Allowed { rule } => {
                        receipt.decision = ReceiptDecision::Allow;
                        receipt.matched_rule = rule;
                    }
                    ShellVerdict::ModeApproved { rule } => {
                        receipt.decision = ReceiptDecision::ModeApproved;
                        receipt.matched_rule = rule;
                    }
                    ShellVerdict::Denied { rule, reason } => {
                        receipt.decision = ReceiptDecision::Denied;
                        receipt.matched_rule = rule;
                        finish!(Err(ExecError::Failed(format!("blocked by rule: {reason}"))));
                    }
                    ShellVerdict::Ask { rule, reason } => {
                        receipt.matched_rule = rule;
                        // A slow approver must not make Stop ineffective: the
                        // cancel wins over the approval.
                        let approved = tokio::select! {
                            biased;
                            _ = options.cancel.cancelled() => {
                                receipt.decision = ReceiptDecision::AskRejected;
                                receipt.cancelled = true;
                                finish!(Err(ExecError::Aborted));
                            }
                            approved = self.request_approval(command, &cwd, reason, options.cancel.clone()) => approved,
                        };
                        if approved {
                            receipt.decision = ReceiptDecision::AskApproved;
                        } else {
                            receipt.decision = ReceiptDecision::AskRejected;
                            finish!(Err(ExecError::Failed(
                                "command was not approved".to_string()
                            )));
                        }
                    }
                }
            }
            // A command the parser cannot read is never auto-allowed in Ask,
            // but the user may approve it: the sandbox is the boundary, not
            // the parser. In Auto and Full (with network-off) the sandbox
            // runs it without a prompt; denied programs never spawn.
            Err(_) => {
                if mode != PermissionMode::Ask && confined {
                    receipt.decision = ReceiptDecision::ModeApproved;
                } else {
                    let reason = "command could not be parsed".to_string();
                    let approved = tokio::select! {
                        biased;
                        _ = options.cancel.cancelled() => {
                            receipt.decision = ReceiptDecision::AskRejected;
                            receipt.cancelled = true;
                            finish!(Err(ExecError::Aborted));
                        }
                        approved = self.request_approval(command, &cwd, reason, options.cancel.clone()) => approved,
                    };
                    if approved {
                        receipt.decision = ReceiptDecision::AskApproved;
                    } else {
                        receipt.decision = ReceiptDecision::AskRejected;
                        finish!(Err(ExecError::Failed(
                            "command was not approved".to_string()
                        )));
                    }
                }
            }
        }

        let spec = SandboxSpec {
            workspace: root.to_path_buf(),
            cwd: cwd.clone(),
            temp_root: self.temp_root.clone(),
            network: false,
            allow_unsandboxed: false,
        };
        let wrapped = match sandbox::wrap_with_kind(capability.kind, &spec, command) {
            Ok(wrapped) => wrapped,
            Err(error) => {
                receipt.decision = ReceiptDecision::Error;
                finish!(Err(ExecError::Failed(error.to_string())))
            }
        };
        // The backend that actually runs the command, which may differ from
        // the one detected before the wrap (for example a refused fallback).
        receipt.sandbox_kind = wrapped.kind.label().to_string();
        receipt.filesystem_only = wrapped.filesystem_only;

        // The runner is synchronous: it waits on a child, reads two pipes, and
        // polls its deadline. Keep it off the async runtime's thread.
        //
        // The guard kills the child's process group if this future is dropped
        // while the run is in flight. Tokio cannot cancel a blocking task, so
        // without it an abandoned invocation would keep a sandboxed,
        // workspace-writable command alive until its timeout.
        let cancel = options.cancel.clone();
        let on_data = options.on_data;
        let group = ChildGroup::new();
        let _guard = group.guard();
        let runner_group = group.clone();
        let outcome = tokio::task::spawn_blocking(move || {
            let cancelled = || cancel.is_cancelled();
            let sink = |chunk: &[u8]| on_data(chunk);
            cottage_security::run_cancellable_tracked(
                &wrapped,
                timeout,
                &cancelled,
                &sink,
                &runner_group,
            )
        })
        .await;

        match outcome {
            Ok(Ok(output)) => {
                receipt.exit_code = output.status;
                receipt.truncated = output.truncated;
                finish!(Ok(output.status));
            }
            Ok(Err(SandboxError::Cancelled)) => {
                receipt.decision = ReceiptDecision::Error;
                receipt.cancelled = true;
                finish!(Err(ExecError::Aborted));
            }
            Ok(Err(SandboxError::Timeout(_))) => {
                receipt.decision = ReceiptDecision::Error;
                finish!(Err(ExecError::TimedOut(timeout.as_secs_f64())));
            }
            Ok(Err(error)) => {
                receipt.decision = ReceiptDecision::Error;
                finish!(Err(ExecError::Failed(error.to_string())))
            }
            Err(error) => {
                receipt.decision = ReceiptDecision::Error;
                finish!(Err(ExecError::Failed(format!(
                    "command runner failed: {error}"
                ))))
            }
        }
    }
}

/// Resolves `cwd` and refuses one outside the workspace.
///
/// The workspace root is canonical, so a directory reached through a symlink
/// out of the workspace resolves outside and is refused here. Every failure
/// reports the same message: a model-supplied path must not become a probe for
/// what exists on the host.
fn workspace_cwd(root: &Path, cwd: &Path) -> Result<PathBuf, ExecError> {
    let requested = if cwd.as_os_str().is_empty() {
        root.to_path_buf()
    } else if cwd.is_absolute() {
        cwd.to_path_buf()
    } else {
        root.join(cwd)
    };
    let refused = || {
        ExecError::Failed(format!(
            "working directory '{}' is not a usable directory inside the workspace",
            cwd.display()
        ))
    };
    let resolved = requested.canonicalize().map_err(|_| refused())?;
    if !resolved.starts_with(root) {
        return Err(refused());
    }
    Ok(resolved)
}

/// Applies the default and the cap to the caller's timeout.
fn bounded_timeout(seconds: Option<f64>) -> Result<Duration, ExecError> {
    let seconds = seconds.unwrap_or(DEFAULT_TIMEOUT_SECONDS);
    if !seconds.is_finite() || seconds <= 0.0 {
        return Err(ExecError::Failed(
            "invalid timeout: must be a finite number of seconds".to_string(),
        ));
    }
    Ok(Duration::from_secs_f64(seconds.min(MAX_TIMEOUT_SECONDS)))
}
