//! End-to-end checks against the shipped binary.
//!
//! The unit tests drive `serve_connection` over a duplex stream. These tests
//! start the real daemon on a temporary socket and speak through the real
//! `attach` bridge, so the framing, the socket lifecycle, and the workspace
//! boundary are exercised together.

#![cfg(unix)]

use std::io::{BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const BIN: &str = env!("CARGO_BIN_EXE_cottage-agent");

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        // A short base keeps the default socket path under the platform's
        // sun_path limit; macOS `/tmp` is a symlink to `/private/tmp`, and
        // explicit socket parents must not be symlinks.
        let base = if cfg!(target_os = "macos") {
            PathBuf::from("/private/tmp")
        } else {
            PathBuf::from("/tmp")
        };
        let path = base.join(format!("cottage-agent-test-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&path).expect("temp dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Daemon {
    child: Option<Child>,
    socket: PathBuf,
}

impl Daemon {
    fn start(dir: &Path) -> Self {
        let socket = dir.join("agent.sock");
        let child = Command::new(BIN)
            .arg("serve")
            .arg("--socket")
            .arg(&socket)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn daemon");
        let daemon = Self {
            child: Some(child),
            socket,
        };
        daemon.wait_for_socket();
        daemon
    }

    fn wait_for_socket(&self) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if self.socket.exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("daemon did not create {}", self.socket.display());
    }

    /// Sends each request over a fresh attach connection and returns the lines.
    fn request(&self, requests: &[Value]) -> Vec<Value> {
        let mut child = Command::new(BIN)
            .arg("attach")
            .arg("--stdio")
            .arg("--socket")
            .arg(&self.socket)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn attach");
        {
            let stdin = child.stdin.as_mut().expect("stdin");
            for request in requests {
                writeln!(stdin, "{request}").expect("write request");
            }
        }
        drop(child.stdin.take());
        let output = child.wait_with_output().expect("attach output");
        assert!(
            output.status.success(),
            "attach failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout)
            .expect("utf8 stdout")
            .lines()
            .map(|line| serde_json::from_str(line).expect("json line"))
            .collect()
    }

    /// Sends SIGTERM and waits, escalating to SIGKILL after two seconds.
    fn stop(&mut self) -> Option<i32> {
        let mut child = self.child.take()?;
        // SAFETY: `child` is a live process this test spawned.
        unsafe {
            libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => return status.code(),
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                Ok(None) => {
                    let _ = child.kill();
                    return child.wait().ok().and_then(|status| status.code());
                }
                Err(_) => return None,
            }
        }
    }

    fn terminate(mut self) -> i32 {
        self.stop().unwrap_or(-1)
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        // A panicking or interrupted test must not orphan a daemon that would
        // otherwise live until the 24-hour idle exit.
        let _ = self.stop();
    }
}

fn initialize() -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": { "protocol": 1, "client": "integration" },
    })
}

#[test]
fn the_daemon_serves_a_session_and_its_workspace_over_a_real_socket() {
    let temp = TempDir::new("roundtrip");
    let workspace = temp.path().join("workspace");
    std::fs::create_dir_all(&workspace).expect("workspace");
    std::fs::write(workspace.join("notes.md"), b"hello").expect("seed file");
    let before = std::fs::metadata(temp.path())
        .expect("metadata")
        .permissions()
        .mode()
        & 0o777;
    let daemon = Daemon::start(temp.path());

    let dir_mode = std::fs::metadata(temp.path())
        .expect("metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(
        dir_mode, before,
        "an explicit --socket parent keeps the mode it had"
    );
    let socket_mode = std::fs::metadata(&daemon.socket)
        .expect("socket metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(socket_mode, 0o600, "socket must be user-only");

    let created = daemon.request(&[
        initialize(),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "session.create",
            "params": { "workspace": workspace },
        }),
    ]);
    let id = created[1]["result"]["session"]
        .as_str()
        .expect("session id")
        .to_owned();

    let responses = daemon.request(&[
        initialize(),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "fs.mkdir",
            "params": { "session": id, "path": "nested" },
        }),
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "fs.list",
            "params": { "session": id, "path": "." },
        }),
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "fs.read",
            "params": { "session": id, "path": "notes.md" },
        }),
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "fs.read",
            "params": { "session": id, "path": ".." },
        }),
        json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "session.stop",
            "params": { "session": id },
        }),
    ]);

    assert_eq!(responses[1]["result"]["ok"], true);
    let entries = responses[2]["result"]["entries"]
        .as_array()
        .expect("entries");
    let names: Vec<&str> = entries
        .iter()
        .map(|entry| entry["name"].as_str().expect("name"))
        .collect();
    assert!(names.contains(&"notes.md"), "{names:?}");
    assert!(names.contains(&"nested"), "{names:?}");
    assert_eq!(responses[3]["result"]["content"], "hello");
    assert_eq!(responses[3]["result"]["truncated"], false);
    assert_eq!(responses[4]["error"]["code"], -32012);
    assert_eq!(responses[5]["result"]["ok"], true);

    assert_eq!(daemon.terminate(), 0);
    assert!(!temp.path().join("agent.sock").exists(), "socket removed");
    assert!(
        temp.path().join("agent.lock").exists(),
        "the lock file stays behind; only the socket is unlinked"
    );
}

