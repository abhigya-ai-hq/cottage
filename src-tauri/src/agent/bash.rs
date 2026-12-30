//! Whether this session may run local bash, and the private temp root it gets.
//!
//! Bash stays off until the person turns on the "Shell commands" switch in
//! the composer's approval popover, and even then only on a desktop platform
//! with an attached workspace and a detected sandbox. The check is deliberately
//! conservative: an unsandboxed command is never registered, and a workspace
//! policy fallback disables bash for the session instead of running it outside
//! the workspace descriptor.
//!
//! The temp root lives under the system temp directory, never in app data: the
//! sandbox refuses a temp root inside the home, and the workspace validator
//! rejects one that overlaps the workspace.

use std::path::{Path, PathBuf};

/// The confirmation timeout, matching the file gate's permission timeout.
pub const APPROVAL_TIMEOUT_MS: u64 = 120_000;

/// The base directory every session's bash temp root is created under.
const TEMP_BASE: &str = "cottage-agent";

/// True on a desktop platform that has the sandbox seam. Windows and the phone
/// builds keep bash off even if the setting is on.
fn platform_supports_bash() -> bool {
    cfg!(all(
        unix,
        not(target_os = "ios"),
        not(target_os = "android")
    ))
}

fn sandbox_available() -> bool {
    cottage_security::sandbox::detect().kind != cottage_security::SandboxKind::None
}

/// The complete decision, with every input explicit so a test never depends on
/// the host's sandbox or saved setting.
fn check(
    platform: bool,
    requested: bool,
    workspace_attached: bool,
    sandboxed: bool,
) -> Result<(), &'static str> {
    if !platform {
        return Err("this platform does not support sandboxed bash");
    }
    if !requested {
        return Err("local shell commands are off in the composer");
    }
    if !workspace_attached {
        return Err("the workspace could not be opened");
    }
    if !sandboxed {
        return Err("no sandbox backend is available");
    }
    Ok(())
}

/// Whether the session may register the sandboxed bash tool.
pub fn local_bash_enabled(workspace_attached: bool, requested: bool) -> bool {
    check(
        platform_supports_bash(),
        requested,
        workspace_attached,
        sandbox_available(),
    )
    .is_ok()
}

/// Whether this host can prepare the sandboxed bash tool at all, ignoring the
/// saved preference. The tool is registered (inactive) when this is true so a
/// later switch-on applies live to the running session.
pub fn local_bash_available(workspace_attached: bool) -> bool {
    platform_supports_bash() && workspace_attached && sandbox_available()
}

/// The warning text for a preference that is on but could not be honoured, or
/// `None` when it is off (no warning is due: off is the default, not a fault).
pub fn unavailable_reason(workspace_attached: bool, requested: bool) -> Option<&'static str> {
    if !requested {
        return None;
    }
    check(
        platform_supports_bash(),
        requested,
        workspace_attached,
        sandbox_available(),
    )
    .err()
}

/// Create the session's private bash temp root and return it.
///
/// A stale directory for the same key is removed first, so a crash cannot
/// leave files a new run would inherit. Callers key this by conversation and
/// live session id, so two sessions never share a root. The path is canonical,
/// mode `0700`, and validated against the workspace and the home directory.
pub fn bash_temp_root(conversation_id: &str, workspace: &Path) -> Result<PathBuf, String> {
    let base = std::env::temp_dir().join(TEMP_BASE);
    std::fs::create_dir_all(&base)
        .map_err(|error| format!("could not create '{}': {error}", base.display()))?;
    restrict(&base)?;

    let root = base.join(sanitize(conversation_id));
    match std::fs::remove_dir_all(&root) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!("could not clear '{}': {error}", root.display()));
        }
    }
    std::fs::create_dir(&root)
        .map_err(|error| format!("could not create '{}': {error}", root.display()))?;
    restrict(&root)?;

    cottage_security::validate_temp_root(&root, workspace).map_err(|error| error.to_string())
}

/// Remove a session's temp root, if it had one.
pub fn remove_temp_root(root: Option<&Path>) {
    let Some(root) = root else {
        return;
    };
    if let Err(error) = std::fs::remove_dir_all(root) {
        if error.kind() != std::io::ErrorKind::NotFound {
            log::warn!("Could not remove the agent bash temp root: {error}");
        }
    }
}

