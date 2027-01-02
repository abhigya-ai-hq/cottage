//! Sealed web backend: search and page reads over the native sealed client.
//!
//! Every call mints the entitlement token from the existing token source,
//! fetches fresh attestation, verifies the core against the build policy and
//! the install's trust pin, and sends one sealed request on the web route.
//! Responses are collected with a fixed 256 KiB bound before JSON parsing.
//!
//! Failures are fixed copy. A query, URL, page body, token, or provider body
//! never appears in an error or a log line.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use futures_util::StreamExt;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::agent::provider::TokenSource;
use crate::core_proxy::{CoreError, ReleaseErrorCode, Route, SealedClient};

/// The largest response body a web call may collect, in bytes.
pub const MAX_WEB_RESPONSE_BYTES: usize = 256 * 1024;
/// The HTTP deadline for one web request.
pub const WEB_HTTP_TIMEOUT: Duration = Duration::from_secs(20);

/// A fixed web failure. No variant carries payload or provider text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebFailure {
    NotConfigured,
    SignedOut,
    Attestation,
    Network,
    Cancelled,
    Unavailable,
    Busy,
    Rejected,
    TooLarge,
    Invalid,
    UsageDenied,
    Release(ReleaseErrorCode),
}

impl WebFailure {
    /// The fixed message shown to the model and the person.
    pub fn message(self) -> &'static str {
        match self {
            Self::NotConfigured => "Web search is not available on this build.",
            Self::SignedOut => "Sign in to use web search.",
            Self::Attestation => "The web service could not be verified.",
            Self::Network => "The web service could not be reached.",
            Self::Cancelled => "The web request was cancelled.",
            Self::Unavailable => "Web search is not available right now.",
            Self::Busy => "The web service is busy. Try again in a moment.",
            Self::Rejected => "The web service could not complete the request.",
            Self::TooLarge => "The web response was too large.",
            Self::Invalid => "The web request was not valid.",
            Self::UsageDenied => "Your plan does not include access to web search.",
            Self::Release(code) => match code {
                ReleaseErrorCode::Missing => crate::agent::provider::TRANSPORT_RELEASE_MISSING,
                ReleaseErrorCode::Untrusted => crate::agent::provider::TRANSPORT_RELEASE_UNTRUSTED,
                ReleaseErrorCode::Mismatch => crate::agent::provider::TRANSPORT_RELEASE_MISMATCH,
                ReleaseErrorCode::Downgrade => crate::agent::provider::TRANSPORT_RELEASE_DOWNGRADE,
                ReleaseErrorCode::Conflict => crate::agent::provider::TRANSPORT_RELEASE_CONFLICT,
                ReleaseErrorCode::MigrationRequired => {
                    crate::agent::provider::TRANSPORT_RELEASE_MIGRATION
                }
                ReleaseErrorCode::Storage => crate::agent::provider::TRANSPORT_RELEASE_STORAGE,
            },
        }
    }
}

impl fmt::Display for WebFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for WebFailure {}

/// The sealed search request body.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WebSearchRequest {
    pub version: u8,
    pub query: String,
    pub limit: u8,
}

/// One normalized search result.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WebResult {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

/// The sealed search response body.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WebSearchResponse {
    pub version: u8,
    pub results: Vec<WebResult>,
}

/// The sealed open request body.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WebOpenRequest {
    pub version: u8,
    pub url: String,
}

/// The sealed open response body.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WebOpenResponse {
    pub version: u8,
    pub url: String,
    pub content: String,
    pub truncated: bool,
}

/// The web calls a tool runs.
#[async_trait]
pub trait WebBackend: Send + Sync {
    async fn search(
        &self,
        query: &str,
        limit: u8,
        cancel: &CancellationToken,
    ) -> Result<WebSearchResponse, WebFailure>;

    async fn open(
        &self,
        url: &str,
        cancel: &CancellationToken,
    ) -> Result<WebOpenResponse, WebFailure>;
}

/// Web backend over the existing sealed client and token source.
pub struct SealedWebClient {
    client: Arc<SealedClient>,
    tokens: Arc<dyn TokenSource>,
}

impl SealedWebClient {
    pub fn new(client: Arc<SealedClient>, tokens: Arc<dyn TokenSource>) -> Self {
        Self { client, tokens }
    }

