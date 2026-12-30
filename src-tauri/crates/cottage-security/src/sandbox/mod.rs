//! Sandbox capability detection, command wrapping, and the bounded runner.

use std::path::{Path, PathBuf};

use crate::workspace::{account_home, validate_temp_root, validate_workspace_root, WorkspaceError};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
mod run;

pub use run::{
    run, run_cancellable, run_cancellable_tracked, ChildGroup, ChildGroupGuard, RunOutput,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SandboxKind {
    Seatbelt,
    Bwrap,
    Landlock,
    None,
}

impl SandboxKind {
    /// The stable lower-case name a receipt carries.
    pub fn label(self) -> &'static str {
        match self {
            Self::Seatbelt => "seatbelt",
            Self::Bwrap => "bwrap",
            Self::Landlock => "landlock",
            Self::None => "none",
        }
    }
}

#[derive(Debug, Clone)]
pub struct SandboxCapability {
    pub kind: SandboxKind,
    pub filesystem_only: bool,
    pub no_network: bool,
    pub detail: String,
}

#[derive(Debug, Clone)]
pub struct SandboxSpec {
    pub workspace: PathBuf,
    pub cwd: PathBuf,
    pub temp_root: PathBuf,
    pub network: bool,
    pub allow_unsandboxed: bool,
}

#[derive(Debug, Clone)]
pub struct WrappedCommand {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: PathBuf,
    pub workspace: PathBuf,
    pub temp_root: PathBuf,
    pub kind: SandboxKind,
    pub filesystem_only: bool,
}

#[derive(Debug)]
pub enum SandboxError {
    Unsupported(String),
    Unavailable(String),
    InvalidWorkspace(WorkspaceError),
    InvalidTempRoot(WorkspaceError),
    Spawn(std::io::Error),
    Timeout(std::time::Duration),
    Cancelled,
}

impl std::fmt::Display for SandboxError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unsupported(detail) => write!(f, "sandbox unsupported: {detail}"),
            Self::Unavailable(detail) => write!(f, "sandbox unavailable: {detail}"),
            Self::InvalidWorkspace(err) => write!(f, "invalid workspace: {err}"),
            Self::InvalidTempRoot(err) => write!(f, "invalid temp root: {err}"),
            Self::Spawn(err) => write!(f, "sandboxed command could not start: {err}"),
            Self::Timeout(timeout) => write!(
                f,
                "sandboxed command exceeded its {} ms timeout",
                timeout.as_millis()
            ),
            Self::Cancelled => write!(f, "sandboxed command was cancelled"),
        }
    }
}

impl std::error::Error for SandboxError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::InvalidWorkspace(err) | Self::InvalidTempRoot(err) => Some(err),
            Self::Spawn(err) => Some(err),
            _ => None,
        }
    }
}

/// Reports the sandbox backend available on this machine.
pub fn detect() -> SandboxCapability {
    #[cfg(target_os = "macos")]
    {
        macos::detect()
    }
    #[cfg(target_os = "linux")]
    {
        linux::detect()
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        SandboxCapability {
            kind: SandboxKind::None,
            filesystem_only: false,
            no_network: false,
            detail: "no sandbox backend for this platform".to_string(),
        }
    }
}

/// Wraps `command` in the backend this machine reports.
pub fn wrap(spec: &SandboxSpec, command: &str) -> Result<WrappedCommand, SandboxError> {
    wrap_with_kind(detect().kind, spec, command)
}

