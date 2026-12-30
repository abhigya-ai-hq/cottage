//! Linux sandbox backends: bubblewrap execution and a Landlock fallback.
//!
//! Bubblewrap is the primary backend because it unshares the network namespace
//! and can honestly claim no network. Landlock only confines the file system;
//! `detect` never claims network isolation for it.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use landlock::{
    Access, AccessFs, BitFlags, PathBeneath, PathFd, Ruleset, RulesetAttr, RulesetCreated,
    RulesetCreatedAttr, ABI,
};

use crate::sandbox::{
    shell_path, SandboxCapability, SandboxError, SandboxKind, SandboxSpec, WrappedCommand,
};
use crate::workspace::account_home;

/// A user-namespace probe must finish quickly; a hung `bwrap` must not stall
/// capability detection.
const BWRAP_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// The probe that proves `bwrap` can create a user namespace, not just exist.
const BWRAP_PROBE_ARGS: [&str; 5] = ["--unshare-user", "--ro-bind", "/", "/", "true"];

/// Files bound read-only from `/etc`. The rest of `/etc` stays hidden, and
/// `/etc/shadow` is never bound.
const ETC_FILES: [&str; 8] = [
    "passwd",
    "group",
    "nsswitch.conf",
    "hosts",
    "resolv.conf",
    "localtime",
    "ld.so.cache",
    "ld.so.conf",
];

/// Directories bound read-only from `/etc`.
const ETC_DIRS: [&str; 3] = ["/etc/ld.so.conf.d", "/etc/ssl", "/etc/ca-certificates"];

/// Runtime directories a toolchain may execute from. `/usr/local` covers
/// distro-independent installs such as the Rust image's `/usr/local/cargo`.
const RUNTIME_DIRS: [&str; 9] = [
    "/usr",
    "/usr/local",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/opt",
    "/nix",
    "/snap",
];

/// Per-user toolchains, never the whole home. `~/.cargo` itself is not bound
/// because it can hold registry credentials.
const USER_TOOL_DIRS: [&str; 4] = [
    ".cargo/bin",
    ".cargo/registry",
    ".rustup/toolchains",
    ".local/bin",
];

/// Device nodes a shell needs for ordinary redirection and randomness.
const DEVICE_FILES: [&str; 5] = [
    "/dev/null",
    "/dev/zero",
    "/dev/urandom",
    "/dev/random",
    "/dev/tty",
];

pub fn detect() -> SandboxCapability {
    let mut probe_note = None;
    if let Some(bwrap) = which("bwrap") {
        match probe_userns(&bwrap) {
            Ok(()) => {
                return SandboxCapability {
                    kind: SandboxKind::Bwrap,
                    filesystem_only: false,
                    no_network: true,
                    detail: format!(
                        "bubblewrap at {}; user namespace probe passed",
                        bwrap.display()
                    ),
                };
            }
            Err(err) => {
                probe_note = Some(format!(
                    "bubblewrap at {} failed its user namespace probe: {err}",
                    bwrap.display()
                ));
            }
        }
    }

    if let Some(abi) = effective_abi() {
        let detail = match probe_note {
            Some(note) => format!("Landlock filesystem rules (ABI v{abi}); {note}"),
            None => format!("Landlock filesystem rules (ABI v{abi})"),
        };
        return SandboxCapability {
            kind: SandboxKind::Landlock,
            filesystem_only: true,
            no_network: false,
            detail,
        };
    }

    let detail = match probe_note {
        Some(note) => format!("neither bubblewrap nor Landlock is available; {note}"),
        None => "neither bubblewrap nor Landlock is available".to_string(),
    };
    SandboxCapability {
        kind: SandboxKind::None,
        filesystem_only: false,
        no_network: false,
        detail,
    }
}

