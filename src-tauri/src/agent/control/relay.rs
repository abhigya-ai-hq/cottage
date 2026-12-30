//! Relay WebSocket transport and reconnect policy.
//!
//! The connection loop depends on the small [`RelayTransport`] trait so tests
//! can supply an in-memory relay without opening sockets. The production
//! implementation uses tokio-tungstenite with rustls and the bundled Mozilla
//! root set, matching the rest of the app's TLS policy.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{
    connect_async_tls_with_config, Connector, MaybeTlsStream, WebSocketStream,
};

use super::protocol::{ControlError, MAX_RELAY_FRAME_BYTES};

/// Minimum reconnect delay.
pub const RECONNECT_MIN_MS: u64 = 1_000;
/// Maximum reconnect delay.
pub const RECONNECT_MAX_MS: u64 = 30_000;

/// One event read from the relay socket.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RelayEvent {
    /// A text frame from the relay.
    Text(String),
    /// The connection closed, optionally with a WebSocket close code.
    Closed {
        code: Option<u16>,
        reason: Option<String>,
    },
}

/// Sending half of one relay connection.
#[async_trait]
pub trait RelaySender: Send {
    /// Send one text frame.
    async fn send_text(&mut self, text: String) -> Result<(), ControlError>;
    /// Close the connection.
    #[allow(dead_code)]
    async fn close(&mut self);
}

/// Receiving half of one relay connection.
#[async_trait]
pub trait RelayReceiver: Send {
    /// Wait for the next event. A closed socket resolves to `Closed`.
    async fn recv(&mut self) -> RelayEvent;
}

/// The two halves of a live relay connection.
pub struct RelayChannel {
    pub sender: Box<dyn RelaySender>,
    pub receiver: Box<dyn RelayReceiver>,
}

/// Opens relay connections. Injectable for tests.
#[async_trait]
pub trait RelayTransport: Send + Sync {
    /// Open a WebSocket connection to `url`.
    async fn connect(&self, url: &str) -> Result<RelayChannel, ControlError>;
}

/// Production WebSocket transport over rustls.
pub struct WsTransport {
    tls: Arc<rustls::ClientConfig>,
}

impl WsTransport {
    /// Build the transport with the Mozilla root set and aws-lc-rs provider.
    pub fn new() -> Self {
        let mut roots = rustls::RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let config = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("aws-lc-rs supports TLS 1.2 and 1.3")
            .with_root_certificates(roots)
            .with_no_client_auth();
        Self {
            tls: Arc::new(config),
        }
    }
}

type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[allow(dead_code)]
enum Outbound {
    Text(String),
    Close,
}

struct WsSender {
    out: mpsc::Sender<Outbound>,
}

#[async_trait]
impl RelaySender for WsSender {
    async fn send_text(&mut self, text: String) -> Result<(), ControlError> {
        self.out
            .send(Outbound::Text(text))
            .await
            .map_err(|_| ControlError::new("disconnected", "relay socket is closed"))
    }

    async fn close(&mut self) {
        let _ = self.out.send(Outbound::Close).await;
    }
}

struct WsReceiver {
    incoming: mpsc::Receiver<RelayEvent>,
}

#[async_trait]
impl RelayReceiver for WsReceiver {
    async fn recv(&mut self) -> RelayEvent {
        self.incoming.recv().await.unwrap_or(RelayEvent::Closed {
            code: None,
            reason: None,
        })
    }
}

