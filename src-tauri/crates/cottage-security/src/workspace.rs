//! Workspace-root and temp-root policy for sandboxed agent sessions.
//!
//! A workspace root must be a specific project directory. The file-system
//! root, the account home and its ancestors, system directories, application
//! data and credential directories, relative paths, and traversal paths are
//! refused. The app-managed leaf directories under `.cottage/workspaces` and
//! the desktop data directory's `agent-workspaces` are the one narrow
//! exception. Temp roots keep their narrower policy so a sandboxed command
//! cannot be given an extra grant over the account home or the workspace.

use std::fmt;
use std::io;
use std::path::{Component, Path, PathBuf};

#[cfg(unix)]
use std::ffi::{CString, OsStr, OsString};
#[cfg(unix)]
use std::fs::File;
#[cfg(unix)]
use std::os::fd::{AsFd, AsRawFd, FromRawFd};
#[cfg(unix)]
use std::os::unix::ffi::OsStrExt;

#[cfg(unix)]
use cap_std::fs::Dir;

#[derive(Debug)]
pub enum WorkspaceError {
    CannotResolve {
        path: PathBuf,
        source: std::io::Error,
    },
    NotADirectory(PathBuf),
    FilesystemRoot,
    /// A system directory, a broad root, or a credential directory used as root.
    ForbiddenRoot(PathBuf),
    /// A credential, keychain, browser profile, or private configuration path.
    SensitivePath(PathBuf),
    HomeDirectory(PathBuf),
    AboveHome {
        path: PathBuf,
        home: PathBuf,
    },
    InsideHome {
        path: PathBuf,
        home: PathBuf,
    },
    WorkspaceOverlap {
        path: PathBuf,
        workspace: PathBuf,
    },
    HomeUnavailable,
    /// The path is not a plain workspace-relative path.
    InvalidPath(PathBuf),
    /// The path crosses a symlink or leaves the workspace.
    SymlinkRefused(PathBuf),
    /// The path does not exist under the workspace root.
    NotFound(PathBuf),
    /// An I/O failure that does not name a resolved outside path.
    Io {
        path: PathBuf,
        source: io::Error,
    },
}

impl fmt::Display for WorkspaceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::CannotResolve { path, source } => {
                write!(f, "path '{}' cannot be resolved: {source}", path.display())
            }
            Self::NotADirectory(path) => {
                write!(f, "path '{}' is not a directory", path.display())
            }
            Self::FilesystemRoot => {
                write!(f, "path must not be the file-system root '/'")
            }
            Self::ForbiddenRoot(path) => write!(
                f,
                "path '{}' is a system, broad, or credential directory",
                path.display()
            ),
            Self::SensitivePath(path) => write!(
                f,
                "path '{}' names credentials, private configuration, a keychain, or a browser profile",
                path.display()
            ),
            Self::HomeDirectory(home) => {
                write!(f, "path must not be the account home '{}'", home.display())
            }
            Self::AboveHome { path, home } => write!(
                f,
                "path '{}' is an ancestor of the account home '{}'",
                path.display(),
                home.display()
            ),
            Self::InsideHome { path, home } => write!(
                f,
                "path '{}' is inside the account home '{}'",
                path.display(),
                home.display()
            ),
            Self::WorkspaceOverlap { path, workspace } => write!(
                f,
                "temp root '{}' is the workspace '{}' or an ancestor of it",
                path.display(),
                workspace.display()
            ),
            Self::HomeUnavailable => {
                write!(f, "the account home directory could not be determined")
            }
            Self::InvalidPath(path) => write!(
                f,
                "path '{}' is not a workspace-relative path",
                path.display()
            ),
            Self::SymlinkRefused(path) => write!(
                f,
                "path '{}' crosses a symlink or escapes the workspace",
                path.display()
            ),
            Self::NotFound(path) => {
                write!(
                    f,
                    "path '{}' does not exist in the workspace",
                    path.display()
                )
            }
            Self::Io { path, source } => {
                write!(f, "path '{}' could not be opened: {source}", path.display())
            }
        }
    }
}

