//! HPKE session, request envelope, response head and frame decoding for the
//! core proxy protocol v1.

use aes_gcm::aead::{Aead as _, AeadCore, KeyInit as _, Payload};
use aes_gcm::Aes256Gcm;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use hkdf::Hkdf;
use hpke::{
    aead::AesGcm256, kdf::HkdfSha256, kem::X25519HkdfSha256, setup_sender, Deserializable, Kem,
    OpModeS, Serializable,
};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use zeroize::Zeroizing;

use super::client::CoreError;

pub const VERSION: u8 = 1;
pub const HPKE_INFO: &[u8] = b"confide/core/v1";
pub const EXPORT_LABEL: &[u8] = b"confide/core/v1";
pub const C2S_INFO: &[u8] = b"confide/core/v1/c2s";
pub const S2C_INFO: &[u8] = b"confide/core/v1/s2c";
pub const AAD_REQUEST: &[u8] = b"req";
pub const AAD_RESPONSE: &[u8] = b"res";
pub const SESSION_ID_LEN: usize = 16;
pub const NONCE_LEN: usize = 32;
pub const X25519_KEY_LEN: usize = 32;
pub const ED25519_KEY_LEN: usize = 32;
pub const AEAD_KEY_LEN: usize = 32;
pub const AEAD_TAG_LEN: usize = 16;
pub const MAX_SEALED_REQUEST: usize = 4 * 1024 * 1024;
pub const MAX_ENVELOPE_BODY: usize = MAX_SEALED_REQUEST - 4096;
pub const MAX_SPEECH_BODY: usize = 16 * 1024;
pub const MAX_WEB_SEARCH_BODY: usize = 8 * 1024;
pub const MAX_WEB_OPEN_BODY: usize = 4 * 1024;
pub const MAX_FRAME_CIPHERTEXT: usize = 64 * 1024;
pub const FRAME_NONCE_LEN: usize = 12;
pub const MAX_FRAME_BODY: usize = FRAME_NONCE_LEN + MAX_FRAME_CIPHERTEXT;
pub const MAX_TOKEN_LEN: usize = 4 * 1024;
pub const CLOCK_SKEW_SECS: i64 = 300;

pub fn encode_url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn decode_url(value: &str) -> Result<Vec<u8>, CoreError> {
    URL_SAFE_NO_PAD
        .decode(value.as_bytes())
        .map_err(|_| CoreError::InvalidRequest("base64url"))
}

pub fn decode_url_fixed(value: &str, len: usize) -> Result<Vec<u8>, CoreError> {
    let bytes = decode_url(value)?;
    if bytes.len() != len {
        return Err(CoreError::InvalidRequest("base64url length"));
    }
    Ok(bytes)
}

/// The sealed workload route.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    Chat,
    Speech,
    WebSearch,
    WebOpen,
}

impl Route {
    pub fn as_str(self) -> &'static str {
        match self {
            Route::Chat => "chat",
            Route::Speech => "speech",
            Route::WebSearch => "web_search",
            Route::WebOpen => "web_open",
        }
    }

    pub fn path(self) -> &'static str {
        match self {
            Route::Chat => "/v1/chat/completions",
            Route::Speech => "/v1/audio/speech",
            Route::WebSearch => "/v1/tools/web/search",
            Route::WebOpen => "/v1/tools/web/open",
        }
    }

    pub fn max_body(self) -> usize {
        match self {
            Route::Chat => MAX_ENVELOPE_BODY,
            Route::Speech => MAX_SPEECH_BODY,
            Route::WebSearch => MAX_WEB_SEARCH_BODY,
            Route::WebOpen => MAX_WEB_OPEN_BODY,
        }
    }
}

/// Generate a fresh random value from the system RNG.
pub fn random_bytes<const N: usize>() -> Result<[u8; N], CoreError> {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf).map_err(|_| CoreError::Random)?;
    Ok(buf)
}

