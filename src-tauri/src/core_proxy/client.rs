//! The sealed HTTP client: fresh attestation, fresh HPKE session, framed
//! response streaming.

use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use bytes::Bytes;
use futures_util::stream::{self, BoxStream};
use futures_util::StreamExt;
use tokio_util::sync::CancellationToken;

use super::attestation::{nonce_parameter, Verifier};
use super::release::{
    verify_and_admit, verify_release_bundle, Admission, PinnedRoots, QuoteResponse, ReleaseError,
    ReleaseErrorCode,
};
use super::session::{
    encode_url, random_bytes, ClientSession, FrameDecoder, ResponseHead, Route, SealedError,
    NONCE_LEN,
};
use crate::agent::trust::PinError;

/// A fixed-copy protocol or transport failure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CoreError {
    Configuration,
    Network,
    Cancelled,
    Attestation(&'static str),
    Random,
    TooLarge(&'static str),
    InvalidRequest(&'static str),
    Framing(&'static str),
    Sealed { code: String, status: u16 },
    Pin(PinError),
    Release(ReleaseError),
}

impl CoreError {
    /// Shared release-failure taxonomy for every surface that reports a core
    /// verification or admission failure.
    pub fn release_code(&self) -> ReleaseErrorCode {
        match self {
            Self::Release(error) => error.code,
            Self::Attestation(_) => ReleaseErrorCode::Mismatch,
            Self::Network | Self::Configuration | Self::TooLarge(_) => ReleaseErrorCode::Missing,
            Self::Random => ReleaseErrorCode::Mismatch,
            _ => ReleaseErrorCode::Mismatch,
        }
    }
}

/// One raw HTTP response whose body streams as chunks.
pub struct RawResponse {
    pub status: u16,
    pub body: BoxStream<'static, Result<Bytes, CoreError>>,
}

/// The HTTP surface the sealed client needs. Tests substitute a mock core.
#[allow(clippy::double_must_use)]
#[async_trait]
pub trait CoreHttp: Send + Sync {
    async fn get(&self, url: &str) -> Result<(u16, Vec<u8>), CoreError>;
    async fn post(
        &self,
        url: &str,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) -> Result<RawResponse, CoreError>;
}

/// Production HTTP transport built on the app's shared TLS policy.
pub struct ReqwestCoreHttp {
    client: reqwest::Client,
}

impl ReqwestCoreHttp {
    pub fn new(timeout: Duration) -> Result<Self, CoreError> {
        let client = crate::tls::client(timeout).map_err(|_| CoreError::Configuration)?;
        Ok(Self { client })
    }

    /// Transport for admission fetches: every redirect is rejected, so a
    /// cross-origin redirect can never be followed.
    pub fn new_no_redirect(timeout: Duration) -> Result<Self, CoreError> {
        let builder = reqwest::Client::builder()
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::none());
        let builder =
            crate::tls::configure_transport_tls(builder).map_err(|_| CoreError::Configuration)?;
        let client = builder.build().map_err(|_| CoreError::Configuration)?;
        Ok(Self { client })
    }

    pub fn from_client(client: reqwest::Client) -> Self {
        Self { client }
    }
}

#[async_trait]
impl CoreHttp for ReqwestCoreHttp {
    async fn get(&self, url: &str) -> Result<(u16, Vec<u8>), CoreError> {
        let response = self
            .client
            .get(url)
            .send()
            .await
            .map_err(|_| CoreError::Network)?;
        let status = response.status().as_u16();
        if response
            .content_length()
            .is_some_and(|length| length > 64 * 1024)
        {
            return Err(CoreError::Attestation("response too large"));
        }
        let body = response.bytes().await.map_err(|_| CoreError::Network)?;
        if body.len() > 64 * 1024 {
            return Err(CoreError::Attestation("response too large"));
        }
        Ok((status, body.to_vec()))
    }

    async fn post(
        &self,
        url: &str,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) -> Result<RawResponse, CoreError> {
        let mut builder = self
            .client
            .post(url)
            .header(reqwest::header::ACCEPT_ENCODING, "identity")
            .body(body);
        for (name, value) in headers {
            let name = reqwest::header::HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| CoreError::Configuration)?;
            let value = reqwest::header::HeaderValue::from_str(&value)
                .map_err(|_| CoreError::Configuration)?;
            builder = builder.header(name, value);
        }
        let response = builder.send().await.map_err(|_| CoreError::Network)?;
        let status = response.status().as_u16();
        let body = response
            .bytes_stream()
            .map(|chunk| chunk.map_err(|_| CoreError::Network))
            .boxed();
        Ok(RawResponse { status, body })
    }
}

/// The install's trust check for a fresh release admission. Implementations
/// delegate to the one `TrustPins`-owned `ReleaseFloors`; callers cannot pass
/// raw sequences, hashes, or bundles.
pub trait TrustPinCheck: Send + Sync {
    fn admit_release(
        &self,
        proxy_origin: &str,
        release: &super::release::VerifiedRelease,
        quote: &QuoteResponse<'_>,
        expected_nonce: &str,
        now: i64,
    ) -> Result<Admission, ReleaseError>;
}

/// A verified response: the real upstream status, allowlisted headers, and a
/// stream of decrypted upstream body bytes.
pub struct SealedReply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: BoxStream<'static, Result<Bytes, CoreError>>,
}

