//! Pi's file tools and bash tool, executed behind the workspace gate and the
//! sandbox seam.
//!
//! [`WorkspaceOperations`] implements the six operation seams Pi's file tools
//! expose. Every access goes through [`cottage_security::WorkspaceFs`]: a path
//! is opened by descriptor, one component at a time, with no symlink followed.
//! Nothing here calls `std::fs`, `tokio::fs`, or `Path::exists` for a path Pi
//! supplied, so a link swapped between the model's request and the open is
//! refused rather than raced.
//!
//! [`SandboxedBashOperations`] implements Pi's `BashOperations`. A command is
//! parsed, evaluated against the rule store, approved when the policy asks, and
//! run only inside the sandbox seam, with a bounded timeout and cancellation.
//!
//! The crate is platform-neutral and has no Tauri dependency. `WorkspaceFs` is
//! a Unix descriptor API, so the operations exist only under `#[cfg(unix)]`; on
//! other targets [`unsupported`] is compiled instead, which offers none. The
//! app wires the operations only on Unix.

#[cfg(unix)]
mod bash_ops;
#[cfg(unix)]
mod find;
mod receipt;
#[cfg(unix)]
mod workspace_ops;

#[cfg(unix)]
pub use bash_ops::{SandboxedBashOperations, ShellApprovalRequest, ShellApprover};
pub use receipt::{ReceiptDecision, ReceiptSink, SharedReceiptSink, ShellReceipt};
#[cfg(unix)]
pub use workspace_ops::{WorkspaceOperations, MAX_READ_BYTES};

#[cfg(not(unix))]
pub mod unsupported;

#[cfg(unix)]
use std::io;
#[cfg(unix)]
use std::path::{Component, Path};
#[cfg(unix)]
use std::sync::Arc;

/// Installs workspace operations on all six of Pi's file tools.
///
/// One [`cottage_security::WorkspaceFs`] is shared by every tool, so a path the
/// model asks for is opened through the same descriptor by `read`, `write`,
/// `edit`, `ls`, `find`, and `grep`.
///
/// On failure `options` is left untouched, so Pi's default local operations
/// are never installed by this function. The error is returned unflattened;
/// callers must fail closed rather than continue with unconfined file tools.
#[cfg(unix)]
pub fn attach(
    options: &mut pi_coding_agent::tools::ToolsOptions,
    workspace: &Path,
) -> Result<(), cottage_security::WorkspaceError> {
    attach_with(options, workspace).map(|_| ())
}

/// Installs the same operations and returns the descriptor they share.
///
/// The caller keeps the [`cottage_security::WorkspaceFs`] so the sandboxed bash
/// tool runs under the one workspace descriptor the file tools already use,
/// rather than opening a second one.
#[cfg(unix)]
pub fn attach_with(
    options: &mut pi_coding_agent::tools::ToolsOptions,
    workspace: &Path,
) -> Result<Arc<cottage_security::WorkspaceFs>, cottage_security::WorkspaceError> {
    attach_with_roots(options, workspace, &[])
}

/// Installs the operations for a workspace with configured app-managed parents.
#[cfg(unix)]
pub fn attach_with_roots(
    options: &mut pi_coding_agent::tools::ToolsOptions,
    workspace: &Path,
    app_roots: &[std::path::PathBuf],
) -> Result<Arc<cottage_security::WorkspaceFs>, cottage_security::WorkspaceError> {
    let fs = Arc::new(cottage_security::WorkspaceFs::open_with_app_roots(
        workspace, app_roots,
    )?);
    let operations = Arc::new(WorkspaceOperations::new(fs.clone()));
    options.read.operations = Some(operations.clone());
    options.write.operations = Some(operations.clone());
    options.edit.operations = Some(operations.clone());
    options.ls.operations = Some(operations.clone());
    options.find.operations = Some(operations.clone());
    options.grep.operations = Some(operations);
    Ok(fs)
}

/// True when the descriptor refused the root or path on policy grounds.
#[cfg(unix)]
pub fn is_policy_refusal(error: &cottage_security::WorkspaceError) -> bool {
    matches!(
        error,
        cottage_security::WorkspaceError::FilesystemRoot
            | cottage_security::WorkspaceError::ForbiddenRoot(_)
            | cottage_security::WorkspaceError::SensitivePath(_)
            | cottage_security::WorkspaceError::HomeDirectory(_)
            | cottage_security::WorkspaceError::AboveHome { .. }
    )
}

/// True when a workspace-relative path names the root itself.
#[cfg(unix)]
pub(crate) fn is_root_relative(path: &Path) -> bool {
    path.components()
        .all(|component| matches!(component, Component::CurDir))
}

/// Maps a workspace failure onto the I/O error Pi's tools report.
#[cfg(unix)]
pub(crate) fn to_io(error: cottage_security::WorkspaceError) -> io::Error {
    use cottage_security::WorkspaceError;

    let message = error.to_string();
    let kind = match &error {
        // A shape the descriptor refuses is either an escape attempt or a
        // symlink on the way: neither is a path the session may reach.
        WorkspaceError::InvalidPath(_)
        | WorkspaceError::SymlinkRefused(_)
        | WorkspaceError::SensitivePath(_)
        | WorkspaceError::ForbiddenRoot(_) => io::ErrorKind::PermissionDenied,
        WorkspaceError::NotFound(_) => io::ErrorKind::NotFound,
        WorkspaceError::NotADirectory(_) => io::ErrorKind::NotADirectory,
        // A file the account cannot write is a permission error, not an opaque
        // failure: an edit probe should say so before the read.
        WorkspaceError::Io { source, .. } if source.kind() == io::ErrorKind::PermissionDenied => {
            io::ErrorKind::PermissionDenied
        }
        _ => io::ErrorKind::Other,
    };
    io::Error::new(kind, message)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn all_operations_set(options: &pi_coding_agent::tools::ToolsOptions) -> bool {
        options.read.operations.is_some()
            && options.write.operations.is_some()
            && options.edit.operations.is_some()
            && options.ls.operations.is_some()
            && options.find.operations.is_some()
            && options.grep.operations.is_some()
    }

    #[test]
    fn attach_with_shares_one_descriptor_with_all_six_file_tools() {
        let workspace = tempfile::tempdir().unwrap();
        let mut options = pi_coding_agent::tools::ToolsOptions::default();

        let fs = attach_with(&mut options, workspace.path()).expect("the workspace opens");

        assert!(all_operations_set(&options));
        // One handle here and one inside the one `WorkspaceOperations` all six
        // tools share. A second descriptor, or one per tool, would raise this.
        assert_eq!(Arc::strong_count(&fs), 2);
        assert_eq!(fs.root(), std::fs::canonicalize(workspace.path()).unwrap());
    }

    #[test]
    fn the_home_workspace_is_refused() {
        let home = cottage_security::account_home().expect("the account has a home");
        let mut options = pi_coding_agent::tools::ToolsOptions::default();

        assert!(attach_with(&mut options, &home).is_err());
        assert!(!all_operations_set(&options));
    }

    #[test]
    fn attach_keeps_the_old_result_shape_for_existing_callers() {
        let workspace = tempfile::tempdir().unwrap();
        let mut options = pi_coding_agent::tools::ToolsOptions::default();

        assert!(attach(&mut options, workspace.path()).is_ok());
        assert!(all_operations_set(&options));
    }
}
