//! The remote write gate: every file write asks the local app first.
//!
//! Reads, `ls`, `find`, and `grep` stay silent. `write` and `edit` ask through
//! the same approval as a remote command, with the same card, the same window,
//! and the same pending set. A denial, a timeout, a cancel, or a lost
//! connection means the tool call is blocked before it reaches
//! [`cottage_security::WorkspaceFs`], so no bytes are written.
//!
//! The card carries the tool name and the path the model supplied, nothing
//! else: no file content, no old text, and no diff.

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use cottage_security::{Decision, Effect, PermissionMode, PermissionModeCell, Rule, Scope};
use pi_agent_core::BeforeToolCallResult;
use pi_coding_agent::extensions::{
    Extension, ExtensionApi, ExtensionContext, HandlerResult, ToolCall,
};
use serde_json::Value;

use crate::agent::RemoteApprover;
use crate::rules::RuleAdmin;

/// The tool that creates or overwrites a file.
pub const WRITE_TOOL: &str = "write";
/// The tool that replaces text in a file.
pub const EDIT_TOOL: &str = "edit";
/// The fixed block for a call the model wrote without a path.
pub const NO_PATH: &str = "the write has no path";
/// The fixed block for a write the app denied.
pub const DENIED: &str = "the write was denied";
/// The fixed block for a write above the local size cap.
pub const TOO_LARGE: &str = "the write is larger than the agent may write at once";
/// The fixed block for write arguments that cannot be measured safely.
pub const INVALID_WRITE: &str = "the write arguments are not valid";
/// The fixed block for a path outside the workspace or a special file.
pub const OUTSIDE_WORKSPACE: &str = "the write path is outside the agent workspace";
/// The fixed block for a credential, keychain, or private-config path.
pub const SENSITIVE_PATH: &str =
    "the path names credentials, private configuration, a keychain, or a browser profile";

/// The most of a path one card shows, in characters.
pub const SUMMARY_LIMIT: usize = 4096;
/// The most bytes one write or edit may add, matching the local gate.
pub const MAX_WRITE_BYTES: usize = 512 * 1024;

/// Asks the local app before `write` or `edit` changes a file, and applies
/// the session's live approval mode and rule floor first.
pub struct RemoteWriteGate {
    approver: Arc<RemoteApprover>,
    permission: Arc<PermissionModeCell>,
    rules: Option<Arc<RuleAdmin>>,
    workspace: Option<PathBuf>,
}

impl RemoteWriteGate {
    /// Builds the gate over the session's one approver with Ask defaults.
    pub fn new(approver: Arc<RemoteApprover>) -> Self {
        Self {
            approver,
            permission: Arc::new(PermissionModeCell::new(PermissionMode::Ask)),
            rules: None,
            workspace: None,
        }
    }

    /// Builds the gate with the session's live mode, shared rules, and root.
    pub fn with_policy(
        approver: Arc<RemoteApprover>,
        permission: Arc<PermissionModeCell>,
        rules: Arc<RuleAdmin>,
        workspace: PathBuf,
    ) -> Self {
        Self {
            approver,
            permission,
            rules: Some(rules),
            workspace: Some(workspace),
        }
    }
}

/// Decides one tool call: silent for anything but a write, asking otherwise.
async fn decide(
    approver: &RemoteApprover,
    tool_name: &str,
    input: &Value,
) -> HandlerResult<Option<BeforeToolCallResult>> {
    decide_with(approver, None, None, None, tool_name, input).await
}

