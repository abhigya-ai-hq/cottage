//! Remote platform detection and helper installation.
//!
//! The helper is a per-platform binary shipped as a Tauri resource. Nothing is
//! fetched at runtime: the local bytes are hashed, uploaded over the SSH
//! channel's stdin, moved into place with mode `0700`, and the remote copy is
//! re-read to verify that the version and the hash match.
//!
//! Every command is a fixed string. No value from the config file, the UI, or
//! the environment is interpolated into it, so a host alias can never become
//! shell syntax. The alias is validated before any process starts and is handed
//! to `ssh` as a single argument.
//!
//! Installation ends by starting the daemon, because a helper on disk is not a
//! running service: `attach --stdio` connects to `~/.cottage/agent.sock`, and
//! nothing else on the host starts it. Readiness is that same attach returning
//! zero, not the socket file existing: a socket left by a killed daemon is
//! present but refuses connections until a new daemon binds it.

use std::collections::HashMap;
use std::fmt;
use std::io::{Read as _, Write as _};
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, LazyLock, Mutex};

use sha2::{Digest, Sha256};

use super::client::PROTOCOL_VERSION;
use super::host::validate_alias;

/// The supported helper builds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RemoteTarget {
    /// Linux on x86_64.
    LinuxX86_64,
    /// Linux on aarch64.
    LinuxAarch64,
    /// macOS on Apple silicon.
    MacosArm64,
    /// macOS on Intel.
    MacosX86_64,
}

impl RemoteTarget {
    /// The resource directory this target's helper lives in.
    ///
    /// The directory is the target triple, matching the keys in
    /// `tauri.macos.conf.json` and `tauri.linux.conf.json`, so the bundled path
    /// and the published resource path cannot drift apart.
    pub fn resource_dir(self) -> &'static str {
        match self {
            Self::LinuxX86_64 => "x86_64-unknown-linux-gnu",
            Self::LinuxAarch64 => "aarch64-unknown-linux-gnu",
            Self::MacosArm64 => "aarch64-apple-darwin",
            Self::MacosX86_64 => "x86_64-apple-darwin",
        }
    }
}

impl fmt::Display for RemoteTarget {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::LinuxX86_64 => "linux-x86_64",
            Self::LinuxAarch64 => "linux-aarch64",
            Self::MacosArm64 => "macos-aarch64",
            Self::MacosX86_64 => "macos-x86_64",
        })
    }
}

/// Runs commands on a host. The production implementation is [`SshRunner`];
/// tests substitute a recording fake and never start a process.
pub trait RemoteRunner {
    /// Runs `command` and waits for it.
    fn capture(&self, alias: &str, command: &str) -> Result<Output, InstallError>;

    /// Runs `command` with `bytes` on its stdin and waits for it.
    fn upload(&self, alias: &str, command: &str, bytes: &[u8]) -> Result<Output, InstallError>;
}

/// What one install attempt did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InstallOutcome {
    /// The remote helper already reports this protocol and the same hash.
    AlreadyCurrent {
        /// The version line the remote helper printed.
        version: String,
        /// The SHA-256 of the helper, lowercase hex.
        hash: String,
    },
    /// The helper was uploaded and the remote copy verified.
    Installed {
        /// The version line the remote helper printed.
        version: String,
        /// The SHA-256 of the helper, lowercase hex.
        hash: String,
    },
}

/// Why detection or installation failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InstallError {
    /// The alias would not be safe as an `ssh` argument.
    InvalidAlias,
    /// The remote OS and architecture are not a target this build ships.
    UnsupportedTarget {
        /// The `uname -s` output.
        system: String,
        /// The `uname -m` output.
        machine: String,
    },
    /// The bundled helper for this platform is not in the app's resources.
    HelperMissing,
    /// `ssh` could not be started, or the channel broke.
    Ssh {
        /// The operating system message.
        message: String,
    },
    /// The remote command ran and failed.
    CommandFailed {
        /// A short, path-free description from stderr.
        message: String,
    },
    /// The remote copy did not report the version and hash that were uploaded.
    VerificationFailed {
        /// A short description of what did not match.
        message: String,
    },
    /// The helper is in place but its daemon did not answer on its socket.
    DaemonStart {
        /// A short, path-free description.
        message: String,
    },
    /// A local file could not be read.
    Io {
        /// The operating system message; never the helper's path.
        message: String,
    },
}

impl fmt::Display for InstallError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidAlias => formatter.write_str("invalid SSH host alias"),
            Self::UnsupportedTarget { system, machine } => {
                write!(formatter, "unsupported remote platform: {system} {machine}")
            }
            Self::HelperMissing => {
                formatter.write_str("the agent helper for this platform is not bundled")
            }
            Self::Ssh { message } => write!(formatter, "ssh failed: {message}"),
            Self::CommandFailed { message } => {
                write!(formatter, "remote command failed: {message}")
            }
            Self::VerificationFailed { message } => {
                write!(formatter, "the installed helper did not verify: {message}")
            }
            Self::DaemonStart { message } => {
                write!(
                    formatter,
                    "the remote agent daemon did not start: {message}"
                )
            }
            Self::Io { message } => write!(formatter, "could not read the helper: {message}"),
        }
    }
}

impl std::error::Error for InstallError {}