/// A conversation id is already restricted, but the filesystem name is built
/// from the same characters explicitly so a future caller cannot escape.
fn sanitize(conversation_id: &str) -> String {
    let mut name: String = conversation_id
        .chars()
        .take(128)
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-') {
                character
            } else {
                '_'
            }
        })
        .collect();
    if name.is_empty() || name == "." || name == ".." {
        name = "session".to_string();
    }
    name
}

/// Restrict the directory to its owner on Unix.
fn restrict(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let permissions = std::fs::Permissions::from_mode(0o700);
        std::fs::set_permissions(path, permissions)
            .map_err(|error| format!("could not restrict '{}': {error}", path.display()))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/// The approval sheet for a command the policy cannot decide on its own.
///
/// The dialog carries the call's own cancellation token, so closing it or
/// pressing Stop aborts the wait and the command.
#[cfg(unix)]
pub struct TauriShellApprover {
    ui: std::sync::Arc<dyn pi_coding_agent::extensions::ExtensionUi>,
}

#[cfg(unix)]
impl TauriShellApprover {
    pub fn new(ui: std::sync::Arc<dyn pi_coding_agent::extensions::ExtensionUi>) -> Self {
        Self { ui }
    }
}

#[cfg(unix)]
#[async_trait::async_trait]
impl cottage_runtime::ShellApprover for TauriShellApprover {
    async fn approve(&self, request: cottage_runtime::ShellApprovalRequest) -> bool {
        let dialog = pi_coding_agent::extensions::DialogOptions {
            cancel: Some(request.cancel.clone()),
            timeout_ms: Some(APPROVAL_TIMEOUT_MS),
        };
        let message = format!("{}\n\n{}", request.reason, request.command);
        self.ui.confirm("Run command?", &message, &dialog).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_condition_is_required_and_off_is_the_default() {
        assert!(check(true, true, true, true).is_ok());
        assert!(!local_bash_enabled(true, false), "off by default");

        for (platform, requested, attached, sandboxed) in [
            (false, true, true, true),
            (true, false, true, true),
            (true, true, false, true),
            (true, true, true, false),
        ] {
            assert!(
                check(platform, requested, attached, sandboxed).is_err(),
                "platform={platform} requested={requested} attached={attached} sandboxed={sandboxed} must not enable bash"
            );
        }
    }

    #[test]
    fn only_a_requested_but_unsatisfied_preference_warns() {
        assert_eq!(unavailable_reason(true, false), None, "off is silent");
        assert!(
            unavailable_reason(false, true).is_some(),
            "a requested preference without a descriptor warns"
        );

        let supported = platform_supports_bash() && sandbox_available();
        assert_eq!(
            unavailable_reason(true, true).is_none(),
            supported,
            "a requested preference warns only when the host cannot honour it"
        );
    }

    #[test]
    fn the_temp_root_is_under_the_system_temp_dir_and_private() {
        let workspace = tempfile::tempdir().unwrap();
        let root =
            bash_temp_root("conversation-temp", workspace.path()).expect("the root is created");

        let system_temp = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        assert!(root.starts_with(&system_temp), "{}", root.display());
        assert!(!root.starts_with(workspace.path()));
        assert!(root.is_dir());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&root).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700, "the temp root is private");
        }

        remove_temp_root(Some(&root));
        assert!(!root.exists(), "cleanup removes the temp root");
    }

    #[test]
    fn a_stale_root_for_the_same_conversation_is_replaced() {
        let workspace = tempfile::tempdir().unwrap();
        let first =
            bash_temp_root("conversation-stale", workspace.path()).expect("the root is created");
        std::fs::write(first.join("stale.txt"), "old").unwrap();

        let second =
            bash_temp_root("conversation-stale", workspace.path()).expect("the root is recreated");
        assert_eq!(first, second);
        assert!(
            !second.join("stale.txt").exists(),
            "a stale directory is removed before creation"
        );

        remove_temp_root(Some(&second));
    }

    #[test]
    fn a_conversation_id_is_sanitized_into_one_path_component() {
        assert_eq!(sanitize("plain-id_1.0"), "plain-id_1.0");
        assert_eq!(sanitize("a/b c"), "a_b_c");
        assert_eq!(sanitize(""), "session");
        assert_eq!(sanitize("."), "session");
        assert_eq!(sanitize(".."), "session");
    }

    /// One approval sheet, answered by the test and recorded so the dialog
    /// options can be read back.
    #[cfg(unix)]
    struct ApproverUi {
        answer: bool,
        close_the_dialog: bool,
        seen: std::sync::Mutex<Option<pi_coding_agent::extensions::DialogOptions>>,
        seen_title: std::sync::Mutex<Option<String>>,
        seen_message: std::sync::Mutex<Option<String>>,
    }

    #[cfg(unix)]
    impl ApproverUi {
        fn new(answer: bool, close_the_dialog: bool) -> std::sync::Arc<Self> {
            std::sync::Arc::new(Self {
                answer,
                close_the_dialog,
                seen: std::sync::Mutex::new(None),
                seen_title: std::sync::Mutex::new(None),
                seen_message: std::sync::Mutex::new(None),
            })
        }
    }

    #[cfg(unix)]
    #[async_trait::async_trait]
    impl pi_coding_agent::extensions::ExtensionUi for ApproverUi {
        fn has_ui(&self) -> bool {
            true
        }

        async fn confirm(
            &self,
            title: &str,
            message: &str,
            dialog: &pi_coding_agent::extensions::DialogOptions,
        ) -> bool {
            *self.seen.lock().unwrap() = Some(dialog.clone());
            *self.seen_title.lock().unwrap() = Some(title.to_string());
            *self.seen_message.lock().unwrap() = Some(message.to_string());
            if self.close_the_dialog {
                // Closing the sheet is the same signal the webview sends when
                // the reader dismisses it: the call's token fires.
                if let Some(cancel) = &dialog.cancel {
                    cancel.cancel();
                }
            }
            self.answer
        }
    }

    #[cfg(unix)]
    async fn approve_with(
        request_cancel: tokio_util::sync::CancellationToken,
        ui: std::sync::Arc<ApproverUi>,
    ) -> bool {
        use cottage_runtime::ShellApprover;
        let approver = TauriShellApprover::new(ui);
        approver
            .approve(cottage_runtime::ShellApprovalRequest {
                command: "npm run build".to_string(),
                cwd: PathBuf::from("/tmp"),
                reason: "no matching rule".to_string(),
                cancel: request_cancel,
            })
            .await
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_approval_dialog_carries_the_command_and_the_run_timeout() {
        let ui = ApproverUi::new(true, false);
        let cancel = tokio_util::sync::CancellationToken::new();
        let approved = approve_with(cancel.clone(), ui.clone()).await;

        assert!(approved, "an accepting sheet approves the command");
        let dialog = ui.seen.lock().unwrap().clone().expect("a dialog was shown");
        assert_eq!(
            dialog.timeout_ms,
            Some(APPROVAL_TIMEOUT_MS),
            "the sheet closes after the same 120 s as a permission"
        );
        assert_eq!(
            dialog.cancel.as_ref().map(|token| token.is_cancelled()),
            Some(false),
            "the call's own token reaches the sheet"
        );
        assert_eq!(
            ui.seen_title.lock().unwrap().as_deref(),
            Some("Run command?")
        );
        let message = ui.seen_message.lock().unwrap().clone().unwrap();
        assert!(message.contains("no matching rule"), "{message}");
        assert!(message.contains("npm run build"), "{message}");
        assert!(!cancel.is_cancelled());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_denied_sheet_does_not_approve_the_command() {
        let ui = ApproverUi::new(false, false);
        let approved = approve_with(tokio_util::sync::CancellationToken::new(), ui).await;
        assert!(!approved, "a refusal must not run the command");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn closing_the_sheet_cancels_the_call_and_does_not_approve() {
        // Closing the dialog fires the token the runtime gave the call, so the
        // outer `tokio::select!` in `SandboxedBashOperations::exec` returns
        // `Aborted` before anything is spawned. The no-spawn guarantee itself
        // is pinned in `tests/bash_operations.rs`.
        let ui = ApproverUi::new(false, true);
        let cancel = tokio_util::sync::CancellationToken::new();
        let approved = approve_with(cancel.clone(), ui).await;

        assert!(!approved);
        assert!(
            cancel.is_cancelled(),
            "the sheet's token is the call's token"
        );
    }
}