/// Runs the real user-namespace probe so a present binary is never enough.
pub(crate) fn probe_userns(program: &Path) -> Result<(), String> {
    let mut child = Command::new(program)
        .args(BWRAP_PROBE_ARGS)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("could not start the probe: {err}"))?;
    let deadline = Instant::now() + BWRAP_PROBE_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => {
                let mut stderr = String::new();
                if let Some(mut pipe) = child.stderr.take() {
                    let _ = pipe.read_to_string(&mut stderr);
                }
                let stderr = stderr.trim();
                return Err(if stderr.is_empty() {
                    format!("probe exited with {status}")
                } else {
                    format!("probe exited with {status}: {stderr}")
                });
            }
            Ok(None) => {}
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("could not wait for the probe: {err}"));
            }
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "probe timed out after {} ms",
                BWRAP_PROBE_TIMEOUT.as_millis()
            ));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// The highest Landlock ABI both the kernel and the crate understand.
///
/// `landlock` 0.4.8 keeps `LandlockStatus::current()` private, so this mirrors
/// its version probe: a null ruleset with `LANDLOCK_CREATE_RULESET_VERSION`.
fn effective_abi() -> Option<ABI> {
    const LANDLOCK_CREATE_RULESET_VERSION: libc::c_uint = 1;
    // SAFETY: the version probe passes a null ruleset and a zero size.
    let version = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<libc::c_void>(),
            0usize,
            LANDLOCK_CREATE_RULESET_VERSION,
        )
    };
    if version > 0 {
        Some(ABI::from(version as i32))
    } else {
        None
    }
}

pub fn wrap(
    kind: SandboxKind,
    spec: &SandboxSpec,
    workspace: &Path,
    temp_root: &Path,
    command: &str,
) -> Result<WrappedCommand, SandboxError> {
    match kind {
        SandboxKind::Bwrap => wrap_bwrap(spec, workspace, temp_root, command),
        SandboxKind::Landlock => Ok(wrap_landlock(spec, workspace, temp_root, command)),
        other => Err(SandboxError::Unsupported(format!(
            "{other:?} execution is not available on Linux"
        ))),
    }
}

fn wrap_bwrap(
    spec: &SandboxSpec,
    workspace: &Path,
    temp_root: &Path,
    command: &str,
) -> Result<WrappedCommand, SandboxError> {
    let bwrap = which("bwrap")
        .ok_or_else(|| SandboxError::Unavailable("bubblewrap is not installed".to_string()))?;
    Ok(WrappedCommand {
        program: bwrap,
        args: bwrap_args(workspace, temp_root, &spec.cwd, command),
        // `--clearenv` and `--setenv` define the inside; nothing is inherited.
        env: Vec::new(),
        cwd: spec.cwd.clone(),
        workspace: workspace.to_path_buf(),
        temp_root: temp_root.to_path_buf(),
        kind: SandboxKind::Bwrap,
        filesystem_only: false,
    })
}

fn bwrap_args(workspace: &Path, temp_root: &Path, cwd: &Path, command: &str) -> Vec<String> {
    let mut args: Vec<String> = [
        "--die-with-parent",
        "--unshare-all",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--clearenv",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
    ]
    .map(String::from)
    .to_vec();

    // /usr first so the merged-usr symlinks below point into a mounted tree.
    for dir in RUNTIME_DIRS {
        let path = Path::new(dir);
        match dir {
            "/bin" | "/sbin" => bind_or_symlink(&mut args, path),
            _ => ro_bind(&mut args, path),
        }
    }
    for file in ETC_FILES {
        ro_bind(&mut args, &Path::new("/etc").join(file));
    }
    for dir in ETC_DIRS {
        ro_bind(&mut args, Path::new(dir));
    }
    // Per-user toolchains (rustup, local bins) live under the real home, but
    // only these named subdirectories are exposed, read-only.
    for dir in user_tool_dirs() {
        ro_bind(&mut args, &dir);
    }

    bind(&mut args, workspace);
    bind(&mut args, temp_root);
    args.push("--chdir".to_string());
    args.push(cwd.to_string_lossy().into_owned());

    let path = shell_path();
    let temp = temp_root.to_string_lossy().into_owned();
    let user = user_name();
    for (key, value) in [
        ("PATH", path.as_str()),
        ("LANG", "C.UTF-8"),
        ("HOME", temp.as_str()),
        ("TMPDIR", temp.as_str()),
        ("USER", user.as_str()),
        ("LOGNAME", user.as_str()),
        ("SHELL", "/bin/sh"),
    ] {
        setenv(&mut args, key, value);
    }
    for (key, value) in toolchain_env() {
        setenv(&mut args, &key, &value);
    }

    args.push("--".to_string());
    args.push("/bin/sh".to_string());
    args.push("-lc".to_string());
    args.push(command.to_string());
    args
}