/// Generate a version 4 UUID string for `request_id`.
pub fn new_request_id() -> Result<String, CoreError> {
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

fn is_uuid(value: &str) -> bool {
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

fn is_token_safe(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

type DirectionKey = Zeroizing<[u8; AEAD_KEY_LEN]>;

fn derive_keys(
    secret: &[u8],
    session_id: &[u8],
) -> Result<(DirectionKey, DirectionKey), CoreError> {
    let hkdf = Hkdf::<Sha256>::new(Some(session_id), secret);
    let mut c2s = Zeroizing::new([0u8; AEAD_KEY_LEN]);
    let mut s2c = Zeroizing::new([0u8; AEAD_KEY_LEN]);
    hkdf.expand(C2S_INFO, &mut c2s[..])
        .map_err(|_| CoreError::Random)?;
    hkdf.expand(S2C_INFO, &mut s2c[..])
        .map_err(|_| CoreError::Random)?;
    Ok((c2s, s2c))
}

type GcmNonce = aes_gcm::Nonce<<Aes256Gcm as AeadCore>::NonceSize>;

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
) -> Result<Vec<u8>, CoreError> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| CoreError::Framing("aead"))?;
    cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| CoreError::Framing("aead"))
}

fn open_with_key(
    key: &[u8; AEAD_KEY_LEN],
    nonce: &GcmNonce,
    aad: &[u8],
    ciphertext: &[u8],
) -> Result<Zeroizing<Vec<u8>>, CoreError> {
    if ciphertext.len() < AEAD_TAG_LEN {
        return Err(CoreError::Framing("ciphertext shorter than a tag"));
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| CoreError::Framing("aead"))?;
    let plaintext = cipher
        .decrypt(
            nonce,
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| CoreError::Framing("aead"))?;
    Ok(Zeroizing::new(plaintext))
}

/// The sending half of one sealed session. One session carries exactly one
/// request and its response stream.
pub struct ClientSession {
    session_id: Vec<u8>,
    enc: Vec<u8>,
    c2s: Zeroizing<[u8; AEAD_KEY_LEN]>,
    s2c: Zeroizing<[u8; AEAD_KEY_LEN]>,
    next_response: u64,
    request_sealed: bool,
}

