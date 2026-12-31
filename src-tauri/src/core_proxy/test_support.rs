//! Test-only mock core implementing the protocol server half for native tests.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use aes_gcm::aead::{Aead as _, AeadCore, KeyInit as _, Payload};
use aes_gcm::Aes256Gcm;
use async_trait::async_trait;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use bytes::Bytes;
use ed25519_dalek::{Signer as _, SigningKey};
use futures_util::stream::{self, StreamExt};
use hkdf::Hkdf;
use hpke::{
    aead::AesGcm256, kdf::HkdfSha256, kem::X25519HkdfSha256, setup_receiver, Deserializable, Kem,
    OpModeR, Serializable,
};
use sha2::Sha256;

use super::attestation::{Verifier, DEV_MEASUREMENT};
use super::client::{CoreError, CoreHttp, RawResponse, TrustPinCheck};
use super::release::{verify_and_admit, Admission, QuoteResponse, ReleaseError};
use super::session::{encode_url, random_bytes, C2S_INFO, EXPORT_LABEL, HPKE_INFO, S2C_INFO};
use sha2::Digest as _;

#[derive(Clone, Debug)]
pub struct CallRecord {
    pub path: String,
    pub route: String,
    pub token: String,
    pub body: Vec<u8>,
    pub enc: String,
    pub headers: Vec<(String, String)>,
}

enum Script {
    HeadBody {
        status: u16,
        headers: Vec<(String, String)>,
        chunks: Vec<Vec<u8>>,
    },
    SealedError {
        code: String,
        status: u16,
    },
}

struct State {
    attestation_requests: Vec<String>,
    calls: Vec<CallRecord>,
    scripts: VecDeque<Script>,
    bad_attestation: bool,
    tamper: bool,
    truncate: bool,
}

pub struct MockCore {
    signing: SigningKey,
    session_id: Vec<u8>,
    server_sk: Vec<u8>,
    server_pk: Vec<u8>,
    state: Mutex<State>,
}

fn derive_server_keys(secret: &[u8], session_id: &[u8]) -> ([u8; 32], [u8; 32]) {
    let hkdf = Hkdf::<Sha256>::new(Some(session_id), secret);
    let mut c2s = [0u8; 32];
    let mut s2c = [0u8; 32];
    hkdf.expand(C2S_INFO, &mut c2s).unwrap();
    hkdf.expand(S2C_INFO, &mut s2c).unwrap();
    (c2s, s2c)
}

type GcmNonce = aes_gcm::Nonce<<Aes256Gcm as AeadCore>::NonceSize>;

fn gcm_nonce(sequence: u64) -> GcmNonce {
    let mut nonce = GcmNonce::default();
    nonce[4..].copy_from_slice(&sequence.to_be_bytes());
    nonce
}

impl Default for MockCore {
    fn default() -> Self {
        Self::new()
    }
}

impl MockCore {
    pub fn new() -> Self {
        // Published dev test root seed; not a production key.
        let seed: [u8; 32] = [
            0x40, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x4b, 0x4c, 0x4d,
            0x4e, 0x4f, 0x50, 0x51, 0x52, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x5b,
            0x5c, 0x5d, 0x5e, 0x5f,
        ];
        let server_sk = vec![0x42u8; 32];
        let secret = <X25519HkdfSha256 as Kem>::PrivateKey::from_bytes(&server_sk).unwrap();
        let server_pk = X25519HkdfSha256::sk_to_pk(&secret).to_bytes().to_vec();
        Self {
            signing: SigningKey::from_bytes(&seed),
            session_id: vec![0x11u8; 16],
            server_sk,
            server_pk,
            state: Mutex::new(State {
                attestation_requests: Vec::new(),
                calls: Vec::new(),
                scripts: VecDeque::new(),
                bad_attestation: false,
                tamper: false,
                truncate: false,
            }),
        }
    }

    pub fn dev_root(&self) -> [u8; 32] {
        self.signing.verifying_key().to_bytes()
    }

    pub fn session_public_key(&self) -> Vec<u8> {
        self.server_pk.clone()
    }

    pub fn session_id(&self) -> Vec<u8> {
        self.session_id.clone()
    }

    pub fn script_head_and_body(
        &self,
        status: u16,
        headers: Vec<(&str, &str)>,
        chunks: Vec<Vec<u8>>,
    ) {
        self.state
            .lock()
            .unwrap()
            .scripts
            .push_back(Script::HeadBody {
                status,
                headers: headers
                    .into_iter()
                    .map(|(name, value)| (name.to_string(), value.to_string()))
                    .collect(),
                chunks,
            });
    }

