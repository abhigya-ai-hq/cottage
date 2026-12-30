//! The daemon: one user-only Unix socket, one lock, one accept loop.
//!
//! `cottage-agent serve` runs in the foreground of the SSH command, so there is
//! no systemd unit and no TCP listener. It creates `$HOME/.cottage` with mode
//! `0700`, holds `agent.lock` with `flock(LOCK_EX | LOCK_NB)` so a second daemon
//! exits instead of sharing the socket, and binds `agent.sock` with mode
//! `0600`. Every accepted connection must come from the daemon's own UID.
//!
//! Sessions are in memory. A disconnected SSH channel leaves its session alive;
//! an idle session is swept after 15 minutes, and a daemon with no sessions
//! exits after 24 hours.

use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::net::{UnixListener, UnixStream};
use tokio::signal::unix::{signal, SignalKind};
use tokio::time::interval;

use crate::rules::RuleAdmin;
use crate::server::{serve_connection_observed, State};
use crate::session::{SessionRegistry, SESSION_IDLE_TIMEOUT};

/// How often the daemon sweeps idle sessions.
pub const SWEEP_INTERVAL: Duration = Duration::from_secs(60);

/// How long a daemon with no sessions stays alive.
pub const IDLE_EXIT: Duration = Duration::from_secs(24 * 60 * 60);

/// The runtime directory, socket, and lock for one daemon instance.
#[derive(Debug, Clone)]
pub struct RuntimePaths {
    /// `$HOME/.cottage`, or the parent of an overridden socket.
    pub dir: PathBuf,
    /// `agent.sock` inside `dir`.
    pub socket: PathBuf,
    /// `agent.lock` inside `dir`.
    pub lock: PathBuf,
    /// True only for the default `$HOME/.cottage`: the daemon may create it and
    /// set its mode. An explicit `--socket` parent is never created or chmodded.
    pub managed: bool,
}

impl RuntimePaths {
    /// The default paths under the account home.
    pub fn default_paths() -> Result<Self, DaemonError> {
        let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
            return Err(DaemonError::HomeUnavailable);
        };
        if !home.is_absolute() {
            return Err(DaemonError::HomeUnavailable);
        }
        Ok(Self::from_home(&home))
    }

    /// The default layout under `home`.
    pub fn from_home(home: &Path) -> Self {
        let dir = home.join(".cottage");
        Self {
            socket: dir.join("agent.sock"),
            lock: dir.join("agent.lock"),
            dir,
            managed: true,
        }
    }

    /// The layout for an explicit socket path.
    ///
    /// The lock lives next to the socket so two daemons never share one, and a
    /// test or a second profile stays isolated from the default daemon.
    pub fn for_socket(socket: PathBuf) -> Self {
        let dir = socket
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        Self {
            lock: dir.join("agent.lock"),
            dir,
            socket,
            managed: false,
        }
    }

    /// Refuses a socket path the platform's `sockaddr_un` cannot hold.
    pub fn validate(&self) -> Result<(), DaemonError> {
        let length = self.socket.as_os_str().as_encoded_bytes().len();
        let limit = max_socket_path_bytes();
        if length > limit {
            return Err(DaemonError::SocketPathTooLong {
                path: self.socket.clone(),
                limit,
            });
        }
        Ok(())
    }
}

/// The daemon's failures, each with an actionable message.
#[derive(Debug, thiserror::Error)]
pub enum DaemonError {
    /// `HOME` is unset or relative.
    #[error("the account home directory could not be determined; HOME must be an absolute path")]
    HomeUnavailable,
    /// The socket path cannot fit in `sockaddr_un`.
    #[error(
        "socket path '{}' is too long for this platform (limit {limit} bytes); \
         pass --socket with a shorter path",
        path.display()
    )]
    SocketPathTooLong {
        /// The refused path.
        path: PathBuf,
        /// The platform limit in bytes.
        limit: usize,
    },
    /// Another daemon holds the lock.
    #[error(
        "another cottage-agent already holds '{}'; stop it, or pass --socket \
         with a different path",
        .0.display()
    )]
    AlreadyRunning(PathBuf),
    /// A non-socket file occupies the socket path.
    #[error(
        "'{}' exists and is not a socket; remove it or pass --socket with a \
         different path",
        .0.display()
    )]
    SocketOccupied(PathBuf),
    /// The runtime directory is missing, a symlink, or not owned by the user.
    #[error("refusing the runtime directory '{}': {reason}", .path.display())]
    RuntimeDirUnsafe {
        /// The refused directory.
        path: PathBuf,
        /// Why it was refused.
        reason: String,
    },
    /// The lock path is a symlink or cannot be opened safely.
    #[error("refusing the lock file '{}': {reason}", .path.display())]
    LockUnsafe {
        /// The refused lock path.
        path: PathBuf,
        /// Why it was refused.
        reason: String,
    },
    /// An operating-system failure.
    #[error("{0}")]
    Io(#[from] io::Error),
}

