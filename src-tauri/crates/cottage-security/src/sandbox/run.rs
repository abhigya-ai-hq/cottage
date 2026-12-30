//! Bounded, cancellable command runner for wrapped commands.

use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

use crate::sandbox::{base_env, SandboxError, WrappedCommand};

/// Each stream is capped so a runaway command cannot exhaust memory.
const OUTPUT_CAP: usize = 1024 * 1024;

/// How long output may keep arriving after the command exits before the run
/// returns. A descendant that escaped the process group can hold a pipe open;
/// the grace keeps that from extending the call while still collecting output
/// already in flight.
const EXIT_DRAIN_GRACE: Duration = Duration::from_millis(250);

/// How many read chunks may sit between a reader and the caller. The channel is
/// bounded so a command that writes faster than it is read blocks instead of
/// growing the queue.
const CHUNK_BUFFER: usize = 64;

/// How often the wait loop looks for exit, output, cancellation, and the
/// deadline.
const POLL_INTERVAL: Duration = Duration::from_millis(10);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunOutput {
    pub status: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    /// True when either stream reached the 1 MiB cap and lost output.
    pub truncated: bool,
}

/// The process group of a command that is currently running.
///
/// The runner publishes the group leader's pid once the child starts and
/// clears it before returning. A caller that may abandon the run (for example
/// an async future that can be dropped) holds a [`ChildGroupGuard`] so the
/// group is killed even when the runner never gets to observe the cancel flag.
#[derive(Clone, Debug, Default)]
pub struct ChildGroup {
    /// `0` before the child starts, its pid while it runs, and [`ABANDONED`]
    /// when the caller went away. The abandoned state also covers the window
    /// between the caller dropping and the child being spawned.
    pgid: Arc<AtomicI32>,
}

/// The group state once the caller has gone away.
const ABANDONED: i32 = -1;

impl ChildGroup {
    pub fn new() -> Self {
        Self::default()
    }

    /// A guard that kills the tracked group when dropped, unless the run has
    /// already finished and cleared it.
    pub fn guard(&self) -> ChildGroupGuard {
        ChildGroupGuard {
            pgid: self.pgid.clone(),
        }
    }