fn wrap_landlock(
    spec: &SandboxSpec,
    workspace: &Path,
    temp_root: &Path,
    command: &str,
) -> WrappedCommand {
    let temp = temp_root.to_string_lossy().into_owned();
    let mut env = vec![
        ("HOME".to_string(), temp.clone()),
        ("TMPDIR".to_string(), temp),
    ];
    env.extend(toolchain_env());
    WrappedCommand {
        program: PathBuf::from("/bin/sh"),
        args: vec!["-lc".to_string(), command.to_string()],
        env,
        cwd: spec.cwd.clone(),
        workspace: workspace.to_path_buf(),
        temp_root: temp_root.to_path_buf(),
        kind: SandboxKind::Landlock,
        filesystem_only: true,
    }
}

/// Applies the Landlock ruleset to `command` before it execs.
///
/// Everything that can fail, allocate, or open a path is built here in the
/// parent. The `pre_exec` closure only calls `restrict_self()`, because a
/// forked child must stay async-signal-safe.
pub(crate) fn constrain(
    command: &mut Command,
    wrapped: &WrappedCommand,
) -> Result<(), SandboxError> {
    use std::os::unix::process::CommandExt;

    let mut ruleset = Some(build_ruleset(wrapped)?);
    // SAFETY: the closure runs in the child between fork and exec. It performs
    // one Landlock syscall and no path lookup, allocation, or lock acquisition
    // on the success path.
    unsafe {
        command.pre_exec(move || {
            let ruleset = ruleset
                .take()
                .ok_or_else(|| std::io::Error::other("Landlock ruleset was already applied"))?;
            ruleset
                .restrict_self()
                .map(|_| ())
                .map_err(std::io::Error::other)
        });
    }
    Ok(())
}

fn build_ruleset(wrapped: &WrappedCommand) -> Result<RulesetCreated, SandboxError> {
    let abi = effective_abi().ok_or_else(|| {
        SandboxError::Unavailable("Landlock ABI is not available on this kernel".to_string())
    })?;

    let all = AccessFs::from_all(abi);
    let read = AccessFs::from_read(abi);
    let read_only = read & !AccessFs::Execute;
    let file_access = AccessFs::from_file(abi) & !AccessFs::Execute;

    let mut ruleset = Ruleset::default()
        .handle_access(all)
        .map_err(|err| landlock_error("cannot handle Landlock access", err))?
        .create()
        .map_err(|err| landlock_error("cannot create the Landlock ruleset", err))?;

    for dir in RUNTIME_DIRS {
        add_rule(&mut ruleset, Path::new(dir), read)?;
    }
    for file in ETC_FILES {
        add_rule(&mut ruleset, &Path::new("/etc").join(file), read_only)?;
    }
    for dir in ETC_DIRS {
        add_rule(&mut ruleset, Path::new(dir), read_only)?;
    }
    for dir in user_tool_dirs() {
        add_rule(&mut ruleset, &dir, read)?;
    }
    for dir in ["/proc", "/sys"] {
        add_rule(&mut ruleset, Path::new(dir), read_only)?;
    }

    add_rule(&mut ruleset, &wrapped.workspace, all)?;
    add_rule(&mut ruleset, &wrapped.temp_root, all)?;

    for device in DEVICE_FILES {
        add_rule(&mut ruleset, Path::new(device), file_access)?;
    }
    add_rule(&mut ruleset, Path::new("/dev"), read_only)?;

    Ok(ruleset)
}