/// The system `ssh` binary.
#[derive(Clone, Debug, Default)]
pub struct SshRunner;

impl SshRunner {
    /// A runner that shells out to `ssh` from `PATH`.
    pub fn new() -> Self {
        Self
    }
}

impl RemoteRunner for SshRunner {
    fn capture(&self, alias: &str, command: &str) -> Result<Output, InstallError> {
        let arguments = ssh_arguments(alias, command)?;
        Command::new("ssh")
            .args(&arguments)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|error| InstallError::Ssh {
                message: error.to_string(),
            })
    }

    fn upload(&self, alias: &str, command: &str, bytes: &[u8]) -> Result<Output, InstallError> {
        let arguments = ssh_arguments(alias, command)?;
        let mut child = Command::new("ssh")
            .args(&arguments)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| InstallError::Ssh {
                message: error.to_string(),
            })?;

        // Drain both output pipes while the bytes are written. An `ssh` child
        // whose stdout pipe fills would otherwise stop copying stdin and block
        // this write; the install command writes nothing, but the trait allows
        // a command that does.
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let stdout_reader = std::thread::spawn(move || {
            let mut buffer = Vec::new();
            if let Some(mut pipe) = stdout {
                let _ = pipe.read_to_end(&mut buffer);
            }
            buffer
        });
        let stderr_reader = std::thread::spawn(move || {
            let mut buffer = Vec::new();
            if let Some(mut pipe) = stderr {
                let _ = pipe.read_to_end(&mut buffer);
            }
            buffer
        });

        // The helper is written while `ssh` copies stdin to the remote command.
        // Dropping the handle closes the request side so the remote `cat`
        // finishes and the following `chmod` and `mv` run.
        let mut stdin = child.stdin.take();
        let written = match stdin.as_mut() {
            Some(handle) => handle.write_all(bytes),
            None => Ok(()),
        };
        drop(stdin);

        let status = child.wait().map_err(|error| InstallError::Ssh {
            message: error.to_string(),
        })?;
        let output = Output {
            status,
            stdout: stdout_reader.join().unwrap_or_default(),
            stderr: stderr_reader.join().unwrap_or_default(),
        };
        if let Err(error) = written {
            // The remote shell usually explains a broken transfer better than
            // the local pipe error, so prefer its stderr when there is one.
            let message = first_stderr_line(&output).unwrap_or_else(|| error.to_string());
            return Err(InstallError::Ssh { message });
        }
        Ok(output)
    }
}

/// The argument vector for one `ssh` invocation, without a local shell.
///
/// `--` comes before the destination so option parsing stops under a
/// non-permuting getopt too, where an alias followed by `--` would otherwise
/// make the remote shell try to run `--`.
fn ssh_arguments(alias: &str, command: &str) -> Result<Vec<String>, InstallError> {
    validate_alias(alias).map_err(|_| InstallError::InvalidAlias)?;
    Ok([
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "StrictHostKeyChecking=yes",
        "--",
        alias,
        command,
    ]
    .into_iter()
    .map(str::to_owned)
    .collect())
}

/// The one command that reports the remote OS and architecture.
const DETECT_COMMAND: &str = "uname -s; uname -m";

/// The one command that reports the remote helper's version and hash.
///
/// The `-x` guard keeps a missing helper from printing shell noise; a missing
/// helper is the normal first-connect state, not a failure.
const VERSION_COMMAND: &str = concat!(
    "if [ -x \"$HOME/.cottage/bin/cottage-agent\" ]; then ",
    "\"$HOME/.cottage/bin/cottage-agent\" version; ",
    "{ sha256sum \"$HOME/.cottage/bin/cottage-agent\" 2>/dev/null ",
    "|| shasum -a 256 \"$HOME/.cottage/bin/cottage-agent\" 2>/dev/null; }; ",
    "fi"
);

/// The one command that replaces the remote helper atomically.
///
/// The new bytes land in a sibling file with mode `0700`, then move over the
/// old binary in the same directory, so a broken upload never leaves a
/// half-written executable behind. A failed `cat` removes its partial file:
/// nothing else would, and it is a copy of the binary with mode `0700`.
const INSTALL_COMMAND: &str = concat!(
    "umask 077 && mkdir -p \"$HOME/.cottage/bin\" && ",
    "new=\"$HOME/.cottage/bin/cottage-agent.new.$$\" && ",
    "rm -f \"$new\" && ",
    "{ cat > \"$new\" || { rm -f \"$new\"; exit 1; }; } && ",
    "chmod 700 \"$new\" && ",
    "mv \"$new\" \"$HOME/.cottage/bin/cottage-agent\""
);

/// One lock per SSH alias, so two connects for the same host never upload and
/// verify over each other's helper. The lock covers the whole install,
/// including the daemon start, because each step reads what the last one wrote.
static INSTALL_LOCKS: LazyLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn install_lock(alias: &str) -> Arc<Mutex<()>> {
    let mut locks = INSTALL_LOCKS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    Arc::clone(
        locks
            .entry(alias.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(()))),
    )
}

