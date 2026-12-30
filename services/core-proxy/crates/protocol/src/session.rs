//! The sealed session: HPKE establishment, key schedule, request envelope,
//! response frames.
//!
//! Both directions live here. [`ClientSession`] is what the local proxy uses.
//! [`ServerSession`] is the other half; the core implements it in Go, and this
//! Rust copy exists so the client can be tested against a full round trip
//! without a Go process.

use aes_gcm::aead::{Aead as _, AeadCore, KeyInit as _, Payload};
use aes_gcm::Aes256Gcm;
use hkdf::Hkdf;
use hpke::{
    aead::AesGcm256, kdf::HkdfSha256, kem::X25519HkdfSha256, setup_receiver, setup_sender,
    Deserializable, Kem, OpModeR, OpModeS, Serializable,
};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::b64;
use crate::{
    Error, Result, AAD_REQUEST, AAD_RESPONSE, AEAD_KEY_LEN, AEAD_TAG_LEN, C2S_INFO, EXPORT_LABEL,
    HPKE_INFO, MAX_SEALED_REQUEST, MAX_TOKEN_LEN, S2C_INFO, SESSION_ID_LEN, VERSION,
    X25519_KEY_LEN,
};

/// A JSON object with two fields, as far as this crate is concerned.
pub type JsonMap = serde_json::Map<String, serde_json::Value>;

/// Fill a buffer from the system RNG.
pub fn random_bytes<const N: usize>() -> Result<[u8; N]> {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf).map_err(|_| Error::Entropy)?;
    Ok(buf)
}

/// Generate a random `session_id`.
pub fn new_session_id() -> Result<[u8; SESSION_ID_LEN]> {
    random_bytes::<SESSION_ID_LEN>()
}

/// Generate a random attestation nonce.
pub fn new_nonce() -> Result<[u8; crate::NONCE_LEN]> {
    random_bytes::<{ crate::NONCE_LEN }>()
}

/// Generate a version 4 UUID string for `request_id`.
pub fn new_request_id() -> Result<String> {
    let mut bytes: [u8; 16] = random_bytes::<16>()?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let mut out = String::with_capacity(36);
    for (index, byte) in bytes.iter().enumerate() {
        if index == 4 || index == 6 || index == 8 || index == 10 {
            out.push('-');
        }
        out.push_str(&format!("{byte:02x}"));
    }
    Ok(out)
}

/// Return true when a `request_id` is a canonical lowercase UUID.
pub fn is_uuid(value: &str) -> bool {
    if value.len() != 36 {
        return false;
    }
    for (index, byte) in value.bytes().enumerate() {
        let separator = matches!(index, 8 | 13 | 18 | 23);
        if separator != (byte == b'-') {
            return false;
        }
        if !separator && !matches!(byte, b'0'..=b'9' | b'a'..=b'f') {
            return false;
        }
    }
    true
}

/// Return true when a token only contains characters the envelope embeds
/// without JSON escaping.
fn is_token_safe(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

/// A direction key, zeroized on drop.
type DirectionKey = Zeroizing<[u8; AEAD_KEY_LEN]>;

/// Derive the directional keys from a session secret.
fn derive_keys(secret: &[u8], session_id: &[u8]) -> Result<(DirectionKey, DirectionKey)> {
    let hkdf = Hkdf::<Sha256>::new(Some(session_id), secret);
    let mut c2s = Zeroizing::new([0u8; AEAD_KEY_LEN]);
    let mut s2c = Zeroizing::new([0u8; AEAD_KEY_LEN]);
    hkdf.expand(C2S_INFO, &mut c2s[..])
        .map_err(|_| Error::Kdf)?;
    hkdf.expand(S2C_INFO, &mut s2c[..])
        .map_err(|_| Error::Kdf)?;
    Ok((c2s, s2c))
}

type GcmNonce = aes_gcm::Nonce<<Aes256Gcm as AeadCore>::NonceSize>;

/// Build the 12-byte GCM nonce: four zero bytes then the sequence number.
fn gcm_nonce(sequence: u64) -> GcmNonce {
    let mut nonce = GcmNonce::default();
    nonce[4..].copy_from_slice(&sequence.to_be_bytes());
    nonce
}

fn request_aad(session_id: &[u8]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(session_id.len() + AAD_REQUEST.len());
    aad.extend_from_slice(session_id);
    aad.extend_from_slice(AAD_REQUEST);
    aad
}

fn response_aad(session_id: &[u8], sequence: u64) -> Vec<u8> {
    let mut aad = Vec::with_capacity(session_id.len() + AAD_RESPONSE.len() + 8);
    aad.extend_from_slice(session_id);
    aad.extend_from_slice(AAD_RESPONSE);
    aad.extend_from_slice(&sequence.to_be_bytes());
    aad
}

fn seal_with_key(
    key: &[u8; AEAD_KEY_LEN],
    nonce: &GcmNonce,
    aad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| Error::Aead)?;
    cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| Error::Aead)
}

fn open_with_key(
    key: &[u8; AEAD_KEY_LEN],
    nonce: &GcmNonce,
    aad: &[u8],
    ciphertext: &[u8],
) -> Result<Zeroizing<Vec<u8>>> {
    if ciphertext.len() < AEAD_TAG_LEN {
        return Err(Error::Framing("ciphertext shorter than a tag"));
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| Error::Aead)?;
    let plaintext = cipher
        .decrypt(
            nonce,
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| Error::Aead)?;
    Ok(Zeroizing::new(plaintext))
}

/// The sending half of a sealed session.
///
/// One session carries exactly one request and its response stream. Drop it
/// after the request; the keys are zeroized.
pub struct ClientSession {
    session_id: Vec<u8>,
    enc: Vec<u8>,
    c2s: Zeroizing<[u8; AEAD_KEY_LEN]>,
    s2c: Zeroizing<[u8; AEAD_KEY_LEN]>,
    next_response: u64,
    request_sealed: bool,
}