fn add_rule(
    ruleset: &mut RulesetCreated,
    path: &Path,
    access: BitFlags<AccessFs>,
) -> Result<(), SandboxError> {
    if !path.exists() {
        return Ok(());
    }
    let fd = PathFd::new(path)
        .map_err(|err| landlock_error(&format!("cannot open '{}'", path.display()), err))?;
    ruleset
        .add_rule(PathBeneath::new(fd, access))
        .map_err(|err| {
            landlock_error(&format!("cannot add a rule for '{}'", path.display()), err)
        })?;
    Ok(())
}

fn landlock_error(context: &str, err: impl std::fmt::Display) -> SandboxError {
    SandboxError::Unavailable(format!("{context}: {err}"))
}

fn bind(args: &mut Vec<String>, path: &Path) {
    let value = path.to_string_lossy().into_owned();
    args.push("--bind".to_string());
    args.push(value.clone());
    args.push(value);
}

fn ro_bind(args: &mut Vec<String>, path: &Path) {
    if !path.exists() {
        return;
    }
    let value = path.to_string_lossy().into_owned();
    args.push("--ro-bind".to_string());
    args.push(value.clone());
    args.push(value);
}

/// `/bin` and `/sbin` are symlinks into `/usr` on merged-usr systems. Recreate
/// the link instead of binding a second copy of the same tree.
fn bind_or_symlink(args: &mut Vec<String>, path: &Path) {
    if !path.exists() {
        return;
    }
    if let Ok(link) = path.read_link() {
        let link = link.to_string_lossy().into_owned();
        if link.starts_with("usr/") || link.starts_with("/usr/") {
            args.push("--symlink".to_string());
            args.push(link);
            args.push(path.to_string_lossy().into_owned());
            return;
        }
    }
    ro_bind(args, path);
}

fn setenv(args: &mut Vec<String>, key: &str, value: &str) {
    args.push("--setenv".to_string());
    args.push(key.to_string());
    args.push(value.to_string());
}

fn user_name() -> String {
    ["USER", "LOGNAME"]
        .iter()
        .find_map(|key| std::env::var(key).ok())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "cottage".to_string())
}

/// Existing per-user toolchain directories under the account home.
fn user_tool_dirs() -> Vec<PathBuf> {
    let Some(home) = account_home() else {
        return Vec::new();
    };
    USER_TOOL_DIRS
        .iter()
        .map(|rel| home.join(rel))
        .filter(|dir| dir.exists())
        .collect()
}

/// Rustup needs `RUSTUP_HOME`/`CARGO_HOME` when the toolchain lives outside the
/// private home. Pass them through only when the parent already set them and
/// the directory exists.
fn toolchain_env() -> Vec<(String, String)> {
    ["RUSTUP_HOME", "CARGO_HOME"]
        .iter()
        .filter_map(|key| {
            let value = std::env::var(key).ok()?;
            if Path::new(&value).is_dir() {
                Some((key.to_string(), value))
            } else {
                None
            }
        })
        .collect()
}

fn which(tool: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(tool))
        .find(|candidate| candidate.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_reports_a_failing_command() {
        let error = probe_userns(Path::new("/bin/false")).expect_err("false must fail the probe");
        assert!(error.contains("probe exited with"), "got {error}");
    }

    #[test]
    fn probe_accepts_a_zero_exit() {
        probe_userns(Path::new("/bin/true")).expect("true exits zero");
    }

    #[test]
    fn probe_reports_a_missing_binary() {
        let error = probe_userns(Path::new("/nonexistent/bwrap"))
            .expect_err("a missing binary must fail the probe");
        assert!(error.contains("could not start"), "got {error}");
    }
}
