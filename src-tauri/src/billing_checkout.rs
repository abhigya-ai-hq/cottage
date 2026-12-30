//! Desktop billing checkout handoff to the system browser.
//!
//! The webview never navigates to the checkout page: this module validates the
//! public checkout identifiers, binds a loopback return listener, opens the
//! static checkout page in the user's browser, and emits one bounded result
//! event when the page returns or the attempt lapses. The loopback callback is
//! only a navigation signal; the signed webhook remains the entitlement
//! authority. Key ids, nonces, and descriptions are never logged.

use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::time::Duration;

use base64::Engine as _;
use rand::RngCore;
use serde::Serialize;
use tauri::Emitter;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::m1_auth::active_web_origin;

pub(crate) const RETURN_PATH: &str = "/billing/return";
pub(crate) const RETURN_EVENT: &str = "billing-checkout-return";
const CHECKOUT_PAGE_PATH: &str = "/billing-checkout.html";
const MAX_ID_BYTES: usize = 128;
const MAX_DESCRIPTION_BYTES: usize = 240;
const MAX_REQUEST_BYTES: usize = 8 * 1024;
const MAX_TARGET_BYTES: usize = 2 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(5);
const WATCH_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const ERR_INVALID: &str = "invalid";
const ERR_UNAVAILABLE: &str = "unavailable";

const OK_HTML: &str = "<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Return to Cottage</title><body style=\"margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;background:#fbfaf8;color:#1b1917\"><p>Return received. You can close this tab and return to Cottage.</p></body>";
const BAD_HTML: &str = "<!doctype html><meta charset=\"utf-8\"><title>Return to Cottage</title><body style=\"margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;background:#fbfaf8;color:#1b1917\"><p>Invalid return link. You can close this tab and try again from Cottage.</p></body>";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CheckoutOutcome {
    Success,
    Dismissed,
}