/// The platform's usable socket path length, excluding the NUL terminator.
///
/// This is `sun_path.len() - 1`: macOS holds 104 bytes, so 103 path bytes fit,
/// and Linux holds 108, so 107 fit. One byte always stays for the terminator,
/// and `bind` never sees a path this check has not accepted.
pub fn max_socket_path_bytes() -> usize {
    let address: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    address.sun_path.len() - 1
}

/// Runs the daemon until a signal arrives or the idle timer expires.
pub async fn serve(socket: Option<PathBuf>) -> Result<(), DaemonError> {
    let paths = match socket {
        Some(socket) => RuntimePaths::for_socket(socket),
        None => RuntimePaths::default_paths()?,
    };
    paths.validate()?;
    let lock_file = acquire_lock(&paths)?;
    let mut guard = CleanupGuard {
        socket: None,
        _lock_file: lock_file,
    };
    let listener = bind(&paths)?;
    guard.socket = Some(paths.socket.clone());

    let state = Arc::new(
        State::with_rules(
            SessionRegistry::new(SESSION_IDLE_TIMEOUT),
            // Loaded before any session exists, so the first command already
            // sees the rules the person saved last time.
            Arc::new(RuleAdmin::load(
                paths.dir.join(cottage_security::RULES_FILE),
            )),
        )
        .with_app_workspaces(paths.dir.join("workspaces")),
    );
    tracing::info!(socket = %paths.socket.display(), "cottage-agent listening");

    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut sweep = interval(SWEEP_INTERVAL);
    let mut idle_since: Option<Instant> = None;

    loop {
        tokio::select! {
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _)) => {
                        if let Err(error) = ensure_same_uid(&stream) {
                            tracing::warn!(error = %error, "refused a connection");
                            continue;
                        }
                        let state = state.clone();
                        tokio::spawn(async move {
                            // The daemon's own connections carry model
                            // streams; the link they install is what lets a
                            // prompt reach the app's bridge.
                            if let Err(error) =
                                serve_connection_observed(stream, state, |_| {}).await
                            {
                                tracing::debug!(error = %error, "connection ended");
                            }
                        });
                    }
                    Err(error) => {
                        tracing::warn!(error = %error, "accept failed");
                    }
                }
            }
            _ = terminate.recv() => {
                tracing::info!("SIGTERM received, shutting down");
                break;
            }
            _ = interrupt.recv() => {
                tracing::info!("SIGINT received, shutting down");
                break;
            }
            _ = sweep.tick() => {
                let removed = state.sessions.sweep_idle(Instant::now());
                for session in removed {
                    tracing::info!(session = %session.id(), "swept an idle session");
                    // Shutting down waits up to five seconds for the agent to
                    // reach idle; the accept loop must not wait with it.
                    tokio::spawn(async move { session.shutdown().await });
                }
                if state.sessions.is_empty() {
                    let since = *idle_since.get_or_insert_with(Instant::now);
                    if since.elapsed() >= IDLE_EXIT {
                        tracing::info!("no sessions for 24 hours, exiting");
                        break;
                    }
                } else {
                    idle_since = None;
                }
            }
        }
    }
    drop(guard);
    Ok(())
}