    /// Publishes the spawned child's pid.
    ///
    /// Returns false when the caller already abandoned the run; the runner must
    /// kill the just-spawned child and return. The compare-exchange closes the
    /// race where the caller drops the future between `spawn` and this call.
    fn publish(&self, child: &Child) -> bool {
        self.pgid
            .compare_exchange(0, child.id() as i32, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    fn clear(&self) {
        self.pgid.store(0, Ordering::Release);
    }
}

/// Kills the tracked process group when dropped.
///
/// Dropping the caller's future drops this guard, so an abandoned run cannot
/// leave a sandboxed, workspace-writable process group alive. It also marks the
/// group abandoned, so a child spawned after the drop is killed immediately.
#[derive(Debug)]
pub struct ChildGroupGuard {
    pgid: Arc<AtomicI32>,
}

impl Drop for ChildGroupGuard {
    fn drop(&mut self) {
        kill_group(self.pgid.swap(ABANDONED, Ordering::AcqRel));
    }
}

/// Sends `SIGKILL` to a process group. A non-positive pid is ignored.
fn kill_group(pgid: i32) {
    if pgid <= 0 {
        return;
    }
    #[cfg(unix)]
    {
        // SAFETY: the pid was published by `process_group(0)`, so the negated
        // value addresses exactly that group.
        unsafe {
            libc::kill(-pgid, libc::SIGKILL);
        }
    }
    #[cfg(not(unix))]
    let _ = pgid;
}

/// Runs a wrapped command with no cancellation and no output stream.
pub fn run(wrapped: &WrappedCommand, timeout: Duration) -> Result<RunOutput, SandboxError> {
    run_cancellable(wrapped, timeout, &|| false, &|_| {})
}

/// Runs a wrapped command until it exits, times out, or is cancelled.
///
/// Output reaches `on_data` in arrival order per stream, capped at the same
/// 1 MiB as the stored output. The callback is only ever called on this thread,
/// so no chunk arrives after the call returns. `cancel` is checked before the
/// process starts and on every wait, and a cancelled command is killed as a
/// whole process group.
///
/// After the command exits, output is drained for a short grace period and the
/// run returns with the exit status it observed. A descendant that escaped the
/// process group can hold a pipe open; that no longer turns a completed command
/// into a timeout, and a cancel arriving during the drain no longer discards
/// its output.
pub fn run_cancellable(
    wrapped: &WrappedCommand,
    timeout: Duration,
    cancel: &(dyn Fn() -> bool + Send + Sync),
    on_data: &(dyn Fn(&[u8]) + Send + Sync),
) -> Result<RunOutput, SandboxError> {
    let group = ChildGroup::new();
    run_cancellable_tracked(wrapped, timeout, cancel, on_data, &group)
}

/// [`run_cancellable`], publishing the child's process group to `group`.
///
/// The runtime uses this so a dropped `exec` future can kill the group through
/// a [`ChildGroupGuard`]. The runner clears the group before it returns, so the
/// guard does nothing once the run has completed.
#[doc(hidden)]
pub fn run_cancellable_tracked(
    wrapped: &WrappedCommand,
    timeout: Duration,
    cancel: &(dyn Fn() -> bool + Send + Sync),
    on_data: &(dyn Fn(&[u8]) + Send + Sync),
    group: &ChildGroup,
) -> Result<RunOutput, SandboxError> {
    if cancel() {
        return Err(SandboxError::Cancelled);
    }

    let mut command = Command::new(&wrapped.program);
    command
        .current_dir(&wrapped.cwd)
        .args(&wrapped.args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Do not inherit the host environment: the sandboxed process gets only what
    // the caller chose to pass.
    command.env_clear();
    for (key, value) in base_env() {
        command.env(key, value);
    }
    // The session's own temp root, not the host TMPDIR: the profile grants
    // read-write on this path and nothing else.
    command.env("TMPDIR", &wrapped.temp_root);
    for (key, value) in &wrapped.env {
        command.env(key, value);
    }

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }

    // Landlock is a child-side restriction: build the ruleset here, apply it
    // between fork and exec. Bubblewrap does its own isolation, so it needs no
    // `pre_exec` work.
    #[cfg(target_os = "linux")]
    if wrapped.kind == super::SandboxKind::Landlock {
        super::linux::constrain(&mut command, wrapped)?;
    }

    let mut child = command.spawn().map_err(SandboxError::Spawn)?;
    if !group.publish(&child) {
        // The caller dropped the future before the child was published.
        kill_tree(&mut child);
        let _ = child.wait();
        group.clear();
        return Err(SandboxError::Cancelled);
    }
    let stdout = child.stdout.take().expect("stdout is piped");
    let stderr = child.stderr.take().expect("stderr is piped");
    // Readers send each chunk over a bounded channel. A `setsid` descendant can
    // escape the process group and hold a pipe open, so joining a reader thread
    // could outlive the deadline; the channel lets collection stay bounded.
    let (stdout_sender, stdout_receiver) = mpsc::sync_channel(CHUNK_BUFFER);
    let (stderr_sender, stderr_receiver) = mpsc::sync_channel(CHUNK_BUFFER);
    thread::spawn(move || pump(stdout, stdout_sender));
    thread::spawn(move || pump(stderr, stderr_sender));

    let deadline = Instant::now() + timeout;
    let mut streams = Streams::default();

    let status = loop {
        streams.forward(&stdout_receiver, &stderr_receiver, on_data);
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(err) => {
                kill_tree(&mut child);
                let _ = child.wait();
                group.clear();
                return Err(SandboxError::Spawn(err));
            }
        }
        if cancel() {
            kill_tree(&mut child);
            let _ = child.wait();
            group.clear();
            return Err(SandboxError::Cancelled);
        }
        if Instant::now() >= deadline {
            kill_tree(&mut child);
            let _ = child.wait();
            group.clear();
            return Err(SandboxError::Timeout(timeout));
        }
        thread::sleep(POLL_INTERVAL);
    };

    // The direct child is gone, but a descendant that stayed in the process
    // group can still hold the output pipes. Kill the group before collecting
    // so an in-group straggler cannot extend the call.
    kill_tree(&mut child);
    // Collect what already arrived for a short grace, never past the deadline.
    // The exit status was observed, so this drain cannot turn the run into a
    // timeout or a cancellation: the command has already completed.
    let drain_deadline = (Instant::now() + EXIT_DRAIN_GRACE).min(deadline);
    loop {
        streams.forward(&stdout_receiver, &stderr_receiver, on_data);
        if streams.done() || Instant::now() >= drain_deadline {
            break;
        }
        thread::sleep(POLL_INTERVAL);
    }
    group.clear();

    Ok(RunOutput {
        status: status.code(),
        stdout: streams.take(Stream::Stdout),
        stderr: streams.take(Stream::Stderr),
        truncated: streams.truncated_output(),
    })
}

/// Which stream an event came from.
#[derive(Clone, Copy)]
enum Stream {
    Stdout,
    Stderr,
}

/// One event from a reader thread.
enum StreamEvent {
    Chunk(Vec<u8>),
    /// The stream ended; this is its capped text and whether it was cut.
    Closed {
        text: String,
        truncated: bool,
    },
}

/// Output collected from both streams while the command runs.
#[derive(Default)]
struct Streams {
    stdout: Option<String>,
    stderr: Option<String>,
    /// Bytes received so far, kept in case a stream never closes before the
    /// drain deadline. The capped text from `Closed` wins when it arrives.
    stdout_partial: Vec<u8>,
    stderr_partial: Vec<u8>,
    stdout_streamed: usize,
    stderr_streamed: usize,
    truncated: bool,
}

impl Streams {
    /// Drains both channels, forwarding each chunk in arrival order.
    fn forward(
        &mut self,
        stdout: &mpsc::Receiver<StreamEvent>,
        stderr: &mpsc::Receiver<StreamEvent>,
        on_data: &(dyn Fn(&[u8]) + Send + Sync),
    ) {
        while let Ok(event) = stdout.try_recv() {
            self.push(Stream::Stdout, event, on_data);
        }
        while let Ok(event) = stderr.try_recv() {
            self.push(Stream::Stderr, event, on_data);
        }
    }

