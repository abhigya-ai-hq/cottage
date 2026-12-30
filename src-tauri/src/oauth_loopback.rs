//! One-shot loopback return for the native sign-in handoff (RFC 8252 §7.3).
//!
//! Windows and Linux have no OS auth surface, so the flow runs in the system
//! browser. Returning the grant on `ai.cottage.app://` would let any local app
//! registered for that scheme take it. Instead the app binds a listener on
//! `127.0.0.1` before it opens the browser, publishes that port to the service
//! as the redirect target, and reads exactly one callback from it.
//!
//! This is not a server: it binds loopback only, accepts one connection, serves
//! one fixed path, and aborts with the attempt that started it.

use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::task::JoinHandle;

/// The only path the service is allowed to send a grant to.
pub(crate) const LOOPBACK_PATH: &str = "/auth/callback";
/// Fixed loopback port providers like Slack and Zoom register as a callback.
pub(crate) const FIXED_PORT: u16 = 53682;
/// A request head carries one short line; anything larger is not ours.
const MAX_REQUEST_BYTES: usize = 8 * 1024;
/// One target may carry a provider code plus state and a few extra parameters.
const MAX_TARGET_BYTES: usize = 2 * 1024;
/// How long the loopback answer stays open. The connector attempt lifetime is
/// derived from this, so a listener and its attempt lapse together.
pub(crate) const LISTEN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const READ_TIMEOUT: Duration = Duration::from_secs(5);

const SUCCESS_HTML: &str = "<!doctype html><meta charset=\"utf-8\"><title>Return to Cottage</title><body style=\"margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif\"><p>You can close this tab.</p></body>";

/// Which callback the listener is waiting for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Callback {
    /// The Cottage sign-in return: exactly `grant` or `error`.
    Auth,
    /// A connector provider return: `state` plus `code` or `error`.
    Connector,
}

/// A bound listener and the URL the service must redirect to. Dropping it
/// aborts the accept loop, which also aborts on claim, cancel, and a new begin.
pub(crate) struct LoopbackReturn {
    pub(crate) url: String,
    task: JoinHandle<()>,
}

impl Drop for LoopbackReturn {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Binds loopback, then reads one callback in the background and dispatches it.
pub(crate) fn start(
    callback: Callback,
    accept: impl Fn(&str) -> bool + Send + 'static,
    dispatch: impl Fn(String) + Send + 'static,
) -> std::io::Result<LoopbackReturn> {
    start_at(callback, LOOPBACK_PATH, accept, dispatch)
}

/// Binds loopback on a caller-chosen path.
///
/// Google's desktop OAuth client only accepts the bare loopback origin, so its
/// connectors use `/`; a provider that registers the full callback path keeps
/// the shared `/auth/callback`.
pub(crate) fn start_at(
    callback: Callback,
    path: &'static str,
    accept: impl Fn(&str) -> bool + Send + 'static,
    dispatch: impl Fn(String) + Send + 'static,
) -> std::io::Result<LoopbackReturn> {
    start_at_port(callback, path, None, accept, dispatch)
}

/// Binds loopback on a caller-chosen path and optional fixed port.
///
/// `None` asks the OS for an ephemeral port; providers whose OAuth app
/// registers a fixed redirect port pass `Some(port)`.
pub(crate) fn start_at_port(
    callback: Callback,
    path: &'static str,
    fixed_port: Option<u16>,
    accept: impl Fn(&str) -> bool + Send + 'static,
    dispatch: impl Fn(String) + Send + 'static,
) -> std::io::Result<LoopbackReturn> {
    let listener = TcpListener::bind(SocketAddr::from((
        Ipv4Addr::LOCALHOST,
        fixed_port.unwrap_or(0),
    )))?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let url = format!("http://127.0.0.1:{port}{path}");
    let task = tokio::spawn(async move {
        let Ok(listener) = tokio::net::TcpListener::from_std(listener) else {
            return;
        };
        let deadline = tokio::time::Instant::now() + LISTEN_TIMEOUT;
        loop {
            let accepted = tokio::select! {
                () = tokio::time::sleep_until(deadline) => return,
                result = listener.accept() => result,
            };
            let Ok((mut stream, peer)) = accepted else {
                return;
            };
            // Only this machine can deliver the callback.
            if !peer.ip().is_loopback() {
                continue;
            }
            let Some(head) = read_request(&mut stream).await else {
                let _ = write_status(&mut stream, 400).await;
                continue;
            };
            let Some(url) = parse_request_line(&head, port, callback, path) else {
                let _ = write_status(&mut stream, 404).await;
                continue;
            };
            // A callback that does not belong to the waiting attempt is not
            // consumed: the listener keeps waiting for the real one.
            if !accept(&url) {
                let _ = write_status(&mut stream, 404).await;
                continue;
            }
            // Answer first so the browser is not held open by a local emit.
            // The text makes no success claim; the caller logs a failed emit
            // once at warn, without the callback URL, and nothing is retried.
            let _ = write_ok(&mut stream).await;
            dispatch(url);
            return;
        }
    });

    Ok(LoopbackReturn { url, task })
}

async fn read_request(stream: &mut tokio::net::TcpStream) -> Option<String> {
    let mut buffer = Vec::with_capacity(512);
    let mut chunk = [0u8; 512];
    loop {
        let read = tokio::time::timeout(READ_TIMEOUT, stream.read(&mut chunk))
            .await
            .ok()?
            .ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
        if buffer.len() > MAX_REQUEST_BYTES {
            return None;
        }
        if buffer.windows(4).any(|window| window == b"\r\n\r\n") {
            return String::from_utf8(buffer).ok();
        }
    }
}

async fn write_status(stream: &mut tokio::net::TcpStream, status: u16) -> std::io::Result<()> {
    let body = format!("{status}\n");
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        _ => "Error",
    };
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(response.as_bytes()).await?;
    stream.shutdown().await
}

