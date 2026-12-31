//! The sealed client pipeline: attest, seal, send, decrypt.

use std::io;

use bytes::Bytes;
use futures_util::stream::BoxStream;
use futures_util::StreamExt as _;
use zeroize::Zeroizing;

use cottage_protocol::attestation::AttestationResponse;
use cottage_protocol::b64;
use cottage_protocol::session::{
    build_envelope, new_nonce, new_request_id, ClientSession, Envelope, FrameDecoder, Route,
};
use cottage_protocol::{
    Error as ProtocolError, CLOCK_SKEW_SECS, MAX_SEALED_REQUEST, NONCE_LEN, SESSION_ID_LEN,
    X25519_KEY_LEN,
};

use crate::config::REQUEST_TIMEOUT;
use crate::error::ProxyError;
use crate::modes::{Expectation, Policy};

/// An established session, ready to seal exactly one request.
pub struct Established {
    session: ClientSession,
    session_id: Vec<u8>,
}

impl Established {
    /// The session id to send in `X-Confide-Session`.
    pub fn session_id_b64(&self) -> String {
        b64::encode_url(&self.session_id)
    }

    /// The encapsulated key to send in `X-Confide-Enc`.
    pub fn enc_b64(&self) -> String {
        b64::encode_url(self.session.enc())
    }

    /// Consume the session so its keys can open the response frames.
    pub fn into_session(self) -> ClientSession {
        self.session
    }
}

/// Fetch, verify, and establish a session with the core.
///
/// Attestation happens on every request. There is no verified-session cache: a
/// cache would let a stale measurement or a rotated session be reused, and the
/// extra round trip only crosses the local proxy to the configured core.
pub async fn establish(
    http: &reqwest::Client,
    core_url: &str,
    policy: &Policy,
    now: i64,
) -> std::result::Result<Established, ProxyError> {
    let nonce: [u8; NONCE_LEN] = new_nonce().map_err(|_| ProxyError::attestation_failed())?;
    let nonce_b64 = b64::encode_url(&nonce);
    let url = format!("{core_url}/attestation?nonce={nonce_b64}");

    let response = http
        .get(url)
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|_| ProxyError::core_unavailable())?;
    if !response.status().is_success() {
        return Err(ProxyError::core_unavailable());
    }
    let body = read_limited(response, 1 << 20)
        .await
        .map_err(|_| ProxyError::core_unavailable())?;
    // Everything that goes wrong with an attestation is an attestation
    // failure: there is no partial trust and no fallback.
    let attestation =
        AttestationResponse::parse(&body).map_err(|_| ProxyError::attestation_failed())?;
    attestation
        .require_fresh(now, CLOCK_SKEW_SECS)
        .map_err(|_| ProxyError::attestation_failed())?;
    let bindings = attestation
        .bindings()
        .map_err(|_| ProxyError::attestation_failed())?;
    if bindings.session_id.len() != SESSION_ID_LEN
        || bindings.session_public_key.len() != X25519_KEY_LEN
    {
        return Err(ProxyError::attestation_failed());
    }

    let expectation = Expectation {
        nonce: &nonce,
        nonce_b64: &nonce_b64,
        session_id: &bindings.session_id,
        session_id_b64: &attestation.session_id,
        session_public_key: &bindings.session_public_key,
        session_public_key_b64: &attestation.session_public_key,
    };
    policy
        .verify(&expectation, &attestation, &bindings, now)
        .map_err(|_| ProxyError::attestation_failed())?;

    let session = ClientSession::establish(&bindings.session_public_key, &bindings.session_id)
        .map_err(|_| ProxyError::attestation_failed())?;
    Ok(Established {
        session,
        session_id: bindings.session_id,
    })
}

/// Seal one request envelope.
///
/// The session carries exactly one request: a second seal would reuse the
/// request nonce, so `seal` marks the session used and a repeat is refused.
pub fn seal(
    established: &mut Established,
    route: Route,
    token: &str,
    body: &[u8],
    now: i64,
) -> std::result::Result<Vec<u8>, ProtocolError> {
    let request_id = new_request_id()?;
    let envelope = build_envelope(&Envelope {
        request_id: &request_id,
        issued_at: now,
        token,
        route,
        body,
    })?;
    let sealed = established.session.seal_request(&envelope)?;
    if sealed.len() > MAX_SEALED_REQUEST {
        return Err(ProtocolError::TooLarge {
            field: "sealed request",
            got: sealed.len(),
            limit: MAX_SEALED_REQUEST,
        });
    }
    Ok(sealed)
}