impl ClientSession {
    pub fn establish(core_public_key: &[u8], session_id: &[u8]) -> Result<Self, CoreError> {
        if core_public_key.len() != X25519_KEY_LEN || session_id.len() != SESSION_ID_LEN {
            return Err(CoreError::Attestation("session binding length"));
        }
        let recipient = <X25519HkdfSha256 as Kem>::PublicKey::from_bytes(core_public_key)
            .map_err(|_| CoreError::Attestation("session public key"))?;
        let (enc, context) = setup_sender::<AesGcm256, HkdfSha256, X25519HkdfSha256>(
            &OpModeS::Base,
            &recipient,
            HPKE_INFO,
        )
        .map_err(|_| CoreError::Attestation("hpke setup"))?;
        let mut secret = Zeroizing::new([0u8; 32]);
        context
            .export(EXPORT_LABEL, &mut secret[..])
            .map_err(|_| CoreError::Attestation("hpke export"))?;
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

    pub fn enc(&self) -> &[u8] {
        &self.enc
    }

    pub fn seal_request(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, CoreError> {
        if self.request_sealed {
            return Err(CoreError::InvalidRequest("session already used"));
        }
        if plaintext.len() > MAX_SEALED_REQUEST {
            return Err(CoreError::TooLarge("chat"));
        }
        let aad = request_aad(&self.session_id);
        let sealed = seal_with_key(&self.c2s, &gcm_nonce(0), &aad, plaintext)?;
        self.request_sealed = true;
        Ok(sealed)
    }

    pub fn open_frame(&mut self, body: &[u8]) -> Result<Zeroizing<Vec<u8>>, CoreError> {
        if body.len() > MAX_FRAME_BODY {
            return Err(CoreError::Framing("frame too large"));
        }
        if body.len() < FRAME_NONCE_LEN + AEAD_TAG_LEN {
            return Err(CoreError::Framing("frame too short"));
        }
        let (nonce, ciphertext) = body.split_at(FRAME_NONCE_LEN);
        let mut frame_nonce = GcmNonce::default();
        frame_nonce.copy_from_slice(nonce);
        let aad = response_aad(&self.session_id, self.next_response);
        let plaintext = open_with_key(&self.s2c, &frame_nonce, &aad, ciphertext)?;
        self.next_response += 1;
        Ok(plaintext)
    }

    /// Establish a session and seal the one request envelope for `route`.
    pub fn seal(
        &mut self,
        request_id: &str,
        issued_at: i64,
        token: &str,
        route: Route,
        body: &[u8],
    ) -> Result<Vec<u8>, CoreError> {
        let plaintext = build_envelope(request_id, issued_at, token, route, body)?;
        self.seal_request(&plaintext)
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

/// Trim only whitespace after the JSON object: spaces, tabs, CR and LF.
fn trim_trailing_body(mut body: &[u8]) -> &[u8] {
    while let Some(last) = body.last() {
        if matches!(last, b' ' | b'\t' | b'\r' | b'\n') {
            body = &body[..body.len() - 1];
        } else {
            break;
        }
    }
    body
}

/// Build the request envelope plaintext, embedding `body` byte for byte.
pub fn build_envelope(
    request_id: &str,
    issued_at: i64,
    token: &str,
    route: Route,
    body: &[u8],
) -> Result<Zeroizing<Vec<u8>>, CoreError> {
    if !is_uuid(request_id) {
        return Err(CoreError::InvalidRequest("request id"));
    }
    if token.is_empty() || token.len() > MAX_TOKEN_LEN || !is_token_safe(token) {
        return Err(CoreError::InvalidRequest("token"));
    }
    let body = trim_trailing_body(body);
    if body.first() != Some(&b'{') {
        return Err(CoreError::InvalidRequest("body"));
    }
    if body.len() > route.max_body() {
        return Err(CoreError::TooLarge(route.as_str()));
    }
    let head = format!(
        "{{\"version\":{VERSION},\"request_id\":\"{request_id}\",\"issued_at\":{issued_at},\"token\":\"{token}\",\"route\":\"{}\",\"body\":",
        route.as_str()
    );
    let mut plaintext = Zeroizing::new(Vec::with_capacity(head.len() + body.len() + 1));
    plaintext.extend_from_slice(head.as_bytes());
    plaintext.extend_from_slice(body);
    plaintext.push(b'}');
    if plaintext.len() > MAX_SEALED_REQUEST {
        return Err(CoreError::TooLarge(route.as_str()));
    }
    Ok(plaintext)
}

/// The first frame of an upstream response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResponseHead {
    pub version: u8,
    pub status: u16,
    #[serde(default)]
    pub headers: std::collections::BTreeMap<String, String>,
}

pub const RESPONSE_HEADER_ALLOWLIST: &[&str] =
    &["content-type", "retry-after", "x-tinfoil-usage-metrics"];

impl ResponseHead {
    pub fn from_slice(bytes: &[u8]) -> Result<Self, CoreError> {
        let head: Self =
            serde_json::from_slice(bytes).map_err(|_| CoreError::Framing("response head"))?;
        if head.version != VERSION {
            return Err(CoreError::Framing("response head version"));
        }
        if !(100..=599).contains(&head.status) {
            return Err(CoreError::Framing("response head status"));
        }
        for (name, value) in &head.headers {
            if !RESPONSE_HEADER_ALLOWLIST.contains(&name.as_str())
                || name != &name.to_ascii_lowercase()
            {
                return Err(CoreError::Framing("response head header"));
            }
            if value.len() > 8 * 1024 || !value.bytes().all(|byte| (0x20..=0x7e).contains(&byte)) {
                return Err(CoreError::Framing("response head value"));
            }
        }
        Ok(head)
    }
}

/// A pre-upstream sealed error.
#[derive(Debug, Clone, Deserialize)]
pub struct SealedError {
    pub version: u8,
    pub error: SealedErrorBody,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SealedErrorBody {
    pub code: String,
    #[allow(dead_code)]
    pub message: String,
    pub status: u16,
}

impl SealedError {
    pub fn from_slice(bytes: &[u8]) -> Option<Self> {
        let parsed: Self = serde_json::from_slice(bytes).ok()?;
        if parsed.version != VERSION {
            return None;
        }
        Some(parsed)
    }
}

/// Incremental `len || frame body` decoder.
///
/// `push` walks the chunk by offset and extracts every complete frame into
/// `ready` without copying the whole chunk. Only an incomplete frame residue is
/// kept in `buffer`, bounded by the largest legal frame. The per-frame limit is
/// enforced on each declared length; a coalesced chunk has no aggregate limit.
#[derive(Default)]
pub struct FrameDecoder {
    buffer: Vec<u8>,
    ready: std::collections::VecDeque<Vec<u8>>,
}

impl FrameDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    fn frame_length(header: &[u8]) -> Result<usize, CoreError> {
        let length = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        if length == 0 || length > MAX_FRAME_BODY {
            return Err(CoreError::Framing("frame length"));
        }
        Ok(length)
    }

    fn fail(&mut self, error: CoreError) -> Result<(), CoreError> {
        self.buffer.clear();
        self.ready.clear();
        Err(error)
    }

    pub fn push(&mut self, mut chunk: &[u8]) -> Result<(), CoreError> {
        while !chunk.is_empty() {
            if self.buffer.is_empty() {
                if chunk.len() < 4 {
                    self.buffer.extend_from_slice(chunk);
                    break;
                }
                let length = match Self::frame_length(&chunk[..4]) {
                    Ok(length) => length,
                    Err(error) => return self.fail(error),
                };
                let total = 4 + length;
                if chunk.len() < total {
                    // Keep only the incomplete residue, never a whole chunk.
                    self.buffer.extend_from_slice(chunk);
                    break;
                }
                self.ready.push_back(chunk[4..total].to_vec());
                chunk = &chunk[total..];
            } else {
                if self.buffer.len() < 4 {
                    let take = (4 - self.buffer.len()).min(chunk.len());
                    self.buffer.extend_from_slice(&chunk[..take]);
                    chunk = &chunk[take..];
                    if self.buffer.len() < 4 {
                        break;
                    }
                }
                let length = match Self::frame_length(&self.buffer[..4]) {
                    Ok(length) => length,
                    Err(error) => return self.fail(error),
                };
                let total = 4 + length;
                let need = total - self.buffer.len();
                if chunk.len() < need {
                    self.buffer.extend_from_slice(chunk);
                    break;
                }
                self.buffer.extend_from_slice(&chunk[..need]);
                chunk = &chunk[need..];
                let frame = self.buffer[4..total].to_vec();
                self.buffer.clear();
                self.ready.push_back(frame);
            }
        }
        // After draining complete frames, only one incomplete frame remains:
        // its declared length was already checked against MAX_FRAME_BODY.
        if self.buffer.len() > MAX_FRAME_BODY + 4 {
            return self.fail(CoreError::Framing("frame too large"));
        }
        Ok(())
    }

    fn parse_one(&mut self) -> Result<Option<Vec<u8>>, CoreError> {
        if self.buffer.len() < 4 {
            return Ok(None);
        }
        let length = Self::frame_length(&self.buffer[..4])?;
        let total = 4 + length;
        if self.buffer.len() < total {
            return Ok(None);
        }
        let frame = self.buffer[4..total].to_vec();
        self.buffer.drain(..total);
        Ok(Some(frame))
    }

    pub fn next_frame(&mut self) -> Result<Option<Vec<u8>>, CoreError> {
        if let Some(frame) = self.ready.pop_front() {
            return Ok(Some(frame));
        }
        match self.parse_one() {
            Ok(frame) => Ok(frame),
            Err(error) => {
                self.buffer.clear();
                Err(error)
            }
        }
    }

    pub fn is_empty(&self) -> bool {
        self.buffer.is_empty() && self.ready.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use base64::engine::general_purpose::STANDARD;

    use super::*;

    #[test]
    fn session_vector_matches_the_published_bytes() {
        let raw = include_str!("../../../services/core-proxy/spec/vectors/session.json");
        let vectors: serde_json::Value = serde_json::from_str(raw).expect("session vector");
        let field = |name: &str| {
            vectors
                .get(name)
                .and_then(serde_json::Value::as_str)
                .unwrap_or_else(|| panic!("missing {name}"))
                .to_string()
        };
        let shared_secret = decode_url(&field("shared_secret")).unwrap();
        let session_id = decode_url(&field("session_id")).unwrap();

        let (c2s, s2c) = derive_keys(&shared_secret, &session_id).unwrap();
        assert_eq!(encode_url(&c2s[..]), field("c2s_key"));
        assert_eq!(encode_url(&s2c[..]), field("s2c_key"));

        let request = &vectors["request"];
        let roll = |value: &serde_json::Value| STANDARD.decode(value.as_str().unwrap()).unwrap();
        let request_plaintext = roll(&request["plaintext"]);
        let request_ciphertext = seal_with_key(
            &c2s,
            &gcm_nonce(0),
            &request_aad(&session_id),
            &request_plaintext,
        )
        .unwrap();
        assert_eq!(
            STANDARD.encode(&request_ciphertext),
            request["ciphertext"].as_str().unwrap()
        );

        let response = &vectors["response"];
        let response_plaintext = roll(&response["plaintext"]);
        let response_nonce = roll(&response["nonce"]);
        let mut nonce = GcmNonce::default();
        nonce.copy_from_slice(&response_nonce);
        let response_ciphertext = seal_with_key(
            &s2c,
            &nonce,
            &response_aad(&session_id, 0),
            &response_plaintext,
        )
        .unwrap();
        assert_eq!(
            STANDARD.encode(&response_ciphertext),
            response["ciphertext"].as_str().unwrap()
        );
        let mut body = response_nonce;
        body.extend_from_slice(&response_ciphertext);
        let encoded = {
            let mut frame = Vec::with_capacity(4 + body.len());
            frame.extend_from_slice(&(body.len() as u32).to_be_bytes());
            frame.extend_from_slice(&body);
            frame
        };
        assert_eq!(
            STANDARD.encode(&encoded),
            response["frame"].as_str().unwrap()
        );
    }

    #[test]
    fn envelope_preserves_body_and_trims_only_trailing_whitespace() {
        let body = b"{\"model\":\"m\",  \"messages\":[1]}\r\n \t";
        let envelope = build_envelope(
            "00000000-0000-4000-8000-000000000000",
            1_700_000_000,
            "abc.def",
            Route::Chat,
            body,
        )
        .unwrap();
        let text = String::from_utf8(envelope.to_vec()).unwrap();
        assert!(text.ends_with("\"body\":{\"model\":\"m\",  \"messages\":[1]}}"));
        assert!(text.contains("\"route\":\"chat\""));
    }

    #[test]
    fn envelope_limits_and_fields_are_checked() {
        let id = "00000000-0000-4000-8000-000000000000";
        assert!(build_envelope("not-a-uuid", 0, "abc.def", Route::Chat, b"{}").is_err());
        assert!(build_envelope(id, 0, "bad token", Route::Chat, b"{}").is_err());
        assert!(build_envelope(id, 0, "abc.def", Route::Chat, b"[]").is_err());
        let mut body = vec![b'{'];
        body.extend(std::iter::repeat_n(b'a', MAX_SPEECH_BODY + 1));
        body.push(b'}');
        assert!(matches!(
            build_envelope(id, 0, "abc.def", Route::Speech, &body),
            Err(CoreError::TooLarge("speech"))
        ));
        let mut chat = vec![b'{'];
        chat.extend(std::iter::repeat_n(b'a', MAX_ENVELOPE_BODY + 1));
        chat.push(b'}');
        assert!(matches!(
            build_envelope(id, 0, "abc.def", Route::Chat, &chat),
            Err(CoreError::TooLarge("chat"))
        ));
    }

    #[test]
    fn web_routes_carry_their_wire_names_paths_and_body_limits() {
        assert_eq!(Route::Chat.as_str(), "chat");
        assert_eq!(Route::Speech.as_str(), "speech");
        assert_eq!(Route::WebSearch.as_str(), "web_search");
        assert_eq!(Route::WebOpen.as_str(), "web_open");
        assert_eq!(Route::WebSearch.path(), "/v1/tools/web/search");
        assert_eq!(Route::WebOpen.path(), "/v1/tools/web/open");
        assert_eq!(Route::WebSearch.max_body(), 8 * 1024);
        assert_eq!(Route::WebOpen.max_body(), 4 * 1024);

        let id = "00000000-0000-4000-8000-000000000000";
        let search = build_envelope(
            id,
            1_700_000_000,
            "abc.def",
            Route::WebSearch,
            br#"{"version":1,"query":"rust hpke","limit":5}"#,
        )
        .unwrap();
        let search = String::from_utf8(search.to_vec()).unwrap();
        assert!(search.contains("\"route\":\"web_search\""), "{search}");
        assert!(
            search.contains("\"body\":{\"version\":1,\"query\":\"rust hpke\",\"limit\":5}}"),
            "{search}"
        );

        let open = build_envelope(
            id,
            1_700_000_000,
            "abc.def",
            Route::WebOpen,
            br#"{"version":1,"url":"https://example.com/page"}"#,
        )
        .unwrap();
        let open = String::from_utf8(open.to_vec()).unwrap();
        assert!(open.contains("\"route\":\"web_open\""), "{open}");

        let mut search_body = vec![b'{'];
        search_body.extend(std::iter::repeat_n(b'a', MAX_WEB_SEARCH_BODY + 1));
        search_body.push(b'}');
        assert!(matches!(
            build_envelope(id, 0, "abc.def", Route::WebSearch, &search_body),
            Err(CoreError::TooLarge("web_search"))
        ));
        let mut open_body = vec![b'{'];
        open_body.extend(std::iter::repeat_n(b'a', MAX_WEB_OPEN_BODY + 1));
        open_body.push(b'}');
        assert!(matches!(
            build_envelope(id, 0, "abc.def", Route::WebOpen, &open_body),
            Err(CoreError::TooLarge("web_open"))
        ));
    }

    #[test]
    fn response_head_rejects_malformed_and_unallowlisted_headers() {
        let good = br#"{"version":1,"status":429,"headers":{"content-type":"application/json","retry-after":"7"}}"#;
        let head = ResponseHead::from_slice(good).unwrap();
        assert_eq!(head.status, 429);
        assert_eq!(
            head.headers.get("retry-after").map(String::as_str),
            Some("7")
        );
        for bad in [
            r#"{"version":2,"status":200,"headers":{}}"#,
            r#"{"version":1,"status":99,"headers":{}}"#,
            r#"{"version":1,"status":200,"headers":{"set-cookie":"a=b"}}"#,
            r#"{"version":1,"status":200,"headers":{"Content-Type":"text/plain"}}"#,
            r#"{"version":1,"status":200,"headers":{},"extra":1}"#,
        ] {
            assert!(ResponseHead::from_slice(bad.as_bytes()).is_err(), "{bad}");
        }
        let error = SealedError::from_slice(
            br#"{"version":1,"error":{"code":"unauthorized","message":"x","status":401}}"#,
        )
        .unwrap();
        assert_eq!(error.error.code, "unauthorized");
    }

    fn encoded_frame(len: usize, fill: u8) -> Vec<u8> {
        let body = vec![fill; len];
        let mut frame = (body.len() as u32).to_be_bytes().to_vec();
        frame.extend_from_slice(&body);
        frame
    }

    #[test]
    fn frame_decoder_handles_split_frames_and_rejects_oversize() {
        let mut decoder = FrameDecoder::new();
        let mut frame = (8u32).to_be_bytes().to_vec();
        frame.extend_from_slice(&[1u8; 8]);
        decoder.push(&frame[..3]).unwrap();
        assert!(decoder.next_frame().unwrap().is_none());
        decoder.push(&frame[3..]).unwrap();
        assert_eq!(decoder.next_frame().unwrap().unwrap(), vec![1u8; 8]);
        assert!(decoder.is_empty());

        // A declared frame body over the reader limit is rejected on push.
        let mut oversize = FrameDecoder::new();
        let header = (MAX_FRAME_BODY as u32 + 1).to_be_bytes();
        assert!(oversize.push(&header).is_err());

        // A malicious incomplete header is also rejected before any body arrives.
        let mut malicious = FrameDecoder::new();
        assert!(malicious.push(&[0xff, 0xff, 0xff, 0xff]).is_err());

        let mut zero = FrameDecoder::new();
        assert!(zero.push(&0u32.to_be_bytes()).is_err());
    }

    #[test]
    fn frame_decoder_accepts_seventeen_coalesced_max_frames_in_one_chunk() {
        const COUNT: usize = 17;
        let mut combined = Vec::with_capacity(COUNT * (4 + MAX_FRAME_BODY));
        for index in 0..COUNT {
            let fill = (index as u8).wrapping_add(1);
            combined.extend_from_slice(&(MAX_FRAME_BODY as u32).to_be_bytes());
            combined.extend(std::iter::repeat(fill).take(MAX_FRAME_BODY));
        }
        assert_eq!(combined.len(), 17 * (4 + MAX_FRAME_BODY));
        assert_eq!(combined.len(), 1_114_384);

        let mut decoder = FrameDecoder::new();
        decoder
            .push(&combined)
            .expect("seventeen max-size frames in one chunk must be accepted");
        for index in 0..COUNT {
            let frame = decoder.next_frame().unwrap().unwrap();
            assert_eq!(frame.len(), MAX_FRAME_BODY);
            let fill = (index as u8).wrapping_add(1);
            assert_eq!(frame[0], fill);
            assert_eq!(frame[MAX_FRAME_BODY - 1], fill);
        }
        assert!(decoder.next_frame().unwrap().is_none());
        assert!(decoder.is_empty());
    }

    #[test]
    fn frame_decoder_accepts_two_coalesced_max_frames_in_one_chunk() {
        // Two writer-max frames: 12-byte nonce + 32768 plaintext + 16 tag,
        // prefixed by 4 length bytes: 32800 each, 65600 combined.
        let first = encoded_frame(32796, 0x11);
        let second = encoded_frame(32796, 0x22);
        assert_eq!(first.len() + second.len(), 65_600);
        let mut combined = first.clone();
        combined.extend_from_slice(&second);
        let mut decoder = FrameDecoder::new();
        decoder.push(&combined).unwrap();
        assert_eq!(decoder.next_frame().unwrap().unwrap(), first[4..].to_vec());
        assert_eq!(decoder.next_frame().unwrap().unwrap(), second[4..].to_vec());
        assert!(decoder.next_frame().unwrap().is_none());
        assert!(decoder.is_empty());

        // Two reader-max frames in one chunk also pass without false rejection.
        let big1 = encoded_frame(MAX_FRAME_BODY, 0x33);
        let big2 = encoded_frame(MAX_FRAME_BODY, 0x44);
        let mut combined = big1.clone();
        combined.extend_from_slice(&big2);
        let mut decoder = FrameDecoder::new();
        decoder.push(&combined).unwrap();
        assert_eq!(decoder.next_frame().unwrap().unwrap(), big1[4..].to_vec());
        assert_eq!(decoder.next_frame().unwrap().unwrap(), big2[4..].to_vec());
        assert!(decoder.is_empty());
    }

    #[test]
    fn frame_decoder_accepts_partial_then_remainder_and_next_frame_in_one_chunk() {
        let first = encoded_frame(100, 0x55);
        let second = encoded_frame(200, 0x66);
        let mut decoder = FrameDecoder::new();
        decoder.push(&first[..10]).unwrap();
        assert!(decoder.next_frame().unwrap().is_none());

        let mut rest = first[10..].to_vec();
        rest.extend_from_slice(&second);
        decoder.push(&rest).unwrap();
        assert_eq!(decoder.next_frame().unwrap().unwrap(), first[4..].to_vec());
        assert_eq!(decoder.next_frame().unwrap().unwrap(), second[4..].to_vec());
        assert!(decoder.next_frame().unwrap().is_none());
        assert!(decoder.is_empty());
    }
}