    pub fn script_sealed_error(&self, code: &str, status: u16) {
        self.state
            .lock()
            .unwrap()
            .scripts
            .push_back(Script::SealedError {
                code: code.to_string(),
                status,
            });
    }

    /// Queue two busy upstream responses for the one-retry bound test.
    pub fn script_twice_429(&self) {
        for _ in 0..2 {
            self.script_head_and_body(429, vec![("retry-after", "0")], Vec::new());
        }
    }

    pub fn script_bad_attestation(&self) {
        self.state.lock().unwrap().bad_attestation = true;
    }

    pub fn tamper_frame(&self) {
        self.state.lock().unwrap().tamper = true;
    }

    pub fn truncate_frame(&self) {
        self.state.lock().unwrap().truncate = true;
    }

    pub fn attestations(&self) -> usize {
        self.state.lock().unwrap().attestation_requests.len()
    }

    pub fn calls(&self) -> Vec<CallRecord> {
        self.state.lock().unwrap().calls.clone()
    }

    fn bundle(&self) -> Vec<u8> {
        use ed25519_dalek::Signer as _;
        let root_signature = self.signing.sign(
            &[
                b"cottage-core-release-key-v1\0".as_slice(),
                self.certificate_json().as_bytes(),
            ]
            .concat(),
        );
        // Test-only release key fixture seed from the published fixture file.
        let release_server = SigningKey::from_bytes(&fixture_release_seed());
        let policy = self.policy_json();
        let policy_signature = release_server.sign(
            &[
                b"cottage-core-release-policy-v1\0".as_slice(),
                policy.as_bytes(),
            ]
            .concat(),
        );
        let root_public = self.signing.verifying_key().to_bytes();
        let _fingerprint = format!("{:x}", Sha256::digest(root_public));
        serde_json::to_vec(&serde_json::json!({
            "version": 1,
            "root_id": "release-root-dev-2026-01",
            "certificate": URL_SAFE_NO_PAD.encode(self.certificate_json().as_bytes()),
            "certificate_signature": URL_SAFE_NO_PAD.encode(root_signature.to_bytes()),
            "policy": URL_SAFE_NO_PAD.encode(policy.as_bytes()),
            "policy_signature": URL_SAFE_NO_PAD.encode(policy_signature.to_bytes()),
        }))
        .unwrap()
    }

    fn certificate_json(&self) -> String {
        serde_json::to_string(&serde_json::json!({
            "version": 1,
            "purpose": "cottage-core-release-key-v1",
            "service": "core-proxy",
            "origin": "https://proxy.example",
            "root_id": "release-root-dev-2026-01",
            "key_id": "core-example-2026-01-a",
            "release_public_key": "mn3lEdUBPOisdhyonobLSfVXqcZtPCeW4XwmZM-UwsQ",
            "min_sequence": "1",
            "max_sequence": "100",
        }))
        .unwrap()
    }

    fn policy_json(&self) -> String {
        serde_json::to_string(&serde_json::json!({
            "version": 2,
            "purpose": "cottage-core-release-policy-v1",
            "origin": "https://proxy.example",
            "sequence": "1",
            "entries": [{
                "release_id": "dev-test-release",
                "image_sha256": "a1".repeat(32),
                "measurement": DEV_MEASUREMENT,
                "pcrs": {
                    "0": "a0".repeat(48),
                    "1": "b1".repeat(48),
                    "2": "c2".repeat(48),
                },
            }],
        }))
        .unwrap()
    }

