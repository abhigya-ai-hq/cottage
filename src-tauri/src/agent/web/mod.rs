//! Opt-in web search and page reading.
//!
//! The tools speak the sealed core proxy protocol through the existing
//! [`SealedClient`](crate::core_proxy::SealedClient). The setting is off by
//! default; when it is on, the session registers `web_search` and `open_url`,
//! and the gate allows only those two names. Nothing here logs a query, URL,
//! page body, token, or provider body.

pub mod client;
pub mod settings;
pub mod tools;

use std::sync::Arc;

use crate::agent::provider::{configured_proxy_url, resolve_sealed_endpoint, TokenSource};
use crate::agent::trust::TrustPins;
use crate::core_proxy::{ReqwestCoreHttp, SealedClient, Verifier};

#[cfg(test)]
pub use client::{WebBackend, WebFailure, WebOpenResponse, WebSearchResponse};
pub use tools::WebToolSet;

/// Build the web toolset over the existing sealed client and trust pin.
///
/// The endpoint is resolved with [`resolve_sealed_endpoint`], which wraps the
/// install's [`DigestGuard`](crate::agent::provider::DigestGuard). The build
/// verifier comes from [`Verifier::from_env`]. No verified-session cache is
/// kept: every call attests freshly.
pub fn build_web_tools(
    proxy_url: &str,
    pins: Arc<TrustPins>,
    tokens: Arc<dyn TokenSource>,
) -> Result<Arc<WebToolSet>, String> {
    let verifier =
        Verifier::from_env().map_err(|_| "the attestation trust pin is not usable".to_string())?;
    build_web_tools_with_verifier(proxy_url, pins, tokens, verifier)
}

fn build_web_tools_with_verifier(
    proxy_url: &str,
    pins: Arc<TrustPins>,
    tokens: Arc<dyn TokenSource>,
    verifier: Verifier,
) -> Result<Arc<WebToolSet>, String> {
    let endpoint = resolve_sealed_endpoint(Some(proxy_url.to_string()), configured_proxy_url, pins)
        .map_err(|reason| reason.reason().to_string())?;
    let http = ReqwestCoreHttp::new_no_redirect(client::WEB_HTTP_TIMEOUT)
        .map_err(|_| "the web transport could not be configured".to_string())?;
    let sealed = SealedClient::new(
        endpoint.proxy_url,
        endpoint.proxy_origin,
        endpoint.guard,
        verifier,
        Arc::new(http),
    );
    let backend = client::SealedWebClient::new(Arc::new(sealed), tokens);
    Ok(Arc::new(WebToolSet::new(Arc::new(backend))))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct NoToken;
    #[async_trait::async_trait]
    impl TokenSource for NoToken {
        async fn bearer(&self) -> Option<String> {
            None
        }
    }

    #[test]
    fn build_web_tools_rejects_an_unusable_proxy_and_accepts_a_valid_one() {
        let dir = tempfile::tempdir().unwrap();
        let pins = Arc::new(TrustPins::new(dir.path().join("pins.json")));
        let verifier = Verifier::dev([7u8; 32]);
        assert!(build_web_tools_with_verifier(
            "not a proxy url",
            pins.clone(),
            Arc::new(NoToken),
            verifier.clone()
        )
        .is_err());
        assert!(build_web_tools_with_verifier(
            "http://example.com",
            pins.clone(),
            Arc::new(NoToken),
            verifier.clone()
        )
        .is_err());

        let set = build_web_tools_with_verifier(
            "https://proxy.example/",
            pins,
            Arc::new(NoToken),
            verifier,
        )
        .expect("a valid proxy builds the tool set");
        assert_eq!(
            set.names(),
            vec!["web_search".to_string(), "open_url".to_string()]
        );
        assert_eq!(set.policies().len(), 2);
    }
}