struct FrameReader {
    decoder: FrameDecoder,
    session: ClientSession,
    raw: BoxStream<'static, Result<Bytes, CoreError>>,
    stopped: bool,
}

impl FrameReader {
    async fn next_plaintext(&mut self) -> Result<Option<Vec<u8>>, CoreError> {
        if self.stopped {
            return Ok(None);
        }
        loop {
            match self.decoder.next_frame() {
                Ok(Some(frame)) => match self.session.open_frame(&frame) {
                    Ok(plaintext) => return Ok(Some(plaintext.to_vec())),
                    Err(error) => {
                        self.stopped = true;
                        return Err(error);
                    }
                },
                Ok(None) => {}
                Err(error) => {
                    self.stopped = true;
                    return Err(error);
                }
            }
            match self.raw.next().await {
                Some(Ok(chunk)) => {
                    if let Err(error) = self.decoder.push(&chunk) {
                        self.stopped = true;
                        return Err(error);
                    }
                }
                Some(Err(error)) => {
                    self.stopped = true;
                    return Err(error);
                }
                None => {
                    self.stopped = true;
                    if self.decoder.is_empty() {
                        return Ok(None);
                    }
                    return Err(CoreError::Framing("truncated frame"));
                }
            }
        }
    }
}

/// The native sealed client. Every call fetches a fresh attestation, verifies
/// it against the build policy and the install's trust pin, establishes a new
/// HPKE session, and sends exactly one sealed request.
pub struct SealedClient {
    proxy_url: String,
    proxy_origin: String,
    trust: Arc<dyn TrustPinCheck>,
    verifier: Verifier,
    http: Arc<dyn CoreHttp>,
}

async fn cancellable<F: Future>(
    cancel: Option<&CancellationToken>,
    future: F,
) -> Result<F::Output, CoreError> {
    match cancel {
        Some(cancel) => tokio::select! {
            _ = cancel.cancelled() => Err(CoreError::Cancelled),
            output = future => Ok(output),
        },
        None => Ok(future.await),
    }
}

/// Build a sealed client for one endpoint and trust policy.
pub fn sealed_client(
    proxy_url: impl Into<String>,
    proxy_origin: impl Into<String>,
    trust: Arc<dyn TrustPinCheck>,
    verifier: Verifier,
    http: Arc<dyn CoreHttp>,
) -> SealedClient {
    SealedClient::new(proxy_url, proxy_origin, trust, verifier, http)
}

impl SealedClient {
    pub fn new(
        proxy_url: impl Into<String>,
        proxy_origin: impl Into<String>,
        trust: Arc<dyn TrustPinCheck>,
        verifier: Verifier,
        http: Arc<dyn CoreHttp>,
    ) -> Self {
        Self {
            proxy_url: proxy_url.into(),
            proxy_origin: proxy_origin.into(),
            trust,
            verifier,
            http,
        }
    }