/// A response whose first frame has already been decrypted.
pub struct SealedResponse {
    /// The decrypted first frame.
    pub first: Zeroizing<Vec<u8>>,
    /// The reader that holds any frames already buffered.
    reader: FrameReader,
}

impl SealedResponse {
    /// Join the remaining plaintext body frames, refusing more than `limit`
    /// bytes.
    ///
    /// A web response is JSON that may span multiple frames. The collection is
    /// bounded before the bytes are kept, so an oversized or tampered stream
    /// cannot grow memory without limit and never becomes a response.
    pub async fn collect_remaining(mut self, limit: usize) -> Result<Vec<u8>, ProxyError> {
        let mut body = Vec::new();
        while let Some(plaintext) = self
            .reader
            .next_plaintext()
            .await
            .map_err(|_| ProxyError::sealed_stream_failed())?
        {
            let Some(len) = body.len().checked_add(plaintext.len()) else {
                return Err(ProxyError::payload_too_large());
            };
            if len > limit {
                return Err(ProxyError::payload_too_large());
            }
            body.extend_from_slice(&plaintext);
        }
        Ok(body)
    }
}

/// Read the first plaintext frame, so a sealed error becomes a real status.
pub async fn open_first(
    response: reqwest::Response,
    session: ClientSession,
) -> std::result::Result<SealedResponse, ProxyError> {
    let mut reader = FrameReader::new(response, session);
    let first = reader
        .next_plaintext()
        .await
        .map_err(|_| ProxyError::sealed_stream_failed())?
        .ok_or_else(ProxyError::sealed_stream_failed)?;
    Ok(SealedResponse { first, reader })
}

/// A stream of decrypted response bytes.
pub struct FrameStream {
    receiver: tokio::sync::mpsc::Receiver<std::result::Result<Bytes, io::Error>>,
}

impl FrameStream {
    /// Spawn the decrypting worker for the body frames after the head frame.
    pub fn spawn_remaining(sealed: SealedResponse) -> Self {
        let (sender, receiver) = tokio::sync::mpsc::channel(8);
        tokio::spawn(async move {
            let mut reader = sealed.reader;
            loop {
                match reader.next_plaintext().await {
                    Ok(Some(plaintext)) => {
                        if sender
                            .send(Ok(Bytes::copy_from_slice(&plaintext)))
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                    Ok(None) => return,
                    Err(_) => {
                        let _ = sender
                            .send(Err(io::Error::other("sealed stream rejected")))
                            .await;
                        return;
                    }
                }
            }
        });
        Self { receiver }
    }
}

impl futures_util::Stream for FrameStream {
    type Item = std::result::Result<Bytes, io::Error>;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        self.receiver.poll_recv(context)
    }
}

struct FrameReader {
    source: BoxStream<'static, reqwest::Result<Bytes>>,
    pending: Bytes,
    pending_offset: usize,
    session: ClientSession,
    decoder: FrameDecoder,
}

impl FrameReader {
    fn new(response: reqwest::Response, session: ClientSession) -> Self {
        Self {
            source: response.bytes_stream().boxed(),
            pending: Bytes::new(),
            pending_offset: 0,
            session,
            decoder: FrameDecoder::new(),
        }
    }

    async fn next_plaintext(
        &mut self,
    ) -> std::result::Result<Option<Zeroizing<Vec<u8>>>, ProtocolError> {
        loop {
            if let Some(frame) = self.decoder.next_frame()? {
                return Ok(Some(self.session.open_frame(&frame)?));
            }
            if self.pending_offset < self.pending.len() {
                // Feed the decoder in bounded pieces so one large HTTP chunk
                // that carries many frames cannot exceed the decoder's buffer
                // limit before the complete frames are drained.
                let end = (self.pending_offset + 4096).min(self.pending.len());
                let piece = self.pending.slice(self.pending_offset..end);
                self.decoder.push(&piece)?;
                self.pending_offset = end;
                if self.pending_offset == self.pending.len() {
                    self.pending = Bytes::new();
                    self.pending_offset = 0;
                }
                continue;
            }
            match self.source.next().await {
                Some(Ok(chunk)) => {
                    self.pending = chunk;
                    self.pending_offset = 0;
                }
                Some(Err(_)) => return Err(ProtocolError::Framing("read failed")),
                None => {
                    if self.decoder.is_empty() {
                        return Ok(None);
                    }
                    return Err(ProtocolError::Framing("truncated"));
                }
            }
        }
    }
}