/// The one command that starts the remote daemon and waits for it to answer.
///
/// `serve` always starts, even when a socket is already there: the daemon lock
/// makes the extra process exit at once, and a lock with no live daemon behind
/// it (a stale socket) is recovered rather than trusted. The daemon detaches
/// from the SSH channel, so it keeps running after the command returns, and its
/// output goes to a log the user can read.
///
/// Readiness is an attach, not the socket file: a socket left behind by a
/// `kill -9` is still a socket, but connecting to it fails until the new daemon
/// binds. The probe is `attach --stdio` with closed stdin, so it connects,
/// half-closes, and exits when the daemon closes the connection. It opens no
/// session and sends no request. The empty stdin is what makes it return: the
/// daemon sees EOF and ends the connection. Fifty probes of `0.1` seconds apart
/// bound the wait at about five seconds.
const DAEMON_START_COMMAND: &str = concat!(
    "umask 077; ",
    "mkdir -p \"$HOME/.cottage\" || exit 1; ",
    "nohup \"$HOME/.cottage/bin/cottage-agent\" serve </dev/null ",
    ">>\"$HOME/.cottage/agent.log\" 2>&1 & ",
    "i=0; ",
    "while ! \"$HOME/.cottage/bin/cottage-agent\" attach --stdio ",
    "</dev/null >/dev/null 2>&1; do ",
    "i=$((i + 1)); ",
    "if [ \"$i\" -ge 50 ]; then exit 1; fi; ",
    "sleep 0.1; ",
    "done"
);

/// Starts the remote daemon and waits until an attach succeeds.
///
/// The daemon is what `attach --stdio` connects to, so it has to be running
/// before a session opens. The command names the installed helper path and
/// nothing else, so no value is interpolated into it.
pub fn ensure_daemon(runner: &dyn RemoteRunner, alias: &str) -> Result<(), InstallError> {
    validate_alias(alias).map_err(|_| InstallError::InvalidAlias)?;
    let output = runner.capture(alias, DAEMON_START_COMMAND)?;
    if !output.status.success() {
        return Err(InstallError::DaemonStart {
            message: "the daemon did not accept an attach within five seconds".into(),
        });
    }
    Ok(())
}

/// Detects the remote platform from one fixed command.
pub fn detect_target(runner: &dyn RemoteRunner, alias: &str) -> Result<RemoteTarget, InstallError> {
    validate_alias(alias).map_err(|_| InstallError::InvalidAlias)?;
    let output = runner.capture(alias, DETECT_COMMAND)?;
    if !output.status.success() {
        return Err(InstallError::CommandFailed {
            message: failure_message(&output),
        });
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut lines = text.lines().map(str::trim);
    let system = lines.next().unwrap_or_default();
    let machine = lines.next().unwrap_or_default();
    match (system, machine) {
        ("Linux", "x86_64") => Ok(RemoteTarget::LinuxX86_64),
        ("Linux", "aarch64") | ("Linux", "arm64") => Ok(RemoteTarget::LinuxAarch64),
        ("Darwin", "arm64") => Ok(RemoteTarget::MacosArm64),
        ("Darwin", "x86_64") => Ok(RemoteTarget::MacosX86_64),
        _ => Err(InstallError::UnsupportedTarget {
            system: system.to_owned(),
            machine: machine.to_owned(),
        }),
    }
}

/// Where the bundled helper for `target` lives in the app's resources.
///
/// The path is relative to the crate root (`resources/agent/...`). It is not a
/// resolved runtime path: the integration lane must join it onto Tauri's
/// `resource_dir()` before calling [`load_helper`] in a packaged app, or the
/// read will look next to the current working directory.
pub fn helper_resource_path(target: RemoteTarget) -> PathBuf {
    PathBuf::from("resources")
        .join("agent")
        .join(target.resource_dir())
        .join("cottage-agent")
}

/// Reads the bundled helper for `target`, from the crate-relative path.
///
/// A missing artifact is [`InstallError::HelperMissing`] rather than an I/O
/// message, so the caller can name the platform the build does not ship. A
/// packaged app joins [`helper_resource_path`] onto `resource_dir()` instead,
/// so this reader serves the tests that check the bundled artifact.
#[cfg(test)]
pub fn load_helper(target: RemoteTarget) -> Result<Vec<u8>, InstallError> {
    std::fs::read(helper_resource_path(target)).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => InstallError::HelperMissing,
        _ => InstallError::Io {
            message: error.to_string(),
        },
    })
}

/// Installs `helper` on `alias` unless the remote copy is already current, then
/// starts the remote daemon and waits for its socket.
///
/// A remote version is current only when it reports the same protocol and the
/// same SHA-256. Anything else is re-uploaded, so a version skew is an explicit
/// reinstall rather than a silent update. The daemon starts in both cases: a
/// helper on disk is not a running daemon, and the attach that follows needs
/// one.
pub fn install_helper(
    runner: &dyn RemoteRunner,
    alias: &str,
    target: RemoteTarget,
    helper: &[u8],
) -> Result<InstallOutcome, InstallError> {
    validate_alias(alias).map_err(|_| InstallError::InvalidAlias)?;
    let lock = install_lock(alias);
    let _serialized = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let expected = sha256_hex(helper);

    let current = read_remote_state(runner, alias)?;
    if current.is_current(&expected) {
        ensure_daemon(runner, alias)?;
        return Ok(InstallOutcome::AlreadyCurrent {
            version: current.version.unwrap_or_default(),
            hash: expected,
        });
    }

    let upload = runner.upload(alias, INSTALL_COMMAND, helper)?;
    if !upload.status.success() {
        return Err(InstallError::CommandFailed {
            message: failure_message(&upload),
        });
    }

    let installed = read_remote_state(runner, alias)?;
    let Some(version) = installed.version else {
        return Err(InstallError::VerificationFailed {
            message: format!("the {target} helper did not report a version"),
        });
    };
    if installed.hash.as_deref() != Some(expected.as_str()) {
        return Err(InstallError::VerificationFailed {
            message: format!("the {target} helper hash does not match the uploaded bytes"),
        });
    }
    ensure_daemon(runner, alias)?;
    Ok(InstallOutcome::Installed {
        version,
        hash: expected,
    })
}