/// Wraps `command` for an explicit backend.
///
/// Exposed so the unsandboxed refusal can be tested on a machine that has a
/// sandbox, and so a caller that already detected the backend does not probe
/// twice.
#[doc(hidden)]
pub fn wrap_with_kind(
    kind: SandboxKind,
    spec: &SandboxSpec,
    command: &str,
) -> Result<WrappedCommand, SandboxError> {
    // Every backend sees the same canonical roots. Validation runs before the
    // dispatch so a Linux backend cannot skip a check the macOS profile makes.
    let workspace =
        validate_workspace_root(&spec.workspace).map_err(SandboxError::InvalidWorkspace)?;
    let temp_root =
        validate_temp_root(&spec.temp_root, &workspace).map_err(SandboxError::InvalidTempRoot)?;
    if spec.network {
        return Err(SandboxError::Unsupported(
            "network access is not implemented in this lane; the sandbox always denies it"
                .to_string(),
        ));
    }
    match kind {
        #[cfg(target_os = "macos")]
        SandboxKind::Seatbelt => macos::wrap(spec, &workspace, &temp_root, command),
        #[cfg(not(target_os = "macos"))]
        SandboxKind::Seatbelt => Err(SandboxError::Unsupported(
            "Seatbelt is only available on macOS".to_string(),
        )),
        #[cfg(target_os = "linux")]
        SandboxKind::Bwrap | SandboxKind::Landlock => {
            linux::wrap(kind, spec, &workspace, &temp_root, command)
        }
        #[cfg(not(target_os = "linux"))]
        SandboxKind::Bwrap | SandboxKind::Landlock => Err(SandboxError::Unsupported(format!(
            "{kind:?} execution is not implemented on this platform yet"
        ))),
        SandboxKind::None => unsandboxed(spec, &workspace, command),
    }
}

/// Raw shell with no isolation. The caller must label the session.
fn unsandboxed(
    spec: &SandboxSpec,
    workspace: &Path,
    command: &str,
) -> Result<WrappedCommand, SandboxError> {
    if !spec.allow_unsandboxed {
        return Err(SandboxError::Unavailable(
            "no sandbox is available; set allow_unsandboxed to run without isolation".to_string(),
        ));
    }
    // Linux hosts are not guaranteed to carry bash. The unsandboxed fallback is
    // outside the sandbox seam's guarantee either way.
    let program = if cfg!(target_os = "linux") {
        "/bin/sh"
    } else {
        "/bin/bash"
    };
    Ok(WrappedCommand {
        program: PathBuf::from(program),
        args: vec!["-lc".to_string(), command.to_string()],
        env: Vec::new(),
        cwd: spec.cwd.clone(),
        workspace: workspace.to_path_buf(),
        temp_root: spec.temp_root.clone(),
        kind: SandboxKind::None,
        filesystem_only: false,
    })
}

#[cfg(target_os = "macos")]
pub(crate) fn shell_path() -> String {
    "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin".to_string()
}

#[cfg(target_os = "linux")]
pub(crate) fn shell_path() -> String {
    let mut dirs = Vec::new();
    // The sandbox binds these per-user tool directories read-only, so PATH may
    // advertise them. Only existing directories are listed.
    if let Some(home) = account_home() {
        for rel in [".cargo/bin", ".local/bin"] {
            let dir = home.join(rel);
            if dir.is_dir() {
                dirs.push(dir.to_string_lossy().into_owned());
            }
        }
    }
    for dir in [
        "/usr/local/cargo/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ] {
        if Path::new(dir).is_dir() {
            dirs.push(dir.to_string());
        }
    }
    dirs.join(":")
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn shell_path() -> String {
    std::env::var("PATH").unwrap_or_default()
}

/// Environment every wrapped command receives before `wrapped.env` overrides.
pub(crate) fn base_env() -> Vec<(String, String)> {
    let mut home = account_home().or_else(|| std::env::var_os("HOME").map(PathBuf::from));
    #[cfg(target_os = "linux")]
    let path = shell_path();
    #[cfg(not(target_os = "linux"))]
    let path = {
        let mut path = shell_path();
        if let Some(dir) = home.as_ref().map(|home| home.join(".cargo/bin")) {
            if dir.is_dir() {
                path = format!("{}:{}", dir.display(), path);
            }
        }
        path
    };
    let mut env = vec![
        ("PATH".to_string(), path),
        ("LANG".to_string(), "C.UTF-8".to_string()),
    ];
    if let Some(home) = home.take() {
        env.push(("HOME".to_string(), home.to_string_lossy().into_owned()));
    }
    env
}