#[test]
fn the_default_home_socket_is_private_and_cleaned_up() {
    let temp = TempDir::new("default-home");
    let home = temp.path().join("home");
    std::fs::create_dir_all(&home).expect("home");

    let mut child = Command::new(BIN)
        .arg("serve")
        .env("HOME", &home)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn daemon");
    let socket = home.join(".cottage").join("agent.sock");
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline && !socket.exists() {
        std::thread::sleep(Duration::from_millis(20));
    }
    if !socket.exists() {
        let mut stderr = String::new();
        if let Some(mut pipe) = child.stderr.take() {
            let _ = pipe.read_to_string(&mut stderr);
        }
        panic!("default socket was not created: {stderr} (home {home:?})");
    }

    let dir_mode = std::fs::metadata(home.join(".cottage"))
        .expect("runtime dir")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(dir_mode, 0o700, "the created runtime directory is private");
    let socket_mode = std::fs::metadata(&socket)
        .expect("socket")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(socket_mode, 0o600);

    unsafe {
        libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
    }
    assert_eq!(child.wait().expect("exit").code(), Some(0));
    assert!(!socket.exists(), "socket removed on SIGTERM");
    assert!(home.join(".cottage").join("agent.lock").exists());
}

#[test]
fn attach_exits_when_the_daemon_dies_with_stdin_open() {
    let temp = TempDir::new("attach-exit");
    let daemon = Daemon::start(temp.path());
    let mut attach = Command::new(BIN)
        .arg("attach")
        .arg("--stdio")
        .arg("--socket")
        .arg(&daemon.socket)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn attach");
    // Hold the request side open for the whole test.
    let _stdin = attach.stdin.take().expect("stdin");

    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(daemon.terminate(), 0);

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(status) = attach.try_wait().expect("wait") {
            assert!(status.success(), "attach exit: {status}");
            return;
        }
        assert!(
            Instant::now() < deadline,
            "attach stayed alive after the daemon died with stdin open"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn dropping_the_daemon_stops_it() {
    let temp = TempDir::new("drop");
    let daemon = Daemon::start(temp.path());
    let socket = daemon.socket.clone();
    drop(daemon);
    assert!(
        !socket.exists(),
        "Drop must SIGTERM the daemon and let it remove its socket"
    );
}

#[test]
fn a_second_daemon_on_the_same_socket_is_refused() {
    let temp = TempDir::new("lock");
    let daemon = Daemon::start(temp.path());

    let output = Command::new(BIN)
        .arg("serve")
        .arg("--socket")
        .arg(&daemon.socket)
        .output()
        .expect("second daemon");
    assert!(!output.status.success(), "second daemon must fail");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("already holds"), "{stderr}");

    assert_eq!(daemon.terminate(), 0);
}

#[test]
fn the_attach_bridge_reports_a_missing_socket() {
    let temp = TempDir::new("missing");
    let output = Command::new(BIN)
        .arg("attach")
        .arg("--stdio")
        .arg("--socket")
        .arg(temp.path().join("absent.sock"))
        .stdin(Stdio::null())
        .output()
        .expect("attach");
    assert!(!output.status.success());

    let mut stdout = String::new();
    BufReader::new(output.stdout.as_slice())
        .read_to_string(&mut stdout)
        .expect("stdout");
    assert!(stdout.is_empty(), "no frames on a failed connect");
}

#[test]
fn a_prompt_over_the_daemon_socket_reaches_the_model_bridge() {
    // The production accept path is what installs the model link. A prompt
    // must be accepted there, not refused with "agent bridge is not
    // connected", which is what happens when the accept path serves a
    // connection without a link.
    let temp = TempDir::new("prompt");
    let workspace = temp.path().join("workspace");
    std::fs::create_dir_all(&workspace).expect("workspace");
    let daemon = Daemon::start(temp.path());

    let created = daemon.request(&[
        initialize(),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "session.create",
            "params": { "workspace": workspace },
        }),
    ]);
    let session = created[1]["result"]["session"]
        .as_str()
        .expect("session id")
        .to_owned();

    let lines = daemon.request(&[
        initialize(),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "session.prompt",
            "params": { "session": session.clone(), "text": "hello" },
        }),
    ]);
    let prompt = lines
        .iter()
        .find(|line| line["id"] == 2)
        .unwrap_or_else(|| panic!("no prompt response: {lines:?}"));
    assert_eq!(
        prompt["result"]["accepted"], true,
        "the prompt was refused: {prompt}"
    );

    let stopped = daemon.request(&[
        initialize(),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "session.stop",
            "params": { "session": session },
        }),
    ]);
    let stop = stopped
        .iter()
        .find(|line| line["id"] == 2)
        .unwrap_or_else(|| panic!("no stop response: {stopped:?}"));
    assert_eq!(stop["result"]["ok"], true);
}