    async fn call(
        &self,
        route: Route,
        body: Vec<u8>,
        cancel: &CancellationToken,
    ) -> Result<Vec<u8>, WebFailure> {
        if cancel.is_cancelled() {
            return Err(WebFailure::Cancelled);
        }
        let token = self
            .tokens
            .bearer()
            .await
            .filter(|token| !token.is_empty())
            .ok_or(WebFailure::SignedOut)?;
        if cancel.is_cancelled() {
            return Err(WebFailure::Cancelled);
        }
        let reply = self
            .client
            .post(route, &token, &body, Some(cancel))
            .await
            .map_err(map_core_error)?;
        if reply.status != 200 {
            return Err(map_status(reply.status));
        }

        let mut collected = Vec::new();
        let mut stream = reply.body;
        loop {
            let next = tokio::select! {
                _ = cancel.cancelled() => return Err(WebFailure::Cancelled),
                chunk = stream.next() => chunk,
            };
            match next {
                Some(Ok(chunk)) => {
                    if collected.len().saturating_add(chunk.len()) > MAX_WEB_RESPONSE_BYTES {
                        return Err(WebFailure::TooLarge);
                    }
                    collected.extend_from_slice(&chunk);
                }
                Some(Err(error)) => return Err(map_core_error(error)),
                None => break,
            }
        }
        Ok(collected)
    }

    fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, WebFailure> {
        serde_json::from_slice(bytes).map_err(|_| WebFailure::Rejected)
    }
}

#[async_trait]
impl WebBackend for SealedWebClient {
    async fn search(
        &self,
        query: &str,
        limit: u8,
        cancel: &CancellationToken,
    ) -> Result<WebSearchResponse, WebFailure> {
        let body = serde_json::to_vec(&WebSearchRequest {
            version: 1,
            query: query.to_string(),
            limit,
        })
        .map_err(|_| WebFailure::Invalid)?;
        let bytes = self.call(Route::WebSearch, body, cancel).await?;
        let response: WebSearchResponse = Self::decode(&bytes)?;
        if response.version != 1 {
            return Err(WebFailure::Rejected);
        }
        Ok(response)
    }

    async fn open(
        &self,
        url: &str,
        cancel: &CancellationToken,
    ) -> Result<WebOpenResponse, WebFailure> {
        let body = serde_json::to_vec(&WebOpenRequest {
            version: 1,
            url: url.to_string(),
        })
        .map_err(|_| WebFailure::Invalid)?;
        let bytes = self.call(Route::WebOpen, body, cancel).await?;
        let response: WebOpenResponse = Self::decode(&bytes)?;
        if response.version != 1 {
            return Err(WebFailure::Rejected);
        }
        Ok(response)
    }
}

fn map_status(status: u16) -> WebFailure {
    match status {
        400 | 404 | 422 => WebFailure::Invalid,
        401 | 402 | 403 => WebFailure::SignedOut,
        413 => WebFailure::TooLarge,
        429 => WebFailure::Busy,
        502 | 504 => WebFailure::Network,
        503 => WebFailure::Unavailable,
        _ => WebFailure::Rejected,
    }
}

fn map_core_error(error: CoreError) -> WebFailure {
    match error {
        CoreError::Configuration => WebFailure::NotConfigured,
        CoreError::Network => WebFailure::Network,
        CoreError::Cancelled => WebFailure::Cancelled,
        CoreError::Attestation(_) => WebFailure::Attestation,
        CoreError::Random => WebFailure::Unavailable,
        CoreError::TooLarge(_) => WebFailure::TooLarge,
        CoreError::InvalidRequest(_) => WebFailure::Invalid,
        CoreError::Framing(_) => WebFailure::Rejected,
        CoreError::Pin(_) => WebFailure::Attestation,
        CoreError::Release(error) => WebFailure::Release(error.code),
        CoreError::Sealed { code, status } => map_sealed(&code, status),
    }
}