async fn drive_socket(
    mut socket: WsStream,

    mut outbound: mpsc::Receiver<Outbound>,
    incoming: mpsc::Sender<RelayEvent>,
) {
    loop {
        tokio::select! {
            out = outbound.recv() => {
                match out {
                    Some(Outbound::Text(text)) => {
                        if socket.send(Message::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                    Some(Outbound::Close) | None => {
                        let _ = socket.close(None).await;
                        break;
                    }
                }
            }
            message = socket.next() => {
                match message {
                    Some(Ok(Message::Text(text))) => {
                        if incoming.send(RelayEvent::Text(text.to_string())).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Ping(_))) => {
                        // tungstenite queues the pong while reading the ping;
                        // flush it so an idle client answers relay pings.
                        let _ = socket.flush().await;
                    }
                    Some(Ok(Message::Close(frame))) => {
                        let (code, reason) = match frame {
                            Some(frame) => (Some(frame.code.into()), Some(frame.reason.to_string())),
                            None => (None, None),
                        };
                        let _ = incoming.send(RelayEvent::Closed { code, reason }).await;
                        break;
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) | None => break,
                }
            }
        }
    }
    let _ = incoming
        .send(RelayEvent::Closed {
            code: None,
            reason: None,
        })
        .await;
}

#[async_trait]
impl RelayTransport for WsTransport {
    async fn connect(&self, url: &str) -> Result<RelayChannel, ControlError> {
        let scheme = url.split_once("://").map(|(scheme, _)| scheme);
        let connector = match scheme {
            Some("wss") => Some(Connector::Rustls(Arc::clone(&self.tls))),
            Some("ws") => Some(Connector::Plain),
            _ => {
                return Err(ControlError::new(
                    "invalid_url",
                    "relay URL must use ws or wss",
                ))
            }
        };
        let mut config = WebSocketConfig::default();
        config.max_message_size = Some(MAX_RELAY_FRAME_BYTES);
        config.max_frame_size = Some(MAX_RELAY_FRAME_BYTES);
        let (socket, _) = connect_async_tls_with_config(url, Some(config), true, connector)
            .await
            .map_err(|_| {
                ControlError::new("connect_failed", "could not reach the control relay")
            })?;
        let (out_tx, out_rx) = mpsc::channel::<Outbound>(64);
        let (in_tx, in_rx) = mpsc::channel::<RelayEvent>(64);
        tokio::spawn(drive_socket(socket, out_rx, in_tx));
        Ok(RelayChannel {
            sender: Box::new(WsSender { out: out_tx }),
            receiver: Box::new(WsReceiver { incoming: in_rx }),
        })
    }
}

/// Jittered exponential backoff delay in milliseconds, bounded to
/// `[min_ms, max_ms]`. `jitter` is a caller-supplied fraction in `[0, 1]`;
/// tests pass a fixed value. The delay grows from `min_ms` toward `max_ms` as
/// `attempt` increases and is spread across the upper half of the base delay.
pub fn backoff_delay_ms_with(min_ms: u64, max_ms: u64, attempt: u32, jitter: f64) -> u64 {
    let exponent = attempt.min(31);
    let base = min_ms
        .saturating_mul(1u64 << exponent.min(20))
        .min(max_ms)
        .max(min_ms);
    let low = (base / 2).max(min_ms).min(max_ms);
    let fraction = jitter.clamp(0.0, 1.0);
    let span = base.saturating_sub(low) as f64;
    let delay = low as f64 + span * fraction;
    (delay.round() as u64).clamp(min_ms, max_ms)
}

/// Production reconnect delay using random jitter.
pub fn backoff_delay(attempt: u32) -> Duration {
    let jitter = rand::random::<f64>();
    Duration::from_millis(backoff_delay_ms_with(
        RECONNECT_MIN_MS,
        RECONNECT_MAX_MS,
        attempt,
        jitter,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_grows_from_one_to_thirty_seconds_with_jitter() {
        let min = RECONNECT_MIN_MS;
        let max = RECONNECT_MAX_MS;
        assert_eq!(backoff_delay_ms_with(min, max, 0, 0.0), 1_000);
        assert_eq!(backoff_delay_ms_with(min, max, 0, 1.0), 1_000);
        assert_eq!(backoff_delay_ms_with(min, max, 1, 0.0), 1_000);
        assert_eq!(backoff_delay_ms_with(min, max, 1, 1.0), 2_000);
        assert_eq!(backoff_delay_ms_with(min, max, 2, 1.0), 4_000);
        assert_eq!(backoff_delay_ms_with(min, max, 5, 1.0), 30_000);
        assert_eq!(backoff_delay_ms_with(min, max, 40, 1.0), 30_000);
        assert_eq!(backoff_delay_ms_with(min, max, 10, 0.0), 15_000);
        for attempt in 0..12 {
            for jitter in [0.0, 0.25, 0.5, 0.75, 1.0] {
                let delay = backoff_delay_ms_with(min, max, attempt, jitter);
                assert!(
                    (1_000..=30_000).contains(&delay),
                    "attempt {attempt} jitter {jitter} -> {delay}"
                );
            }
        }
    }

    #[test]
    fn random_backoff_stays_in_bounds() {
        for attempt in 0..10 {
            let delay = backoff_delay(attempt).as_millis() as u64;
            assert!((1_000..=30_000).contains(&delay));
        }
    }
}