impl std::error::Error for WorkspaceError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::CannotResolve { source, .. } | Self::Io { source, .. } => Some(source),
            _ => None,
        }
    }
}

/// Canonicalizes `path` and requires it to be an existing, specific directory.
pub fn validate_workspace_root(path: &Path) -> Result<PathBuf, WorkspaceError> {
    validate_workspace_root_with_app_roots(path, &[])
}

/// Validates a workspace root with explicit app-managed workspace parents
/// configured by the embedding app or daemon.
pub fn validate_workspace_root_with_app_roots(
    path: &Path,
    configured_roots: &[PathBuf],
) -> Result<PathBuf, WorkspaceError> {
    if !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(WorkspaceError::ForbiddenRoot(path.to_path_buf()));
    }
    let canonical = canonical_directory(path)?;
    if canonical.parent().is_none() || canonical == Path::new("/") {
        return Err(WorkspaceError::FilesystemRoot);
    }
    if let Ok(home) = canonical_home() {
        if same_path(&canonical, &home) {
            return Err(WorkspaceError::HomeDirectory(home));
        }
        if path_is_under(&home, &canonical) {
            return Err(WorkspaceError::AboveHome {
                path: canonical,
                home,
            });
        }
        #[cfg(unix)]
        if same_path(&canonical, &home.join("Library")) {
            return Err(WorkspaceError::ForbiddenRoot(canonical));
        }
    }
    if forbidden_system_root(&canonical) {
        return Err(WorkspaceError::ForbiddenRoot(canonical));
    }
    let mut roots = app_managed_roots();
    roots.extend(configured_roots.iter().cloned());
    if is_app_managed_workspace_root_in(&canonical, &roots) {
        return Ok(canonical);
    }
    if crate::sensitive::is_sensitive_path(&canonical) {
        return Err(WorkspaceError::ForbiddenRoot(canonical));
    }
    Ok(canonical)
}

/// App-managed workspace directories are the one exception to the generic
/// `.cottage` and app-data denies: the local app and the SSH daemon create
/// them per conversation, and a workspace file tool only sees relative paths
/// below the root. Only a real configured root and a safe conversation leaf
/// are accepted; an arbitrary directory named `.cottage/workspaces` is not.
fn is_app_managed_workspace_root_in(canonical: &Path, roots: &[PathBuf]) -> bool {
    let Some(parent) = canonical.parent() else {
        return false;
    };
    let Some(leaf) = canonical.file_name().and_then(|value| value.to_str()) else {
        return false;
    };
    if !safe_app_managed_leaf(leaf) {
        return false;
    }
    roots.iter().any(|root| {
        let Ok(meta) = std::fs::symlink_metadata(root) else {
            return false;
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
            return false;
        }
        let Ok(resolved) = root.canonicalize() else {
            return false;
        };
        same_path(parent, &resolved)
    })
}

fn safe_app_managed_leaf(leaf: &str) -> bool {
    !leaf.is_empty()
        && leaf.len() <= 128
        && leaf
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        && !crate::sensitive::is_sensitive_path(Path::new(leaf))
}

fn app_data_candidate(path: PathBuf) -> PathBuf {
    if path.is_absolute() {
        path.canonicalize().unwrap_or(path)
    } else {
        path
    }
}

fn app_managed_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut homes: Vec<PathBuf> = Vec::new();
    if let Some(home) = account_home() {
        homes.push(app_data_candidate(home));
    }
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        if home.is_absolute() {
            let home = app_data_candidate(home);
            if !homes.iter().any(|existing| same_path(existing, &home)) {
                homes.push(home);
            }
        }
    }
    for home in &homes {
        roots.extend(app_managed_roots_for(Some(home.as_path())));
    }
    if let Some(data_home) = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from) {
        if data_home.is_absolute() {
            roots.push(
                app_data_candidate(data_home)
                    .join("ai.cottage.app")
                    .join("agent-workspaces"),
            );
        }
    }
    #[cfg(windows)]
    {
        for variable in ["APPDATA", "LOCALAPPDATA"] {
            if let Some(data) = std::env::var_os(variable).map(PathBuf::from) {
                if data.is_absolute() {
                    roots.push(
                        app_data_candidate(data)
                            .join("ai.cottage.app")
                            .join("agent-workspaces"),
                    );
                }
            }
        }
    }
    roots
}