async fn write_ok(stream: &mut tokio::net::TcpStream) -> std::io::Result<()> {
    let response = format!(
        "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{SUCCESS_HTML}",
        SUCCESS_HTML.len()
    );
    stream.write_all(response.as_bytes()).await?;
    stream.shutdown().await
}

/// The callback URL from one request line, or `None` when the request does not
/// match the flavour this listener was started for.
pub(crate) fn parse_request_line(
    head: &str,
    port: u16,
    callback: Callback,
    expected_path: &str,
) -> Option<String> {
    let line = head.lines().next()?;
    let mut parts = line.split(' ');
    let method = parts.next()?;
    let target = parts.next()?;
    let version = parts.next()?;
    if parts.next().is_some() || method != "GET" || !version.starts_with("HTTP/") {
        return None;
    }
    // The path must be exact: a query may follow, another path is not ours.
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if path != expected_path
        || query.is_empty()
        || target.len() > MAX_TARGET_BYTES
        || target.contains('#')
    {
        return None;
    }
    let url = format!("http://127.0.0.1:{port}{target}");
    let accepted = match callback {
        // The Cottage sign-in keeps its own parser byte for byte, and only
        // ever runs on the shared path.
        Callback::Auth => {
            expected_path == LOOPBACK_PATH && crate::m1_auth::is_oauth_callback_url(&url)
        }
        Callback::Connector => is_connector_callback_url(&url, expected_path),
    };
    accepted.then_some(url)
}