    fn attestation(&self, nonce: &str) -> Vec<u8> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        let state = self.state.lock().unwrap();
        let payload_nonce = if state.bad_attestation {
            encode_url(&[9u8; 32])
        } else {
            nonce.to_string()
        };
        let payload = serde_json::json!({
            "version": 1,
            "mode": "dev",
            "nonce": payload_nonce,
            "session_id": encode_url(&self.session_id),
            "session_public_key": encode_url(&self.server_pk),
            "measurement": DEV_MEASUREMENT,
            "issued_at": now,
            "expires_at": now + 300,
        });
        let payload_bytes = serde_json::to_vec(&payload).unwrap();
        let signature = self.signing.sign(&payload_bytes);
        let document = serde_json::json!({
            "payload": base64::engine::general_purpose::STANDARD.encode(&payload_bytes),
            "signature": base64::engine::general_purpose::STANDARD.encode(signature.to_bytes()),
        });
        serde_json::to_vec(&serde_json::json!({
            "version": 1,
            "mode": "dev",
            "session_id": encode_url(&self.session_id),
            "session_public_key": encode_url(&self.server_pk),
            "attestation_document": base64::engine::general_purpose::STANDARD
                .encode(serde_json::to_vec(&document).unwrap()),
            "expires_at": now + 300,
        }))
        .unwrap()
    }

    fn open_request(&self, headers: &[(String, String)], body: &[u8]) -> CallRecord {
        let header = |name: &str| {
            headers
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case(name))
                .map(|(_, value)| value.clone())
                .unwrap_or_default()
        };
        let session_id = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(header("x-confide-session"))
            .expect("session header");
        assert_eq!(session_id, self.session_id);
        let enc = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(header("x-confide-enc"))
            .expect("enc header");
        let secret = <X25519HkdfSha256 as Kem>::PrivateKey::from_bytes(&self.server_sk).unwrap();
        let encapped = <X25519HkdfSha256 as Kem>::EncappedKey::from_bytes(&enc).unwrap();
        let context = setup_receiver::<AesGcm256, HkdfSha256, X25519HkdfSha256>(
            &OpModeR::Base,
            &secret,
            &encapped,
            HPKE_INFO,
        )
        .unwrap();
        let mut exported = [0u8; 32];
        context.export(EXPORT_LABEL, &mut exported).unwrap();
        let (c2s, _s2c) = derive_server_keys(&exported, &session_id);
        let cipher = Aes256Gcm::new_from_slice(&c2s).unwrap();
        let mut aad = session_id.clone();
        aad.extend_from_slice(b"req");
        let plaintext = cipher
            .decrypt(
                &gcm_nonce(0),
                Payload {
                    msg: body,
                    aad: &aad,
                },
            )
            .expect("request opens");
        let value: serde_json::Value = serde_json::from_slice(&plaintext).unwrap();
        let marker = b"\"body\":";
        let position = plaintext
            .windows(marker.len())
            .position(|window| window == marker)
            .expect("body field");
        let body_start = position + marker.len();
        let body_end = plaintext.len() - 1;
        CallRecord {
            path: String::new(),
            route: value["route"].as_str().unwrap_or_default().to_string(),
            token: value["token"].as_str().unwrap_or_default().to_string(),
            body: plaintext[body_start..body_end].to_vec(),
            enc: header("x-confide-enc"),
            headers: headers.to_vec(),
        }
    }

    fn seal_frames(&self, script: &Script, enc: &[u8], session_id: &[u8]) -> Vec<u8> {
        let secret = <X25519HkdfSha256 as Kem>::PrivateKey::from_bytes(&self.server_sk).unwrap();
        let encapped = <X25519HkdfSha256 as Kem>::EncappedKey::from_bytes(enc).unwrap();
        let context = setup_receiver::<AesGcm256, HkdfSha256, X25519HkdfSha256>(
            &OpModeR::Base,
            &secret,
            &encapped,
            HPKE_INFO,
        )
        .unwrap();
        let mut exported = [0u8; 32];
        context.export(EXPORT_LABEL, &mut exported).unwrap();
        let (_c2s, s2c) = derive_server_keys(&exported, session_id);
        let cipher = Aes256Gcm::new_from_slice(&s2c).unwrap();

        let plaintexts: Vec<Vec<u8>> = match script {
            Script::HeadBody {
                status,
                headers,
                chunks,
            } => {
                let map: std::collections::BTreeMap<String, String> = headers
                    .iter()
                    .map(|(name, value)| (name.clone(), value.clone()))
                    .collect();
                let head = serde_json::json!({
                    "version": 1,
                    "status": status,
                    "headers": map,
                });
                let mut all = vec![serde_json::to_vec(&head).unwrap()];
                all.extend(chunks.iter().cloned());
                all
            }
            Script::SealedError { code, status } => vec![serde_json::to_vec(&serde_json::json!({
                "version": 1,
                "error": {
                    "code": code,
                    "message": "generic",
                    "status": status,
                }
            }))
            .unwrap()],
        };

        let tamper = self.state.lock().unwrap().tamper;
        let tamper_sequence = if plaintexts.len() > 1 { 1 } else { 0 };
        let mut out = Vec::new();
        for (sequence, plaintext) in plaintexts.into_iter().enumerate() {
            let nonce_bytes: [u8; 12] = random_bytes::<12>().unwrap();
            let mut nonce = GcmNonce::default();
            nonce.copy_from_slice(&nonce_bytes);
            let mut aad = session_id.to_vec();
            aad.extend_from_slice(b"res");
            aad.extend_from_slice(&(sequence as u64).to_be_bytes());
            let ciphertext = cipher
                .encrypt(
                    &nonce,
                    Payload {
                        msg: &plaintext,
                        aad: &aad,
                    },
                )
                .unwrap();
            let mut frame_body = nonce_bytes.to_vec();
            frame_body.extend_from_slice(&ciphertext);
            if tamper && sequence == tamper_sequence {
                let last = frame_body.len() - 1;
                frame_body[last] ^= 0xff;
            }
            out.extend_from_slice(&(frame_body.len() as u32).to_be_bytes());
            out.extend_from_slice(&frame_body);
        }
        out
    }
}