/// What the remote helper reported.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct RemoteState {
    version: Option<String>,
    hash: Option<String>,
}

impl RemoteState {
    /// True when the remote helper reports the protocol this client speaks
    /// and the exact bytes on disk.
    ///
    /// The version number is not compared: the helper's crate version moves
    /// independently of the protocol, and the hash already pins the bytes. Only
    /// `(protocol N)` with `N == PROTOCOL_VERSION` matters, so `protocol 10`
    /// is not accepted as protocol 1.
    fn is_current(&self, expected_hash: &str) -> bool {
        let protocol_matches = self
            .version
            .as_deref()
            .and_then(protocol_version)
            .is_some_and(|protocol| protocol == PROTOCOL_VERSION);
        protocol_matches && self.hash.as_deref() == Some(expected_hash)
    }
}

/// Reads the `N` from `cottage-agent <version> (protocol N)`.
///
/// Returns `None` for any other text, including a missing, non-numeric, or
/// negative protocol.
fn protocol_version(version_line: &str) -> Option<u32> {
    let rest = version_line.trim().strip_prefix("cottage-agent ")?;
    let (_, protocol) = rest.rsplit_once("(protocol ")?;
    protocol.strip_suffix(')')?.trim().parse().ok()
}

/// Runs the fixed version command and parses its output.
///
/// The exit status is not treated as a failure: a host without the helper
/// answers with no output, and that is the state the install exists to fix.
fn read_remote_state(runner: &dyn RemoteRunner, alias: &str) -> Result<RemoteState, InstallError> {
    let output = runner.capture(alias, VERSION_COMMAND)?;
    Ok(parse_remote_state(&String::from_utf8_lossy(&output.stdout)))
}

/// Parses the first `cottage-agent <version>` line and any 64-hex digest.
fn parse_remote_state(stdout: &str) -> RemoteState {
    let mut state = RemoteState::default();
    for line in stdout.lines() {
        let line = line.trim();
        if state.version.is_none() && line.starts_with("cottage-agent ") {
            state.version = Some(line.to_owned());
            continue;
        }
        if state.hash.is_none() {
            if let Some(token) = line.split_whitespace().next() {
                let is_digest = token.len() == 64
                    && token.chars().all(|character| {
                        character.is_ascii_digit() || ('a'..='f').contains(&character)
                    });
                if is_digest {
                    state.hash = Some(token.to_owned());
                }
            }
        }
    }
    state
}

/// The lowercase hex SHA-256 of `bytes`.
fn sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;

    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        // Writing into a String cannot fail.
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// The first non-empty stderr line, bounded so it fits in an event.
fn first_stderr_line(output: &Output) -> Option<String> {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let line = stderr
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    Some(line.chars().take(200).collect())
}

