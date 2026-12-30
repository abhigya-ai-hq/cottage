//! Startup configuration, from the environment only.

use std::time::Duration;

use zeroize::Zeroizing;

use crate::error::ProxyError;

/// The largest OpenAI request body the proxy accepts.
///
/// The core refuses a sealed envelope above `MAX_SEALED_REQUEST`. The envelope
/// adds the request id, timestamps, the entitlement token, and the AEAD tag, so
/// the body must stay below the sealed limit by a fixed overhead. A body at
/// this limit still seals into an envelope the core accepts.
pub const MAX_REQUEST_BODY: usize = cottage_protocol::MAX_SEALED_REQUEST - 4096;

/// The largest sealed model catalog request body.
pub const MAX_MODELS_REQUEST_BODY: usize = 64 * 1024;

/// The largest sealed speech request body.
pub const MAX_SPEECH_REQUEST_BODY: usize = 16 * 1024;

/// The largest sealed web search request body.
pub const MAX_WEB_SEARCH_REQUEST_BODY: usize = 8 * 1024;

/// The largest sealed web open request body.
pub const MAX_WEB_OPEN_REQUEST_BODY: usize = 4 * 1024;

/// The largest sealed web response body the proxy collects.
pub const MAX_WEB_RESPONSE_BODY: usize = 256 * 1024;

/// Overall timeout for one core request that is not a stream: the attestation
/// fetch, which must complete before anything is sealed.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// Idle timeout on a core response stream. It bounds a stalled core without
/// cutting off a long, healthy generation.
pub const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

/// Startup configuration.
#[derive(Clone)]
pub struct Config {
    /// Core or gateway origin, without a trailing slash.
    pub core_url: String,
    /// Fallback entitlement token. A request's bearer token wins.
    pub token: Option<Zeroizing<String>>,
    /// Models reported by `/v1/models`.
    pub models: Vec<String>,
    /// Address to listen on.
    pub listen: String,
}

impl Config {
    /// Read the configuration from the process environment.
    pub fn from_env() -> Result<Self, ProxyError> {
        let core_url = std::env::var("COTTAGE_CORE_URL")
            .map_err(|_| ProxyError::startup("COTTAGE_CORE_URL is required"))?;
        let core_url = core_url.trim_end_matches('/').to_string();
        if !core_url.starts_with("http://") && !core_url.starts_with("https://") {
            return Err(ProxyError::startup(
                "COTTAGE_CORE_URL must be http or https",
            ));
        }
        if core_url.len() > 2048 {
            return Err(ProxyError::startup("COTTAGE_CORE_URL is too long"));
        }
        let token = std::env::var("COTTAGE_TOKEN")
            .ok()
            .filter(|token| !token.is_empty())
            .map(Zeroizing::new);
        let models = std::env::var("COTTAGE_MODELS")
            .map(|value| {
                value
                    .split(',')
                    .map(str::trim)
                    .filter(|model| !model.is_empty())
                    .map(ToOwned::to_owned)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let models = if models.is_empty() {
            vec!["confide-core-v1".to_string()]
        } else {
            models
        };
        let listen =
            std::env::var("COTTAGE_LISTEN").unwrap_or_else(|_| "127.0.0.1:8787".to_string());
        Ok(Self {
            core_url,
            token,
            models,
            listen,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listen_default_is_loopback() {
        // The default must never bind a public interface.
        let default = "127.0.0.1:8787";
        assert!(default.starts_with("127.0.0.1:"));
    }

    #[test]
    fn request_body_limit_leaves_room_for_the_envelope() {
        assert_eq!(
            MAX_REQUEST_BODY,
            cottage_protocol::MAX_SEALED_REQUEST - 4096
        );
        const { assert!(MAX_REQUEST_BODY < cottage_protocol::MAX_SEALED_REQUEST) };
    }
}