    /// Stores one event and forwards its output, capped at `OUTPUT_CAP`.
    fn push(
        &mut self,
        stream: Stream,
        event: StreamEvent,
        on_data: &(dyn Fn(&[u8]) + Send + Sync),
    ) {
        let (stored, partial, streamed, truncated) = match stream {
            Stream::Stdout => (
                &mut self.stdout,
                &mut self.stdout_partial,
                &mut self.stdout_streamed,
                &mut self.truncated,
            ),
            Stream::Stderr => (
                &mut self.stderr,
                &mut self.stderr_partial,
                &mut self.stderr_streamed,
                &mut self.truncated,
            ),
        };
        match event {
            StreamEvent::Chunk(chunk) => {
                if *streamed < OUTPUT_CAP {
                    let room = OUTPUT_CAP - *streamed;
                    let emit = &chunk[..chunk.len().min(room)];
                    *streamed += emit.len();
                    on_data(emit);
                }
                if partial.len() < OUTPUT_CAP {
                    let room = OUTPUT_CAP - partial.len();
                    partial.extend_from_slice(&chunk[..chunk.len().min(room)]);
                }
            }
            StreamEvent::Closed {
                text,
                truncated: cut,
            } => {
                *stored = Some(text);
                *truncated = *truncated || cut;
            }
        }
    }

    /// The text of one stream: the closed text when it arrived, else the
    /// partial bytes the cap kept, so a late-closing reader loses nothing that
    /// already reached us.
    fn take(&mut self, stream: Stream) -> String {
        let (stored, partial) = match stream {
            Stream::Stdout => (&mut self.stdout, &self.stdout_partial),
            Stream::Stderr => (&mut self.stderr, &self.stderr_partial),
        };
        stored
            .take()
            .unwrap_or_else(|| String::from_utf8_lossy(partial).into_owned())
    }

    /// True when either stream hit the cap, including one whose reader was
    /// still holding the pipe at the drain deadline and never sent `Closed`.
    fn truncated_output(&self) -> bool {
        self.truncated
            || (self.stdout.is_none() && self.stdout_streamed >= OUTPUT_CAP)
            || (self.stderr.is_none() && self.stderr_streamed >= OUTPUT_CAP)
    }