impl ClientSession {
    /// Establish a session to `core_public_key` for `session_id`.
    pub fn establish(core_public_key: &[u8], session_id: &[u8]) -> Result<Self> {
        if core_public_key.len() != X25519_KEY_LEN {
            return Err(Error::Length {
                field: "session_public_key",
                want: X25519_KEY_LEN,
                got: core_public_key.len(),
            });
        }
        if session_id.len() != SESSION_ID_LEN {
            return Err(Error::Length {
                field: "session_id",
                want: SESSION_ID_LEN,
                got: session_id.len(),
            });
        }
        let recipient = <X25519HkdfSha256 as Kem>::PublicKey::from_bytes(core_public_key)
            .map_err(|_| Error::Hpke("public key"))?;
        let (enc, context) = setup_sender::<AesGcm256, HkdfSha256, X25519HkdfSha256>(
            &OpModeS::Base,
            &recipient,
            HPKE_INFO,
        )
        .map_err(|_| Error::Hpke("setup"))?;
        let mut secret = Zeroizing::new([0u8; 32]);
        context
            .export(EXPORT_LABEL, &mut secret[..])
            .map_err(|_| Error::Hpke("export"))?;
        let (c2s, s2c) = derive_keys(&secret[..], session_id)?;
        Ok(Self {
            session_id: session_id.to_vec(),
            enc: enc.to_bytes().to_vec(),
            c2s,
            s2c,
            next_response: 0,
            request_sealed: false,
        })
    }

    /// The encapsulated key to send in `X-Confide-Enc`.
    pub fn enc(&self) -> &[u8] {
        &self.enc
    }

    /// The session id this session is bound to.
    pub fn session_id(&self) -> &[u8] {
        &self.session_id
    }

    /// Seal the one request this session carries.
    ///
    /// A session reuses request nonce 0, so a second sealed request would
    /// reuse the same key, nonce, and AAD. The core refuses that sealed
    /// session, and this returns [`Error::SessionUsed`] rather than producing
    /// ciphertext the core must reject.
    pub fn seal_request(&mut self, plaintext: &[u8]) -> Result<Vec<u8>> {
        if self.request_sealed {
            return Err(Error::SessionUsed);
        }
        if plaintext.len() > MAX_SEALED_REQUEST {
            return Err(Error::TooLarge {
                field: "request",
                got: plaintext.len(),
                limit: MAX_SEALED_REQUEST,
            });
        }
        let aad = request_aad(&self.session_id);
        let sealed = seal_with_key(&self.c2s, &gcm_nonce(0), &aad, plaintext)?;
        self.request_sealed = true;
        Ok(sealed)
    }

    /// Open the next response frame, in order.
    ///
    /// `body` is the transmitted frame: the random 12-byte nonce followed by
    /// the ciphertext.
    pub fn open_frame(&mut self, body: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        if body.len() > crate::MAX_FRAME_BODY {
            return Err(Error::FrameTooLarge);
        }
        if body.len() < crate::FRAME_NONCE_LEN + AEAD_TAG_LEN {
            return Err(Error::Framing("frame shorter than a nonce and tag"));
        }
        let (nonce, ciphertext) = body.split_at(crate::FRAME_NONCE_LEN);
        let mut frame_nonce = GcmNonce::default();
        frame_nonce.copy_from_slice(nonce);
        let aad = response_aad(&self.session_id, self.next_response);
        let plaintext = open_with_key(&self.s2c, &frame_nonce, &aad, ciphertext)?;
        self.next_response += 1;
        Ok(plaintext)
    }

    /// The number of frames opened so far.
    pub fn frames_opened(&self) -> u64 {
        self.next_response
    }

    #[cfg(test)]
    pub(crate) fn key_snapshot(&self) -> (Vec<u8>, Vec<u8>) {
        (self.c2s.to_vec(), self.s2c.to_vec())
    }
}

impl Drop for ClientSession {
    fn drop(&mut self) {
        use zeroize::Zeroize as _;
        self.c2s.zeroize();
        self.s2c.zeroize();
        self.session_id.zeroize();
    }
}

/// The receiving half of a sealed session.
///
/// The production core is Go. This implementation exists for round-trip tests
/// and for the local proxy's fake core. It is not linked into a release binary
/// by anything in this workspace.
pub struct ServerSession {
    session_id: Vec<u8>,
    c2s: Zeroizing<[u8; AEAD_KEY_LEN]>,
    s2c: Zeroizing<[u8; AEAD_KEY_LEN]>,
    next_response: u64,
}

impl ServerSession {
    /// Derive the public key that belongs to `private_key`.
    pub fn public_key(private_key: &[u8]) -> Result<Vec<u8>> {
        let secret = <X25519HkdfSha256 as Kem>::PrivateKey::from_bytes(private_key)
            .map_err(|_| Error::Hpke("private key"))?;
        Ok(X25519HkdfSha256::sk_to_pk(&secret).to_bytes().to_vec())
    }

    /// Accept a session from a client's `enc` and `session_id`.
    pub fn accept(private_key: &[u8], enc: &[u8], session_id: &[u8]) -> Result<Self> {
        if session_id.len() != SESSION_ID_LEN {
            return Err(Error::Length {
                field: "session_id",
                want: SESSION_ID_LEN,
                got: session_id.len(),
            });
        }
        let secret = <X25519HkdfSha256 as Kem>::PrivateKey::from_bytes(private_key)
            .map_err(|_| Error::Hpke("private key"))?;
        let encapsulated = <X25519HkdfSha256 as Kem>::EncappedKey::from_bytes(enc)
            .map_err(|_| Error::Hpke("enc"))?;
        let context = setup_receiver::<AesGcm256, HkdfSha256, X25519HkdfSha256>(
            &OpModeR::Base,
            &secret,
            &encapsulated,
            HPKE_INFO,
        )
        .map_err(|_| Error::Hpke("setup"))?;
        let mut exported = Zeroizing::new([0u8; 32]);
        context
            .export(EXPORT_LABEL, &mut exported[..])
            .map_err(|_| Error::Hpke("export"))?;
        let (c2s, s2c) = derive_keys(&exported[..], session_id)?;
        Ok(Self {
            session_id: session_id.to_vec(),
            c2s,
            s2c,
            next_response: 0,
        })
    }

