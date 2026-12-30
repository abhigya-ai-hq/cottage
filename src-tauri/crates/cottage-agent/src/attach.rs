//! The stdio attach bridge.
//!
//! `ssh -T host -- ~/.cottage/bin/cottage-agent attach --stdio` runs this. It
//! connects to the daemon socket and copies stdin to the socket and the socket
//! to stdout concurrently. On stdin EOF it half-closes the write side and keeps
//! reading until the daemon closes, so the last responses are never truncated.
//! If the daemon closes first, the bridge stops immediately: a dead daemon must
//! never leave an `attach` holding the SSH channel open on a silent stdin.
//!
//! It runs no shell, no command, and no agent loop: it only moves bytes.

use std::io;
use std::path::Path;

use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::net::UnixStream;

/// Connects to `socket` and bridges the process's standard streams to it.
pub async fn attach(socket: &Path) -> io::Result<()> {
    let stream = UnixStream::connect(socket).await?;
    bridge(tokio::io::stdin(), tokio::io::stdout(), stream).await
}

/// Copies `input` to `stream` and `stream` to `output` until both directions end.
///
/// The stream is generic so the bridge is testable over a duplex pipe, and so
/// no test needs a real socket or process.
pub async fn bridge<I, O, S>(input: I, output: O, stream: S) -> io::Result<()>
where
    I: AsyncRead + Unpin,
    O: AsyncWrite + Unpin,
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut input = input;
    let mut output = output;
    let (mut socket_read, mut socket_write) = tokio::io::split(stream);

    let to_socket = async {
        tokio::io::copy(&mut input, &mut socket_write).await?;
        // Half-close: the daemon sees EOF on the request side and can finish
        // the responses already in flight.
        socket_write.shutdown().await
    };
    let from_socket = async {
        tokio::io::copy(&mut socket_read, &mut output).await?;
        output.flush().await
    };

    let mut to_socket = std::pin::pin!(to_socket);
    let mut from_socket = std::pin::pin!(from_socket);

    tokio::select! {
        sent = &mut to_socket => {
            sent?;
            // The request side is closed and the daemon has seen EOF; stay
            // until it closes its side so the last responses are not lost.
            from_socket.await
        }
        // The daemon closed or failed. Return at once instead of waiting for
        // stdin, which may be a terminal or a pipe that never ends.
        received = &mut from_socket => received,
    }
}

/// The `version` subcommand: the crate and protocol versions.
pub fn version_line() -> String {
    format!(
        "cottage-agent {} (protocol {})",
        env!("CARGO_PKG_VERSION"),
        crate::protocol::PROTOCOL_VERSION
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    #[tokio::test]
    async fn the_bridge_copies_both_directions_and_half_closes() {
        let (agent, bridge_side) = tokio::io::duplex(4096);
        let (mut input_writer, input_reader) = tokio::io::duplex(4096);
        let (output_writer, mut output_reader) = tokio::io::duplex(4096);

        let bridge_task = tokio::spawn(bridge(input_reader, output_writer, bridge_side));

        // A stand-in for the daemon: read one framed line, echo it, then close.
        let agent_task = tokio::spawn(async move {
            let mut reader = BufReader::new(agent);
            let mut line = Vec::new();
            reader.read_until(b'\n', &mut line).await.expect("read");
            let mut writer = reader.into_inner();
            writer.write_all(&line).await.expect("echo");
            writer.shutdown().await.expect("shutdown");
        });

        let request = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n";
        input_writer.write_all(request).await.expect("write");
        input_writer.shutdown().await.expect("close stdin");

        let mut echoed = Vec::new();
        output_reader
            .read_to_end(&mut echoed)
            .await
            .expect("read stdout");
        assert_eq!(echoed, request);
        bridge_task.await.expect("bridge task").expect("bridge");
        agent_task.await.expect("agent task");
    }

    #[tokio::test]
    async fn the_bridge_finishes_when_the_daemon_closes_first() {
        let (agent, bridge_side) = tokio::io::duplex(4096);
        let (input_writer, input_reader) = tokio::io::duplex(4096);
        let (output_writer, mut output_reader) = tokio::io::duplex(4096);
        drop(agent); // The daemon is gone before any request is sent.
        drop(input_writer);

        let bridge_task = tokio::spawn(bridge(input_reader, output_writer, bridge_side));
        let mut remaining = Vec::new();
        output_reader
            .read_to_end(&mut remaining)
            .await
            .expect("read");
        assert!(remaining.is_empty());
        bridge_task.await.expect("bridge task").expect("bridge");
    }

    #[tokio::test]
    async fn the_bridge_exits_when_the_daemon_closes_with_stdin_open() {
        let (agent, bridge_side) = tokio::io::duplex(4096);
        let (input_writer, input_reader) = tokio::io::duplex(4096);
        let (output_writer, _output_reader) = tokio::io::duplex(4096);
        drop(agent);

        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            bridge(input_reader, output_writer, bridge_side),
        )
        .await;
        assert!(
            outcome.is_ok(),
            "bridge waited for stdin after the daemon closed"
        );
        outcome.expect("timeout").expect("bridge");

        // The input side is still open; the bridge returned anyway.
        drop(input_writer);
    }

    #[tokio::test]
    async fn attach_reports_a_missing_socket() {
        let missing = std::env::temp_dir().join("cottage-agent-missing-test.sock");
        let _ = std::fs::remove_file(&missing);
        let error = attach(&missing).await.expect_err("missing socket");
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn the_version_line_names_both_versions() {
        let line = version_line();
        assert!(line.contains(env!("CARGO_PKG_VERSION")));
        assert!(line.contains("protocol 1"));
    }
}