/// The first non-empty stderr line, or a generic failure.
fn failure_message(output: &Output) -> String {
    first_stderr_line(output).unwrap_or_else(|| "the remote command failed".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::collections::VecDeque;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::process::ExitStatusExt;

    fn output(success: bool, stdout: &str, stderr: &str) -> Output {
        Output {
            status: std::process::ExitStatus::from_raw(if success { 0 } else { 1 << 8 }),
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.as_bytes().to_vec(),
        }
    }

    fn version_output(hash: &str) -> String {
        format!(
            "{}\n{hash}  /home/remote/.cottage/bin/cottage-agent\n",
            cottage_agent::attach::version_line()
        )
    }

    /// The answer a successful daemon start gives: an attach exited zero.
    fn daemon_started() -> Output {
        output(true, "", "")
    }

    /// A temporary `$HOME` with a fake helper, for the shell tests.
    ///
    /// The command is a real shell script, so these tests run it under `sh`
    /// rather than assert on its text alone: retry and exit status are
    /// shell behavior, and the stale-socket failure is exactly that behavior
    /// going wrong.
    struct FakeHome {
        dir: PathBuf,
    }

    impl FakeHome {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "cottage-daemon-start-{name}-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join(".cottage/bin")).expect("home");
            Self { dir }
        }

        fn helper(&self) -> PathBuf {
            self.dir.join(".cottage/bin/cottage-agent")
        }

        /// Writes a helper that answers `serve` at once and fails the first
        /// `failures` attaches, the way `attach` fails while a new daemon has
        /// not yet bound the socket a killed one left behind.
        fn write_helper(&self, failures: u64) {
            let probes = self.dir.join("probes");
            let script = format!(
                "#!/bin/sh\n\
                 if [ \"$1\" != attach ]; then exit 0; fi\n\
                 count=$(cat \"{probes}\" 2>/dev/null || echo 0)\n\
                 count=$((count + 1))\n\
                 echo \"$count\" > \"{probes}\"\n\
                 [ \"$count\" -gt {failures} ]\n",
                probes = probes.display(),
            );
            std::fs::write(self.helper(), script).expect("helper");
            std::fs::set_permissions(self.helper(), std::fs::Permissions::from_mode(0o700))
                .expect("helper mode");
        }

        fn probes(&self) -> u64 {
            std::fs::read_to_string(self.dir.join("probes"))
                .ok()
                .and_then(|text| text.trim().parse().ok())
                .unwrap_or(0)
        }

        /// Runs the fixed start command under `sh` with this home.
        fn run(&self) -> Output {
            Command::new("sh")
                .arg("-c")
                .arg(DAEMON_START_COMMAND)
                .env("HOME", &self.dir)
                .stdin(Stdio::null())
                .output()
                .expect("sh")
        }
    }

    impl Drop for FakeHome {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// Records every command and replays scripted answers; starts no process.
    struct FakeRunner {
        alias: String,
        captures: RefCell<VecDeque<Result<Output, InstallError>>>,
        uploads: RefCell<VecDeque<Result<Output, InstallError>>>,
        capture_commands: RefCell<Vec<String>>,
        upload_commands: RefCell<Vec<String>>,
        uploaded: RefCell<Vec<Vec<u8>>>,
    }

    impl FakeRunner {
        fn new(captures: Vec<Output>, uploads: Vec<Output>) -> Self {
            Self {
                alias: "web".into(),
                captures: RefCell::new(captures.into_iter().map(Ok).collect()),
                uploads: RefCell::new(uploads.into_iter().map(Ok).collect()),
                capture_commands: RefCell::new(Vec::new()),
                upload_commands: RefCell::new(Vec::new()),
                uploaded: RefCell::new(Vec::new()),
            }
        }
    }

    impl RemoteRunner for FakeRunner {
        fn capture(&self, alias: &str, command: &str) -> Result<Output, InstallError> {
            assert_eq!(alias, self.alias);
            self.capture_commands.borrow_mut().push(command.to_owned());
            self.captures
                .borrow_mut()
                .pop_front()
                .expect("a queued capture")
        }

        fn upload(&self, alias: &str, command: &str, bytes: &[u8]) -> Result<Output, InstallError> {
            assert_eq!(alias, self.alias);
            self.upload_commands.borrow_mut().push(command.to_owned());
            self.uploaded.borrow_mut().push(bytes.to_vec());
            self.uploads
                .borrow_mut()
                .pop_front()
                .expect("a queued upload")
        }
    }

    /// Fails the test if it is asked to run anything.
    struct NeverRunner;
    impl RemoteRunner for NeverRunner {
        fn capture(&self, _alias: &str, _command: &str) -> Result<Output, InstallError> {
            panic!("must not run a command")
        }

        fn upload(
            &self,
            _alias: &str,
            _command: &str,
            _bytes: &[u8],
        ) -> Result<Output, InstallError> {
            panic!("must not upload")
        }
    }

    /// A runner whose transfer channel breaks after the remote command starts.
    struct BrokenUpload {
        captures: Cell<u32>,
    }

    impl RemoteRunner for BrokenUpload {
        fn capture(&self, alias: &str, command: &str) -> Result<Output, InstallError> {
            assert_eq!(alias, "web");
            assert_eq!(command, VERSION_COMMAND);
            self.captures.set(self.captures.get() + 1);
            Ok(output(true, "", ""))
        }

        fn upload(
            &self,
            alias: &str,
            _command: &str,
            _bytes: &[u8],
        ) -> Result<Output, InstallError> {
            assert_eq!(alias, "web");
            Err(InstallError::Ssh {
                message: "cat: write error: No space left on device".into(),
            })
        }
    }

    #[test]
    fn a_broken_upload_channel_is_reported_without_verifying() {
        let runner = BrokenUpload {
            captures: Cell::new(0),
        };
        let error = install_helper(&runner, "web", RemoteTarget::LinuxX86_64, b"helper-bytes")
            .expect_err("upload");
        assert_eq!(
            error,
            InstallError::Ssh {
                message: "cat: write error: No space left on device".into(),
            }
        );
        // Only the pre-install state read ran; the verification read did not.
        assert_eq!(runner.captures.get(), 1);
    }

    #[test]
    fn detects_each_supported_target() {
        for (system, machine, target) in [
            ("Linux", "x86_64", RemoteTarget::LinuxX86_64),
            ("Linux", "aarch64", RemoteTarget::LinuxAarch64),
            ("Linux", "arm64", RemoteTarget::LinuxAarch64),
            ("Darwin", "arm64", RemoteTarget::MacosArm64),
            ("Darwin", "x86_64", RemoteTarget::MacosX86_64),
        ] {
            let runner = FakeRunner::new(
                vec![output(true, &format!("{system}\n{machine}\n"), "")],
                vec![],
            );
            assert_eq!(detect_target(&runner, "web").expect("target"), target);
            assert_eq!(runner.capture_commands.borrow()[0], DETECT_COMMAND);
        }
    }

    #[test]
    fn refuses_an_unsupported_target() {
        let runner = FakeRunner::new(vec![output(true, "FreeBSD\namd64\n", "")], vec![]);
        let error = detect_target(&runner, "web").expect_err("unsupported");
        assert_eq!(
            error,
            InstallError::UnsupportedTarget {
                system: "FreeBSD".into(),
                machine: "amd64".into(),
            }
        );

        let runner = FakeRunner::new(vec![output(true, "Darwin\narmv7\n", "")], vec![]);
        assert!(matches!(
            detect_target(&runner, "web"),
            Err(InstallError::UnsupportedTarget { .. })
        ));
    }

    #[test]
    fn reports_a_failed_detection_with_stderr() {
        let runner = FakeRunner::new(
            vec![output(
                false,
                "",
                "ssh: connect to host web port 22: refused\n",
            )],
            vec![],
        );
        let error = detect_target(&runner, "web").expect_err("refused");
        assert_eq!(
            error,
            InstallError::CommandFailed {
                message: "ssh: connect to host web port 22: refused".into(),
            }
        );
    }

    #[test]
    fn a_current_helper_is_not_reuploaded() {
        let helper = b"helper-bytes";
        let hash = sha256_hex(helper);
        let runner = FakeRunner::new(
            vec![output(true, &version_output(&hash), ""), daemon_started()],
            vec![],
        );
        let outcome = install_helper(&runner, "web", RemoteTarget::LinuxX86_64, helper)
            .expect("already current");
        assert_eq!(
            outcome,
            InstallOutcome::AlreadyCurrent {
                version: cottage_agent::attach::version_line(),
                hash,
            }
        );
        assert!(runner.uploaded.borrow().is_empty());
        let commands = runner.capture_commands.borrow();
        assert_eq!(commands[0], VERSION_COMMAND);
        assert_eq!(commands[1], DAEMON_START_COMMAND);
        assert_eq!(
            commands
                .iter()
                .filter(|command| *command == DAEMON_START_COMMAND)
                .count(),
            1,
            "the daemon starts once"
        );
    }

    #[test]
    fn a_hash_mismatch_reuploads_and_verifies() {
        let helper = b"helper-bytes";
        let hash = sha256_hex(helper);
        let runner = FakeRunner::new(
            vec![
                output(true, &version_output(&"0".repeat(64)), ""),
                output(true, &version_output(&hash), ""),
                daemon_started(),
            ],
            vec![output(true, "", "")],
        );
        let outcome =
            install_helper(&runner, "web", RemoteTarget::LinuxX86_64, helper).expect("installed");
        assert_eq!(
            outcome,
            InstallOutcome::Installed {
                version: cottage_agent::attach::version_line(),
                hash: hash.clone(),
            }
        );
        assert_eq!(runner.uploaded.borrow().as_slice(), [helper.to_vec()]);
        assert_eq!(runner.upload_commands.borrow()[0], INSTALL_COMMAND);
        let commands = runner.capture_commands.borrow();
        assert_eq!(commands[2], DAEMON_START_COMMAND);
        assert_eq!(
            commands
                .iter()
                .filter(|command| *command == DAEMON_START_COMMAND)
                .count(),
            1,
            "the daemon starts once"
        );
    }

    #[test]
    fn a_missing_remote_helper_is_installed() {
        let helper = b"helper-bytes";
        let hash = sha256_hex(helper);
        let runner = FakeRunner::new(
            vec![
                output(true, "", ""),
                output(true, &version_output(&hash), ""),
                daemon_started(),
            ],
            vec![output(true, "", "")],
        );
        let outcome =
            install_helper(&runner, "web", RemoteTarget::LinuxX86_64, helper).expect("installed");
        assert!(matches!(outcome, InstallOutcome::Installed { .. }));
        assert_eq!(runner.uploaded.borrow().len(), 1);
        let commands = runner.capture_commands.borrow();
        assert_eq!(commands[2], DAEMON_START_COMMAND);
    }

    #[test]
    fn a_daemon_that_never_accepts_an_attach_is_reported() {
        let helper = b"helper-bytes";
        let hash = sha256_hex(helper);

        // A current helper still gets the daemon started, and that failure is
        // reported instead of claiming the install succeeded.
        let runner = FakeRunner::new(
            vec![
                output(true, &version_output(&hash), ""),
                output(false, "", ""),
            ],
            vec![],
        );
        assert!(matches!(
            install_helper(&runner, "web", RemoteTarget::LinuxX86_64, helper),
            Err(InstallError::DaemonStart { .. })
        ));
        assert_eq!(runner.uploaded.borrow().len(), 0);

        // A fresh install reports the daemon failure too, so the caller never
        // treats a helper on disk as a usable session.
        let runner = FakeRunner::new(
            vec![
                output(true, "", ""),
                output(true, &version_output(&hash), ""),
                output(false, "", "nohup: cannot run command\n"),
            ],
            vec![output(true, "", "")],
        );
        assert!(matches!(
            install_helper(&runner, "web", RemoteTarget::LinuxX86_64, helper),
            Err(InstallError::DaemonStart { .. })
        ));
    }

    #[test]
    fn the_daemon_start_command_is_fixed() {
        assert!(DAEMON_START_COMMAND.contains("umask 077"));
        assert!(DAEMON_START_COMMAND.contains("nohup \"$HOME/.cottage/bin/cottage-agent\" serve"));
        assert!(DAEMON_START_COMMAND.contains("serve </dev/null"));
        assert!(DAEMON_START_COMMAND.contains(">>\"$HOME/.cottage/agent.log\" 2>&1"));
        assert!(DAEMON_START_COMMAND.contains("attach --stdio </dev/null >/dev/null 2>&1; do"));
        assert!(DAEMON_START_COMMAND.contains("[ \"$i\" -ge 50 ]"));
        assert!(DAEMON_START_COMMAND.contains("sleep 0.1"));
        assert!(DAEMON_START_COMMAND.ends_with("done"));
        // A socket file survives `kill -9`, so the path proves nothing about a
        // live daemon. Readiness is the attach, and never the socket's presence.
        assert!(!DAEMON_START_COMMAND.contains("agent.sock"));
        assert!(!DAEMON_START_COMMAND.contains("[ -S"));
        // Every `$HOME` is inside double quotes, so an unset or spaced home
        // cannot split the path into separate words.
        for (index, _) in DAEMON_START_COMMAND.match_indices("$HOME") {
            assert_eq!(
                &DAEMON_START_COMMAND[index - 1..index],
                "\"",
                "a $HOME expansion is unquoted"
            );
        }
    }

    #[test]
    fn the_daemon_start_waits_until_an_attach_succeeds() {
        // Fails twice, then passes: the shell must keep probing a socket that
        // exists but does not answer yet.
        let home = FakeHome::new("stale-socket");
        home.write_helper(2);

        let started = std::time::Instant::now();
        let output = home.run();
        assert!(output.status.success(), "stale socket: {output:?}");
        assert_eq!(
            home.probes(),
            3,
            "the command stopped before the attach passed"
        );
        assert!(
            started.elapsed() >= std::time::Duration::from_millis(150),
            "the command did not wait between probes"
        );
    }

    #[test]
    fn the_daemon_start_fails_when_no_attach_ever_succeeds() {
        let home = FakeHome::new("no-daemon");
        home.write_helper(u64::MAX);

        let output = home.run();
        assert!(
            !output.status.success(),
            "a socket with no daemon behind it must fail the command"
        );
        assert_eq!(
            home.probes(),
            50,
            "the command probes fifty times, then stops"
        );
    }

    #[test]
    fn an_invalid_alias_never_starts_a_daemon() {
        for alias in ["two words", "-oProxyCommand=x", "web;reboot", ""] {
            assert_eq!(
                ensure_daemon(&NeverRunner, alias).expect_err("alias"),
                InstallError::InvalidAlias
            );
        }
    }

    #[test]
    fn a_failed_upload_reports_stderr() {
        let helper = b"helper-bytes";
        let runner = FakeRunner::new(
            vec![output(true, "", "")],
            vec![output(
                false,
                "",
                "cat: write error: No space left on device\n",
            )],
        );
        let error =
            install_helper(&runner, "web", RemoteTarget::LinuxX86_64, helper).expect_err("upload");
        assert_eq!(
            error,
            InstallError::CommandFailed {
                message: "cat: write error: No space left on device".into(),
            }
        );
        // The verification read never happened.
        assert_eq!(runner.capture_commands.borrow().len(), 1);
    }

    #[test]
    fn an_unverified_install_is_refused() {
        let helper = b"helper-bytes";
        let runner = FakeRunner::new(
            vec![
                output(true, "", ""),
                output(true, &version_output(&"f".repeat(64)), ""),
            ],
            vec![output(true, "", "")],
        );
        let error =
            install_helper(&runner, "web", RemoteTarget::LinuxX86_64, helper).expect_err("verify");
        assert!(matches!(error, InstallError::VerificationFailed { .. }));

        let runner = FakeRunner::new(
            vec![output(true, "", ""), output(true, "", "")],
            vec![output(true, "", "")],
        );
        let error = install_helper(&runner, "web", RemoteTarget::LinuxX86_64, helper)
            .expect_err("no version");
        assert!(matches!(error, InstallError::VerificationFailed { .. }));
    }

    #[test]
    fn an_invalid_alias_never_spawns() {
        for alias in ["two words", "-oProxyCommand=x", "web;reboot", ""] {
            assert_eq!(
                detect_target(&NeverRunner, alias).expect_err("alias"),
                InstallError::InvalidAlias
            );
            assert_eq!(
                install_helper(&NeverRunner, alias, RemoteTarget::LinuxX86_64, b"bytes")
                    .expect_err("alias"),
                InstallError::InvalidAlias
            );
        }
    }

    #[test]
    fn parses_a_version_line_and_a_sha256sum_digest() {
        let hash = "a".repeat(64);
        let line = cottage_agent::attach::version_line();
        let state = parse_remote_state(&format!("{line}\n{hash}  /home/remote/cottage-agent\n"));
        assert_eq!(state.version.as_deref(), Some(line.as_str()));
        assert_eq!(state.hash.as_deref(), Some(hash.as_str()));

        // `shasum -a 256` uses two spaces too, and a bare digest works.
        let state = parse_remote_state(&format!("{hash}\n"));
        assert_eq!(state.version, None);
        assert_eq!(state.hash.as_deref(), Some(hash.as_str()));

        // Uppercase is not the shape sha256sum prints.
        let state = parse_remote_state(&format!("{}\n", "A".repeat(64)));
        assert_eq!(state.hash, None);
    }

    #[test]
    fn the_shipped_version_line_is_current() {
        let helper = b"helper-bytes";
        let hash = sha256_hex(helper);
        let state = RemoteState {
            version: Some(cottage_agent::attach::version_line()),
            hash: Some(hash.clone()),
        };
        assert!(state.is_current(&hash));
    }

    #[test]
    fn a_different_protocol_is_not_current() {
        let hash = "a".repeat(64);
        for line in [
            "cottage-agent 0.1.0 (protocol 10)",
            "cottage-agent 0.1.0 (protocol 2)",
            "cottage-agent 0.1.0 (protocol 0)",
            "cottage-agent 0.1.0 (protocol one)",
            "cottage-agent 0.1.0",
            "cottage-agent 10.0.0 (protocol 10)",
            "not the helper 0.1.0 (protocol 1)",
        ] {
            let state = RemoteState {
                version: Some(line.into()),
                hash: Some(hash.clone()),
            };
            assert!(!state.is_current(&hash), "{line} must not be current");
        }

        let state = RemoteState {
            version: Some("cottage-agent 9.9.9 (protocol 1)".into()),
            hash: Some(hash.clone()),
        };
        assert!(state.is_current(&hash));
    }

    #[test]
    fn reads_the_protocol_integer_only() {
        assert_eq!(
            protocol_version(&cottage_agent::attach::version_line()),
            Some(PROTOCOL_VERSION)
        );
        assert_eq!(
            protocol_version("cottage-agent 0.1.0 (protocol 10)"),
            Some(10)
        );
        assert_eq!(
            protocol_version("cottage-agent 0.1.0 (protocol 1)  "),
            Some(1)
        );
        assert_eq!(protocol_version("cottage-agent 1 (protocol 1)"), Some(1));
        assert_eq!(protocol_version("cottage-agent 0.1.0"), None);
        assert_eq!(protocol_version("cottage-agent 0.1.0 (protocol)"), None);
        assert_eq!(protocol_version("cottage-agent 0.1.0 (protocol x)"), None);
        assert_eq!(protocol_version("cottage-agent 0.1.0 protocol 1"), None);
    }

    #[test]
    fn hashes_are_lowercase_hex() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(sha256_hex(b"helper-bytes").len(), 64);
    }

    #[test]
    fn the_helper_path_is_per_target() {
        assert_eq!(
            helper_resource_path(RemoteTarget::LinuxX86_64),
            PathBuf::from("resources/agent/x86_64-unknown-linux-gnu/cottage-agent")
        );
        assert_eq!(
            helper_resource_path(RemoteTarget::LinuxAarch64),
            PathBuf::from("resources/agent/aarch64-unknown-linux-gnu/cottage-agent")
        );
        assert_eq!(
            helper_resource_path(RemoteTarget::MacosArm64),
            PathBuf::from("resources/agent/aarch64-apple-darwin/cottage-agent")
        );
        assert_eq!(
            helper_resource_path(RemoteTarget::MacosX86_64),
            PathBuf::from("resources/agent/x86_64-apple-darwin/cottage-agent")
        );
    }

    #[test]
    fn a_missing_helper_artifact_is_named() {
        // The repository ships no packaged helper yet, so the resource path is
        // absent when the test runs from the crate root.
        if helper_resource_path(RemoteTarget::LinuxX86_64).exists() {
            return;
        }
        assert_eq!(
            load_helper(RemoteTarget::LinuxX86_64).expect_err("missing"),
            InstallError::HelperMissing
        );
    }

    #[test]
    fn the_ssh_arguments_are_fixed() {
        let arguments = ssh_arguments("web", "true").expect("arguments");
        assert_eq!(
            arguments,
            vec![
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "StrictHostKeyChecking=yes",
                "--",
                "web",
                "true",
            ]
        );
        assert_eq!(
            ssh_arguments("web;reboot", "true").expect_err("alias"),
            InstallError::InvalidAlias
        );
    }

    #[test]
    fn the_install_command_removes_a_partial_transfer() {
        let write = INSTALL_COMMAND
            .find("cat > \"$new\"")
            .expect("writes the temp helper");
        let remove = INSTALL_COMMAND
            .find("rm -f \"$new\"")
            .expect("removes a leftover temp file");
        let chmod = INSTALL_COMMAND.find("chmod 700").expect("sets mode");
        let mv = INSTALL_COMMAND
            .find("mv \"$new\"")
            .expect("moves the temp file into place");
        assert!(
            INSTALL_COMMAND.contains("new=\"$HOME/.cottage/bin/cottage-agent.new.$$\""),
            "each upload uses its own temp path"
        );
        assert!(remove < write, "stale temp file is removed before writing");
        assert!(write < chmod, "the upload finishes before chmod");
        assert!(chmod < mv, "mode is set before the atomic move");
        assert!(INSTALL_COMMAND.contains("exit 1"));
        assert!(INSTALL_COMMAND.contains("rm -f \"$new\""));
    }
}