    /// Open the sealed request envelope.
    pub fn open_request(&self, ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        let aad = request_aad(&self.session_id);
        open_with_key(&self.c2s, &gcm_nonce(0), &aad, ciphertext)
    }

    /// Seal one response frame with a fresh random nonce.
    ///
    /// The returned frame body is the 12-byte nonce followed by the
    /// ciphertext. A random nonce per frame means no two frames can share a
    /// key and nonce, including a frame sealed on an error path after a
    /// response was already sent for the same session.
    pub fn seal_frame(&mut self, plaintext: &[u8]) -> Result<Vec<u8>> {
        let nonce: [u8; crate::FRAME_NONCE_LEN] = random_bytes::<{ crate::FRAME_NONCE_LEN }>()?;
        self.seal_frame_with_nonce(plaintext, nonce)
    }

    /// Seal one response frame with a caller-supplied nonce.
    ///
    /// Crate-internal: tests and known-answer vectors need a deterministic
    /// nonce, and no caller outside this crate may choose one. Production
    /// sealing always goes through [`ServerSession::seal_frame`], which draws a
    /// random nonce per frame.
    pub(crate) fn seal_frame_with_nonce(
        &mut self,
        plaintext: &[u8],
        nonce: [u8; crate::FRAME_NONCE_LEN],
    ) -> Result<Vec<u8>> {
        if plaintext.len() > crate::MAX_FRAME_PLAINTEXT {
            return Err(Error::TooLarge {
                field: "frame",
                got: plaintext.len(),
                limit: crate::MAX_FRAME_PLAINTEXT,
            });
        }
        let aad = response_aad(&self.session_id, self.next_response);
        let mut frame_nonce = GcmNonce::default();
        frame_nonce.copy_from_slice(&nonce);
        let ciphertext = seal_with_key(&self.s2c, &frame_nonce, &aad, plaintext)?;
        self.next_response += 1;
        let mut frame = Vec::with_capacity(crate::FRAME_NONCE_LEN + ciphertext.len());
        frame.extend_from_slice(&nonce);
        frame.extend_from_slice(&ciphertext);
        Ok(frame)
    }
}

/// The sealed workload route named in a request envelope.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Route {
    /// Chat completions, `POST /v1/chat/completions`.
    Chat,
    /// Model catalogue, `POST /v1/models`.
    Models,
    /// Speech synthesis, `POST /v1/audio/speech`.
    Speech,
    /// Web search, `POST /v1/tools/web/search`.
    WebSearch,
    /// Web page open, `POST /v1/tools/web/open`.
    WebOpen,
}

impl Route {
    /// The wire name of the route.
    pub fn as_str(self) -> &'static str {
        match self {
            Route::Chat => "chat",
            Route::Models => "models",
            Route::Speech => "speech",
            Route::WebSearch => "web_search",
            Route::WebOpen => "web_open",
        }
    }

    /// The HTTP path for the route.
    pub fn path(self) -> &'static str {
        match self {
            Route::Chat => "/v1/chat/completions",
            Route::Models => "/v1/models",
            Route::Speech => "/v1/audio/speech",
            Route::WebSearch => "/v1/tools/web/search",
            Route::WebOpen => "/v1/tools/web/open",
        }
    }

    /// Parse a route wire name, rejecting unknown values.
    pub fn parse(value: &str) -> Result<Self> {
        match value {
            "chat" => Ok(Route::Chat),
            "models" => Ok(Route::Models),
            "speech" => Ok(Route::Speech),
            "web_search" => Ok(Route::WebSearch),
            "web_open" => Ok(Route::WebOpen),
            _ => Err(Error::Json("route")),
        }
    }

    /// Map an HTTP path to its route, returning `None` for unknown paths.
    pub fn from_path(path: &str) -> Option<Self> {
        match path {
            "/v1/chat/completions" => Some(Route::Chat),
            "/v1/models" => Some(Route::Models),
            "/v1/audio/speech" => Some(Route::Speech),
            "/v1/tools/web/search" => Some(Route::WebSearch),
            "/v1/tools/web/open" => Some(Route::WebOpen),
            _ => None,
        }
    }
}

/// Maximum body size inside a sealed envelope. Leaves room for the envelope
/// fields and the AEAD tag under [`MAX_SEALED_REQUEST`].
pub const MAX_ENVELOPE_BODY: usize = MAX_SEALED_REQUEST - 4096;

/// The request envelope, before sealing.
///
/// `body` is the client's original bytes, inserted without re-serialisation.
pub struct Envelope<'a> {
    /// Unique request id, a UUID string.
    pub request_id: &'a str,
    /// Unix seconds.
    pub issued_at: i64,
    /// Entitlement token.
    pub token: &'a str,
    /// The sealed workload route.
    pub route: Route,
    /// The OpenAI request object, byte for byte.
    pub body: &'a [u8],
}