    /// Send one sealed request. `token` is the entitlement token and is only
    /// ever placed inside the sealed envelope.
    pub async fn post(
        &self,
        route: Route,
        token: &str,
        body: &[u8],
        cancel: Option<&CancellationToken>,
    ) -> Result<SealedReply, CoreError> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(CoreError::Cancelled);
        }
        let nonce: [u8; NONCE_LEN] = random_bytes::<NONCE_LEN>()?;
        let nonce_string = nonce_parameter(&nonce);
        let base = self.proxy_url.trim_end_matches('/');
        let roots = PinnedRoots::generated().map_err(CoreError::Release)?;
        let bundle_url = format!("{base}/release/v1/bundle");
        let (bundle_status, bundle_body) =
            cancellable(cancel, self.http.get(&bundle_url))
                .await?
                .map_err(|_| CoreError::Release(ReleaseErrorCode::Missing.into()))?;
        if bundle_status != 200 {
            return Err(CoreError::Release(ReleaseErrorCode::Missing.into()));
        }
        let verified_release =
            verify_release_bundle(&bundle_body, &roots).map_err(CoreError::Release)?;
        let attestation_url = format!("{base}/attestation?nonce={nonce_string}");
        let (status, attestation_body) = cancellable(cancel, self.http.get(&attestation_url))
            .await?
            .map_err(|_| CoreError::Release(ReleaseErrorCode::Mismatch.into()))?;
        if status != 200 {
            return Err(CoreError::Release(ReleaseErrorCode::Mismatch.into()));
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| CoreError::Release(ReleaseErrorCode::Storage.into()))?
            .as_secs() as i64;
        let mut verified = self
            .verifier
            .verify_response(&attestation_body, &nonce_string, now)
            .map_err(|_| CoreError::Release(ReleaseErrorCode::Mismatch.into()))?;
        let quote = QuoteResponse {
            origin: &self.proxy_origin,
            body: &attestation_body,
            verifier: &self.verifier,
        };
        let admission = self
            .trust
            .admit_release(
                &self.proxy_origin,
                &verified_release,
                &quote,
                &nonce_string,
                now,
            )
            .map_err(CoreError::Release)?;
        verified.release = Some(admission.identity().clone());

        let mut session =
            ClientSession::establish(&verified.session_public_key, &verified.session_id)?;
        let request_id = super::session::new_request_id()?;
        let sealed_body = session.seal(&request_id, now, token, route, body)?;
        let headers = vec![
            (
                "Content-Type".to_string(),
                "application/x-confide-envelope".to_string(),
            ),
            (
                "X-Confide-Session".to_string(),
                encode_url(&verified.session_id),
            ),
            ("X-Confide-Enc".to_string(), encode_url(session.enc())),
        ];
        let url = format!("{base}{}", route.path());
        let response = cancellable(cancel, self.http.post(&url, headers, sealed_body))
            .await?
            .map_err(|_| CoreError::Network)?;
        if response.status != 200 {
            return Err(CoreError::Framing("unexpected response status"));
        }
        let mut reader = FrameReader {
            decoder: FrameDecoder::new(),
            session,
            raw: response.body,
            stopped: false,
        };
        let first = match cancel {
            Some(cancel) => tokio::select! {
                _ = cancel.cancelled() => return Err(CoreError::Cancelled),
                frame = reader.next_plaintext() => frame?,
            },
            None => reader.next_plaintext().await?,
        };
        let Some(first) = first else {
            return Err(CoreError::Framing("missing response head"));
        };
        if let Some(sealed_error) = SealedError::from_slice(&first) {
            return Err(CoreError::Sealed {
                code: sealed_error.error.code,
                status: sealed_error.error.status,
            });
        }
        let head = ResponseHead::from_slice(&first)?;
        let headers = head.headers.into_iter().collect::<Vec<(String, String)>>();
        let body = stream::unfold(reader, |mut reader| async move {
            match reader.next_plaintext().await {
                Ok(Some(plaintext)) => Some((Ok(Bytes::from(plaintext)), reader)),
                Ok(None) => None,
                Err(error) => Some((Err(error), reader)),
            }
        })
        .boxed();
        Ok(SealedReply {
            status: head.status,
            headers,
            body,
        })
    }
}