async fn decide_with(
    approver: &RemoteApprover,
    permission: Option<&PermissionModeCell>,
    rules: Option<&Arc<RuleAdmin>>,
    workspace: Option<&Path>,
    tool_name: &str,
    input: &Value,
) -> HandlerResult<Option<BeforeToolCallResult>> {
    let is_write = tool_name == WRITE_TOOL || tool_name == EDIT_TOOL;
    let is_read = matches!(tool_name, "read" | "grep" | "find" | "ls");
    if !is_write && !is_read {
        return Ok(None);
    }
    let raw_path = input.get("path").and_then(Value::as_str);
    if is_sensitive_request_path(workspace, raw_path.unwrap_or("")) {
        return Ok(Some(BeforeToolCallResult::block(SENSITIVE_PATH)));
    }
    if !is_write {
        return Ok(None);
    }
    // Both write tools require `path`; a call without one cannot be shown, so
    // it is refused without asking.
    let Some(raw_path) = raw_path else {
        return Ok(Some(BeforeToolCallResult::block(NO_PATH)));
    };
    if raw_path.trim().is_empty() {
        return Ok(Some(BeforeToolCallResult::block(NO_PATH)));
    }
    // The size, path, consent, and rule gates always run, whatever the mode.
    if let Some(workspace) = workspace {
        if resolve_path(workspace, raw_path).is_err() {
            return Ok(Some(BeforeToolCallResult::block(OUTSIDE_WORKSPACE)));
        }
    }
    let Some(size) = write_size(tool_name, input) else {
        return Ok(Some(BeforeToolCallResult::block(INVALID_WRITE)));
    };
    if size > MAX_WRITE_BYTES {
        return Ok(Some(BeforeToolCallResult::block(TOO_LARGE)));
    }

    let mode = permission
        .map(|cell| cell.get())
        .unwrap_or(PermissionMode::Ask);
    let mut explicit_user_ask = false;
    if let Some(rules) = rules {
        let shared = rules.shared();
        let store = shared
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let action = if tool_name == WRITE_TOOL {
            cottage_security::Action::Write
        } else {
            cottage_security::Action::Edit
        };
        let argv = [raw_path.to_string()];
        match cottage_security::evaluate(store.rules(), action, &argv) {
            Decision::Denied { .. } => {
                return Ok(Some(BeforeToolCallResult::block(DENIED)));
            }
            Decision::Ask { rule, .. } => {
                explicit_user_ask = rule
                    .as_deref()
                    .and_then(|id| store.rules().iter().find(|entry| entry.id == id))
                    .is_some_and(|entry| entry.scope == Scope::User && entry.effect == Effect::Ask);
            }
            Decision::Allowed { .. } => {}
        }
    }

    // Ask always asks. Auto allows an otherwise allowed write but keeps an
    // explicit user Ask rule. Full skips asks; deny/path/size still blocked
    // above. The live mode applies to the next call only; pending cards stay.
    let must_ask = match mode {
        PermissionMode::Ask => true,
        PermissionMode::Auto => explicit_user_ask,
        PermissionMode::Full => false,
    };
    if !must_ask {
        return Ok(None);
    }

    let path: String = raw_path.chars().take(SUMMARY_LIMIT).collect();
    let summary = format!("{tool_name} {path}");
    if approver.ask(tool_name, summary).await {
        Ok(None)
    } else {
        Ok(Some(BeforeToolCallResult::block(DENIED)))
    }
}

fn is_sensitive_request_path(workspace: Option<&Path>, raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let path = Path::new(trimmed);
    if path.is_absolute() {
        if let Some(root) = workspace {
            if let Ok(relative) = path.strip_prefix(root) {
                return cottage_security::is_sensitive_path(relative);
            }
        }
        return cottage_security::is_sensitive_path(path);
    }
    cottage_security::is_sensitive_path(path)
}

/// Measures the bytes a write or edit would change, or `None` for a malformed
/// argument shape. Matching the local gate, malformed measurements block.
fn write_size(name: &str, input: &Value) -> Option<usize> {
    if name == WRITE_TOOL {
        return input.get("content").and_then(Value::as_str).map(str::len);
    }
    let mut total = 0usize;
    let mut measured = false;
    if let Some(text) = input.get("newText").and_then(Value::as_str) {
        total += text.len();
        measured = true;
    }
    if let Some(edits) = input.get("edits").and_then(Value::as_array) {
        for edit in edits {
            let text = edit.get("newText").and_then(Value::as_str)?;
            total = total.checked_add(text.len())?;
            measured = true;
        }
    }
    measured.then_some(total)
}

/// Resolves a tool path against the canonical workspace, refusing escapes,
/// symlink redirects, `..`, NUL bytes, home aliases, and special files.
fn resolve_path(root: &Path, raw: &str) -> Result<PathBuf, ()> {
    if raw.contains('\0') || raw.trim().is_empty() || raw == "~" || raw.starts_with("~/") {
        return Err(());
    }
    let raw_path = Path::new(raw);
    if raw_path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(());
    }
    let candidate = if raw_path.is_absolute() {
        raw_path.to_path_buf()
    } else {
        root.join(raw_path)
    };
    if !candidate.starts_with(root) {
        return Err(());
    }
    if candidate
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(());
    }
    let existing = nearest_existing(&candidate).ok_or(())?;
    let canonical_parent = std::fs::canonicalize(existing).map_err(|_| ())?;
    if !canonical_parent.starts_with(root) {
        return Err(());
    }
    match std::fs::canonicalize(&candidate) {
        Ok(target) => {
            if !target.starts_with(root) {
                return Err(());
            }
            reject_special_file(&target)?;
            Ok(target)
        }
        Err(_) => Ok(candidate),
    }
}

fn nearest_existing(path: &Path) -> Option<&Path> {
    let mut current = Some(path);
    while let Some(candidate) = current {
        if candidate.symlink_metadata().is_ok() {
            return Some(candidate);
        }
        current = candidate.parent();
    }
    None
}

#[cfg(unix)]
fn reject_special_file(path: &Path) -> Result<(), ()> {
    use std::os::unix::fs::FileTypeExt;
    let metadata = std::fs::metadata(path).map_err(|_| ())?;
    let kind = metadata.file_type();
    if kind.is_block_device() || kind.is_char_device() || kind.is_fifo() || kind.is_socket() {
        return Err(());
    }
    Ok(())
}