/// Build the envelope plaintext, preserving `body` byte for byte.
pub fn build_envelope(envelope: &Envelope<'_>) -> Result<Zeroizing<Vec<u8>>> {
    if !is_uuid(envelope.request_id) {
        return Err(Error::Json("request_id"));
    }
    if envelope.token.is_empty()
        || envelope.token.len() > MAX_TOKEN_LEN
        || !is_token_safe(envelope.token)
    {
        return Err(Error::Json("token"));
    }
    if envelope.body.first() != Some(&b'{') {
        return Err(Error::Json("body"));
    }
    if envelope.body.len() > MAX_ENVELOPE_BODY {
        return Err(Error::TooLarge {
            field: "body",
            got: envelope.body.len(),
            limit: MAX_ENVELOPE_BODY,
        });
    }
    let head = format!(
        "{{\"version\":{VERSION},\"request_id\":\"{}\",\"issued_at\":{},\"token\":\"{}\",\"route\":\"{}\",\"body\":",
        envelope.request_id,
        envelope.issued_at,
        envelope.token,
        envelope.route.as_str()
    );
    let mut plaintext = Zeroizing::new(Vec::with_capacity(head.len() + envelope.body.len() + 1));
    plaintext.extend_from_slice(head.as_bytes());
    plaintext.extend_from_slice(envelope.body);
    plaintext.push(b'}');
    if plaintext.len() > MAX_SEALED_REQUEST {
        return Err(Error::TooLarge {
            field: "request",
            got: plaintext.len(),
            limit: MAX_SEALED_REQUEST,
        });
    }
    Ok(plaintext)
}

/// A parsed request envelope, for the receiving side.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RequestEnvelope {
    /// Protocol version.
    pub version: u8,
    /// Unique request id.
    pub request_id: String,
    /// Unix seconds.
    pub issued_at: i64,
    /// Entitlement token.
    pub token: String,
    /// The sealed workload route.
    pub route: Route,
    /// The OpenAI request object, kept as raw bytes.
    pub body: Box<RawValue>,
}

impl RequestEnvelope {
    /// Parse envelope plaintext strictly. Unknown fields, duplicate top-level
    /// keys, trailing data, an unsupported version, a malformed request id,
    /// an unsafe token, and a non-object body are rejected.
    pub fn parse(plaintext: &[u8]) -> Result<Self> {
        let parsed: Self =
            serde_json::from_slice(plaintext).map_err(|_| Error::Json("envelope"))?;
        if parsed.version != VERSION {
            return Err(Error::Json("version"));
        }
        if !is_uuid(&parsed.request_id) {
            return Err(Error::Json("request_id"));
        }
        if parsed.token.is_empty()
            || parsed.token.len() > MAX_TOKEN_LEN
            || !is_token_safe(&parsed.token)
        {
            return Err(Error::Json("token"));
        }
        let body = parsed.body_bytes();
        if body.first() != Some(&b'{') {
            return Err(Error::Json("body"));
        }
        if body.len() > MAX_ENVELOPE_BODY {
            return Err(Error::TooLarge {
                field: "body",
                got: body.len(),
                limit: MAX_ENVELOPE_BODY,
            });
        }
        Ok(parsed)
    }

    /// The OpenAI request object as bytes.
    pub fn body_bytes(&self) -> &[u8] {
        self.body.get().as_bytes()
    }
}

/// Lowercase response headers allowed in a sealed [`ResponseHead`].
pub const RESPONSE_HEADER_ALLOWLIST: &[&str] =
    &["content-type", "retry-after", "x-tinfoil-usage-metrics"];

/// The first sealed response frame after an upstream HTTP response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResponseHead {
    /// Protocol version.
    pub version: u8,
    /// Upstream HTTP status code.
    pub status: u16,
    /// Present allowlisted headers, lowercased.
    #[serde(default)]
    pub headers: std::collections::BTreeMap<String, String>,
}

impl ResponseHead {
    /// Parse and strictly validate a response head frame.
    pub fn from_slice(bytes: &[u8]) -> Result<Self> {
        let head: Self = serde_json::from_slice(bytes).map_err(|_| Error::Json("response head"))?;
        if head.version != VERSION {
            return Err(Error::Json("response head version"));
        }
        if !(100..=599).contains(&head.status) {
            return Err(Error::Json("response head status"));
        }
        for (name, value) in &head.headers {
            if !RESPONSE_HEADER_ALLOWLIST.contains(&name.as_str())
                || name != &name.to_ascii_lowercase()
            {
                return Err(Error::Json("response head header"));
            }
            if value.len() > 8 * 1024 || !value.bytes().all(|byte| (0x20..=0x7e).contains(&byte)) {
                return Err(Error::Json("response head header value"));
            }
        }
        Ok(head)
    }

    /// Serialise the head to a frame payload.
    pub fn to_bytes(&self) -> Vec<u8> {
        serde_json::to_vec(self).unwrap_or_default()
    }
}

/// A sealed error object, sent as the last frame.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SealedError {
    /// Protocol version.
    pub version: u8,
    /// The error itself.
    pub error: SealedErrorBody,
}

/// The body of a [`SealedError`].
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SealedErrorBody {
    /// Stable machine-readable code, see `spec/protocol.md` §5.2.
    pub code: String,
    /// Generic message, never user data.
    pub message: String,
    /// HTTP status the local proxy should use.
    pub status: u16,
}

impl SealedError {
    /// Build a sealed error for `code` and `status`.
    pub fn new(code: &str, message: &str, status: u16) -> Self {
        Self {
            version: VERSION,
            error: SealedErrorBody {
                code: code.to_string(),
                message: message.to_string(),
                status,
            },
        }
    }

    /// Serialise to the frame payload.
    pub fn to_bytes(&self) -> Vec<u8> {
        serde_json::to_vec(self).unwrap_or_default()
    }

    /// Try to read a sealed error from a decrypted frame.
    pub fn from_slice(bytes: &[u8]) -> Option<Self> {
        let parsed: Self = serde_json::from_slice(bytes).ok()?;
        if parsed.version != VERSION {
            return None;
        }
        Some(parsed)
    }
}

