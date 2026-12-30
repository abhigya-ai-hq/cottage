//! `--healthcheck` flag: probe the local `/healthz` endpoint and exit 0 or 1.
//!
//! The probe reads only `COTTAGE_LISTEN` and speaks plain HTTP/1.1 over a
//! loopback TCP socket. It needs no token, no dev root, no core URL, and never
//! touches metrics. The `Host` header is always a loopback authority so the
//! proxy's DNS-rebinding guard accepts it.

use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::time::Duration;

const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_RESPONSE_BYTES: usize = 8192;

/// True when the process was started as `--healthcheck` / `-healthcheck`.
pub(crate) fn requested() -> bool {
    let mut args = std::env::args_os().skip(1);
    matches!(
        (args.next(), args.next()),
        (Some(arg), None) if arg == "--healthcheck" || arg == "-healthcheck"
    )
}

/// Probe the configured listener and report any failure as text.
pub(crate) fn run() -> Result<(), String> {
    let listen = std::env::var("COTTAGE_LISTEN").unwrap_or_else(|_| "127.0.0.1:8787".to_string());
    let address: SocketAddr = listen
        .parse()
        .map_err(|_| format!("invalid COTTAGE_LISTEN address: {listen}"))?;
    probe(address)
}

fn probe(address: SocketAddr) -> Result<(), String> {
    let port = address.port();
    let probe_address = match address.ip() {
        IpAddr::V4(ip) if ip.is_unspecified() => SocketAddr::from(([127, 0, 0, 1], port)),
        IpAddr::V6(ip) if ip.is_unspecified() => SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port)),
        _ => address,
    };
    let host = match probe_address.ip() {
        IpAddr::V4(ip) if ip.is_loopback() => format!("127.0.0.1:{port}"),
        IpAddr::V6(ip) if ip.is_loopback() => format!("[::1]:{port}"),
        IpAddr::V4(ip) => format!("{ip}:{port}"),
        IpAddr::V6(ip) => format!("[{ip}]:{port}"),
    };
    let mut stream = TcpStream::connect_timeout(&probe_address, PROBE_TIMEOUT)
        .map_err(|error| format!("connect {probe_address}: {error}"))?;
    stream
        .set_read_timeout(Some(PROBE_TIMEOUT))
        .map_err(|error| format!("set read timeout: {error}"))?;
    stream
        .set_write_timeout(Some(PROBE_TIMEOUT))
        .map_err(|error| format!("set write timeout: {error}"))?;
    let request = format!(
        "GET /healthz HTTP/1.1\r\nHost: {host}\r\nUser-Agent: cottage-local-proxy-healthcheck\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("write request: {error}"))?;
    let mut response = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        let read = stream
            .read(&mut chunk)
            .map_err(|error| format!("read response: {error}"))?;
        if read == 0 {
            break;
        }
        response.extend_from_slice(&chunk[..read]);
        if response.len() >= MAX_RESPONSE_BYTES {
            break;
        }
    }
    let text = String::from_utf8_lossy(&response);
    let status_line = text.lines().next().unwrap_or_default();
    if status_line.split_whitespace().nth(1) != Some("200") {
        return Err(format!("unexpected health response: {status_line}"));
    }
    let (_, body) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| "health response has no body".to_string())?;
    if !body.contains("\"status\":\"ok\"") {
        return Err(format!("unexpected health body: {}", body.trim()));
    }
    Ok(())
}