fn map_sealed(code: &str, status: u16) -> WebFailure {
    match code {
        "bad_request" => WebFailure::Invalid,
        "usage_denied" => WebFailure::UsageDenied,
        "usage_sink_unavailable" => WebFailure::Unavailable,
        "entitlement_required" | "unauthorized" => WebFailure::SignedOut,
        "payload_too_large" => WebFailure::TooLarge,
        "web_unavailable" => WebFailure::Unavailable,
        "upstream_unavailable" => WebFailure::Network,
        "upstream_error" => WebFailure::Rejected,
        "overloaded" => WebFailure::Busy,
        _ => map_status(status),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use async_trait::async_trait;
    use bytes::Bytes;
    use futures_util::stream::{self, BoxStream};
    use futures_util::StreamExt;

    use super::*;
    use crate::core_proxy::attestation::Verifier;
    use crate::core_proxy::client::{CoreHttp, RawResponse};
    use crate::core_proxy::test_support::{dev_verifier, test_trust, MockCore};

    struct StaticToken(Option<&'static str>);
    #[async_trait]
    impl TokenSource for StaticToken {
        async fn bearer(&self) -> Option<String> {
            self.0.map(str::to_string)
        }
    }

    struct CancellingToken {
        cancel: CancellationToken,
        token: &'static str,
    }
    #[async_trait]
    impl TokenSource for CancellingToken {
        async fn bearer(&self) -> Option<String> {
            self.cancel.cancel();
            Some(self.token.to_string())
        }
    }

    fn web_client(core: Arc<MockCore>, tokens: Arc<dyn TokenSource>) -> SealedWebClient {
        let sealed = SealedClient::new(
            "https://proxy.example",
            "https://proxy.example",
            test_trust(),
            dev_verifier(),
            core,
        );
        SealedWebClient::new(Arc::new(sealed), tokens)
    }

    fn token() -> Arc<dyn TokenSource> {
        Arc::new(StaticToken(Some("token.abc")))
    }

    #[test]
    fn failure_copy_is_fixed_and_carries_no_payload() {
        let sentinel = "SENTINEL-QUERY-https://example.com/secret?token=abc";
        for failure in [
            WebFailure::NotConfigured,
            WebFailure::SignedOut,
            WebFailure::Attestation,
            WebFailure::Network,
            WebFailure::Cancelled,
            WebFailure::Unavailable,
            WebFailure::Busy,
            WebFailure::Rejected,
            WebFailure::TooLarge,
            WebFailure::Invalid,
            WebFailure::UsageDenied,
        ] {
            let message = failure.message();
            let debug = format!("{failure:?}");
            assert!(!message.contains(sentinel));
            assert!(!debug.contains(sentinel));
            assert!(!message.is_empty());
            assert!(!message.contains("SENTINEL"));
            assert!(!message.contains("token.abc"));
        }
    }

    #[tokio::test]
    async fn search_posts_the_sealed_web_search_route_and_collects_multi_frame_body() {
        let core = Arc::new(MockCore::new());
        let response = serde_json::json!({
            "version": 1,
            "results": [
                {"title": "Rust HPKE", "url": "https://example.com/rust", "snippet": "first"},
                {"title": "Vector", "url": "https://example.com/vec", "snippet": "second"}
            ]
        });
        let bytes = serde_json::to_vec(&response).unwrap();
        let cut = bytes.len() / 3;
        core.script_head_and_body(
            200,
            vec![("content-type", "application/json")],
            vec![
                bytes[..cut].to_vec(),
                bytes[cut..cut * 2].to_vec(),
                bytes[cut * 2..].to_vec(),
            ],
        );
        let client = web_client(core.clone(), token());
        let cancel = CancellationToken::new();
        let reply = client
            .search("rust hpke", 5, &cancel)
            .await
            .expect("search succeeds");
        assert_eq!(reply.version, 1);
        assert_eq!(reply.results.len(), 2);
        assert_eq!(reply.results[0].title, "Rust HPKE");
        assert_eq!(reply.results[1].url, "https://example.com/vec");

        let calls = core.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].path, "/v1/tools/web/search");
        assert_eq!(calls[0].route, "web_search");
        assert_eq!(
            calls[0].body,
            br#"{"version":1,"query":"rust hpke","limit":5}"#
        );
        assert_eq!(calls[0].token, "token.abc");
        for (name, value) in &calls[0].headers {
            assert!(!name.eq_ignore_ascii_case("authorization"));
            assert!(!value.contains("token.abc"));
        }
        assert_eq!(core.attestations(), 1);
    }

    #[tokio::test]
    async fn open_posts_the_sealed_web_open_route_and_decodes_head_and_body() {
        let core = Arc::new(MockCore::new());
        let response = serde_json::json!({
            "version": 1,
            "url": "https://example.com/page",
            "content": "hello",
            "truncated": false
        });
        let bytes = serde_json::to_vec(&response).unwrap();
        let cut = bytes.len() / 2;
        core.script_head_and_body(
            200,
            vec![("content-type", "application/json")],
            vec![bytes[..cut].to_vec(), bytes[cut..].to_vec()],
        );
        let client = web_client(core.clone(), token());
        let cancel = CancellationToken::new();
        let reply = client
            .open("https://example.com/page", &cancel)
            .await
            .expect("open succeeds");
        assert_eq!(reply.url, "https://example.com/page");
        assert_eq!(reply.content, "hello");
        assert!(!reply.truncated);

        let calls = core.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].path, "/v1/tools/web/open");
        assert_eq!(calls[0].route, "web_open");
        assert_eq!(
            calls[0].body,
            br#"{"version":1,"url":"https://example.com/page"}"#
        );
    }

    #[tokio::test]
    async fn sealed_error_codes_map_to_fixed_failures() {
        for (code, status, expected) in [
            ("bad_request", 400, WebFailure::Invalid),
            ("unauthorized", 401, WebFailure::SignedOut),
            ("entitlement_required", 402, WebFailure::SignedOut),
            ("usage_denied", 402, WebFailure::UsageDenied),
            ("usage_sink_unavailable", 503, WebFailure::Unavailable),
            ("payload_too_large", 413, WebFailure::TooLarge),
            ("web_unavailable", 503, WebFailure::Unavailable),
            ("upstream_unavailable", 502, WebFailure::Network),
            ("upstream_error", 502, WebFailure::Rejected),
            ("overloaded", 503, WebFailure::Busy),
            ("replay", 409, WebFailure::Rejected),
        ] {
            let core = Arc::new(MockCore::new());
            core.script_sealed_error(code, status);
            let client = web_client(core.clone(), token());
            let cancel = CancellationToken::new();
            let failure = client
                .search("private query", 5, &cancel)
                .await
                .err()
                .expect("sealed error maps");
            assert_eq!(failure, expected, "code {code}");
            assert!(!failure.message().contains("private query"));
            assert_eq!(core.calls().len(), 1, "each call still sends one request");
        }
    }

    #[tokio::test]
    async fn non_success_head_status_and_malformed_json_are_failures() {
        let core = Arc::new(MockCore::new());
        core.script_head_and_body(429, vec![("retry-after", "1")], Vec::new());
        let failure = web_client(core, token())
            .search("q", 5, &CancellationToken::new())
            .await
            .err()
            .expect("non-200 head fails");
        assert_eq!(failure, WebFailure::Busy);

        let core = Arc::new(MockCore::new());
        core.script_head_and_body(503, vec![], Vec::new());
        let failure = web_client(core, token())
            .open("https://example.com/", &CancellationToken::new())
            .await
            .err()
            .expect("non-200 head fails");
        assert_eq!(failure, WebFailure::Unavailable);

        let core = Arc::new(MockCore::new());
        core.script_head_and_body(402, vec![], Vec::new());
        let failure = web_client(core, token())
            .search("q", 5, &CancellationToken::new())
            .await
            .err()
            .expect("a 402 head is an auth failure");
        assert_eq!(failure, WebFailure::SignedOut);

        for body in [
            b"not json".to_vec(),
            br#"{"version":2,"results":[]}"#.to_vec(),
            br#"{"version":1,"results":[],"extra":true}"#.to_vec(),
        ] {
            let core = Arc::new(MockCore::new());
            core.script_head_and_body(200, vec![], vec![body]);
            let failure = web_client(core, token())
                .search("q", 5, &CancellationToken::new())
                .await
                .err()
                .expect("bad response fails");
            assert_eq!(failure, WebFailure::Rejected);
        }
    }

    #[tokio::test]
    async fn response_collection_stops_at_256_kib() {
        let core = Arc::new(MockCore::new());
        // Five 60 KiB frames: 300 KiB in total, past the 256 KiB cap.
        let chunks: Vec<Vec<u8>> = (0..5).map(|_| vec![b'a'; 60 * 1024]).collect();
        core.script_head_and_body(200, vec![], chunks);
        let failure = web_client(core, token())
            .search("q", 5, &CancellationToken::new())
            .await
            .err()
            .expect("oversize body fails");
        assert_eq!(failure, WebFailure::TooLarge);

        // A body at the exact cap still collects (and then fails JSON parsing).
        let core = Arc::new(MockCore::new());
        let mut exact = vec![b' '; 4 * 60 * 1024];
        exact.resize(MAX_WEB_RESPONSE_BYTES, b' ');
        let chunks = exact
            .chunks(60 * 1024)
            .map(|chunk| chunk.to_vec())
            .collect();
        core.script_head_and_body(200, vec![], chunks);
        let failure = web_client(core, token())
            .search("q", 5, &CancellationToken::new())
            .await
            .err()
            .expect("invalid json at the cap");
        assert_eq!(failure, WebFailure::Rejected);
    }

    #[tokio::test]
    async fn a_missing_token_is_signed_out_without_contacting_the_core() {
        let core = Arc::new(MockCore::new());
        let client = web_client(core.clone(), Arc::new(StaticToken(None)));
        let failure = client
            .search("q", 5, &CancellationToken::new())
            .await
            .err()
            .expect("signed out");
        assert_eq!(failure, WebFailure::SignedOut);

        let client = web_client(core.clone(), Arc::new(StaticToken(Some(""))));
        let failure = client
            .open("https://example.com/", &CancellationToken::new())
            .await
            .err()
            .expect("empty token is signed out");
        assert_eq!(failure, WebFailure::SignedOut);
        assert_eq!(core.attestations(), 0);
        assert!(core.calls().is_empty());
    }

    #[tokio::test]
    async fn cancellation_before_a_call_and_during_token_lookup_stops_the_request() {
        let core = Arc::new(MockCore::new());
        let cancel = CancellationToken::new();
        cancel.cancel();
        let failure = web_client(core.clone(), token())
            .search("q", 5, &cancel)
            .await
            .err()
            .expect("pre-cancelled");
        assert_eq!(failure, WebFailure::Cancelled);
        assert_eq!(core.attestations(), 0);

        let cancel = CancellationToken::new();
        let client = web_client(
            core.clone(),
            Arc::new(CancellingToken {
                cancel: cancel.clone(),
                token: "token.abc",
            }),
        );
        let failure = client
            .search("q", 5, &cancel)
            .await
            .err()
            .expect("cancelled while looking up the token");
        assert_eq!(failure, WebFailure::Cancelled);
        assert!(core.calls().is_empty());
    }

    struct StallingCore {
        inner: MockCore,
    }

    #[async_trait]
    impl CoreHttp for StallingCore {
        async fn get(&self, url: &str) -> Result<(u16, Vec<u8>), CoreError> {
            self.inner.get(url).await
        }

        async fn post(
            &self,
            url: &str,
            headers: Vec<(String, String)>,
            body: Vec<u8>,
        ) -> Result<RawResponse, CoreError> {
            // Record the call by delegating request validation to the mock,
            // then stall the response stream until cancellation wins.
            let _ = self.inner.post(url, headers, body).await?;
            let stall: BoxStream<'static, Result<Bytes, CoreError>> =
                stream::pending::<Result<Bytes, CoreError>>().boxed();
            Ok(RawResponse {
                status: 200,
                body: stall,
            })
        }
    }

    #[tokio::test]
    async fn cancellation_while_waiting_for_a_sealed_reply_returns_cancelled() {
        let core = Arc::new(StallingCore {
            inner: MockCore::new(),
        });
        let sealed = SealedClient::new(
            "https://proxy.example",
            "https://proxy.example",
            test_trust(),
            dev_verifier(),
            core.clone(),
        );
        let client = SealedWebClient::new(Arc::new(sealed), token());
        let cancel = CancellationToken::new();
        let cancel_after = cancel.clone();
        let task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            cancel_after.cancel();
        });
        let failure = client
            .search("q", 5, &cancel)
            .await
            .err()
            .expect("cancelled");
        assert_eq!(failure, WebFailure::Cancelled);
        task.await.unwrap();
    }

    #[tokio::test]
    async fn missing_route_and_bad_attestation_fail_without_contacting_the_transport() {
        let core = Arc::new(MockCore::new());
        core.script_bad_attestation();
        let failure = web_client(core.clone(), token())
            .search("q", 5, &CancellationToken::new())
            .await
            .err()
            .expect("attestation failure");
        assert_eq!(failure, WebFailure::Release(ReleaseErrorCode::Mismatch));
        assert_eq!(core.attestations(), 1);

        let core = Arc::new(MockCore::new());
        let sealed = SealedClient::new(
            "https://proxy.example",
            "https://proxy.example",
            test_trust(),
            Verifier::none(),
            core.clone(),
        );
        let client = SealedWebClient::new(Arc::new(sealed), token());
        let failure = client
            .open("https://example.com/", &CancellationToken::new())
            .await
            .err()
            .expect("unverifiable attestation");
        assert_eq!(failure, WebFailure::Release(ReleaseErrorCode::Mismatch));
    }
}