    fn done(&self) -> bool {
        self.stdout.is_some() && self.stderr.is_some()
    }
}

/// Reads one stream to its end, forwarding chunks and storing the capped text.
///
/// A receiver that went away ends the thread, which is what happens when the
/// caller returns on cancellation or timeout.
fn pump(mut reader: impl Read, sender: mpsc::SyncSender<StreamEvent>) {
    let mut stored = Vec::new();
    let mut truncated = false;
    let mut buffer = [0u8; 8192];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                if sender
                    .send(StreamEvent::Chunk(buffer[..read].to_vec()))
                    .is_err()
                {
                    return;
                }
                if stored.len() < OUTPUT_CAP {
                    let room = OUTPUT_CAP - stored.len();
                    if read > room {
                        truncated = true;
                    }
                    stored.extend_from_slice(&buffer[..read.min(room)]);
                } else {
                    truncated = true;
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    let _ = sender.send(StreamEvent::Closed {
        text: String::from_utf8_lossy(&stored).into_owned(),
        truncated,
    });
}

/// Kills the whole process group so children of the wrapped shell die too.
fn kill_tree(child: &mut Child) {
    #[cfg(unix)]
    {
        // SAFETY: `process_group(0)` above made the child a group leader, so
        // the negated pid addresses exactly that group.
        let killed = unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL) } == 0;
        if killed {
            return;
        }
    }
    let _ = child.kill();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sandbox::SandboxKind;
    use std::path::PathBuf;

    fn command(dir: &std::path::Path, script: &str) -> WrappedCommand {
        WrappedCommand {
            program: PathBuf::from("/bin/sh"),
            args: vec!["-c".to_string(), script.to_string()],
            env: Vec::new(),
            cwd: dir.to_path_buf(),
            workspace: dir.to_path_buf(),
            temp_root: dir.to_path_buf(),
            kind: SandboxKind::None,
            filesystem_only: false,
        }
    }

    #[test]
    fn cancellation_before_spawn_never_starts_the_process() {
        let dir = tempfile::tempdir().expect("tempdir");
        let marker = dir.path().join("ran");
        let wrapped = command(dir.path(), &format!("touch '{}'", marker.display()));

        let result = run_cancellable(&wrapped, Duration::from_secs(5), &|| true, &|_| {});

        assert!(
            matches!(result, Err(SandboxError::Cancelled)),
            "got {result:?}"
        );
        assert!(
            !marker.exists(),
            "the runner must check cancellation before spawning"
        );
    }

    #[test]
    fn output_past_the_cap_is_marked_truncated() {
        let dir = tempfile::tempdir().expect("tempdir");
        let wrapped = command(dir.path(), "head -c 1200000 /dev/zero");

        let output = run(&wrapped, Duration::from_secs(10)).expect("the command runs");

        assert_eq!(output.status, Some(0));
        assert_eq!(output.stdout.len(), OUTPUT_CAP, "stdout is capped");
        assert!(output.truncated, "a capped stream is reported");
    }

    #[test]
    fn output_inside_the_cap_is_not_truncated() {
        let dir = tempfile::tempdir().expect("tempdir");
        let wrapped = command(dir.path(), "printf hello");

        let output = run(&wrapped, Duration::from_secs(10)).expect("the command runs");

        assert_eq!(output.stdout, "hello");
        assert!(!output.truncated);
    }

    #[test]
    fn a_capped_stream_that_never_closes_is_still_truncated() {
        let mut streams = Streams::default();
        let on_data = |_: &[u8]| {};

        streams.push(
            Stream::Stdout,
            StreamEvent::Chunk(vec![b'x'; OUTPUT_CAP]),
            &on_data,
        );

        // No `Closed` arrived: the reader still holds the pipe, which is what a
        // `setsid` descendant does past the drain deadline.
        assert!(streams.stdout.is_none());
        assert!(streams.truncated_output(), "the cap is still reported");
        assert_eq!(
            streams.take(Stream::Stdout).len(),
            OUTPUT_CAP,
            "the bytes that did arrive are kept"
        );
    }

    #[test]
    fn an_open_stream_below_the_cap_is_not_truncated() {
        let mut streams = Streams::default();
        let on_data = |_: &[u8]| {};

        streams.push(
            Stream::Stdout,
            StreamEvent::Chunk(b"hello".to_vec()),
            &on_data,
        );

        assert!(!streams.truncated_output());
        assert_eq!(streams.take(Stream::Stdout), "hello");
    }

    #[test]
    fn a_closed_stream_decides_the_flag() {
        let mut streams = Streams::default();
        let on_data = |_: &[u8]| {};

        streams.push(
            Stream::Stdout,
            StreamEvent::Closed {
                text: "hello".to_string(),
                truncated: false,
            },
            &on_data,
        );
        assert!(!streams.truncated_output());

        streams.push(
            Stream::Stderr,
            StreamEvent::Closed {
                text: "cut".to_string(),
                truncated: true,
            },
            &on_data,
        );
        assert!(streams.truncated_output());
    }
}