async fn read_limited(
    response: reqwest::Response,
    limit: usize,
) -> std::result::Result<Vec<u8>, io::Error> {
    let mut body = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(io::Error::other)?;
        body.extend_from_slice(&chunk);
        if body.len() > limit {
            return Err(io::Error::other("too large"));
        }
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use cottage_protocol::session::{encode_frame, ServerSession};
    use cottage_protocol::SESSION_ID_LEN;

    fn pair() -> (ServerSession, ClientSession) {
        let private = [0x42u8; X25519_KEY_LEN];
        let public = ServerSession::public_key(&private).expect("public key");
        let session_id = [7u8; SESSION_ID_LEN];
        let client = ClientSession::establish(&public, &session_id).expect("client");
        let server = ServerSession::accept(&private, client.enc(), &session_id).expect("server");
        (server, client)
    }

    fn encoded_frames(server: &mut ServerSession, frames: &[&[u8]]) -> Vec<u8> {
        let mut raw = Vec::new();
        for frame in frames {
            let sealed = server.seal_frame(frame).expect("seal frame");
            raw.extend_from_slice(&encode_frame(&sealed).expect("encode frame"));
        }
        raw
    }

    async fn open_and_collect(
        raw: Vec<u8>,
        client: ClientSession,
        limit: usize,
    ) -> Result<Vec<u8>, ProxyError> {
        let response = reqwest::Response::from(
            axum::http::Response::builder()
                .status(200)
                .body(Bytes::from(raw))
                .expect("response"),
        );
        let sealed = open_first(response, client).await.expect("first frame");
        sealed.collect_remaining(limit).await
    }

    #[tokio::test]
    async fn collect_remaining_returns_single_body_frame() {
        let (mut server, client) = pair();
        let raw = encoded_frames(&mut server, &[b"head", b"one body"]);
        let body = open_and_collect(raw, client, 64).await.expect("collect");
        assert_eq!(body, b"one body");
    }

    #[tokio::test]
    async fn collect_remaining_joins_multiple_body_frames() {
        let (mut server, client) = pair();
        let raw = encoded_frames(&mut server, &[b"head", b"one ", b"two ", b"three"]);
        let body = open_and_collect(raw, client, 64).await.expect("collect");
        assert_eq!(body, b"one two three");
    }

    #[tokio::test]
    async fn collect_remaining_returns_empty_body_when_only_the_head_frame_exists() {
        let (mut server, client) = pair();
        let raw = encoded_frames(&mut server, &[b"head"]);
        let body = open_and_collect(raw, client, 0).await.expect("collect");
        assert!(body.is_empty());
    }

    #[tokio::test]
    async fn collect_remaining_accepts_exactly_the_limit() {
        let (mut server, client) = pair();
        let raw = encoded_frames(&mut server, &[b"head", &[b'a'; 40], &[b'b'; 60]]);
        let body = open_and_collect(raw, client, 100).await.expect("collect");
        assert_eq!(body.len(), 100);
    }

    #[tokio::test]
    async fn collect_remaining_rejects_more_than_the_limit() {
        let (mut server, client) = pair();
        let raw = encoded_frames(&mut server, &[b"head", b"oversize body"]);
        let error = open_and_collect(raw, client, 5)
            .await
            .expect_err("over limit");
        assert_eq!(error.code, "payload_too_large");
        assert_eq!(error.status, axum::http::StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn collect_remaining_rejects_a_truncated_stream() {
        let (mut server, client) = pair();
        let mut raw = encoded_frames(&mut server, &[b"head", b"truncated body"]);
        raw.truncate(raw.len() - 1);
        let error = open_and_collect(raw, client, 64)
            .await
            .expect_err("truncated stream");
        assert_eq!(error.code, "sealed_stream_failed");
        assert_eq!(error.status, axum::http::StatusCode::BAD_GATEWAY);
    }

    #[tokio::test]
    async fn collect_remaining_rejects_a_tampered_frame() {
        let (mut server, client) = pair();
        let mut raw = encoded_frames(&mut server, &[b"head", b"tampered body"]);
        let last = raw.len() - 1;
        raw[last] ^= 0x01;
        let error = open_and_collect(raw, client, 64)
            .await
            .expect_err("tampered frame");
        assert_eq!(error.code, "sealed_stream_failed");
        assert_eq!(error.status, axum::http::StatusCode::BAD_GATEWAY);
    }
}