/// Prepares the runtime directory without changing one the daemon does not own.
///
/// The default `$HOME/.cottage` is created when missing, then opened with
/// `O_DIRECTORY | O_NOFOLLOW` so a symlink is refused rather than followed. It
/// must be a real directory owned by this user, and its mode is set to `0700`
/// on the opened descriptor. An explicit `--socket` parent must already exist
/// and be a real directory; it is never created and never chmodded, so
/// `--socket /tmp/agent.sock` leaves `/tmp` alone.
fn prepare_dir(paths: &RuntimePaths) -> Result<(), DaemonError> {
    let exists = match fs::symlink_metadata(&paths.dir) {
        Ok(_) => true,
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => return Err(error.into()),
    };
    if !exists {
        if !paths.managed {
            return Err(DaemonError::RuntimeDirUnsafe {
                path: paths.dir.clone(),
                reason: "the parent directory does not exist; create it first".to_owned(),
            });
        }
        match fs::create_dir(&paths.dir) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    }

    // Name the symlink case precisely; `O_NOFOLLOW` below still refuses it,
    // and on macOS reports `ENOTDIR`, which would otherwise read as "not a
    // directory".
    if fs::symlink_metadata(&paths.dir)?.file_type().is_symlink() {
        return Err(DaemonError::RuntimeDirUnsafe {
            path: paths.dir.clone(),
            reason: "it is a symlink".to_owned(),
        });
    }

    let directory = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&paths.dir)
        .map_err(|source| DaemonError::RuntimeDirUnsafe {
            path: paths.dir.clone(),
            reason: directory_reason(&source),
        })?;
    let metadata = directory.metadata()?;
    if !metadata.is_dir() {
        return Err(DaemonError::RuntimeDirUnsafe {
            path: paths.dir.clone(),
            reason: "it is not a directory".to_owned(),
        });
    }
    if let Some(reason) = owner_problem(metadata.uid(), own_euid()) {
        return Err(DaemonError::RuntimeDirUnsafe {
            path: paths.dir.clone(),
            reason,
        });
    }
    if paths.managed {
        // fchmod on the descriptor: the path cannot be swapped for a symlink
        // between the check and the mode change.
        set_file_mode(&directory, 0o700)?;
    }
    Ok(())
}

/// Why a directory could not be opened safely, in user-facing words.
fn directory_reason(error: &io::Error) -> String {
    match error.raw_os_error() {
        Some(libc::ELOOP) | Some(libc::EMLINK) => "it is a symlink".to_owned(),
        Some(libc::ENOTDIR) => "it is not a directory".to_owned(),
        Some(libc::EACCES) | Some(libc::EPERM) => "it is not accessible to this user".to_owned(),
        _ => error.to_string(),
    }
}

/// The refusal message when `owner` is not `own`, or `None` when it is.
fn owner_problem(owner: u32, own: u32) -> Option<String> {
    if owner == own {
        None
    } else {
        Some(format!(
            "it is owned by uid {owner}, not the daemon uid {own}"
        ))
    }
}

/// `fchmod` on a live directory descriptor.
fn set_file_mode(file: &File, mode: u32) -> io::Result<()> {
    // SAFETY: `file` is a live descriptor and `mode` is a valid mode_t value.
    let status = unsafe { libc::fchmod(file.as_raw_fd(), mode as libc::mode_t) };
    if status != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Holds `agent.lock` for the daemon's lifetime.
///
/// `flock(LOCK_EX | LOCK_NB)` succeeds only when no other process (or another
/// open description in this one) holds it, which is how a second daemon learns
/// to exit instead of unlink a live socket. `O_NOFOLLOW` refuses a symlink
/// planted at the lock path.
fn acquire_lock(paths: &RuntimePaths) -> Result<File, DaemonError> {
    prepare_dir(paths)?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&paths.lock)
        .map_err(|source| DaemonError::LockUnsafe {
            path: paths.lock.clone(),
            reason: directory_reason(&source),
        })?;
    // `mode(0o600)` only applies when the file is created; pin an existing lock
    // file as well, so a wider mode from an older run cannot persist.
    set_file_mode(&lock, 0o600).map_err(|source| DaemonError::LockUnsafe {
        path: paths.lock.clone(),
        reason: source.to_string(),
    })?;
    // SAFETY: `lock` is a live descriptor for the whole call.
    let status = unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if status != 0 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::EWOULDBLOCK) {
            return Err(DaemonError::AlreadyRunning(paths.lock.clone()));
        }
        return Err(error.into());
    }
    Ok(lock)
}