/// A provider return: `state` plus exactly one non-empty `code` or `error`.
fn is_connector_callback_url(value: &str, expected_path: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(value) else {
        return false;
    };
    // The URL is synthesised from this listener's own port, so the only shape
    // still worth checking is the path.
    if url.path() != expected_path {
        return false;
    }

    let mut state: Option<String> = None;
    let mut code: Option<String> = None;
    let mut error: Option<String> = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "state" => {
                if state.is_some() {
                    return false;
                }
                state = Some(value.into_owned());
            }
            "code" => {
                if code.is_some() {
                    return false;
                }
                code = Some(value.into_owned());
            }
            "error" => {
                if error.is_some() {
                    return false;
                }
                error = Some(value.into_owned());
            }
            // Providers append their own parameters (error_description, iss,
            // error_uri). The state check, not this key list, authenticates the
            // callback, so unknown keys are carried, not refused.
            _ => {}
        }
    }

    let state = state.is_some_and(|value| !value.is_empty());
    match (code, error) {
        (Some(code), None) => state && !code.is_empty(),
        (None, Some(error)) => state && !error.is_empty(),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    /// Existing cases all run on the shared connector path.
    fn parse_request_line(head: &str, port: u16, callback: Callback) -> Option<String> {
        super::parse_request_line(head, port, callback, LOOPBACK_PATH)
    }

    #[test]
    fn a_root_path_callback_is_accepted_for_google() {
        let head = "GET /?code=abc&state=def HTTP/1.1";
        assert_eq!(
            super::parse_request_line(head, 53211, Callback::Connector, "/").as_deref(),
            Some("http://127.0.0.1:53211/?code=abc&state=def")
        );
        assert_eq!(
            super::parse_request_line(head, 53211, Callback::Connector, LOOPBACK_PATH),
            None
        );
    }

    #[test]
    fn only_a_get_callback_is_accepted() {
        assert_eq!(
            parse_request_line(
                "GET /auth/callback?grant=abc HTTP/1.1",
                53211,
                Callback::Auth
            )
            .as_deref(),
            Some("http://127.0.0.1:53211/auth/callback?grant=abc")
        );
        assert_eq!(
            parse_request_line(
                "GET /auth/callback?error=denied HTTP/1.0",
                53211,
                Callback::Auth
            )
            .as_deref(),
            Some("http://127.0.0.1:53211/auth/callback?error=denied")
        );
    }

    #[test]
    fn a_connector_callback_carries_code_or_error_with_state() {
        for target in [
            "/auth/callback?code=abc&state=def",
            "/auth/callback?code=abc&state=def&iss=https%3A%2F%2Fprovider.example",
            "/auth/callback?error=access_denied&error_description=Denied&state=def",
            "/auth/callback?code=abc&state=def&extra=1",
        ] {
            let head = format!("GET {target} HTTP/1.1");
            assert_eq!(
                parse_request_line(&head, 53211, Callback::Connector),
                Some(format!("http://127.0.0.1:53211{target}"))
            );
        }

        for target in [
            "/auth/callback?code=abc",
            "/auth/callback?state=def",
            "/auth/callback?code=&state=def",
            "/auth/callback?error=&state=def",
            "/auth/callback?code=a&code=b&state=def",
            "/auth/callback?code=a&state=def&state=ghi",
            "/auth/callback?code=a&error=denied&state=def",
            "/auth/callback?code=a&state=def#fragment",
        ] {
            let head = format!("GET {target} HTTP/1.1");
            assert_eq!(
                parse_request_line(&head, 53211, Callback::Connector),
                None,
                "{target}"
            );
        }
    }

    #[test]
    fn auth_still_refuses_a_connector_shape() {
        for target in [
            "/auth/callback?code=abc&state=def",
            "/auth/callback?code=abc&state=def&grant=abc",
        ] {
            let head = format!("GET {target} HTTP/1.1");
            assert_eq!(
                parse_request_line(&head, 53211, Callback::Auth),
                None,
                "{target}"
            );
        }
    }

    #[tokio::test]
    async fn the_listener_answers_one_callback_and_dispatches_it() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let returner = start(
            Callback::Auth,
            |_| true,
            move |url| {
                let _ = tx.send(url);
            },
        )
        .unwrap();
        let authority = returner
            .url
            .trim_start_matches("http://")
            .split('/')
            .next()
            .unwrap()
            .to_string();
        let mut stream = tokio::net::TcpStream::connect(&authority).await.unwrap();
        stream
            .write_all(b"GET /auth/callback?grant=abc HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n")
            .await
            .unwrap();
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.unwrap();
        let text = String::from_utf8_lossy(&response);
        assert!(text.starts_with("HTTP/1.1 200"), "{text}");
        assert!(text.contains("Return to Cottage"), "{text}");
        let dispatched = rx.try_recv().unwrap();
        assert_eq!(
            dispatched,
            format!("http://{authority}/auth/callback?grant=abc")
        );
    }

    #[tokio::test]
    async fn the_listener_dispatches_a_connector_callback_once() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let returner = start(
            Callback::Connector,
            |_| true,
            move |url| {
                let _ = tx.send(url);
            },
        )
        .unwrap();
        let authority = returner
            .url
            .trim_start_matches("http://")
            .split('/')
            .next()
            .unwrap()
            .to_string();
        let mut stream = tokio::net::TcpStream::connect(&authority).await.unwrap();
        stream
            .write_all(b"GET /auth/callback?code=abc&state=def HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n")
            .await
            .unwrap();
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.unwrap();
        let text = String::from_utf8_lossy(&response);
        assert!(text.starts_with("HTTP/1.1 200"), "{text}");
        let dispatched = rx.try_recv().unwrap();
        assert_eq!(
            dispatched,
            format!("http://{authority}/auth/callback?code=abc&state=def")
        );
        assert!(rx.try_recv().is_err(), "dispatched more than once");
    }

    #[tokio::test]
    async fn a_wrong_state_callback_does_not_consume_the_listener() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let returner = start(
            Callback::Connector,
            |url| url.contains("state=expected"),
            move |url| {
                let _ = tx.send(url);
            },
        )
        .unwrap();
        let authority = returner
            .url
            .trim_start_matches("http://")
            .split('/')
            .next()
            .unwrap()
            .to_string();

        let mut wrong = tokio::net::TcpStream::connect(&authority).await.unwrap();
        wrong
            .write_all(
                b"GET /auth/callback?code=abc&state=forged HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n",
            )
            .await
            .unwrap();
        let mut refused = Vec::new();
        wrong.read_to_end(&mut refused).await.unwrap();
        assert!(
            String::from_utf8_lossy(&refused).starts_with("HTTP/1.1 404"),
            "{}",
            String::from_utf8_lossy(&refused)
        );
        assert!(rx.try_recv().is_err(), "a forged callback dispatched");

        let mut right = tokio::net::TcpStream::connect(&authority).await.unwrap();
        right
            .write_all(
                b"GET /auth/callback?code=abc&state=expected HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n",
            )
            .await
            .unwrap();
        let mut accepted = Vec::new();
        right.read_to_end(&mut accepted).await.unwrap();
        assert!(String::from_utf8_lossy(&accepted).starts_with("HTTP/1.1 200"));
        assert_eq!(
            rx.try_recv().unwrap(),
            format!("http://{authority}/auth/callback?code=abc&state=expected")
        );
    }

    #[tokio::test]
    async fn a_fixed_port_binds_the_requested_port() {
        // A freed ephemeral port can be claimed by another test or process
        // between the probe and the real bind. Retry with fresh candidates.
        let (port, returner) = (0..20)
            .find_map(|_| {
                let probe = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).unwrap();
                let port = probe.local_addr().unwrap().port();
                drop(probe);

                match start_at_port(
                    Callback::Connector,
                    LOOPBACK_PATH,
                    Some(port),
                    |_| true,
                    |_| {},
                ) {
                    Ok(returner) => Some((port, returner)),
                    Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => None,
                    Err(error) => panic!("fixed-port bind failed: {error}"),
                }
            })
            .expect("no candidate fixed port could be bound");

        assert_eq!(
            returner.url,
            format!("http://127.0.0.1:{port}{LOOPBACK_PATH}")
        );
    }

    #[test]
    fn an_in_use_fixed_port_reports_addr_in_use() {
        let held = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).unwrap();
        let port = held.local_addr().unwrap().port();

        let error = start_at_port(
            Callback::Connector,
            LOOPBACK_PATH,
            Some(port),
            |_| true,
            |_| {},
        )
        .err()
        .expect("port should be in use");
        assert_eq!(error.kind(), std::io::ErrorKind::AddrInUse);
    }

    #[test]
    fn anything_else_is_refused() {
        for head in [
            "",
            "POST /auth/callback?grant=abc HTTP/1.1",
            "GET / HTTP/1.1",
            "GET /auth/callback HTTP/1.1",
            "GET /auth/callback?grant=abc&grant=def HTTP/1.1",
            "GET /auth/callback?grant=abc&x=1 HTTP/1.1",
            "GET /auth/callback?grant=abc#x HTTP/1.1",
            "GET http://127.0.0.1:53211/auth/callback?grant=abc HTTP/1.1",
            "GET /auth/callback?grant=abc",
            "GET /auth/callback?grant=abc HTTP/1.1 extra",
        ] {
            assert_eq!(
                parse_request_line(head, 53211, Callback::Auth),
                None,
                "{head}"
            );
            assert_eq!(
                parse_request_line(head, 53211, Callback::Connector),
                None,
                "{head}"
            );
        }
    }
}