/// Fetch a fresh release bundle and attestation quote from one exact canonical
/// origin and perform quote-bound admission against the install's shared floor
/// store. Used by the native command for the webview; the caller must have
/// already checked that `origin` is allowed by native configuration.
pub async fn admit_origin(
    origin: &str,
    http: Arc<dyn CoreHttp>,
    verifier: &Verifier,
    floors: &crate::agent::release_floor::ReleaseFloors,
) -> Result<Admission, CoreError> {
    if super::release::canonical_origin(origin).as_deref() != Some(origin) {
        return Err(CoreError::InvalidRequest("origin"));
    }
    let nonce: [u8; NONCE_LEN] = random_bytes::<NONCE_LEN>()?;
    let nonce_string = nonce_parameter(&nonce);
    let roots = PinnedRoots::generated().map_err(CoreError::Release)?;
    let bundle_url = format!("{origin}/release/v1/bundle");
    let (bundle_status, bundle_body) = http
        .get(&bundle_url)
        .await
        .map_err(|_| CoreError::Network)?;
    if bundle_status != 200 {
        return Err(CoreError::Release(ReleaseErrorCode::Missing.into()));
    }
    let release = verify_release_bundle(&bundle_body, &roots).map_err(CoreError::Release)?;
    let attestation_url = format!("{origin}/attestation?nonce={nonce_string}");
    let (attestation_status, attestation_body) = http
        .get(&attestation_url)
        .await
        .map_err(|_| CoreError::Network)?;
    if attestation_status != 200 {
        return Err(CoreError::Attestation("attestation status"));
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| CoreError::Random)?
        .as_secs() as i64;
    let quote = QuoteResponse {
        origin,
        body: &attestation_body,
        verifier,
    };
    verify_and_admit(&release, &quote, &nonce_string, now, floors).map_err(CoreError::Release)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core_proxy::attestation::NitroPolicy;
    use crate::core_proxy::session::MAX_FRAME_BODY;
    use crate::core_proxy::test_support::{dev_verifier, test_trust, MockCore};

    fn client(core: Arc<MockCore>, verifier: Verifier) -> SealedClient {
        SealedClient::new(
            "https://proxy.example",
            "https://proxy.example",
            test_trust(),
            verifier,
            core,
        )
    }

    #[tokio::test]
    async fn sealed_chat_streams_frames_and_preserves_status_headers() {
        let core = Arc::new(MockCore::new());
        core.script_head_and_body(
            200,
            vec![("content-type", "text/event-stream"), ("retry-after", "3")],
            vec![b"data: one\n\n".to_vec(), b"data: [DONE]\n\n".to_vec()],
        );
        let answer = client(core.clone(), dev_verifier())
            .post(Route::Chat, "token.abc", b"{\"model\":\"m\"}\r\n", None)
            .await
            .expect("sealed reply");
        assert_eq!(answer.status, 200);
        assert_eq!(
            answer.headers,
            vec![
                ("content-type".to_string(), "text/event-stream".to_string()),
                ("retry-after".to_string(), "3".to_string())
            ]
        );
        let mut body = Vec::new();
        let mut stream = answer.body;
        while let Some(chunk) = stream.next().await {
            body.extend_from_slice(&chunk.expect("chunk opens"));
        }
        assert_eq!(body, b"data: one\n\ndata: [DONE]\n\n");
        let calls = core.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].path, "/v1/chat/completions");
        assert_eq!(calls[0].route, "chat");
        assert_eq!(calls[0].body, b"{\"model\":\"m\"}");
        assert_eq!(calls[0].token, "token.abc");
        // Fresh attestation and fresh enc per request.
        let second = client(core.clone(), dev_verifier())
            .post(Route::Speech, "token.abc", b"{}", None)
            .await
            .unwrap();
        assert_eq!(second.status, 200);
        assert_eq!(core.attestations(), 2);
        assert_ne!(core.calls()[0].enc, core.calls()[1].enc);
    }

    #[tokio::test]
    async fn sealed_error_and_bad_frames_are_rejected() {
        let core = Arc::new(MockCore::new());
        core.script_sealed_error("unauthorized", 401);
        let error = client(core, dev_verifier())
            .post(Route::Chat, "token.abc", b"{}", None)
            .await
            .err()
            .expect("sealed error");
        assert_eq!(
            error,
            CoreError::Sealed {
                code: "unauthorized".to_string(),
                status: 401
            }
        );

        let core = Arc::new(MockCore::new());
        core.script_head_and_body(200, vec![], vec![b"hello".to_vec()]);
        core.tamper_frame();
        let mut answer = client(core, dev_verifier())
            .post(Route::Chat, "token.abc", b"{}", None)
            .await
            .unwrap();
        let chunk = answer.body.next().await.unwrap();
        assert!(chunk.is_err());

        let core = Arc::new(MockCore::new());
        core.script_head_and_body(200, vec![], vec![b"hello".to_vec()]);
        core.truncate_frame();
        let mut answer = client(core, dev_verifier())
            .post(Route::Chat, "token.abc", b"{}", None)
            .await
            .unwrap();
        let error = answer
            .body
            .next()
            .await
            .unwrap()
            .expect_err("truncated frame is rejected");
        assert!(matches!(error, CoreError::Framing(_)));
    }

    #[tokio::test]
    async fn a_failed_frame_reader_stops_and_never_polls_again() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        use futures_util::stream;

        let core = MockCore::new();
        let session =
            ClientSession::establish(&core.session_public_key(), &core.session_id()).unwrap();
        let bad_frame = {
            let mut frame = 28u32.to_be_bytes().to_vec();
            frame.extend_from_slice(&[0u8; 28]);
            frame
        };
        let polls = Arc::new(AtomicUsize::new(0));
        // Stream one malformed frame, then fail if polled again.
        let counter = polls.clone();
        let bad = bad_frame.clone();
        let raw = stream::unfold(0u8, move |state| {
            let counter = counter.clone();
            let bad = bad.clone();
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                if state == 0 {
                    Some((Ok(Bytes::from(bad)), 1))
                } else {
                    Some((Err(CoreError::Network), 2))
                }
            }
        })
        .boxed();
        let mut reader = FrameReader {
            decoder: FrameDecoder::new(),
            session,
            raw,
            stopped: false,
        };
        assert!(matches!(
            reader.next_plaintext().await,
            Err(CoreError::Framing(_))
        ));
        assert!(reader.next_plaintext().await.unwrap().is_none());
        assert_eq!(polls.load(Ordering::SeqCst), 1);

        // Decoder push failures also stop the reader at the first failure.
        let core = MockCore::new();
        let session =
            ClientSession::establish(&core.session_public_key(), &core.session_id()).unwrap();
        let polls = Arc::new(AtomicUsize::new(0));
        let counter = polls.clone();
        let header = {
            let mut header = (MAX_FRAME_BODY as u32 + 1).to_be_bytes().to_vec();
            header.extend_from_slice(&[0u8; 8]);
            header
        };
        let raw = stream::unfold(0u8, move |state| {
            let counter = counter.clone();
            let header = header.clone();
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                if state == 0 {
                    Some((Ok(Bytes::from(header)), 1))
                } else {
                    Some((Err(CoreError::Network), 2))
                }
            }
        })
        .boxed();
        let mut reader = FrameReader {
            decoder: FrameDecoder::new(),
            session,
            raw,
            stopped: false,
        };
        assert!(reader.next_plaintext().await.is_err());
        assert!(reader.next_plaintext().await.unwrap().is_none());
        assert_eq!(polls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn sealed_web_routes_post_the_wire_route_and_stream_head_and_body_frames() {
        let core = Arc::new(MockCore::new());
        let response = br#"{"version":1,"results":[{"title":"A","url":"https://example.com/","snippet":"one"}]}"#;
        let mid = response.len() / 2;
        core.script_head_and_body(
            200,
            vec![("content-type", "application/json")],
            vec![response[..mid].to_vec(), response[mid..].to_vec()],
        );
        let query_body = br#"{"version":1,"query":"rust hpke","limit":5}"#;
        let reply = client(core.clone(), dev_verifier())
            .post(Route::WebSearch, "token.abc", query_body, None)
            .await
            .expect("sealed web search reply");
        assert_eq!(reply.status, 200);
        assert_eq!(
            reply.headers,
            vec![("content-type".to_string(), "application/json".to_string())]
        );
        let mut body = Vec::new();
        let mut stream = reply.body;
        let mut frames = 0usize;
        while let Some(chunk) = stream.next().await {
            body.extend_from_slice(&chunk.expect("chunk opens"));
            frames += 1;
        }
        assert_eq!(body, response);
        assert_eq!(frames, 2, "head plus body frames stay distinct");

        let open_response =
            br#"{"version":1,"url":"https://example.com/page","content":"hello","truncated":false}"#;
        core.script_head_and_body(
            200,
            vec![("content-type", "application/json")],
            vec![open_response.to_vec()],
        );
        let open_body = br#"{"version":1,"url":"https://example.com/page"}"#;
        let reply = client(core.clone(), dev_verifier())
            .post(Route::WebOpen, "token.abc", open_body, None)
            .await
            .expect("sealed web open reply");
        let mut collected = Vec::new();
        let mut stream = reply.body;
        while let Some(chunk) = stream.next().await {
            collected.extend_from_slice(&chunk.expect("chunk opens"));
        }
        assert_eq!(collected, open_response);

        let calls = core.calls();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].path, "/v1/tools/web/search");
        assert_eq!(calls[0].route, "web_search");
        assert_eq!(calls[0].body, query_body);
        assert_eq!(calls[0].token, "token.abc");
        assert_eq!(calls[1].path, "/v1/tools/web/open");
        assert_eq!(calls[1].route, "web_open");
        assert_eq!(calls[1].body, open_body);

        // Fresh attestation and fresh HPKE session per web call too.
        assert_eq!(core.attestations(), 2);
        assert_ne!(calls[0].enc, calls[1].enc);
    }

    #[tokio::test]
    async fn sealed_web_errors_and_oversize_bodies_are_rejected() {
        for (code, status) in [
            ("web_unavailable", 503),
            ("bad_request", 400),
            ("overloaded", 503),
            ("unauthorized", 401),
        ] {
            let core = Arc::new(MockCore::new());
            core.script_sealed_error(code, status);
            let error = client(core, dev_verifier())
                .post(Route::WebSearch, "token.abc", b"{}", None)
                .await
                .err()
                .expect("sealed error");
            assert_eq!(
                error,
                CoreError::Sealed {
                    code: code.to_string(),
                    status
                }
            );
        }

        let mut query = br#"{"version":1,"query":""#.to_vec();
        query.extend(std::iter::repeat_n(b'a', 8 * 1024));
        query.push(b'}');
        let core = Arc::new(MockCore::new());
        let error = client(core.clone(), dev_verifier())
            .post(Route::WebSearch, "token.abc", &query, None)
            .await
            .err()
            .expect("oversize search body");
        assert_eq!(error, CoreError::TooLarge("web_search"));
        assert!(core.calls().is_empty());

        let mut open = br#"{"version":1,"url":""#.to_vec();
        open.extend(std::iter::repeat_n(b'a', 4 * 1024));
        open.push(b'}');
        let error = client(core.clone(), dev_verifier())
            .post(Route::WebOpen, "token.abc", &open, None)
            .await
            .err()
            .expect("oversize open body");
        assert_eq!(error, CoreError::TooLarge("web_open"));
        assert!(core.calls().is_empty());
    }

    #[tokio::test]
    async fn attestation_failures_and_placeholder_manifest_fail_closed() {
        let core = Arc::new(MockCore::new());
        core.script_bad_attestation();
        assert!(matches!(
            client(core, dev_verifier())
                .post(Route::Chat, "token.abc", b"{}", None)
                .await,
            Err(CoreError::Release(error)) if error.code == ReleaseErrorCode::Mismatch
        ));

        let core = Arc::new(MockCore::new());
        assert!(matches!(
            client(core, Verifier::nitro(NitroPolicy::default()))
                .post(Route::Chat, "token.abc", b"{}", None)
                .await,
            Err(CoreError::Release(error)) if error.code == ReleaseErrorCode::Mismatch
        ));
    }
    #[tokio::test]
    async fn admission_fetches_reject_redirects() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buffer = [0u8; 1024];
                let _ = tokio::io::AsyncReadExt::read(&mut socket, &mut buffer).await;
                let response = b"HTTP/1.1 302 Found\r\nLocation: https://other.example/release/v1/bundle\r\nContent-Length: 0\r\n\r\n";
                let _ = tokio::io::AsyncWriteExt::write_all(&mut socket, response).await;
            }
        });
        let http = ReqwestCoreHttp::new_no_redirect(Duration::from_secs(5)).unwrap();
        let (status, body) = http
            .get(&format!("http://{address}/release/v1/bundle"))
            .await
            .unwrap();
        assert_eq!(status, 302);
        assert!(body.is_empty());
    }

    #[tokio::test]
    async fn admit_origin_verifies_bundle_and_quote_and_shares_one_floor() {
        let core = Arc::new(MockCore::new());
        let dir = tempfile::tempdir().unwrap();
        let pins = crate::agent::trust::TrustPins::new(dir.path().join("agent-trust-pins.json"));
        pins.import_legacy_pins("https://proxy.example", &[])
            .unwrap();
        pins.mark_legacy_import_complete("https://proxy.example")
            .unwrap();
        let admission = admit_origin(
            "https://proxy.example",
            core.clone(),
            &dev_verifier(),
            pins.release_floors(),
        )
        .await
        .expect("fresh bundle and quote admit");
        assert_eq!(admission.identity().release_id, "dev-test-release");
        assert_eq!(
            pins.release_floors()
                .current_floor("https://proxy.example")
                .unwrap()
                .unwrap()
                .sequence,
            "1"
        );
        // A wrong or non-canonical origin rejects before any network fetch.
        let before = core.attestations();
        for bad in ["https://proxy.example/", "https://Core.example"] {
            let error = admit_origin(bad, core.clone(), &dev_verifier(), pins.release_floors())
                .await
                .expect_err("bad origin rejects");
            assert!(matches!(
                error,
                CoreError::InvalidRequest("origin") | CoreError::Release(_)
            ));
        }
        assert_eq!(core.attestations(), before);
    }
}
