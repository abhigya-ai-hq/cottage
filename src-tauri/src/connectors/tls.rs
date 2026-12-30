//! TLS setup for the connector HTTP clients.
//!
//! The backend lives in [`crate::tls`], beside the other host-side clients that
//! reach the proxy, so every one of them makes the same trust decision.

use reqwest::ClientBuilder;

/// Applies the connector TLS backend to `builder`.
pub fn configure_connector_tls(builder: ClientBuilder) -> Result<ClientBuilder, String> {
    crate::tls::configure_transport_tls(builder)
}