/// Bytes a decoder may hold while waiting for the rest of one frame.
const MAX_BUFFERED: usize = crate::MAX_FRAME_BODY + 4;

/// Incremental reader for `application/x-confide-frames`.
#[derive(Default)]
pub struct FrameDecoder {
    buffer: Vec<u8>,
}

impl FrameDecoder {
    /// Create an empty decoder.
    pub fn new() -> Self {
        Self::default()
    }

    /// Append bytes from the wire.
    ///
    /// A chunk may hold several frames, so the bound is on what is left
    /// undrained, not on the chunk: a caller that drains after every push keeps
    /// at most one partial frame buffered.
    pub fn push(&mut self, chunk: &[u8]) -> Result<()> {
        if self.buffer.len() > MAX_BUFFERED {
            return Err(Error::FrameTooLarge);
        }
        self.buffer.extend_from_slice(chunk);
        if self.buffer.len() > MAX_BUFFERED + crate::MAX_FRAME_BODY {
            return Err(Error::FrameTooLarge);
        }
        Ok(())
    }

    /// Take the next complete frame, if the buffer holds one.
    pub fn next_frame(&mut self) -> Result<Option<Vec<u8>>> {
        if self.buffer.len() < 4 {
            return Ok(None);
        }
        let length = u32::from_be_bytes([
            self.buffer[0],
            self.buffer[1],
            self.buffer[2],
            self.buffer[3],
        ]);
        let length = length as usize;
        if length == 0 || length > crate::MAX_FRAME_BODY {
            return Err(Error::FrameTooLarge);
        }
        if self.buffer.len() < 4 + length {
            return Ok(None);
        }
        let frame = self.buffer[4..4 + length].to_vec();
        self.buffer.drain(..4 + length);
        Ok(Some(frame))
    }

    /// True when no partial frame is buffered.
    pub fn is_empty(&self) -> bool {
        self.buffer.is_empty()
    }

    /// Number of buffered bytes of an incomplete frame.
    pub fn buffered(&self) -> usize {
        self.buffer.len()
    }
}

/// Encode one frame: a 4-byte big-endian length and the frame body.
///
/// The body is the random 12-byte nonce followed by the ciphertext, exactly as
/// [`ServerSession::seal_frame`] returns it.
pub fn encode_frame(body: &[u8]) -> Result<Vec<u8>> {
    if body.len() < crate::FRAME_NONCE_LEN + AEAD_TAG_LEN || body.len() > crate::MAX_FRAME_BODY {
        return Err(Error::FrameTooLarge);
    }
    let mut frame = Vec::with_capacity(4 + body.len());
    frame.extend_from_slice(&(body.len() as u32).to_be_bytes());
    frame.extend_from_slice(body);
    Ok(frame)
}