/// Binds the socket with mode `0600`, replacing a stale socket.
///
/// A stale socket is removed only after the caller holds the lock, so no live
/// daemon's socket is ever unlinked. A regular file at the path is refused
/// instead of clobbered.
fn bind(paths: &RuntimePaths) -> Result<UnixListener, DaemonError> {
    // Defense in depth: never bind inside a directory reached through a
    // symlink, even if a caller skipped `prepare_dir`.
    if fs::symlink_metadata(&paths.dir)?.file_type().is_symlink() {
        return Err(DaemonError::RuntimeDirUnsafe {
            path: paths.dir.clone(),
            reason: "it is a symlink; the socket is not bound through a link".to_owned(),
        });
    }
    match fs::symlink_metadata(&paths.socket) {
        Ok(metadata) => {
            if !metadata.file_type().is_socket() {
                return Err(DaemonError::SocketOccupied(paths.socket.clone()));
            }
            fs::remove_file(&paths.socket)?;
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    // Bind under a restrictive umask so the socket is never briefly readable by
    // group or other, then pin the mode on the created path as well.
    // SAFETY: `umask` takes any mode; the previous value is restored below.
    let previous = unsafe { libc::umask(0o077) };
    let bound = UnixListener::bind(&paths.socket);
    // SAFETY: restores the process umask changed above.
    unsafe { libc::umask(previous) };
    let listener = bound?;
    fs::set_permissions(&paths.socket, fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

/// Removes the socket on a clean shutdown and releases the lock.
///
/// The lock file itself stays on disk: unlinking it would let a new daemon lock
/// a fresh inode while this one is still finishing, and the next daemon reuses
/// the same path anyway.
struct CleanupGuard {
    socket: Option<PathBuf>,
    _lock_file: File,
}

impl Drop for CleanupGuard {
    fn drop(&mut self) {
        if let Some(socket) = &self.socket {
            let _ = fs::remove_file(socket);
        }
    }
}

/// Accepts a connection only from the daemon's own UID.
fn ensure_same_uid(stream: &UnixStream) -> io::Result<()> {
    check_uid(peer_uid(stream)?, own_uid())
}

/// Compares the peer's uid with the daemon's.
fn check_uid(peer: u32, own: u32) -> io::Result<()> {
    if peer == own {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("peer uid {peer} does not match the daemon uid {own}"),
        ))
    }
}

/// The daemon's own effective uid.
fn own_uid() -> u32 {
    // SAFETY: `getuid` has no preconditions.
    unsafe { libc::getuid() }
}

/// The effective uid, which is what "owned by this user" means here.
fn own_euid() -> u32 {
    // SAFETY: `geteuid` has no preconditions.
    unsafe { libc::geteuid() }
}

#[cfg(target_os = "linux")]
fn peer_uid(stream: &UnixStream) -> io::Result<u32> {
    // SAFETY: zeroed `ucred` is a valid starting point.
    let mut credentials: libc::ucred = unsafe { std::mem::zeroed() };
    let mut length = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: the descriptor is live and both pointers outlive the call.
    let status = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut credentials as *mut libc::ucred).cast(),
            &mut length,
        )
    };
    if status != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(credentials.uid)
}