fn app_managed_roots_for(home: Option<&Path>) -> Vec<PathBuf> {
    let Some(home) = home else {
        return Vec::new();
    };
    vec![
        home.join(".cottage").join("workspaces"),
        home.join("Library")
            .join("Application Support")
            .join("ai.cottage.app")
            .join("agent-workspaces"),
        home.join(".local")
            .join("share")
            .join("ai.cottage.app")
            .join("agent-workspaces"),
    ]
}

/// Compares two paths, case-insensitively on Windows, after canonicalisation.
fn same_path(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    {
        normalize_windows_path(&left.to_string_lossy()) == normalize_windows_path(&right.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

/// Whether `path` is `base` or a descendant of `base`.
fn path_is_under(path: &Path, base: &Path) -> bool {
    #[cfg(windows)]
    {
        windows_path_is_under(&path.to_string_lossy(), &base.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        path.starts_with(base)
    }
}

#[cfg(any(windows, test))]
fn normalize_windows_path(value: &str) -> String {
    let mut normalized = value.replace('\\', "/").to_ascii_lowercase();
    if let Some(rest) = normalized.strip_prefix("//?/unc/") {
        normalized = format!("//{rest}");
    } else if let Some(rest) = normalized
        .strip_prefix("//?/")
        .or_else(|| normalized.strip_prefix("//./"))
    {
        normalized = rest.to_string();
    }
    while normalized.len() > 1 && normalized.ends_with('/') {
        normalized.pop();
    }
    normalized
}

#[cfg(any(windows, test))]
fn windows_path_is_under(path: &str, base: &str) -> bool {
    let path = normalize_windows_path(path);
    let base = normalize_windows_path(base);
    path == base
        || path
            .strip_prefix(&base)
            .is_some_and(|rest| rest.starts_with('/'))
}

#[cfg(any(windows, test))]
fn windows_path_is_forbidden_path(
    canonical: &str,
    home: Option<&str>,
    system_roots: &[&str],
) -> bool {
    let path = normalize_windows_path(canonical);
    if path.is_empty() || (path.len() == 2 && path.ends_with(':')) {
        return true;
    }
    if let Some(home) = home {
        let home = normalize_windows_path(home);
        if path == home || windows_path_is_under(&home, &path) {
            return true;
        }
    }
    system_roots
        .iter()
        .any(|root| windows_path_is_under(&path, root))
}

#[cfg(test)]
mod windows_policy_tests {
    use super::{
        is_app_managed_workspace_root_in, normalize_windows_path, windows_path_is_forbidden_path,
    };
    use std::path::{Path, PathBuf};

    #[test]
    fn windows_home_ancestors_and_system_roots_are_rejected_case_insensitively() {
        let home = Some("C:\\Users\\reader");
        let system = ["C:\\Windows", "C:\\Program Files", "C:\\ProgramData"];
        for rejected in [
            "C:\\",
            "c:\\users\\reader",
            "C:\\Users",
            "c:\\windows\\system32",
            "C:\\Program Files\\Cottage",
            "C:\\ProgramData\\Cottage",
            "\\\\?\\C:\\Windows\\System32",
            "\\\\?\\c:\\program files\\Cottage",
            "//?/C:/ProgramData/Cottage",
            "\\\\.\\C:\\Windows\\System32",
        ] {
            assert!(
                windows_path_is_forbidden_path(rejected, home, &system),
                "{rejected}"
            );
        }
        for allowed in [
            "C:\\Users\\reader\\Projects\\app",
            "c:\\users\\READER\\projects\\App",
            "C:\\USERS\\READER\\Documents",
            "D:\\Projects\\app",
            "\\\\?\\C:\\Users\\reader\\Projects\\app",
        ] {
            assert!(
                !windows_path_is_forbidden_path(allowed, home, &system),
                "{allowed}"
            );
        }
        assert_eq!(
            normalize_windows_path("\\\\?\\C:\\Windows\\System32"),
            "c:/windows/system32"
        );
        assert_eq!(
            normalize_windows_path("\\\\?\\UNC\\Server\\Share\\File"),
            "//server/share/file"
        );
    }

    #[test]
    fn windows_temp_workspace_is_not_a_sensitive_or_system_root() {
        let home = Some("C:\\Users\\reader");
        let system = ["C:\\Windows", "C:\\Program Files", "C:\\ProgramData"];
        let temp = "C:\\Users\\reader\\AppData\\Local\\Temp\\cottage\\project";
        assert!(!windows_path_is_forbidden_path(temp, home, &system));
        assert!(!crate::sensitive::is_sensitive_path(Path::new(
            "C:/Users/reader/AppData/Local/Temp/cottage/project"
        )));
    }

    #[test]
    fn app_managed_roots_require_real_root_and_safe_leaf() {
        let base = tempfile::tempdir().expect("base");
        let home = base.path().canonicalize().expect("canonical base").join("home");
        let workspace = home.join(".cottage/workspaces");
        let app_workspace = home.join("Library/Application Support/ai.cottage.app/agent-workspaces");
        for root in [&workspace, &app_workspace] {
            std::fs::create_dir_all(root.join("conv-1")).expect("app workspace");
            let canonical = root.join("conv-1").canonicalize().expect("canonical");
            assert!(is_app_managed_workspace_root_in(
                &canonical,
                &[workspace.clone(), app_workspace.clone()]
            ));
        }
        for root in [&workspace, &app_workspace] {
            for bad in [".ssh", "control_identity_other", "x.y", "nested/leaf"] {
                let path = root.join(bad);
                std::fs::create_dir_all(&path).expect("bad leaf");
                let canonical = path.canonicalize().expect("canonical");
                assert!(
                    !is_app_managed_workspace_root_in(
                        &canonical,
                        &[workspace.clone(), app_workspace.clone()]
                    ),
                    "{}",
                    canonical.display()
                );
            }
        }
        let arbitrary = base
            .path()
            .join("project/.cottage/workspaces/conv-1");
        std::fs::create_dir_all(&arbitrary).expect("arbitrary base");
        assert!(!is_app_managed_workspace_root_in(
            &arbitrary.canonicalize().unwrap(),
            &[workspace.clone(), app_workspace.clone()]
        ));
        let arbitrary_app = base
            .path()
            .join("project/ai.cottage.app/agent-workspaces/conv-1");
        std::fs::create_dir_all(&arbitrary_app).expect("arbitrary app base");
        assert!(!is_app_managed_workspace_root_in(
            &arbitrary_app.canonicalize().unwrap(),
            &[workspace.clone(), app_workspace.clone()]
        ));
        #[cfg(unix)]
        {
            let linked_root = base.path().join("linked-workspaces");
            std::os::unix::fs::symlink(&workspace, &linked_root).unwrap();
            let through_link = linked_root.join("conv-1").canonicalize().unwrap();
            assert!(!is_app_managed_workspace_root_in(
                &through_link,
                &[linked_root]
            ));
        }
        assert!(!is_app_managed_workspace_root_in(
            &workspace.canonicalize().unwrap(),
            &[workspace.clone(), app_workspace.clone()]
        ));
        assert!(!is_app_managed_workspace_root_in(
            &base.path().canonicalize().unwrap(),
            &[PathBuf::from("/nonexistent")]
        ));
    }
}

fn forbidden_system_root(canonical: &Path) -> bool {
    #[cfg(unix)]
    {
        const SYSTEM_TREES: &[&str] = &[
            "/etc",
            "/private/etc",
            "/usr",
            "/bin",
            "/sbin",
            "/System",
            "/Library",
            "/Applications",
            "/dev",
            "/proc",
            "/sys",
            "/boot",
            "/opt",
        ];
        const SYSTEM_EXACT: &[&str] = &[
            "/private",
            "/var",
            "/private/var",
            "/var/db",
            "/private/var/db",
            "/var/root",
            "/private/var/root",
        ];
        if SYSTEM_EXACT
            .iter()
            .any(|root| canonical == Path::new(root))
        {
            return true;
        }
        if SYSTEM_TREES
            .iter()
            .any(|root| canonical == Path::new(root) || canonical.starts_with(root))
        {
            return true;
        }
    }
    #[cfg(windows)]
    {
        let system_roots: Vec<String> = [
            "SystemRoot",
            "WINDIR",
            "ProgramFiles",
            "ProgramFiles(x86)",
            "ProgramData",
        ]
        .into_iter()
        .filter_map(|variable| std::env::var_os(variable))
        .map(|value| {
            let path = PathBuf::from(value);
            let resolved = path.canonicalize().unwrap_or(path);
            resolved.to_string_lossy().into_owned()
        })
        .collect();
        let refs: Vec<&str> = system_roots.iter().map(String::as_str).collect();
        let home = account_home().map(|home| {
            let resolved = home.canonicalize().unwrap_or(home);
            resolved.to_string_lossy().into_owned()
        });
        if windows_path_is_forbidden_path(
            &canonical.to_string_lossy(),
            home.as_deref(),
            &refs,
        ) {
            return true;
        }
    }
    false
}

/// Validates a per-session temp directory.
///
/// The temp root is granted read-write in the sandbox profile, so it must not
/// cover the account home, sit inside the account home, cover the workspace,
/// or be an ancestor of either.
pub fn validate_temp_root(temp_root: &Path, workspace: &Path) -> Result<PathBuf, WorkspaceError> {
    let canonical = canonical_directory(temp_root)?;
    let home = canonical_home()?;
    if canonical == home {
        return Err(WorkspaceError::HomeDirectory(home));
    }
    if home.starts_with(&canonical) {
        return Err(WorkspaceError::AboveHome {
            path: canonical,
            home,
        });
    }
    if canonical.starts_with(&home) {
        return Err(WorkspaceError::InsideHome {
            path: canonical,
            home,
        });
    }
    let workspace = canonical_directory(workspace)?;
    if workspace.starts_with(&canonical) {
        return Err(WorkspaceError::WorkspaceOverlap {
            path: canonical,
            workspace,
        });
    }
    Ok(canonical)
}

fn canonical_directory(path: &Path) -> Result<PathBuf, WorkspaceError> {
    let canonical = path
        .canonicalize()
        .map_err(|source| WorkspaceError::CannotResolve {
            path: path.to_path_buf(),
            source,
        })?;
    if !canonical.is_dir() {
        return Err(WorkspaceError::NotADirectory(canonical));
    }
    Ok(canonical)
}

/// `pw_dir` may itself be a symlink, so both sides are canonicalized first.
fn canonical_home() -> Result<PathBuf, WorkspaceError> {
    let home = account_home().ok_or(WorkspaceError::HomeUnavailable)?;
    canonicalize_home(home)
}

fn canonicalize_home(home: PathBuf) -> Result<PathBuf, WorkspaceError> {
    home.canonicalize()
        .map_err(|source| WorkspaceError::CannotResolve { path: home, source })
}

/// The account home from the password database.
///
/// Callers must not use `HOME` for policy: the sandboxed process may inherit a
/// different value, and the credential denies must name the real home.
#[cfg(unix)]
pub fn account_home() -> Option<PathBuf> {
    use std::ffi::{CStr, OsStr};
    use std::os::unix::ffi::OsStrExt;

    let mut buf = vec![0u8; 4096];
    // SAFETY: the buffer and the passwd struct live for the whole call, and the
    // returned pointer is only read while `buf` is alive.
    unsafe {
        let mut entry: libc::passwd = std::mem::zeroed();
        let mut result: *mut libc::passwd = std::ptr::null_mut();
        let status = libc::getpwuid_r(
            libc::getuid(),
            &mut entry,
            buf.as_mut_ptr().cast::<libc::c_char>(),
            buf.len(),
            &mut result,
        );
        if status == 0 && !result.is_null() && !entry.pw_dir.is_null() {
            let dir = CStr::from_ptr(entry.pw_dir).to_bytes();
            return Some(PathBuf::from(OsStr::from_bytes(dir)));
        }
    }
    None
}

#[cfg(not(unix))]
pub fn account_home() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        return std::env::var_os("USERPROFILE")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(PathBuf::from));
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// File metadata, taken without following a final symlink.
#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Metadata {
    pub is_file: bool,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub len: u64,
}

/// One directory entry: a name and its type, never an absolute path.
#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirEntry {
    pub name: OsString,
    pub is_file: bool,
    pub is_dir: bool,
    pub is_symlink: bool,
}

/// Descriptor-based access to one workspace root.
///
/// The root is opened once. Every child open is relative to that descriptor and
/// walks one component at a time with `O_NOFOLLOW`, so no component is ever a
/// symlink: an in-root link is refused like an escaping one, and `open_write`
/// cannot truncate a file through a link. `..` and absolute paths are rejected
/// before any system call. Errors name only the user-supplied relative path.
#[cfg(unix)]
pub struct WorkspaceFs {
    root: Dir,
    root_path: PathBuf,
}

#[cfg(unix)]
impl WorkspaceFs {
    /// Opens `root` after canonicalizing it as an existing directory.
    pub fn open(root: &Path) -> Result<Self, WorkspaceError> {
        Self::open_with_app_roots(root, &[])
    }

    /// Opens `root` with explicit app-managed workspace parents configured by
    /// the caller.
    pub fn open_with_app_roots(
        root: &Path,
        app_roots: &[PathBuf],
    ) -> Result<Self, WorkspaceError> {
        let canonical = validate_workspace_root_with_app_roots(root, app_roots)?;
        let dir =
            Dir::open_ambient_dir(&canonical, cap_std::ambient_authority()).map_err(|source| {
                WorkspaceError::CannotResolve {
                    path: root.to_path_buf(),
                    source,
                }
            })?;
        Ok(Self {
            root: dir,
            root_path: canonical,
        })
    }

    /// The canonical workspace root.
    pub fn root(&self) -> &Path {
        &self.root_path
    }

    /// Opens a file for reading, refusing any symlink on the way.
    pub fn open_read(&self, rel: &Path) -> Result<File, WorkspaceError> {
        reject_sensitive(rel)?;
        let components = relative_components(rel)?;
        let (parent, name) = self.parent_and_name(&components, rel)?;
        let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        self.open_component(&parent, &name, flags, 0, rel)
    }

    /// Opens an existing file for reading and writing, without truncating it.
    ///
    /// This is the probe an edit makes before it reads: a file the session may
    /// not write fails here, early, instead of at the later write. Parent
    /// directories must already exist, and every component is `O_NOFOLLOW`.
    pub fn open_read_write(&self, rel: &Path) -> Result<File, WorkspaceError> {
        reject_sensitive(rel)?;
        let components = relative_components(rel)?;
        let (parent, name) = self.parent_and_name(&components, rel)?;
        let flags = libc::O_RDWR | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        self.open_component(&parent, &name, flags, 0, rel)
    }

    /// Opens a file for writing, creating or truncating only inside the root.
    ///
    /// Parent directories must already exist; none are created implicitly. A
    /// final symlink is refused, so a link cannot redirect the truncation.
    pub fn open_write(&self, rel: &Path) -> Result<File, WorkspaceError> {
        reject_sensitive(rel)?;
        let components = relative_components(rel)?;
        let (parent, name) = self.parent_and_name(&components, rel)?;
        let flags =
            libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        self.open_component(&parent, &name, flags, 0o644, rel)
    }

    /// Creates `rel` and any missing parents, never through a symlink.
    pub fn create_dir_all(&self, rel: &Path) -> Result<(), WorkspaceError> {
        reject_sensitive(rel)?;
        let mut dir = self.root_handle(rel)?;
        for component in relative_components(rel)? {
            let name = c_name(&component, rel)?;
            let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
            let opened = match self.open_component(&dir, &name, flags, 0, rel) {
                Ok(opened) => opened,
                Err(WorkspaceError::NotFound(_)) => {
                    // SAFETY: `dir` is a live directory descriptor and `name`
                    // is a NUL-terminated single component.
                    let made = unsafe { libc::mkdirat(dir.as_raw_fd(), name.as_ptr(), 0o755) };
                    if made != 0 {
                        let error = io::Error::last_os_error();
                        if error.raw_os_error() != Some(libc::EEXIST) {
                            return Err(map_open_error(rel, error));
                        }
                    }
                    self.open_component(&dir, &name, flags, 0, rel)?
                }
                Err(other) => return Err(other),
            };
            dir = opened;
        }
        Ok(())
    }

    /// Metadata for `rel`, without following a final symlink.
    pub fn metadata(&self, rel: &Path) -> Result<Metadata, WorkspaceError> {
        reject_sensitive(rel)?;
        let components = relative_components(rel)?;
        let (parent, name) = self.parent_and_name(&components, rel)?;
        // SAFETY: zeroed `stat` is a valid starting point, and the descriptor
        // and name outlive the call.
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        // SAFETY: `parent` is a live directory descriptor and `name` a
        // NUL-terminated component. AT_SYMLINK_NOFOLLOW keeps the link itself.
        let status = unsafe {
            libc::fstatat(
                parent.as_raw_fd(),
                name.as_ptr(),
                &mut stat,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if status != 0 {
            return Err(map_open_error(rel, io::Error::last_os_error()));
        }
        let kind = stat.st_mode & libc::S_IFMT;
        Ok(Metadata {
            is_file: kind == libc::S_IFREG,
            is_dir: kind == libc::S_IFDIR,
            is_symlink: kind == libc::S_IFLNK,
            len: stat.st_size.max(0) as u64,
        })
    }

    /// Lists a directory without following it or any entry.
    pub fn read_dir(&self, rel: &Path) -> Result<Vec<DirEntry>, WorkspaceError> {
        reject_sensitive(rel)?;
        let components = relative_components(rel)?;
        let handle = self.open_dir_chain(&components, rel)?;
        // SAFETY: `handle` is a fresh directory descriptor owned here; the
        // capability handle takes ownership of it.
        let dir = Dir::from_std_file(handle);
        let entries = dir.entries().map_err(|error| map_open_error(rel, error))?;
        let mut result = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|error| map_open_error(rel, error))?;
            let name = entry.file_name();
            let child = rel.join(&name);
            if crate::sensitive::is_sensitive_path(&child) {
                continue;
            }
            let file_type = entry
                .file_type()
                .map_err(|error| map_open_error(rel, error))?;
            result.push(DirEntry {
                name,
                is_file: file_type.is_file(),
                is_dir: file_type.is_dir(),
                is_symlink: file_type.is_symlink(),
            });
        }
        result.sort_by(|left, right| left.name.cmp(&right.name));
        Ok(result)
    }

    /// Opens one component relative to `parent` with the given flags.
    ///
    /// A missing directory is reported as `NotFound`; a symlink is reported as
    /// `SymlinkRefused` even where the platform reports `ENOTDIR` for
    /// `O_NOFOLLOW | O_DIRECTORY`.
    fn open_component(
        &self,
        parent: &File,
        name: &CString,
        flags: libc::c_int,
        mode: libc::mode_t,
        rel: &Path,
    ) -> Result<File, WorkspaceError> {
        // SAFETY: `parent` is a live directory descriptor and `name` is a
        // NUL-terminated single component.
        let fd = unsafe {
            libc::openat(
                parent.as_raw_fd(),
                name.as_ptr(),
                flags,
                mode as libc::c_uint,
            )
        };
        if fd < 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::ENOTDIR) && is_symlink_at(parent, name) {
                return Err(WorkspaceError::SymlinkRefused(rel.to_path_buf()));
            }
            return Err(map_open_error(rel, error));
        }
        // SAFETY: `fd` is a fresh descriptor owned here.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    /// Splits `rel` into the parent chain and the final component, opening the
    /// chain without following any symlink.
    fn parent_and_name(
        &self,
        components: &[OsString],
        rel: &Path,
    ) -> Result<(File, CString), WorkspaceError> {
        let (name, parents) = components
            .split_last()
            .ok_or_else(|| WorkspaceError::InvalidPath(rel.to_path_buf()))?;
        let parent = self.open_dir_chain(parents, rel)?;
        Ok((parent, c_name(name, rel)?))
    }

    fn open_dir_chain(&self, components: &[OsString], rel: &Path) -> Result<File, WorkspaceError> {
        let mut dir = self.root_handle(rel)?;
        for component in components {
            let name = c_name(component, rel)?;
            let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
            dir = self.open_component(&dir, &name, flags, 0, rel)?;
        }
        Ok(dir)
    }

    fn root_handle(&self, rel: &Path) -> Result<File, WorkspaceError> {
        // SAFETY: the root descriptor is live for the borrow of `self`.
        let fd = unsafe { libc::fcntl(self.root.as_fd().as_raw_fd(), libc::F_DUPFD_CLOEXEC, 0) };
        if fd < 0 {
            return Err(map_open_error(rel, io::Error::last_os_error()));
        }
        // SAFETY: `fd` is a fresh descriptor owned here.
        Ok(unsafe { File::from_raw_fd(fd) })
    }
}