#[cfg(not(unix))]
fn reject_special_file(_path: &Path) -> Result<(), ()> {
    Ok(())
}

impl Extension for RemoteWriteGate {
    fn name(&self) -> &str {
        "cottage-remote-write"
    }

    fn register(&self, api: &mut ExtensionApi<'_>) {
        let approver = Arc::clone(&self.approver);
        let permission = self.permission.clone();
        let rules = self.rules.clone();
        let workspace = self.workspace.clone();
        api.on(move |event: ToolCall, _context: ExtensionContext| {
            let approver = Arc::clone(&approver);
            let permission = permission.clone();
            let rules = rules.clone();
            let workspace = workspace.clone();
            async move {
                decide_with(
                    &approver,
                    Some(permission.as_ref()),
                    rules.as_ref(),
                    workspace.as_deref(),
                    &event.tool_name,
                    &event.input,
                )
                .await
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::time::Duration;

    use pi_ai::faux::FauxProvider;
    use pi_coding_agent::agent_session::{AgentSession, AgentSessionOptions};
    use pi_coding_agent::extensions::NoUi;
    use pi_coding_agent::models::{ModelRegistry, StaticKeys};
    use pi_coding_agent::session::SessionManager;
    use pi_coding_agent::{PromptOptions, PromptOutcome};
    use serde_json::json;
    use tokio::sync::mpsc;

    use crate::agent::APPROVAL_TIMEOUT_MS;
    use crate::events::SessionEvents;
    use crate::link::Link;
    use crate::model::{BridgeLimits, ModelBridge};
    use crate::session::{Approvals, RunSignal, SessionRegistry, SESSION_IDLE_TIMEOUT};

    const SESSION: &str = "session-write";
    const WINDOW: Duration = Duration::from_millis(APPROVAL_TIMEOUT_MS);

    /// One session's gate, agent, and the frames its connection would carry.
    struct Fixture {
        dir: tempfile::TempDir,
        approvals: Arc<Approvals>,
        queue: mpsc::Receiver<Value>,
        link: Arc<Link>,
        generation: u64,
        faux: FauxProvider,
        agent: Arc<AgentSession>,
        permission: Arc<PermissionModeCell>,
    }

    /// An attached link and the notification channel its approver uses.
    fn test_link() -> (Arc<Link>, mpsc::Receiver<Value>) {
        let (outbound, _inbound) = mpsc::channel(8);
        let (notifications, queue) = mpsc::channel(8);
        let link = Arc::new(Link::new());
        link.attach(
            ModelBridge::new(outbound, BridgeLimits::default()),
            notifications,
        );
        (link, queue)
    }

    /// Builds an agent whose only extensions are the gate.
    async fn fixture(window: Duration) -> Fixture {
        fixture_with(window, PermissionMode::Ask, None, None).await
    }

    /// Builds a gate fixture with an explicit live mode, rule store, and
    /// optional workspace root.
    async fn fixture_with(
        window: Duration,
        mode: PermissionMode,
        rules: Option<Arc<RuleAdmin>>,
        workspace_override: Option<std::path::PathBuf>,
    ) -> Fixture {
        let dir = tempfile::tempdir().expect("workspace");
        let (outbound, _inbound) = mpsc::channel(8);
        let (notifications, queue) = mpsc::channel(8);
        let link = Arc::new(Link::new());
        let generation = link.attach(
            ModelBridge::new(outbound, BridgeLimits::default()),
            notifications,
        );
        let events = Arc::new(SessionEvents::new(
            SESSION,
            Arc::clone(&link),
            Arc::new(RunSignal::default()),
        ));
        let approvals = Approvals::new();
        let approver = Arc::new(RemoteApprover::new(
            SESSION,
            Arc::clone(&approvals),
            events,
            window,
        ));

        let faux = FauxProvider::with_model(FauxProvider::default_model());
        let models = ModelRegistry::new(Arc::new(StaticKeys::default()));
        models.register_api(&faux.model().api, Arc::new(faux.clone()));
        models.register_models([faux.model()]);

        let workspace =
            std::fs::canonicalize(workspace_override.unwrap_or_else(|| dir.path().to_path_buf()))
                .expect("the workspace exists");
        let permission = Arc::new(PermissionModeCell::new(mode));
        let rules = rules.unwrap_or_else(|| Arc::new(RuleAdmin::in_memory()));
        let mut options = AgentSessionOptions::new(
            workspace.clone(),
            "Cottage",
            SessionManager::in_memory(workspace.to_string_lossy().into_owned()),
            models,
        );
        options.model = Some(faux.model());
        options.builtin_tools = Some(vec![
            WRITE_TOOL.to_owned(),
            EDIT_TOOL.to_owned(),
            "read".to_owned(),
            "grep".to_owned(),
            "find".to_owned(),
            "ls".to_owned(),
        ]);
        options.extensions = vec![Arc::new(RemoteWriteGate::with_policy(
            approver,
            Arc::clone(&permission),
            Arc::clone(&rules),
            workspace,
        )) as Arc<dyn Extension>];
        options.settings.retry.base_delay_ms = 1;
        options.ui = Arc::new(NoUi);
        let agent = Arc::new(AgentSession::new(options).await.expect("the agent builds"));

        Fixture {
            dir,
            approvals,
            queue,
            link,
            generation,
            faux,
            agent,
            permission,
        }
    }

    impl Fixture {
        fn path(&self, name: &str) -> std::path::PathBuf {
            self.dir.path().join(name)
        }

        /// Queues a `write` call and a closing text reply, then runs the prompt.
        fn write_prompt(&self, name: &str, content: &str) -> tokio::task::JoinHandle<()> {
            self.faux
                .push_tool_call(WRITE_TOOL, json!({ "path": name, "content": content }));
            self.faux.push_text("done");
            self.prompt()
        }

        fn edit_prompt(&self, name: &str, old: &str, new: &str) -> tokio::task::JoinHandle<()> {
            self.faux.push_tool_call(
                EDIT_TOOL,
                json!({ "path": name, "edits": [{ "oldText": old, "newText": new }] }),
            );
            self.faux.push_text("done");
            self.prompt()
        }

        fn prompt(&self) -> tokio::task::JoinHandle<()> {
            let agent = Arc::clone(&self.agent);
            tokio::spawn(async move {
                let outcome = agent.prompt("go", PromptOptions::default()).await;
                assert!(
                    matches!(outcome, Ok(PromptOutcome::Completed)),
                    "{outcome:?}"
                );
            })
        }

        /// The next permission frame, with its request id.
        async fn permission(&mut self) -> (String, Value) {
            let frame = tokio::time::timeout(Duration::from_secs(5), self.queue.recv())
                .await
                .expect("the permission event arrives")
                .expect("a frame");
            let request_id = frame["params"]["event"]["requestId"]
                .as_str()
                .expect("a request id")
                .to_owned();
            (request_id, frame)
        }
    }

    async fn finish(handle: tokio::task::JoinHandle<()>) {
        tokio::time::timeout(Duration::from_secs(10), handle)
            .await
            .expect("the prompt ends")
            .expect("the task joins");
    }

    #[tokio::test]
    async fn an_approved_write_creates_the_file_and_names_only_the_path() {
        let mut fixture = fixture(WINDOW).await;
        let handle = fixture.write_prompt("note.md", "the exact bytes\nsecond line\n");

        let (request_id, frame) = fixture.permission().await;
        // The card is still waiting, so the gate has not reached the write.
        assert!(
            !fixture.path("note.md").exists(),
            "the file was written before the app answered"
        );
        let event = &frame["params"]["event"];
        assert_eq!(event["type"], "permission");
        assert_eq!(event["conversationId"], SESSION);
        assert_eq!(event["toolName"], WRITE_TOOL);
        assert_eq!(event["summary"], "write note.md");
        assert_eq!(event["timeoutMs"], 120_000);
        assert_eq!(event["deviceTool"], false);
        assert_eq!(event["canRemember"], false);
        let summary = event["summary"].as_str().expect("a summary");
        assert!(
            !summary.contains("the exact bytes"),
            "the card carried file content: {summary}"
        );

        assert!(fixture.approvals.resolve(&request_id, true));
        finish(handle).await;

        let written = std::fs::read_to_string(fixture.path("note.md")).expect("the file exists");
        assert_eq!(written, "the exact bytes\nsecond line\n");
        assert!(
            fixture.queue.try_recv().is_err(),
            "one write asked more than once"
        );
        assert_eq!(fixture.approvals.pending_len(), 0);
    }

    #[tokio::test]
    async fn a_denied_write_leaves_no_file_and_truncates_nothing() {
        let mut fixture = fixture(WINDOW).await;
        std::fs::write(fixture.path("kept.md"), "keep me").expect("the file exists");
        let handle = fixture.write_prompt("kept.md", "replaced");

        let (request_id, _frame) = fixture.permission().await;
        assert_eq!(
            std::fs::read_to_string(fixture.path("kept.md")).expect("the file stays"),
            "keep me",
            "the write ran before the app answered"
        );
        assert!(fixture.approvals.resolve(&request_id, false));
        finish(handle).await;

        assert_eq!(
            std::fs::read_to_string(fixture.path("kept.md")).expect("the file stays"),
            "keep me",
            "a denied write touched the file"
        );
    }

    #[tokio::test]
    async fn an_expired_write_denies_and_a_late_answer_changes_nothing() {
        let mut fixture = fixture(Duration::from_millis(50)).await;
        let handle = fixture.write_prompt("late.md", "too late");

        let (request_id, _frame) = fixture.permission().await;
        finish(handle).await;

        assert!(!fixture.path("late.md").exists(), "an expired write wrote");
        assert_eq!(fixture.approvals.pending_len(), 0, "a request leaked");
        assert!(
            !fixture.approvals.resolve(&request_id, true),
            "a late answer still answered"
        );
    }

    #[tokio::test]
    async fn a_cancelled_wait_denies_the_write() {
        let mut fixture = fixture(WINDOW).await;
        let handle = fixture.write_prompt("cancelled.md", "never");

        let (request_id, _frame) = fixture.permission().await;
        // A cancelled tool call drops the gate's future instead of answering it.
        handle.abort();
        let _ = handle.await;

        assert!(!fixture.path("cancelled.md").exists());
        assert_eq!(fixture.approvals.pending_len(), 0, "a dropped wait leaked");
        assert!(!fixture.approvals.resolve(&request_id, true));
    }

    #[tokio::test]
    async fn a_lost_connection_denies_a_waiting_write() {
        let mut fixture = fixture(WINDOW).await;
        let handle = fixture.write_prompt("gone.md", "never");

        let (request_id, _frame) = fixture.permission().await;
        // The connection that carried the card is gone, so nobody can answer.
        fixture.link.clear(fixture.generation);
        finish(handle).await;

        assert!(!fixture.path("gone.md").exists());
        assert!(!fixture.approvals.resolve(&request_id, true));
    }

    #[tokio::test]
    async fn an_approved_edit_applies_and_a_denied_one_changes_nothing() {
        let mut fixture = fixture(WINDOW).await;
        std::fs::write(fixture.path("draft.md"), "hello world").expect("the file exists");

        let handle = fixture.edit_prompt("draft.md", "hello", "goodbye");
        let (request_id, frame) = fixture.permission().await;
        assert_eq!(frame["params"]["event"]["toolName"], EDIT_TOOL);
        assert_eq!(frame["params"]["event"]["summary"], "edit draft.md");
        assert!(fixture.approvals.resolve(&request_id, true));
        finish(handle).await;
        assert_eq!(
            std::fs::read_to_string(fixture.path("draft.md")).expect("the file"),
            "goodbye world"
        );

        let handle = fixture.edit_prompt("draft.md", "goodbye", "hello again");
        let (request_id, _frame) = fixture.permission().await;
        assert!(fixture.approvals.resolve(&request_id, false));
        finish(handle).await;
        assert_eq!(
            std::fs::read_to_string(fixture.path("draft.md")).expect("the file"),
            "goodbye world",
            "a denied edit touched the file"
        );
    }

    #[tokio::test]
    async fn reads_and_searches_never_ask_through_the_registered_agent() {
        let mut fixture = fixture(WINDOW).await;
        std::fs::write(fixture.path("note.md"), "hello\n").expect("the file exists");
        for (tool, input) in [
            ("read", json!({ "path": "note.md" })),
            ("grep", json!({ "pattern": "hello" })),
            ("find", json!({ "pattern": "*.md" })),
            ("ls", json!({ "path": "." })),
        ] {
            fixture.faux.push_tool_call(tool, input);
            fixture.faux.push_text("done");
            finish(fixture.prompt()).await;
            assert!(
                fixture.queue.try_recv().is_err(),
                "{tool} showed a permission card"
            );
        }
        assert_eq!(
            fixture.approvals.pending_len(),
            0,
            "a read registered a wait"
        );
    }

    #[tokio::test]
    async fn sensitive_paths_are_blocked_for_remote_file_tools() {
        let dir = tempfile::tempdir().expect("workspace");
        let root = std::fs::canonicalize(dir.path()).expect("canonical root");
        let (link, _queue) = test_link();
        let events = Arc::new(SessionEvents::new(
            SESSION,
            Arc::clone(&link),
            Arc::new(RunSignal::default()),
        ));
        let approver = RemoteApprover::new(SESSION, Approvals::new(), events, WINDOW);
        for tool in ["read", "grep", "find", "ls", WRITE_TOOL, EDIT_TOOL] {
            for path in [".ssh/id_rsa", ".aws/credentials", ".gnupg/key", ".env"] {
                let decision = decide_with(
                    &approver,
                    None,
                    None,
                    Some(&root),
                    tool,
                    &json!({ "path": path, "content": "x" }),
                )
                .await
                .expect("the gate answers")
                .expect("a block");
                assert!(decision.block);
                assert_eq!(
                    decision.reason.as_deref(),
                    Some(SENSITIVE_PATH),
                    "{tool} {path}"
                );
            }
        }
        let normal = decide_with(
            &approver,
            None,
            None,
            Some(&root),
            "read",
            &json!({ "path": "notes.txt" }),
        )
        .await
        .expect("the gate answers");
        assert!(normal.is_none());
        let normal_ls = decide_with(
            &approver,
            None,
            None,
            Some(&root),
            "ls",
            &json!({ "path": "." }),
        )
        .await
        .expect("the gate answers");
        assert!(normal_ls.is_none());
        for path in [
            "control_identity_deadbeef.json",
            "Library/Application Support/ai.cottage.app/control_identity_deadbeef.json",
        ] {
            let decision = decide_with(
                &approver,
                None,
                None,
                Some(&root),
                "read",
                &json!({ "path": path }),
            )
            .await
            .expect("the gate answers")
            .expect("a block");
            assert_eq!(decision.reason.as_deref(), Some(SENSITIVE_PATH), "{path}");
        }
        // An app-managed root is not itself treated as sensitive; only the
        // workspace-relative path decides.
        let app_root = dir
            .path()
            .join("Library/Application Support/ai.cottage.app/agent-workspaces/conv-1");
        std::fs::create_dir_all(&app_root).expect("app root");
        std::fs::write(app_root.join("notes.txt"), "hello").expect("note");
        let app_root = std::fs::canonicalize(&app_root).expect("canonical app root");
        let allowed = decide_with(
            &approver,
            None,
            None,
            Some(&app_root),
            "read",
            &json!({ "path": app_root.join("notes.txt") }),
        )
        .await
        .expect("the gate answers");
        assert!(allowed.is_none());
    }

    #[tokio::test]
    async fn a_call_without_a_string_path_is_blocked_without_asking() {
        let mut fixture = fixture(WINDOW).await;
        let approver = RemoteApprover::new(
            SESSION,
            Arc::clone(&fixture.approvals),
            Arc::new(SessionEvents::new(
                SESSION,
                Arc::clone(&fixture.link),
                Arc::new(RunSignal::default()),
            )),
            WINDOW,
        );
        for (tool, input) in [
            (WRITE_TOOL, json!({ "content": "x" })),
            (EDIT_TOOL, json!({ "path": 7, "edits": [] })),
        ] {
            let decision = decide(&approver, tool, &input)
                .await
                .expect("the gate answers")
                .expect("a block");
            assert!(decision.block);
            assert_eq!(decision.reason.as_deref(), Some(NO_PATH));
        }
        assert!(
            fixture.queue.try_recv().is_err(),
            "a pathless write still asked"
        );
    }

    #[tokio::test]
    async fn a_pathless_write_fails_before_any_card_through_the_registered_agent() {
        let mut fixture = fixture(WINDOW).await;
        fixture
            .faux
            .push_tool_call(WRITE_TOOL, json!({ "content": "x" }));
        fixture.faux.push_text("done");
        finish(fixture.prompt()).await;

        assert!(
            fixture.queue.try_recv().is_err(),
            "a pathless write showed a permission card"
        );
        assert_eq!(
            fixture.approvals.pending_len(),
            0,
            "a pathless write waited"
        );
        assert!(
            std::fs::read_dir(fixture.dir.path())
                .expect("the workspace")
                .next()
                .is_none(),
            "a pathless write created a file"
        );
    }

    #[tokio::test]
    async fn a_long_path_is_capped_at_the_summary_limit() {
        let mut fixture = fixture(WINDOW).await;
        let long_path = "a".repeat(5_000);
        let handle = fixture.write_prompt(&long_path, "x");

        let (request_id, frame) = fixture.permission().await;
        let summary = frame["params"]["event"]["summary"]
            .as_str()
            .expect("a summary");
        let expected: String = long_path.chars().take(SUMMARY_LIMIT).collect();
        assert_eq!(summary, format!("{WRITE_TOOL} {expected}"));
        assert_eq!(
            summary.chars().count(),
            WRITE_TOOL.chars().count() + 1 + SUMMARY_LIMIT,
            "the summary was not capped"
        );
        assert!(fixture.approvals.resolve(&request_id, false));
        finish(handle).await;
    }

    #[tokio::test]
    async fn a_stopped_session_denies_a_waiting_write() {
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");
        let (outbound, _inbound) = mpsc::channel(8);
        let (notifications, mut queue) = mpsc::channel(8);
        let link = Arc::new(Link::new());
        link.attach(
            ModelBridge::new(outbound, BridgeLimits::default()),
            notifications,
        );
        let events = Arc::new(SessionEvents::new(
            session.id(),
            Arc::clone(&link),
            session.signal(),
        ));
        let approver = Arc::new(RemoteApprover::new(
            session.id(),
            session.approvals(),
            events,
            WINDOW,
        ));

        let faux = FauxProvider::with_model(FauxProvider::default_model());
        let models = ModelRegistry::new(Arc::new(StaticKeys::default()));
        models.register_api(&faux.model().api, Arc::new(faux.clone()));
        models.register_models([faux.model()]);
        let workspace = session.workspace();
        let mut options = AgentSessionOptions::new(
            workspace.clone(),
            "Cottage",
            SessionManager::in_memory(workspace.to_string_lossy().into_owned()),
            models,
        );
        options.model = Some(faux.model());
        options.builtin_tools = Some(vec![WRITE_TOOL.to_owned()]);
        options.extensions = vec![Arc::new(RemoteWriteGate::new(approver)) as Arc<dyn Extension>];
        options.settings.retry.base_delay_ms = 1;
        options.ui = Arc::new(NoUi);
        let agent = Arc::new(AgentSession::new(options).await.expect("the agent builds"));

        faux.push_tool_call(WRITE_TOOL, json!({ "path": "stopped.md", "content": "x" }));
        faux.push_text("done");
        let running = tokio::spawn({
            let agent = Arc::clone(&agent);
            async move {
                let _ = agent.prompt("go", PromptOptions::default()).await;
            }
        });

        let frame = tokio::time::timeout(Duration::from_secs(5), queue.recv())
            .await
            .expect("the permission event arrives")
            .expect("a frame");
        let request_id = frame["params"]["event"]["requestId"]
            .as_str()
            .expect("a request id")
            .to_owned();

        // The card is unanswered, so nothing may have reached the file yet.
        assert!(
            !Path::new(&workspace).join("stopped.md").exists(),
            "the file was written before the app answered"
        );
        // A stop denies every waiting confirmation before the session goes.
        assert!(registry.stop(session.id()).is_some());
        tokio::time::timeout(Duration::from_secs(10), running)
            .await
            .expect("the prompt ends")
            .expect("the task joins");

        assert!(!Path::new(&workspace).join("stopped.md").exists());
        assert!(!session.resolve_approval(&request_id, true));
    }

    fn file_rule(id: &str, pattern: &str, effect: Effect) -> Rule {
        Rule {
            id: id.to_owned(),
            scope: Scope::User,
            action: cottage_security::Action::Write,
            pattern: vec![pattern.to_owned()],
            effect,
            note: None,
            created_at: "2026-01-01T00:00:00Z".to_owned(),
        }
    }

    async fn policy_fixture(
        mode: PermissionMode,
        rules: Vec<Rule>,
        workspace_override: Option<std::path::PathBuf>,
    ) -> Fixture {
        let admin = Arc::new(RuleAdmin::in_memory());
        if !rules.is_empty() {
            admin.remember(rules).expect("rules store");
        }
        fixture_with(WINDOW, mode, Some(admin), workspace_override).await
    }

    #[tokio::test]
    async fn full_mode_allows_an_allowed_write_without_asking() {
        let mut fixture = policy_fixture(PermissionMode::Full, Vec::new(), None).await;
        finish(fixture.write_prompt("full.md", "full mode")).await;
        assert_eq!(
            std::fs::read_to_string(fixture.path("full.md")).expect("the file"),
            "full mode"
        );
        assert!(fixture.queue.try_recv().is_err(), "Full mode asked");
        assert_eq!(fixture.approvals.pending_len(), 0);
    }

    #[tokio::test]
    async fn auto_mode_allows_ordinary_writes_but_keeps_user_ask_and_deny_rules() {
        let admin = Arc::new(RuleAdmin::in_memory());
        admin
            .remember(vec![
                file_rule("ask-ask", "ask.md", Effect::Ask),
                file_rule("ask-deny", "deny.md", Effect::Deny),
            ])
            .expect("rules store");
        let mut fixture =
            fixture_with(WINDOW, PermissionMode::Auto, Some(Arc::clone(&admin)), None).await;

        finish(fixture.write_prompt("auto.md", "auto mode")).await;
        assert_eq!(
            std::fs::read_to_string(fixture.path("auto.md")).expect("the file"),
            "auto mode"
        );
        assert!(
            fixture.queue.try_recv().is_err(),
            "Auto asked for a plain write"
        );

        // A user Ask rule still asks even in Auto.
        let handle = fixture.write_prompt("ask.md", "must ask");
        let (request_id, _frame) = fixture.permission().await;
        assert!(!fixture.path("ask.md").exists());
        assert!(fixture.approvals.resolve(&request_id, false));
        finish(handle).await;
        assert!(!fixture.path("ask.md").exists());

        // A user Deny rule never reaches the approver.
        finish(fixture.write_prompt("deny.md", "blocked")).await;
        assert!(!fixture.path("deny.md").exists());
        assert!(fixture.queue.try_recv().is_err(), "a denied write asked");
    }

    #[tokio::test]
    async fn auto_and_full_modes_still_block_denied_workspace_and_oversized_writes() {
        let dir = tempfile::tempdir().expect("workspace");
        let root = std::fs::canonicalize(dir.path()).expect("canonical root");
        let admin = Arc::new(RuleAdmin::in_memory());
        admin
            .remember(vec![file_rule("deny-secret", "secret.md", Effect::Deny)])
            .expect("rules store");
        let (link, mut queue) = test_link();
        let events = Arc::new(SessionEvents::new(
            SESSION,
            Arc::clone(&link),
            Arc::new(RunSignal::default()),
        ));
        let approver = RemoteApprover::new(SESSION, Approvals::new(), events, WINDOW);
        for mode in [PermissionMode::Auto, PermissionMode::Full] {
            let permission = Arc::new(PermissionModeCell::new(mode));
            let secret = decide_with(
                &approver,
                Some(permission.as_ref()),
                Some(&admin),
                Some(&root),
                WRITE_TOOL,
                &json!({ "path": "secret.md", "content": "no" }),
            )
            .await
            .expect("the gate answers")
            .expect("a block");
            assert_eq!(secret.reason.as_deref(), Some(DENIED), "{mode:?}");

            let outside = decide_with(
                &approver,
                Some(permission.as_ref()),
                Some(&admin),
                Some(&root),
                WRITE_TOOL,
                &json!({ "path": "../escape.md", "content": "no" }),
            )
            .await
            .expect("the gate answers")
            .expect("a block");
            assert_eq!(
                outside.reason.as_deref(),
                Some(OUTSIDE_WORKSPACE),
                "{mode:?}"
            );

            let oversized = "x".repeat(MAX_WRITE_BYTES + 1);
            let large = decide_with(
                &approver,
                Some(permission.as_ref()),
                Some(&admin),
                Some(&root),
                WRITE_TOOL,
                &json!({ "path": "large.md", "content": oversized }),
            )
            .await
            .expect("the gate answers")
            .expect("a block");
            assert_eq!(large.reason.as_deref(), Some(TOO_LARGE), "{mode:?}");
        }
        assert!(queue.try_recv().is_err(), "a blocked write asked the app");
    }

    #[tokio::test]
    async fn a_pending_card_is_untouched_when_the_live_mode_changes() {
        let mut fixture = policy_fixture(PermissionMode::Ask, Vec::new(), None).await;
        let handle = fixture.write_prompt("pending.md", "still waits");
        let (request_id, _frame) = fixture.permission().await;

        // The mode moves to Full while the card is open: the card is still
        // resolved by its own answer, and a denial still blocks this write.
        fixture.permission.set(PermissionMode::Full);
        assert_eq!(fixture.approvals.pending_len(), 1);
        assert!(fixture.approvals.resolve(&request_id, false));
        finish(handle).await;
        assert!(!fixture.path("pending.md").exists());

        // The next call sees Full and runs without a card.
        finish(fixture.write_prompt("next.md", "next call")).await;
        assert_eq!(
            std::fs::read_to_string(fixture.path("next.md")).expect("the file"),
            "next call"
        );
        assert!(fixture.queue.try_recv().is_err());
    }

    #[tokio::test]
    async fn full_mode_blocks_a_write_outside_the_workspace_or_above_the_cap() {
        let dir = tempfile::tempdir().expect("workspace");
        let root = std::fs::canonicalize(dir.path()).expect("canonical root");
        let admin = Arc::new(RuleAdmin::in_memory());
        let permission = Arc::new(PermissionModeCell::new(PermissionMode::Full));
        let (link, mut queue) = test_link();
        let events = Arc::new(SessionEvents::new(
            SESSION,
            Arc::clone(&link),
            Arc::new(RunSignal::default()),
        ));
        let approver = RemoteApprover::new(SESSION, Approvals::new(), events, WINDOW);
        let outside = decide_with(
            &approver,
            Some(permission.as_ref()),
            Some(&admin),
            Some(&root),
            WRITE_TOOL,
            &json!({ "path": "../outside.md", "content": "no" }),
        )
        .await
        .expect("the gate answers")
        .expect("a block");
        assert_eq!(outside.reason.as_deref(), Some(OUTSIDE_WORKSPACE));
        let oversized = "x".repeat(MAX_WRITE_BYTES + 1);
        let large = decide_with(
            &approver,
            Some(permission.as_ref()),
            Some(&admin),
            Some(&root),
            WRITE_TOOL,
            &json!({ "path": "large.md", "content": oversized }),
        )
        .await
        .expect("the gate answers")
        .expect("a block");
        assert_eq!(large.reason.as_deref(), Some(TOO_LARGE));
        assert!(queue.try_recv().is_err());
    }

    #[tokio::test]
    async fn malformed_write_arguments_still_block_in_full_mode() {
        let mut fixture = policy_fixture(PermissionMode::Full, Vec::new(), None).await;
        fixture
            .faux
            .push_tool_call(WRITE_TOOL, json!({ "path": "malformed.md" }));
        fixture.faux.push_text("done");
        finish(fixture.prompt()).await;
        assert!(!fixture.path("malformed.md").exists());
        assert!(fixture.queue.try_recv().is_err());
    }
}