/// Convenience: base64url of a session id for the `X-Confide-Session` header.
pub fn session_header(session_id: &[u8]) -> String {
    b64::encode_url(session_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair() -> (ServerSession, ClientSession) {
        let (private, public) = zero_private_and_public();
        let session_id = [7u8; SESSION_ID_LEN];
        let client = ClientSession::establish(&public, &session_id).unwrap();
        let server = ServerSession::accept(&private, client.enc(), &session_id).unwrap();
        (server, client)
    }

    fn zero_private_and_public() -> (Vec<u8>, Vec<u8>) {
        let private = vec![0x42u8; X25519_KEY_LEN];
        let public = ServerSession::public_key(&private).unwrap();
        (private, public)
    }

    #[test]
    fn seal_and_open_round_trip() {
        let (mut server, mut client) = pair();
        let plaintext = b"hello cottage";
        let sealed = client.seal_request(plaintext).unwrap();
        let opened = server.open_request(&sealed).unwrap();
        assert_eq!(&opened[..], plaintext);

        let frame = server.seal_frame(b"one").unwrap();
        let frame2 = server.seal_frame(b"two").unwrap();
        assert_eq!(&client.open_frame(&frame).unwrap()[..], b"one");
        assert_eq!(&client.open_frame(&frame2).unwrap()[..], b"two");
        assert_eq!(client.frames_opened(), 2);
    }

    #[test]
    fn a_session_carries_exactly_one_request() {
        let (server, mut client) = pair();
        let first = client.seal_request(b"first").unwrap();
        let second = client.seal_request(b"second");
        assert!(matches!(second, Err(Error::SessionUsed)));
        assert_eq!(second.unwrap_err().code(), "replayed");
        // The first request is unaffected and the core accepts it.
        assert_eq!(&server.open_request(&first).unwrap()[..], b"first");
    }

    #[test]
    fn cross_language_session_vector_matches() {
        // The Go core checks the same file in
        // `core/session_vectors_test.go`; gen-vectors writes it.
        let raw = include_str!("../../../spec/vectors/session.json");
        let vectors: serde_json::Value = serde_json::from_str(raw).expect("session vector");
        let field = |name: &str| {
            vectors
                .get(name)
                .and_then(serde_json::Value::as_str)
                .unwrap_or_else(|| panic!("missing {name}"))
                .to_string()
        };
        let shared_secret = b64::decode_url(&field("shared_secret")).expect("secret");
        let session_id = b64::decode_url(&field("session_id")).expect("session id");

        let (c2s, s2c) = derive_keys(&shared_secret, &session_id).expect("keys");
        assert_eq!(b64::encode_url(&c2s[..]), field("c2s_key"));
        assert_eq!(b64::encode_url(&s2c[..]), field("s2c_key"));

        let request = &vectors["request"];
        let request_plaintext =
            b64::decode_std(request["plaintext"].as_str().expect("plaintext")).expect("b64");
        let request_ciphertext = seal_with_key(
            &c2s,
            &gcm_nonce(0),
            &request_aad(&session_id),
            &request_plaintext,
        )
        .expect("seal");
        assert_eq!(
            b64::encode_std(&request_ciphertext),
            request["ciphertext"].as_str().expect("ciphertext")
        );

        let response = &vectors["response"];
        let response_plaintext =
            b64::decode_std(response["plaintext"].as_str().expect("plaintext")).expect("b64");
        let response_nonce =
            b64::decode_std(response["nonce"].as_str().expect("nonce")).expect("nonce");
        assert_eq!(response_nonce.len(), crate::FRAME_NONCE_LEN);
        let mut nonce = GcmNonce::default();
        nonce.copy_from_slice(&response_nonce);
        let response_ciphertext = seal_with_key(
            &s2c,
            &nonce,
            &response_aad(&session_id, 0),
            &response_plaintext,
        )
        .expect("seal");
        assert_eq!(
            b64::encode_std(&response_ciphertext),
            response["ciphertext"].as_str().expect("ciphertext")
        );
        let mut body = response_nonce.clone();
        body.extend_from_slice(&response_ciphertext);
        let frame = encode_frame(&body).expect("frame");
        assert_eq!(
            b64::encode_std(&frame),
            response["frame"].as_str().expect("frame")
        );

        // And the sealed request opens again, which proves the vector is a
        // real round trip and not just matching ciphertext.
        let opened = open_with_key(
            &c2s,
            &gcm_nonce(0),
            &request_aad(&session_id),
            &request_ciphertext,
        )
        .expect("open");
        assert_eq!(&opened[..], &request_plaintext[..]);
    }

    #[test]
    fn cross_direction_keys_differ() {
        let (_server, client) = pair();
        let (c2s, s2c) = client.key_snapshot();
        assert_ne!(c2s, s2c);
        assert_eq!(c2s.len(), AEAD_KEY_LEN);
    }

    #[test]
    fn tampered_ciphertext_is_rejected() {
        let (server, mut client) = pair();
        let mut sealed = client.seal_request(b"payload").unwrap();
        let last = sealed.len() - 1;
        sealed[last] ^= 0xff;
        assert!(server.open_request(&sealed).is_err());
    }

    #[test]
    fn wrong_session_id_is_rejected() {
        let (private, public) = zero_private_and_public();
        let mut client = ClientSession::establish(&public, &[1u8; SESSION_ID_LEN]).unwrap();
        let sealed = client.seal_request(b"payload").unwrap();
        let mut server =
            ServerSession::accept(&private, client.enc(), &[2u8; SESSION_ID_LEN]).unwrap();
        assert!(server.open_request(&sealed).is_err());
        assert!(server.seal_frame(b"x").is_ok());
    }

    #[test]
    fn wrong_aad_is_rejected() {
        let (server, mut client) = pair();
        let sealed = client.seal_request(b"payload").unwrap();
        // Flip a byte of the session id the server believes it is using.
        let forged = ServerSession::accept(
            &zero_private_and_public().0,
            client.enc(),
            &[9u8; SESSION_ID_LEN],
        )
        .unwrap();
        assert!(forged.open_request(&sealed).is_err());
        // The honest server still accepts it.
        assert!(server.open_request(&sealed).is_ok());
    }

    #[test]
    fn wrong_sequence_is_rejected() {
        let (mut server, mut client) = pair();
        let first = server.seal_frame(b"first").unwrap();
        let second = server.seal_frame(b"second").unwrap();
        // Feed the second frame first: its sequence number does not match.
        // A rejected frame does not consume a sequence number, so the honest
        // first frame still opens afterwards.
        assert!(client.open_frame(&second).is_err());
        assert!(client.open_frame(&first).is_ok());
    }

    #[test]
    fn frame_decoder_splits_and_rejects_oversize() {
        let (mut server, _client) = pair();
        let encoded = encode_frame(&server.seal_frame(b"chunk").unwrap()).unwrap();
        let mut decoder = FrameDecoder::new();
        decoder.push(&encoded[..2]).unwrap();
        assert!(decoder.next_frame().unwrap().is_none());
        decoder.push(&encoded[2..]).unwrap();
        let got = decoder.next_frame().unwrap().unwrap();
        assert_eq!(got, encoded[4..]);
        assert!(decoder.is_empty());

        // Two frames in a single chunk must both be readable.
        let (mut server, _client) = pair();
        let first = encode_frame(&server.seal_frame(&[1u8; 1000]).unwrap()).unwrap();
        let second = encode_frame(&server.seal_frame(&[2u8; 1000]).unwrap()).unwrap();
        let mut combined = first.clone();
        combined.extend_from_slice(&second);
        let mut decoder = FrameDecoder::new();
        decoder.push(&combined).unwrap();
        assert_eq!(decoder.next_frame().unwrap().unwrap(), first[4..]);
        assert_eq!(decoder.next_frame().unwrap().unwrap(), second[4..]);
        assert!(decoder.next_frame().unwrap().is_none());

        let mut oversize = FrameDecoder::new();
        let mut header = (crate::MAX_FRAME_BODY as u32 + 1).to_be_bytes().to_vec();
        header.extend_from_slice(&[0u8; 8]);
        oversize.push(&header).unwrap();
        assert!(oversize.next_frame().is_err());
    }

    #[test]
    fn envelope_preserves_body_bytes_exactly() {
        let body = br#"{ "model":"m",  "stream":true }"#;
        let envelope = build_envelope(&Envelope {
            request_id: &new_request_id().unwrap(),
            issued_at: 1_700_000_000,
            token: "abc.def",
            route: Route::Chat,
            body,
        })
        .unwrap();
        let parsed = RequestEnvelope::parse(&envelope).unwrap();
        assert_eq!(parsed.body_bytes(), body);
        assert_eq!(parsed.issued_at, 1_700_000_000);
        assert_eq!(parsed.token, "abc.def");
        assert_eq!(parsed.version, VERSION);
    }

    #[test]
    fn envelope_rejects_unsafe_fields() {
        let body = b"{}";
        let bad_id = Envelope {
            request_id: "not-a-uuid",
            issued_at: 0,
            token: "abc.def",
            route: Route::Chat,
            body,
        };
        assert!(build_envelope(&bad_id).is_err());
        let bad_token = Envelope {
            request_id: "00000000-0000-4000-8000-000000000000",
            issued_at: 0,
            token: "abc\"def",
            route: Route::Chat,
            body,
        };
        assert!(build_envelope(&bad_token).is_err());
    }

    #[test]
    fn uuids_are_generated_and_validated() {
        let id = new_request_id().unwrap();
        assert!(is_uuid(&id));
        assert!(!is_uuid("00000000-0000-4000-8000-00000000000"));
        assert!(
            !is_uuid(&id.to_uppercase()),
            "uppercase hex is not canonical"
        );
        assert!(!is_uuid(&id.replace('-', "")), "separators are required");
    }

    #[test]
    fn secret_buffers_zeroize() {
        use zeroize::Zeroize as _;
        let (server, client) = pair();
        let (mut c2s, mut s2c) = client.key_snapshot();
        assert!(c2s.iter().any(|byte| *byte != 0));
        c2s.zeroize();
        s2c.zeroize();
        assert!(c2s.iter().all(|byte| *byte == 0));
        assert!(s2c.iter().all(|byte| *byte == 0));

        // A secret buffer that wraps plaintext is zeroed before it goes away.
        let mut plaintext = build_envelope(&Envelope {
            request_id: "00000000-0000-4000-8000-000000000000",
            issued_at: 0,
            token: "abc.def",
            route: Route::Chat,
            body: b"{\"prompt\":\"canary-prompt\"}",
        })
        .unwrap();
        assert!(plaintext
            .windows(b"canary".len())
            .any(|window| window == b"canary"));
        plaintext.zeroize();
        assert!(plaintext.iter().all(|byte| *byte == 0));
        drop(server);
        drop(client);
    }

    #[test]
    fn session_rejects_bad_key_and_id_lengths() {
        assert!(ClientSession::establish(&[0u8; 31], &[0u8; 16]).is_err());
        assert!(ClientSession::establish(&[0u8; 32], &[0u8; 4]).is_err());
        assert!(ServerSession::accept(&[0u8; 32], &[0u8; 32], &[0u8; 4]).is_err());
    }

    #[test]
    fn sealed_error_round_trips() {
        let error = SealedError::new("unauthorized", "token rejected", 401);
        let bytes = error.to_bytes();
        let parsed = SealedError::from_slice(&bytes).unwrap();
        assert_eq!(parsed.error.code, "unauthorized");
        assert_eq!(parsed.error.status, 401);
        assert!(SealedError::from_slice(b"{}").is_none());
    }

    #[test]
    fn encode_frame_has_big_endian_length() {
        let mut body = vec![7u8; crate::FRAME_NONCE_LEN];
        body.extend_from_slice(&[1u8; AEAD_TAG_LEN]);
        let frame = encode_frame(&body).unwrap();
        let length = (crate::FRAME_NONCE_LEN + AEAD_TAG_LEN) as u32;
        assert_eq!(&frame[..4], &length.to_be_bytes());
        assert_eq!(&frame[4..], &body[..]);
        assert!(encode_frame(&[]).is_err());
        assert!(encode_frame(&[0u8; crate::FRAME_NONCE_LEN]).is_err());
    }

    #[test]
    fn frames_use_a_fresh_random_nonce() {
        let (mut server, mut client) = pair();
        let first = server.seal_frame(b"first").unwrap();
        let second = server.seal_frame(b"second").unwrap();
        assert_eq!(
            first.len(),
            crate::FRAME_NONCE_LEN + b"first".len() + AEAD_TAG_LEN
        );
        assert_ne!(
            &first[..crate::FRAME_NONCE_LEN],
            &second[..crate::FRAME_NONCE_LEN],
            "each frame must carry its own nonce"
        );
        assert_eq!(&client.open_frame(&first).unwrap()[..], b"first");
        assert_eq!(&client.open_frame(&second).unwrap()[..], b"second");
    }

    #[test]
    fn envelope_routes_round_trip_and_validate() {
        for route in [
            Route::Chat,
            Route::Models,
            Route::Speech,
            Route::WebSearch,
            Route::WebOpen,
        ] {
            let envelope = build_envelope(&Envelope {
                request_id: "00000000-0000-4000-8000-000000000000",
                issued_at: 1_700_000_000,
                token: "abc.def",
                route,
                body: b"{}",
            })
            .unwrap();
            let parsed = RequestEnvelope::parse(&envelope).unwrap();
            assert_eq!(parsed.route, route);
            assert!(String::from_utf8_lossy(&envelope)
                .contains(&format!("\"route\":\"{}\",\"body\":", route.as_str())));
            assert_eq!(Route::from_path(route.path()), Some(route));
            assert_eq!(Route::parse(route.as_str()).unwrap(), route);
        }
        assert!(Route::from_path("/v1/responses").is_none());
        assert!(Route::parse("responses").is_err());
    }

    #[test]
    fn web_routes_match_wire_names_paths_and_serde() {
        assert_eq!(Route::WebSearch.as_str(), "web_search");
        assert_eq!(Route::WebOpen.as_str(), "web_open");
        assert_eq!(Route::WebSearch.path(), "/v1/tools/web/search");
        assert_eq!(Route::WebOpen.path(), "/v1/tools/web/open");
        assert_eq!(Route::parse("web_search").unwrap(), Route::WebSearch);
        assert_eq!(Route::parse("web_open").unwrap(), Route::WebOpen);
        assert_eq!(
            Route::from_path("/v1/tools/web/search"),
            Some(Route::WebSearch)
        );
        assert_eq!(Route::from_path("/v1/tools/web/open"), Some(Route::WebOpen));
        assert!(Route::parse("websearch").is_err());
        assert!(Route::parse("web-open").is_err());
        assert!(Route::from_path("/v1/tools/web/other").is_none());
        assert_eq!(
            serde_json::to_string(&Route::WebSearch).unwrap(),
            "\"web_search\""
        );
        assert_eq!(
            serde_json::to_string(&Route::WebOpen).unwrap(),
            "\"web_open\""
        );
        assert_eq!(
            serde_json::from_str::<Route>("\"web_search\"").unwrap(),
            Route::WebSearch
        );
        assert_eq!(
            serde_json::from_str::<Route>("\"web_open\"").unwrap(),
            Route::WebOpen
        );
        for route in [Route::WebSearch, Route::WebOpen] {
            let envelope = build_envelope(&Envelope {
                request_id: "00000000-0000-4000-8000-000000000000",
                issued_at: 1_700_000_000,
                token: "abc.def",
                route,
                body: b"{\"version\":1}",
            })
            .unwrap();
            let parsed = RequestEnvelope::parse(&envelope).unwrap();
            assert_eq!(parsed.route, route);
        }
    }

    #[test]
    fn request_envelope_parse_is_strict() {
        let valid = build_envelope(&Envelope {
            request_id: "00000000-0000-4000-8000-000000000000",
            issued_at: 1_700_000_000,
            token: "abc.def",
            route: Route::Chat,
            body: b"{\"model\":\"m\"}",
        })
        .unwrap();
        let text = String::from_utf8(valid.to_vec()).unwrap();
        let with_extra = text.replace(
            "\"token\":\"abc.def\",",
            "\"token\":\"abc.def\",\"extra\":1,",
        );
        assert!(RequestEnvelope::parse(with_extra.as_bytes()).is_err());
        let duplicate = text.replace(
            "\"token\":\"abc.def\",",
            "\"token\":\"abc.def\",\"token\":\"abc.def\",",
        );
        assert!(RequestEnvelope::parse(duplicate.as_bytes()).is_err());
        let missing_route = text.replace("\"route\":\"chat\",", "");
        assert!(RequestEnvelope::parse(missing_route.as_bytes()).is_err());
        let unknown_route = text.replace("\"route\":\"chat\"", "\"route\":\"responses\"");
        assert!(RequestEnvelope::parse(unknown_route.as_bytes()).is_err());
        let trailing = format!("{text}{{}}");
        assert!(RequestEnvelope::parse(trailing.as_bytes()).is_err());
        let wrong_version = text.replace("\"version\":1", "\"version\":2");
        assert!(RequestEnvelope::parse(wrong_version.as_bytes()).is_err());
        let bad_token = text.replace("\"token\":\"abc.def\"", "\"token\":\"\"");
        assert!(RequestEnvelope::parse(bad_token.as_bytes()).is_err());
        let non_object = text.replace("{\"model\":\"m\"}", "[]");
        assert!(RequestEnvelope::parse(non_object.as_bytes()).is_err());
        assert_eq!(
            RequestEnvelope::parse(valid.as_slice()).unwrap().route,
            Route::Chat
        );
    }

    #[test]
    fn envelope_builder_rejects_empty_token_and_non_object_body() {
        let base = Envelope {
            request_id: "00000000-0000-4000-8000-000000000000",
            issued_at: 1610000000,
            token: "abc.def",
            route: Route::Chat,
            body: b"{}",
        };
        let empty_token = Envelope { token: "", ..base };
        assert!(build_envelope(&empty_token).is_err());
        let non_object = Envelope {
            body: b"[]",
            ..base
        };
        assert!(build_envelope(&non_object).is_err());
    }

    #[test]
    fn response_head_round_trips_and_rejects_invalid_shapes() {
        let mut headers = std::collections::BTreeMap::new();
        headers.insert("content-type".to_string(), "application/json".to_string());
        headers.insert("retry-after".to_string(), "7".to_string());
        let head = ResponseHead {
            version: VERSION,
            status: 429,
            headers,
        };
        let parsed = ResponseHead::from_slice(&head.to_bytes()).unwrap();
        assert_eq!(parsed, head);

        for bad in [
            "not json",
            r#"{"version":2,"status":200,"headers":{}}"#,
            r#"{"version":1,"status":99,"headers":{}}"#,
            r#"{"version":1,"status":600,"headers":{}}"#,
            r#"{"version":1,"status":200,"headers":{},"extra":true}"#,
            r#"{"version":1,"version":1,"status":200,"headers":{}}"#,
            r#"{"version":1,"status":200,"headers":{"set-cookie":"a=b"}}"#,
            r#"{"version":1,"status":200,"headers":{"Content-Type":"text/plain"}}"#,
            r#"{"version":1,"status":200,"headers":{"content-type":"text/plain\r\nx: y"}}"#,
            r#"{"version":1,"status":200,"headers":{"content-type":1}}"#,
            r#"{"version":1,"status":200,"headers":{"content-type":null}}"#,
            r#"{"version":1,"status":200,"headers":{}} {}"#,
        ] {
            assert!(ResponseHead::from_slice(bad.as_bytes()).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_reused_nonce_is_rejected_by_the_aad_sequence() {
        // Even a caller-supplied nonce cannot hide a reordering: the sequence
        // number in the AAD still binds the frame position.
        let (mut server, mut client) = pair();
        let nonce = [9u8; crate::FRAME_NONCE_LEN];
        let first = server.seal_frame_with_nonce(b"first", nonce).unwrap();
        let second = server.seal_frame_with_nonce(b"second", nonce).unwrap();
        assert!(client.open_frame(&second).is_err());
        assert_eq!(&client.open_frame(&first).unwrap()[..], b"first");
    }
}