impl CheckoutOutcome {
    fn as_str(self) -> &'static str {
        match self {
            Self::Success => "success",
            Self::Dismissed => "dismissed",
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CheckoutReturnPayload<'a> {
    subscription_id: &'a str,
    outcome: &'a str,
}

fn is_bounded_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_ID_BYTES
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn is_bounded_description(value: &str) -> bool {
    !value.trim().is_empty()
        && value.len() <= MAX_DESCRIPTION_BYTES
        && !value.chars().any(char::is_control)
}

fn is_safe_nonce(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// Validates the public checkout identifiers before any socket or browser work.
pub(crate) fn validate_checkout_open(
    key_id: &str,
    subscription_id: &str,
    description: &str,
) -> Result<(), String> {
    if !is_bounded_id(key_id) || !is_bounded_id(subscription_id) {
        return Err(ERR_INVALID.to_string());
    }
    if !is_bounded_description(description) {
        return Err(ERR_INVALID.to_string());
    }
    Ok(())
}

fn generate_nonce() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn encode_fragment_component(value: &str) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

fn build_checkout_url(
    origin: &str,
    port: u16,
    nonce: &str,
    key_id: &str,
    subscription_id: &str,
    description: &str,
) -> String {
    let base = origin.trim_end_matches('/');
    let return_url = format!("http://127.0.0.1:{port}{RETURN_PATH}?nonce={nonce}");
    format!(
        "{base}{CHECKOUT_PAGE_PATH}#keyId={}&subscriptionId={}&description={}&returnUrl={}",
        encode_fragment_component(key_id),
        encode_fragment_component(subscription_id),
        encode_fragment_component(description),
        encode_fragment_component(&return_url),
    )
}

/// Strictly parses one return request line. Anything outside the exact
/// loopback return shape is rejected so the listener keeps waiting.
pub(crate) fn parse_return_request(head: &str, expected_nonce: &str) -> Option<CheckoutOutcome> {
    let line = head.lines().next()?;
    let mut parts = line.split(' ');
    let method = parts.next()?;
    let target = parts.next()?;
    let version = parts.next()?;
    if parts.next().is_some()
        || method != "GET"
        || !matches!(version, "HTTP/1.0" | "HTTP/1.1")
        || target.len() > MAX_TARGET_BYTES
        || target.contains('#')
    {
        return None;
    }
    let (path, query) = target.split_once('?')?;
    if path != RETURN_PATH || query.is_empty() {
        return None;
    }
    let mut nonce: Option<&str> = None;
    let mut status: Option<&str> = None;
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=')?;
        match key {
            "nonce" => {
                if nonce.is_some() {
                    return None;
                }
                nonce = Some(value);
            }
            "status" => {
                if status.is_some() {
                    return None;
                }
                status = Some(value);
            }
            _ => return None,
        }
    }
    let nonce = nonce?;
    if nonce.is_empty() || !is_safe_nonce(nonce) || nonce != expected_nonce {
        return None;
    }
    match status? {
        "success" => Some(CheckoutOutcome::Success),
        "dismissed" => Some(CheckoutOutcome::Dismissed),
        _ => None,
    }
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

async fn write_html(
    stream: &mut tokio::net::TcpStream,
    status: u16,
    body: &str,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        _ => "Error",
    };
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: text/html; charset=utf-8\r\ncache-control: no-store\r\nreferrer-policy: no-referrer\r\nx-content-type-options: nosniff\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(response.as_bytes()).await?;
    stream.shutdown().await
}

/// Accepts loopback return connections until the exact expected callback
/// arrives or the deadline passes. Bad requests receive a 400 and do not
/// consume the attempt.
pub(crate) async fn serve_checkout_return(
    listener: tokio::net::TcpListener,
    expected_nonce: &str,
    deadline: tokio::time::Instant,
) -> CheckoutOutcome {
    loop {
        let accepted = tokio::select! {
            () = tokio::time::sleep_until(deadline) => return CheckoutOutcome::Dismissed,
            result = listener.accept() => result,
        };
        let Ok((mut stream, peer)) = accepted else {
            return CheckoutOutcome::Dismissed;
        };
        if !peer.ip().is_loopback() {
            continue;
        }
        let Some(head) = read_request(&mut stream).await else {
            let _ = write_html(&mut stream, 400, BAD_HTML).await;
            continue;
        };
        let Some(outcome) = parse_return_request(&head, expected_nonce) else {
            let _ = write_html(&mut stream, 400, BAD_HTML).await;
            continue;
        };
        let _ = write_html(&mut stream, 200, OK_HTML).await;
        return outcome;
    }
}

/// Opens the static checkout page in the system browser and waits for its
/// bounded loopback return in the background. Failures and timeouts emit the
/// same stable event shape as a dismiss.
#[tauri::command]
pub async fn m1_billing_open_checkout(
    app: tauri::AppHandle,
    key_id: String,
    subscription_id: String,
    description: String,
) -> Result<(), String> {
    validate_checkout_open(&key_id, &subscription_id, &description)?;
    let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .map_err(|_| ERR_UNAVAILABLE.to_string())?;
    listener
        .set_nonblocking(true)
        .map_err(|_| ERR_UNAVAILABLE.to_string())?;
    let port = listener
        .local_addr()
        .map_err(|_| ERR_UNAVAILABLE.to_string())?
        .port();
    let nonce = generate_nonce();
    let url = build_checkout_url(
        active_web_origin(),
        port,
        &nonce,
        &key_id,
        &subscription_id,
        &description,
    );
    let listener = tokio::net::TcpListener::from_std(listener)
        .map_err(|_| ERR_UNAVAILABLE.to_string())?;
    let deadline = tokio::time::Instant::now() + WATCH_TIMEOUT;
    let task = tokio::spawn(async move {
        let outcome = serve_checkout_return(listener, &nonce, deadline).await;
        crate::reveal_main_window(&app);
        let payload = CheckoutReturnPayload {
            subscription_id: &subscription_id,
            outcome: outcome.as_str(),
        };
        if app.emit_to("main", RETURN_EVENT, payload).is_err() {
            log::warn!("Failed to emit billing checkout return");
        }
    });
    if tauri_plugin_opener::open_url(&url, None::<&str>).is_err() {
        task.abort();
        return Err(ERR_UNAVAILABLE.to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    #[test]
    fn validation_rejects_unbounded_or_unsafe_inputs() {
        assert!(validate_checkout_open("rzp_test_123", "sub_UF123abc", "Pro plan, billed monthly").is_ok());
        let long = "a".repeat(MAX_ID_BYTES + 1);
        let long_description = "d".repeat(MAX_DESCRIPTION_BYTES + 1);
        for (key, subscription, description) in [
            ("", "sub_ok", "Pro plan"),
            ("key bad", "sub_ok", "Pro plan"),
            ("key/with", "sub_ok", "Pro plan"),
            (long.as_str(), "sub_ok", "Pro plan"),
            ("rzp_ok", "", "Pro plan"),
            ("rzp_ok", "sub bad", "Pro plan"),
            ("rzp_ok", long.as_str(), "Pro plan"),
            ("rzp_ok", "sub_ok", ""),
            ("rzp_ok", "sub_ok", "   "),
            ("rzp_ok", "sub_ok", "line\nbreak"),
            ("rzp_ok", "sub_ok", "tab\there"),
            ("rzp_ok", "sub_ok", long_description.as_str()),
        ] {
            let error = validate_checkout_open(key, subscription, description).unwrap_err();
            assert_eq!(error, ERR_INVALID);
            for value in [key, subscription, description] {
                if !value.trim().is_empty() {
                    assert!(!error.contains(value));
                }
            }
        }
    }

    #[test]
    fn nonce_is_unpredictable_and_url_safe() {
        let first = generate_nonce();
        let second = generate_nonce();
        assert_ne!(first, second);
        assert!(is_safe_nonce(&first));
        assert!(first.len() >= 32);
    }

    #[test]
    fn checkout_url_encodes_every_fragment_value() {
        let url = build_checkout_url(
            "https://cottage.example",
            51234,
            "nonce_abc-123",
            "rzp_test_123",
            "sub_UF123abc",
            "Pro plan & more/ü",
        );
        assert!(url.starts_with("https://cottage.example/billing-checkout.html#"));
        assert!(url.contains("keyId=rzp_test_123&subscriptionId=sub_UF123abc&"));
        assert!(url.contains("description=Pro%20plan%20%26%20more%2F%C3%BC"));
        assert!(url.contains(
            "returnUrl=http%3A%2F%2F127.0.0.1%3A51234%2Fbilling%2Freturn%3Fnonce%3Dnonce_abc-123"
        ));
        assert!(!url.contains(' '));
        assert!(!url.contains("nonce_abc-123&status"));

        let dev = build_checkout_url(
            "http://localhost:5173/",
            4321,
            "n",
            "key",
            "sub",
            "Monthly",
        );
        assert!(dev.starts_with("http://localhost:5173/billing-checkout.html#"));
        assert!(dev.contains("returnUrl=http%3A%2F%2F127.0.0.1%3A4321%2Fbilling%2Freturn%3Fnonce%3Dn"));
    }

    #[test]
    fn return_request_parser_is_strict() {
        let nonce = "expected_nonce-123";
        let accept = |target: &str| {
            parse_return_request(&format!("GET {target} HTTP/1.1\r\nHost: x\r\n\r\n"), nonce)
        };
        assert_eq!(
            accept(&format!("/billing/return?nonce={nonce}&status=success")),
            Some(CheckoutOutcome::Success)
        );
        assert_eq!(
            accept(&format!("/billing/return?status=dismissed&nonce={nonce}")),
            Some(CheckoutOutcome::Dismissed)
        );

        for target in [
            format!("/billing/return?nonce={nonce}&status=cancelled"),
            format!("/billing/return?nonce=wrong&status=success"),
            format!("/billing/return?nonce={nonce}"),
            format!("/billing/return?status=success"),
            format!("/billing/return?nonce={nonce}&status=success&extra=1"),
            format!("/billing/return?nonce={nonce}&nonce={nonce}&status=success"),
            format!("/billing/return?nonce={nonce}&status=success&status=dismissed"),
            format!("/billing/return?nonce={nonce}&status=success&"),
            format!("/billing/return/?nonce={nonce}&status=success"),
            format!("/billing/return?nonce={nonce}&status=success#fragment"),
            format!("/other?nonce={nonce}&status=success"),
            "/billing/return".to_string(),
        ] {
            assert_eq!(
                parse_return_request(&format!("GET {target} HTTP/1.1\r\n\r\n"), nonce),
                None,
                "target should be rejected: {target}"
            );
        }
        for head in [
            format!("POST /billing/return?nonce={nonce}&status=success HTTP/1.1\r\n\r\n"),
            format!("GET /billing/return?nonce={nonce}&status=success HTTP/2.0\r\n\r\n"),
            format!("GET /billing/return?nonce={nonce}&status=success HTTP/1.1 extra\r\n\r\n"),
            format!("GET /billing/return?nonce={nonce}&status=success"),
        ] {
            assert_eq!(parse_return_request(&head, nonce), None);
        }
    }

    async fn read_reply(stream: &mut tokio::net::TcpStream) -> String {
        let mut bytes = Vec::new();
        tokio::time::timeout(READ_TIMEOUT, stream.read_to_end(&mut bytes))
            .await
            .expect("reply timed out")
            .expect("reply read");
        String::from_utf8(bytes).expect("utf8 reply")
    }

    async fn send(port: u16, request: &str) -> String {
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .expect("connect");
        stream.write_all(request.as_bytes()).await.expect("write");
        read_reply(&mut stream).await
    }

    #[tokio::test]
    async fn watcher_rejects_bad_requests_then_returns_the_valid_outcome() {
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let listener = tokio::net::TcpListener::from_std(listener).unwrap();
        let nonce = "expected_nonce-123";
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let watcher = tokio::spawn(async move {
            serve_checkout_return(listener, nonce, deadline).await
        });

        let bad = send(
            port,
            "GET /billing/return?nonce=wrong&status=success HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        )
        .await;
        assert!(bad.starts_with("HTTP/1.1 400 Bad Request\r\n"));
        assert!(bad.contains("cache-control: no-store"));
        assert!(!bad.contains(nonce));

        let success = send(
            port,
            "GET /billing/return?nonce=expected_nonce-123&status=success HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        )
        .await;
        assert!(success.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(success.contains("cache-control: no-store"));
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), watcher)
                .await
                .expect("watcher timed out")
                .expect("watcher task"),
            CheckoutOutcome::Success
        );
    }

    #[tokio::test]
    async fn watcher_times_out_as_dismissed() {
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).unwrap();
        listener.set_nonblocking(true).unwrap();
        let listener = tokio::net::TcpListener::from_std(listener).unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_millis(40);
        let outcome = tokio::time::timeout(
            Duration::from_secs(1),
            serve_checkout_return(listener, "nonce", deadline),
        )
        .await
        .expect("watcher timed out");
        assert_eq!(outcome, CheckoutOutcome::Dismissed);
    }

    #[tokio::test]
    async fn watcher_returns_dismissed_after_valid_dismiss() {
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let listener = tokio::net::TcpListener::from_std(listener).unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let watcher = tokio::spawn(async move {
            serve_checkout_return(listener, "nonce_1", deadline).await
        });
        let reply = send(
            port,
            "GET /billing/return?status=dismissed&nonce=nonce_1 HTTP/1.0\r\n\r\n",
        )
        .await;
        assert!(reply.starts_with("HTTP/1.1 200 OK\r\n"));
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), watcher)
                .await
                .expect("watcher timed out")
                .expect("watcher task"),
            CheckoutOutcome::Dismissed
        );
    }
}