#[async_trait]
impl CoreHttp for MockCore {
    async fn get(&self, url: &str) -> Result<(u16, Vec<u8>), CoreError> {
        let parsed = reqwest::Url::parse(url).map_err(|_| CoreError::Network)?;
        if parsed.path() == "/release/v1/bundle" {
            return Ok((200, self.bundle()));
        }
        assert_eq!(parsed.path(), "/attestation");
        let nonce = parsed
            .query_pairs()
            .find(|(key, _)| key == "nonce")
            .map(|(_, value)| value.to_string())
            .expect("nonce parameter");
        self.state
            .lock()
            .unwrap()
            .attestation_requests
            .push(nonce.clone());
        Ok((200, self.attestation(&nonce)))
    }

    async fn post(
        &self,
        url: &str,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) -> Result<RawResponse, CoreError> {
        let parsed = reqwest::Url::parse(url).map_err(|_| CoreError::Network)?;
        let mut record = self.open_request(&headers, &body);
        record.path = parsed.path().to_string();
        let enc = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(record.enc.clone())
            .unwrap();
        let script = match self.state.lock().unwrap().scripts.pop_front() {
            Some(script) => script,
            None => Script::HeadBody {
                status: 200,
                headers: vec![("content-type".to_string(), "application/json".to_string())],
                chunks: vec![b"{}".to_vec()],
            },
        };
        let mut frames = self.seal_frames(&script, &enc, &self.session_id);
        if self.state.lock().unwrap().truncate {
            // Cut the last byte of the final frame so EOF lands mid-frame.
            frames.pop();
        }
        self.state.lock().unwrap().calls.push(record);
        // Split the wire bytes into small chunks so frame reassembly is tested.
        let chunks: VecDeque<Result<Bytes, CoreError>> = frames
            .chunks(5)
            .map(|piece| Ok(Bytes::copy_from_slice(piece)))
            .collect();
        Ok(RawResponse {
            status: 200,
            body: stream::iter(chunks).boxed(),
        })
    }
}

/// The dev verifier matching [`MockCore`].
pub fn dev_verifier() -> Verifier {
    let core = MockCore::new();
    Verifier::dev(core.dev_root())
}

fn fixture_release_seed() -> [u8; 32] {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../services/core-proxy/spec/fixtures/release-test-keys.json"
    ))
    .expect("release key fixture");
    let seed = fixture["release_keys"]
        .as_array()
        .and_then(|keys| {
            keys.iter()
                .find(|key| key["key_id"].as_str() == Some("core-example-2026-01-a"))
        })
        .and_then(|key| key["seed_b64url"].as_str())
        .expect("release seed");
    URL_SAFE_NO_PAD
        .decode(seed.as_bytes())
        .expect("fixture seed")
        .try_into()
        .expect("32-byte seed")
}

/// Test trust owner backed by one real `TrustPins` floor store with bootstrap
/// import already complete.
pub fn test_trust() -> Arc<dyn TrustPinCheck> {
    let dir = tempfile::tempdir().unwrap().keep();
    let pins = Arc::new(crate::agent::trust::TrustPins::new(
        dir.join("agent-trust-pins.json"),
    ));
    pins.import_legacy_pins("https://proxy.example", &[])
        .unwrap();
    pins.mark_legacy_import_complete("https://proxy.example")
        .unwrap();
    Arc::new(TestTrust { pins })
}

struct TestTrust {
    pins: Arc<crate::agent::trust::TrustPins>,
}

impl TrustPinCheck for TestTrust {
    fn admit_release(
        &self,
        origin: &str,
        release: &super::release::VerifiedRelease,
        quote: &QuoteResponse<'_>,
        expected_nonce: &str,
        now: i64,
    ) -> Result<Admission, ReleaseError> {
        if origin != release.origin() {
            return Err(super::release::ReleaseErrorCode::Mismatch.into());
        }
        verify_and_admit(
            release,
            quote,
            expected_nonce,
            now,
            self.pins.release_floors(),
        )
    }
}