#[cfg(not(target_os = "linux"))]
fn peer_uid(stream: &UnixStream) -> io::Result<u32> {
    let mut uid: libc::uid_t = 0;
    let mut gid: libc::gid_t = 0;
    // SAFETY: the descriptor is live and both pointers outlive the call.
    let status = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) };
    if status != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(uid)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths() -> (tempfile::TempDir, RuntimePaths) {
        let home = tempfile::tempdir().expect("home");
        let paths = RuntimePaths::from_home(home.path());
        (home, paths)
    }

    #[tokio::test]
    async fn the_runtime_directory_and_socket_are_private() {
        let (_home, paths) = paths();
        prepare_dir(&paths).expect("dir");
        let _lock = acquire_lock(&paths).expect("lock");
        let _listener = bind(&paths).expect("bind");

        let dir = fs::metadata(&paths.dir).expect("dir metadata");
        assert_eq!(dir.permissions().mode() & 0o777, 0o700);
        let socket = fs::symlink_metadata(&paths.socket).expect("socket metadata");
        assert!(socket.file_type().is_socket());
        assert_eq!(socket.permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn a_second_daemon_is_refused_by_the_lock() {
        let (_home, paths) = paths();
        let first = acquire_lock(&paths).expect("first lock");
        let second = acquire_lock(&paths).expect_err("second lock must fail");
        assert!(matches!(second, DaemonError::AlreadyRunning(_)));
        drop(first);
        let _third = acquire_lock(&paths).expect("lock released");
    }

    #[tokio::test]
    async fn a_stale_socket_is_replaced_and_a_regular_file_is_not() {
        let (_home, paths) = paths();
        prepare_dir(&paths).expect("dir");
        let _lock = acquire_lock(&paths).expect("lock");

        let listener = bind(&paths).expect("first bind");
        drop(listener);
        // The socket file remains after the listener is dropped, as with a
        // daemon that died without cleanup.
        assert!(paths.socket.exists());
        let _second = bind(&paths).expect("stale socket replaced");

        fs::remove_file(&paths.socket).expect("remove socket");
        fs::write(&paths.socket, b"not a socket").expect("regular file");
        let refused = bind(&paths).expect_err("regular file refused");
        assert!(matches!(refused, DaemonError::SocketOccupied(_)));
        assert_eq!(fs::read(&paths.socket).expect("read"), b"not a socket");
    }

    #[tokio::test]
    async fn the_cleanup_guard_removes_the_socket_and_keeps_the_lock_file() {
        let (_home, paths) = paths();
        prepare_dir(&paths).expect("dir");
        let lock = acquire_lock(&paths).expect("lock");
        let _listener = bind(&paths).expect("bind");
        let guard = CleanupGuard {
            socket: Some(paths.socket.clone()),
            _lock_file: lock,
        };
        drop(guard);
        assert!(!paths.socket.exists());
        assert!(
            paths.lock.exists(),
            "the lock file stays so the next daemon locks the same inode"
        );
    }

    #[test]
    fn the_socket_path_limit_matches_the_platform_struct() {
        let limit = max_socket_path_bytes();
        #[cfg(target_os = "linux")]
        assert_eq!(limit, 107, "Linux sun_path holds 108 bytes");
        #[cfg(target_os = "macos")]
        assert_eq!(limit, 103, "macOS sun_path holds 104 bytes");
        assert!(limit >= 100, "limit {limit} is implausibly small");

        // Exactly at the limit is accepted; one more byte is the typed refusal.
        let at_limit =
            RuntimePaths::for_socket(PathBuf::from(format!("/{}", "a".repeat(limit - 1))));
        assert_eq!(at_limit.socket.as_os_str().as_encoded_bytes().len(), limit);
        assert!(at_limit.validate().is_ok(), "a path at the limit must pass");

        let over = RuntimePaths::for_socket(PathBuf::from(format!("/{}", "a".repeat(limit))));
        match over.validate() {
            Err(DaemonError::SocketPathTooLong {
                limit: reported, ..
            }) => {
                assert_eq!(reported, limit);
            }
            other => panic!("expected SocketPathTooLong, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn an_explicit_socket_parent_is_never_created_or_chmodded() {
        let home = tempfile::tempdir().expect("home");
        let parent = home.path().join("shared");
        fs::create_dir(&parent).expect("parent");
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o755)).expect("mode 0755");

        let paths = RuntimePaths::for_socket(parent.join("agent.sock"));
        prepare_dir(&paths).expect("an existing parent is fine");
        let mode = fs::metadata(&parent)
            .expect("parent metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(
            mode, 0o755,
            "an owned parent outside the runtime kept its mode"
        );
        assert!(!paths.managed);
    }

    #[tokio::test]
    async fn an_explicit_socket_parent_must_already_exist() {
        let home = tempfile::tempdir().expect("home");
        let paths = RuntimePaths::for_socket(home.path().join("missing").join("agent.sock"));
        let error = prepare_dir(&paths).expect_err("missing parent refused");
        assert!(matches!(error, DaemonError::RuntimeDirUnsafe { .. }));
        assert!(!home.path().join("missing").exists(), "nothing was created");
    }

    #[tokio::test]
    async fn a_symlinked_runtime_directory_is_refused() {
        let home = tempfile::tempdir().expect("home");
        let target = home.path().join("elsewhere");
        fs::create_dir(&target).expect("target");
        fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).expect("mode");
        let runtime = home.path().join(".cottage");
        std::os::unix::fs::symlink(&target, &runtime).expect("symlink");

        let paths = RuntimePaths::from_home(home.path());
        let error = prepare_dir(&paths).expect_err("symlinked runtime dir refused");
        match error {
            DaemonError::RuntimeDirUnsafe { reason, .. } => {
                assert!(reason.contains("symlink"), "{reason}");
            }
            other => panic!("unexpected error: {other}"),
        }
        let mode = fs::metadata(&target)
            .expect("target metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o755, "the symlink target was not chmodded");
        assert!(
            bind(&paths).is_err(),
            "no socket was bound through the link"
        );
        assert!(!target.join("agent.sock").exists());
    }

    #[tokio::test]
    async fn a_symlinked_socket_parent_is_refused() {
        let home = tempfile::tempdir().expect("home");
        let target = home.path().join("real");
        fs::create_dir(&target).expect("target");
        let link = home.path().join("link");
        std::os::unix::fs::symlink(&target, &link).expect("symlink");

        let paths = RuntimePaths::for_socket(link.join("agent.sock"));
        let error = prepare_dir(&paths).expect_err("symlinked parent refused");
        assert!(matches!(error, DaemonError::RuntimeDirUnsafe { .. }));
        assert!(!target.join("agent.sock").exists());
    }

    #[test]
    fn a_foreign_owner_is_reported() {
        assert_eq!(owner_problem(7, 7), None);
        let reason = owner_problem(1000, 1001).expect("foreign owner");
        assert!(
            reason.contains("1000") && reason.contains("1001"),
            "{reason}"
        );
    }

    #[test]
    fn the_default_layout_lives_under_home() {
        let paths = RuntimePaths::from_home(Path::new("/home/someone"));
        assert_eq!(paths.dir, Path::new("/home/someone/.cottage"));
        assert_eq!(paths.socket, Path::new("/home/someone/.cottage/agent.sock"));
        assert_eq!(paths.lock, Path::new("/home/someone/.cottage/agent.lock"));
        assert!(paths.managed);
    }

    #[tokio::test]
    async fn an_existing_lock_file_is_set_to_0600() {
        let home = tempfile::tempdir().expect("home");
        let paths = RuntimePaths::from_home(home.path());
        prepare_dir(&paths).expect("dir");
        fs::write(&paths.lock, b"").expect("pre-existing lock");
        fs::set_permissions(&paths.lock, fs::Permissions::from_mode(0o644)).expect("mode 0644");

        let _lock = acquire_lock(&paths).expect("lock");
        let mode = fs::metadata(&paths.lock)
            .expect("lock metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "an existing lock file is tightened to 0600");
    }

    #[tokio::test]
    async fn a_symlinked_lock_file_is_refused() {
        let home = tempfile::tempdir().expect("home");
        let paths = RuntimePaths::from_home(home.path());
        prepare_dir(&paths).expect("dir");
        let target = home.path().join("target.lock");
        fs::write(&target, b"").expect("target");
        std::os::unix::fs::symlink(&target, &paths.lock).expect("symlink");

        let error = acquire_lock(&paths).expect_err("symlinked lock refused");
        match error {
            DaemonError::LockUnsafe { reason, .. } => {
                assert!(reason.contains("symlink"), "{reason}");
            }
            other => panic!("unexpected error: {other}"),
        }
    }

    #[tokio::test]
    async fn a_managed_directory_owned_by_the_user_is_set_to_0700() {
        let home = tempfile::tempdir().expect("home");
        let dir = home.path().join(".cottage");
        fs::create_dir(&dir).expect("dir");
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).expect("mode");

        let paths = RuntimePaths::from_home(home.path());
        prepare_dir(&paths).expect("owned dir accepted");
        let mode = fs::metadata(&dir)
            .expect("dir metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o700);
    }

    #[tokio::test]
    async fn a_managed_regular_file_is_refused() {
        let home = tempfile::tempdir().expect("home");
        let paths = RuntimePaths::from_home(home.path());
        fs::write(&paths.dir, b"not a directory").expect("file");
        let error = prepare_dir(&paths).expect_err("regular file refused");
        assert!(matches!(error, DaemonError::RuntimeDirUnsafe { .. }));
    }

    #[tokio::test]
    async fn a_peer_with_the_same_uid_is_accepted() {
        let (left, _right) = std::os::unix::net::UnixStream::pair().expect("socketpair");
        left.set_nonblocking(true).expect("nonblocking");
        let left = UnixStream::from_std(left).expect("tokio stream");
        assert_eq!(peer_uid(&left).expect("peer uid"), own_uid());
        ensure_same_uid(&left).expect("same uid accepted");
    }

    #[test]
    fn a_peer_with_another_uid_is_rejected() {
        // A real foreign-UID connection needs a second account, so the
        // comparison itself is tested.
        check_uid(1000, 1000).expect("same uid accepted");
        let error = check_uid(1000, 1001).expect_err("mismatch rejected");
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    }
}