/// Refuses credential, keychain, browser-profile, and private-config paths.
#[cfg(unix)]
fn reject_sensitive(rel: &Path) -> Result<(), WorkspaceError> {
    if crate::sensitive::is_sensitive_path(rel) {
        return Err(WorkspaceError::SensitivePath(rel.to_path_buf()));
    }
    Ok(())
}

/// Rejects anything that is not a plain relative path under the root.
///
/// `.` means the root itself and is only useful to list it; the file opens
/// reject it as a directory.
#[cfg(unix)]
fn relative_components(rel: &Path) -> Result<Vec<OsString>, WorkspaceError> {
    if rel.as_os_str().is_empty() {
        return Err(WorkspaceError::InvalidPath(rel.to_path_buf()));
    }
    if rel.as_os_str().as_bytes().contains(&0) {
        return Err(WorkspaceError::InvalidPath(rel.to_path_buf()));
    }
    let mut components = Vec::new();
    for component in rel.components() {
        match component {
            Component::Normal(name) => components.push(name.to_os_string()),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(WorkspaceError::InvalidPath(rel.to_path_buf()));
            }
        }
    }
    Ok(components)
}

/// True when `name` under `parent` is a symlink, without following it.
#[cfg(unix)]
fn is_symlink_at(parent: &File, name: &CString) -> bool {
    // SAFETY: zeroed `stat` is a valid starting point, and the descriptor and
    // name outlive the call.
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: `parent` is a live directory descriptor and `name` a
    // NUL-terminated component. AT_SYMLINK_NOFOLLOW keeps the link itself.
    let status = unsafe {
        libc::fstatat(
            parent.as_raw_fd(),
            name.as_ptr(),
            &mut stat,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    status == 0 && (stat.st_mode & libc::S_IFMT) == libc::S_IFLNK
}

#[cfg(unix)]
fn c_name(component: &OsStr, rel: &Path) -> Result<CString, WorkspaceError> {
    CString::new(component.as_bytes()).map_err(|_| WorkspaceError::InvalidPath(rel.to_path_buf()))
}

/// Maps an open failure onto a workspace error.
///
/// The message never names a resolved outside path: the error carries only the
/// user-supplied relative path.
#[cfg(unix)]
fn map_open_error(rel: &Path, error: io::Error) -> WorkspaceError {
    match error.raw_os_error() {
        Some(libc::ELOOP) | Some(libc::EXDEV) => WorkspaceError::SymlinkRefused(rel.to_path_buf()),
        // A regular file where a directory component was expected is not a
        // symlink; report it as a path-shape error.
        Some(libc::ENOTDIR) => WorkspaceError::NotADirectory(rel.to_path_buf()),
        Some(libc::ENOENT) => WorkspaceError::NotFound(rel.to_path_buf()),
        _ => WorkspaceError::Io {
            path: rel.to_path_buf(),
            source: error,
        },
    }
}
