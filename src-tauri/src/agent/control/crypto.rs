//! Identity, handshake derivation and the encrypted control transport.
//!
//! The wire format follows the phone remote-control contract: X25519 static
//! and ephemeral keys, four ordered DH outputs expanded with HKDF-SHA256 into
//! directional AES-256-GCM keys. Every sealed payload carries a random 12-byte
//! nonce and a strictly increasing sequence number bound into the AAD.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hkdf::Hkdf;
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

use super::protocol::{
    ControlError, EncryptedPayload, InnerMessage, MAX_RELAY_PAYLOAD_CHARS, PROTOCOL_VERSION,
};

/// Raw X25519 key length in bytes.
pub const KEY_LEN: usize = 32;
/// AES-256-GCM key length in bytes.
pub const AEAD_KEY_LEN: usize = 32;
/// AES-256-GCM nonce length in bytes.
pub const NONCE_LEN: usize = 12;
/// Salt prefix for the handshake key schedule.
pub const SALT_PREFIX: &str = "confide-control-v1|";
/// HKDF info label for the session key material.
pub const SESSION_INFO: &[u8] = b"confide-control/session/v1";
/// AAD prefix for every sealed payload.
pub const AAD_PREFIX: &str = "confide-control-v1|";

/// Encode bytes as base64url without padding.
pub fn b64url_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Decode base64url without padding, rejecting padding or invalid data.
pub fn b64url_decode(value: &str) -> Result<Vec<u8>, ControlError> {
    if value.contains('=') {
        return Err(ControlError::new(
            "invalid_base64url",
            "padding is not allowed",
        ));
    }
    URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| ControlError::new("invalid_base64url", "invalid base64url"))
}

/// Decode a 32-byte base64url key (43 characters, no padding).
pub fn decode_key(value: &str) -> Result<[u8; KEY_LEN], ControlError> {
    if value.len() != 43 {
        return Err(ControlError::new(
            "invalid_key",
            "key must be 43 base64url characters",
        ));
    }
    let bytes = b64url_decode(value)
        .map_err(|_| ControlError::new("invalid_key", "invalid key encoding"))?;
    if bytes.len() != KEY_LEN {
        return Err(ControlError::new(
            "invalid_key",
            "key must decode to 32 bytes",
        ));
    }
    let mut out = [0u8; KEY_LEN];
    out.copy_from_slice(&bytes);
    Ok(out)
}

/// Encode a 32-byte key as base64url without padding.
pub fn encode_key(key: &[u8; KEY_LEN]) -> String {
    b64url_encode(key)
}

/// A device's static X25519 identity. The secret zeroizes when dropped.
#[derive(Clone)]
pub struct Identity {
    secret: StaticSecret,
    public: PublicKey,
}

impl std::fmt::Debug for Identity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Identity")
            .field("public", &encode_key(self.public.as_bytes()))
            .finish_non_exhaustive()
    }
}

impl Identity {
    /// Generate a fresh random identity.
    pub fn generate() -> Self {
        Self::from_secret(StaticSecret::random_from_rng(OsRng))
    }

    /// Rebuild an identity from its raw 32-byte secret.
    pub fn from_bytes(bytes: [u8; KEY_LEN]) -> Self {
        Self::from_secret(StaticSecret::from(bytes))
    }

    fn from_secret(secret: StaticSecret) -> Self {
        let public = PublicKey::from(&secret);
        Self { secret, public }
    }

    /// Raw private key bytes.
    pub fn private_bytes(&self) -> Zeroizing<[u8; KEY_LEN]> {
        Zeroizing::new(self.secret.to_bytes())
    }

    /// Raw public key bytes.
    #[allow(dead_code)]
    pub fn public_bytes(&self) -> [u8; KEY_LEN] {
        *self.public.as_bytes()
    }

    /// Base64url public key (43 characters).
    pub fn public_key(&self) -> String {
        encode_key(&self.public.as_bytes())
    }

    fn secret(&self) -> &StaticSecret {
        &self.secret
    }
}

/// A fresh ephemeral X25519 key pair for one handshake.
pub struct Ephemeral {
    secret: StaticSecret,
    public: [u8; KEY_LEN],
}

impl Ephemeral {
    /// Generate a random ephemeral key pair.
    pub fn generate() -> Self {
        let secret = StaticSecret::random_from_rng(OsRng);
        let public = *PublicKey::from(&secret).as_bytes();
        Self { secret, public }
    }

    /// Raw ephemeral public key bytes.
    pub fn public_bytes(&self) -> [u8; KEY_LEN] {
        self.public
    }

    /// Base64url ephemeral public key.
    #[allow(dead_code)]
    pub fn public_key(&self) -> String {
        encode_key(&self.public)
    }
}

fn dh(secret: &StaticSecret, public: &PublicKey) -> Result<Zeroizing<[u8; KEY_LEN]>, ControlError> {
    let shared = secret.diffie_hellman(public);
    if !shared.was_contributory() {
        return Err(ControlError::new(
            "low_order_key",
            "rejected a low-order curve point",
        ));
    }
    let bytes = shared.to_bytes();
    if bytes.iter().all(|byte| *byte == 0) {
        return Err(ControlError::new(
            "low_order_key",
            "rejected an all-zero shared secret",
        ));
    }
    Ok(Zeroizing::new(bytes))
}

fn expand_keys(
    es: Zeroizing<[u8; KEY_LEN]>,
    ss: Zeroizing<[u8; KEY_LEN]>,
    ee: Zeroizing<[u8; KEY_LEN]>,
    se: Zeroizing<[u8; KEY_LEN]>,
    initiator_device_id: &str,
    responder_device_id: &str,
) -> Result<SessionKeys, ControlError> {
    let mut ikm = Zeroizing::new([0u8; KEY_LEN * 4]);
    ikm[0..KEY_LEN].copy_from_slice(&es[..]);
    ikm[KEY_LEN..KEY_LEN * 2].copy_from_slice(&ss[..]);
    ikm[KEY_LEN * 2..KEY_LEN * 3].copy_from_slice(&ee[..]);
    ikm[KEY_LEN * 3..].copy_from_slice(&se[..]);

    let mut hasher = Sha256::new();
    hasher.update(SALT_PREFIX.as_bytes());
    hasher.update(initiator_device_id.as_bytes());
    hasher.update(b"|");
    hasher.update(responder_device_id.as_bytes());
    let salt = hasher.finalize();

    let hkdf = Hkdf::<Sha256>::new(Some(&salt), ikm.as_ref());
    let mut okm = Zeroizing::new([0u8; AEAD_KEY_LEN * 2]);
    hkdf.expand(SESSION_INFO, okm.as_mut())
        .map_err(|_| ControlError::new("kdf_failed", "could not expand session keys"))?;

    let mut key_i2r = Zeroizing::new([0u8; AEAD_KEY_LEN]);
    let mut key_r2i = Zeroizing::new([0u8; AEAD_KEY_LEN]);
    key_i2r.copy_from_slice(&okm[..AEAD_KEY_LEN]);
    key_r2i.copy_from_slice(&okm[AEAD_KEY_LEN..]);
    Ok(SessionKeys { key_i2r, key_r2i })
}

/// Directional session keys derived by one handshake.
#[derive(Clone)]
pub struct SessionKeys {
    key_i2r: Zeroizing<[u8; AEAD_KEY_LEN]>,
    key_r2i: Zeroizing<[u8; AEAD_KEY_LEN]>,
}

impl std::fmt::Debug for SessionKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SessionKeys(redacted)")
    }
}

/// Derive the session keys on the initiator side.
///
/// `initiator_static` and `initiator_ephemeral` are the initiator's secrets;
/// `responder_static_public` is the peer static key; `responder_ephemeral`
/// comes from `hs2`.
pub fn derive_initiator_keys(
    initiator_static: &Identity,
    initiator_ephemeral: &Ephemeral,
    responder_static_public: &[u8; KEY_LEN],
    responder_ephemeral_public: &[u8; KEY_LEN],
    initiator_device_id: &str,
    responder_device_id: &str,
) -> Result<SessionKeys, ControlError> {
    let responder_static = PublicKey::from(*responder_static_public);
    let responder_ephemeral = PublicKey::from(*responder_ephemeral_public);

    let es = dh(&initiator_ephemeral.secret, &responder_static)?;
    let ss = dh(initiator_static.secret(), &responder_static)?;
    let ee = dh(&initiator_ephemeral.secret, &responder_ephemeral)?;
    let se = dh(initiator_static.secret(), &responder_ephemeral)?;
    expand_keys(es, ss, ee, se, initiator_device_id, responder_device_id)
}

/// Derive the session keys on the responder side.
///
/// `responder_static` is the responder's identity; `responder_ephemeral` is
/// its fresh ephemeral; `initiator_static_public` is the peer static key;
/// `initiator_ephemeral_public` comes from `hs1`.
pub fn derive_responder_keys(
    responder_static: &Identity,
    responder_ephemeral: &Ephemeral,
    initiator_static_public: &[u8; KEY_LEN],
    initiator_ephemeral_public: &[u8; KEY_LEN],
    initiator_device_id: &str,
    responder_device_id: &str,
) -> Result<SessionKeys, ControlError> {
    let initiator_static = PublicKey::from(*initiator_static_public);
    let initiator_ephemeral = PublicKey::from(*initiator_ephemeral_public);

    let es = dh(responder_static.secret(), &initiator_ephemeral)?;
    let ss = dh(responder_static.secret(), &initiator_static)?;
    let ee = dh(&responder_ephemeral.secret, &initiator_ephemeral)?;
    let se = dh(&responder_ephemeral.secret, &initiator_static)?;
    expand_keys(es, ss, ee, se, initiator_device_id, responder_device_id)
}

/// Which side of the handshake this device played.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionRole {
    Initiator,
    Responder,
}

/// One encrypted session between two devices. Dropping and re-handshaking
/// creates a new session with fresh keys and `seq` reset to 1.
pub struct SecureSession {
    role: SessionRole,
    local_device_id: String,
    peer_device_id: String,
    keys: SessionKeys,
    send_seq: u64,
    recv_seq: u64,
}

impl SecureSession {
    /// Build a session from derived keys.
    pub fn new(
        role: SessionRole,
        local_device_id: impl Into<String>,
        peer_device_id: impl Into<String>,
        keys: SessionKeys,
    ) -> Self {
        Self {
            role,
            local_device_id: local_device_id.into(),
            peer_device_id: peer_device_id.into(),
            keys,
            send_seq: 0,
            recv_seq: 0,
        }
    }

    /// The last sequence number sent in this session.
    #[allow(dead_code)]
    pub fn send_seq(&self) -> u64 {
        self.send_seq
    }

    /// The last sequence number accepted from the peer.
    #[allow(dead_code)]
    pub fn recv_seq(&self) -> u64 {
        self.recv_seq
    }

    /// Whether the first message in the local direction was sent.
    pub fn ready_sent(&self) -> bool {
        self.send_seq >= 1
    }

    /// Whether the peer's first message was accepted.
    pub fn ready_received(&self) -> bool {
        self.recv_seq >= 1
    }

    fn send_key(&self) -> &[u8; AEAD_KEY_LEN] {
        match self.role {
            SessionRole::Initiator => &self.keys.key_i2r,
            SessionRole::Responder => &self.keys.key_r2i,
        }
    }

    fn recv_key(&self) -> &[u8; AEAD_KEY_LEN] {
        match self.role {
            SessionRole::Initiator => &self.keys.key_r2i,
            SessionRole::Responder => &self.keys.key_i2r,
        }
    }

    fn aad(&self, sender: &str, receiver: &str, seq: u64) -> String {
        format!("{AAD_PREFIX}{sender}|{receiver}|{seq}")
    }

    /// Seal one inner message. `fields` holds the logical fields; `v`, `seq`
    /// and `kind` are owned by the transport and rejected in `fields`.
    pub fn seal(
        &mut self,
        kind: &str,
        fields: &serde_json::Map<String, serde_json::Value>,
    ) -> Result<String, ControlError> {
        if kind.is_empty() || kind.len() > 100 {
            return Err(ControlError::new(
                "invalid_kind",
                "message kind is empty or too long",
            ));
        }
        for reserved in ["v", "seq", "kind"] {
            if fields.contains_key(reserved) {
                return Err(ControlError::new(
                    "reserved_field",
                    "inner message field is owned by the transport",
                ));
            }
        }
        let next_seq = self
            .send_seq
            .checked_add(1)
            .ok_or_else(|| ControlError::new("seq_overflow", "sequence number overflow"))?;
        if self.send_seq == 0 && kind != "ready" {
            return Err(ControlError::new(
                "ready_required",
                "the first message in a direction must be ready",
            ));
        }

        let mut inner = serde_json::Map::new();
        inner.insert("v".into(), serde_json::Value::from(PROTOCOL_VERSION));
        inner.insert("seq".into(), serde_json::Value::from(next_seq));
        inner.insert("kind".into(), serde_json::Value::from(kind));
        for (key, value) in fields {
            inner.insert(key.clone(), value.clone());
        }
        let plaintext = serde_json::to_vec(&serde_json::Value::Object(inner))
            .map_err(|_| ControlError::new("invalid_message", "could not serialize message"))?;

        let mut nonce_bytes = [0u8; NONCE_LEN];
        OsRng.fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::try_from(&nonce_bytes[..])
            .map_err(|_| ControlError::new("encrypt_failed", "could not initialize nonce"))?;
        let aad = self.aad(&self.local_device_id, &self.peer_device_id, next_seq);
        let cipher = Aes256Gcm::new_from_slice(self.send_key())
            .map_err(|_| ControlError::new("encrypt_failed", "could not initialize cipher"))?;
        let ciphertext = cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: &plaintext,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| ControlError::new("encrypt_failed", "could not encrypt message"))?;

        let envelope = EncryptedPayload {
            t: "msg".into(),
            v: PROTOCOL_VERSION,
            n: b64url_encode(&nonce_bytes),
            c: b64url_encode(&ciphertext),
        };
        let envelope_bytes = serde_json::to_vec(&envelope)
            .map_err(|_| ControlError::new("invalid_message", "could not serialize envelope"))?;
        let payload = b64url_encode(&envelope_bytes);
        if payload.chars().count() > MAX_RELAY_PAYLOAD_CHARS {
            return Err(ControlError::new(
                "payload_too_large",
                "encrypted payload exceeds the relay limit",
            ));
        }

        self.send_seq = next_seq;
        Ok(payload)
    }

    /// Open one encrypted payload from the peer, enforcing the ready rule,
    /// strictly increasing sequence numbers and the AEAD tag.
    pub fn open(&mut self, payload: &str) -> Result<InnerMessage, ControlError> {
        if payload.is_empty() {
            return Err(ControlError::new("invalid_payload", "empty payload"));
        }
        if payload.chars().count() > MAX_RELAY_PAYLOAD_CHARS {
            return Err(ControlError::new(
                "payload_too_large",
                "payload exceeds the relay limit",
            ));
        }
        let decoded = b64url_decode(payload)?;
        if decoded.len() > super::protocol::MAX_RELAY_FRAME_BYTES {
            return Err(ControlError::new(
                "payload_too_large",
                "payload exceeds the frame limit",
            ));
        }
        let envelope: serde_json::Value = serde_json::from_slice(&decoded)
            .map_err(|_| ControlError::new("malformed_payload", "payload is not JSON"))?;
        if envelope.get("t").and_then(|v| v.as_str()) != Some("msg")
            || envelope.get("v").and_then(|v| v.as_u64()) != Some(PROTOCOL_VERSION as u64)
        {
            return Err(ControlError::new(
                "malformed_payload",
                "unexpected payload envelope",
            ));
        }
        let nonce_b64 = envelope
            .get("n")
            .and_then(|v| v.as_str())
            .ok_or_else(|| ControlError::new("malformed_payload", "missing nonce"))?;
        let cipher_b64 = envelope
            .get("c")
            .and_then(|v| v.as_str())
            .ok_or_else(|| ControlError::new("malformed_payload", "missing ciphertext"))?;
        let nonce_bytes = b64url_decode(nonce_b64)?;
        if nonce_bytes.len() != NONCE_LEN {
            return Err(ControlError::new("malformed_payload", "bad nonce length"));
        }
        let ciphertext = b64url_decode(cipher_b64)?;

        // The AAD binds the sequence number, and the sequence number lives in
        // the encrypted body. A session never skips a number, so the receiver
        // decrypts with the next expected number and rejects anything else.
        let candidate_seq = self
            .recv_seq
            .checked_add(1)
            .ok_or_else(|| ControlError::new("seq_overflow", "sequence number overflow"))?;
        let aad = self.aad(&self.peer_device_id, &self.local_device_id, candidate_seq);
        let nonce = Nonce::try_from(&nonce_bytes[..])
            .map_err(|_| ControlError::new("decrypt_failed", "could not initialize nonce"))?;
        let cipher = Aes256Gcm::new_from_slice(self.recv_key())
            .map_err(|_| ControlError::new("decrypt_failed", "could not initialize cipher"))?;
        let plaintext = cipher
            .decrypt(
                &nonce,
                Payload {
                    msg: &ciphertext,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| ControlError::new("decrypt_failed", "authentication failed"))?;
        let message: InnerMessage = serde_json::from_slice(&plaintext).map_err(|_| {
            ControlError::new("malformed_message", "inner message is not valid JSON")
        })?;
        if message.v != PROTOCOL_VERSION {
            return Err(ControlError::new(
                "unsupported_version",
                "unsupported inner message version",
            ));
        }
        if message.seq <= self.recv_seq {
            return Err(ControlError::new(
                "replay_rejected",
                "sequence number was already accepted",
            ));
        }
        if message.seq != candidate_seq {
            return Err(ControlError::new(
                "sequence_gap",
                "sequence number does not follow the accepted sequence",
            ));
        }
        if self.recv_seq == 0 && message.kind != "ready" {
            return Err(ControlError::new(
                "ready_required",
                "the first message in a direction must be ready",
            ));
        }
        if self.recv_seq > 0 && message.kind == "ready" {
            return Err(ControlError::new(
                "unexpected_ready",
                "duplicate ready message",
            ));
        }
        self.recv_seq = candidate_seq;
        Ok(message)
    }
}

/// Encode a JSON payload for the relay payload field.
pub fn encode_payload_json(value: &serde_json::Value) -> Result<String, ControlError> {
    let bytes = serde_json::to_vec(value)
        .map_err(|_| ControlError::new("invalid_message", "could not serialize payload"))?;
    let encoded = b64url_encode(&bytes);
    if encoded.chars().count() > MAX_RELAY_PAYLOAD_CHARS {
        return Err(ControlError::new(
            "payload_too_large",
            "payload exceeds the relay limit",
        ));
    }
    Ok(encoded)
}

/// Decode the relay payload field into its JSON value.
#[allow(dead_code)]
pub fn decode_payload_json(payload: &str) -> Result<serde_json::Value, ControlError> {
    if payload.chars().count() > MAX_RELAY_PAYLOAD_CHARS {
        return Err(ControlError::new(
            "payload_too_large",
            "payload exceeds the relay limit",
        ));
    }
    let bytes = b64url_decode(payload)?;
    serde_json::from_slice(&bytes)
        .map_err(|_| ControlError::new("malformed_payload", "payload is not valid JSON"))
}

pub use super::protocol::HandshakePayload as HandshakeMessage;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn pair() -> (Identity, Identity) {
        (Identity::generate(), Identity::generate())
    }

    fn handshake(
        initiator: &Identity,
        responder: &Identity,
        initiator_id: &str,
        responder_id: &str,
    ) -> (SecureSession, SecureSession) {
        let initiator_ephemeral = Ephemeral::generate();
        let responder_ephemeral = Ephemeral::generate();
        let initiator_keys = derive_initiator_keys(
            initiator,
            &initiator_ephemeral,
            &responder.public_bytes(),
            &responder_ephemeral.public_bytes(),
            initiator_id,
            responder_id,
        )
        .unwrap();
        let responder_keys = derive_responder_keys(
            responder,
            &responder_ephemeral,
            &initiator.public_bytes(),
            &initiator_ephemeral.public_bytes(),
            initiator_id,
            responder_id,
        )
        .unwrap();
        (
            SecureSession::new(
                SessionRole::Initiator,
                initiator_id,
                responder_id,
                initiator_keys,
            ),
            SecureSession::new(
                SessionRole::Responder,
                responder_id,
                initiator_id,
                responder_keys,
            ),
        )
    }

    fn fields(value: serde_json::Value) -> serde_json::Map<String, serde_json::Value> {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn identity_round_trips_and_public_key_is_43_chars() {
        let identity = Identity::generate();
        let public = identity.public_key();
        assert_eq!(public.len(), 43);
        assert_eq!(decode_key(&public).unwrap(), identity.public_bytes());

        let restored = Identity::from_bytes(*identity.private_bytes());
        assert_eq!(restored.public_key(), public);
    }

    #[test]
    fn handshake_derives_matching_directional_keys() {
        let (initiator, responder) = pair();
        let (mut a, mut b) = handshake(&initiator, &responder, "controller", "host");

        let ready_a = a.seal("ready", &fields(json!({}))).unwrap();
        let message = b.open(&ready_a).unwrap();
        assert_eq!(message.kind, "ready");
        assert_eq!(message.seq, 1);

        let ready_b = b.seal("ready", &fields(json!({}))).unwrap();
        let message = a.open(&ready_b).unwrap();
        assert_eq!(message.kind, "ready");
        assert_eq!(message.seq, 1);

        let request = a
            .seal("sessions.list", &fields(json!({"requestId": "r1"})))
            .unwrap();
        let opened = b.open(&request).unwrap();
        assert_eq!(opened.kind, "sessions.list");
        assert_eq!(opened.seq, 2);
        assert_eq!(opened.fields.get("requestId").unwrap(), "r1");

        let reply = b
            .seal(
                "reply",
                &fields(json!({"requestId": "r1", "ok": true, "result": {"x": 1}})),
            )
            .unwrap();
        let opened = a.open(&reply).unwrap();
        assert_eq!(opened.kind, "reply");
        assert_eq!(opened.fields.get("requestId").unwrap(), "r1");
    }

    #[test]
    fn tampering_and_wrong_peer_keys_fail_authentication() {
        let (initiator, responder) = pair();
        let (mut a, mut b) = handshake(&initiator, &responder, "controller", "host");
        let _ = a.seal("ready", &fields(json!({}))).unwrap();
        let _ = b.seal("ready", &fields(json!({}))).unwrap();

        let sealed = a
            .seal("session.prompt", &fields(json!({"text": "hi"})))
            .unwrap();
        let mut decoded: serde_json::Value =
            serde_json::from_slice(&b64url_decode(&sealed).unwrap()).unwrap();
        let mut cipher = b64url_decode(decoded["c"].as_str().unwrap()).unwrap();
        cipher[0] ^= 0x01;
        decoded["c"] = json!(b64url_encode(&cipher));
        let tampered = b64url_encode(&serde_json::to_vec(&decoded).unwrap());
        assert!(b.open(&tampered).is_err());

        // A ciphertext sealed for a different receiver must not open.
        let (mut wrong, _) = handshake(&responder, &initiator, "controller", "host");
        let _ = wrong.seal("ready", &fields(json!({}))).unwrap();
        let _ = b.seal("ready", &fields(json!({}))).unwrap();
        let forged = wrong
            .seal("session.prompt", &fields(json!({"text": "hi"})))
            .unwrap();
        assert!(b.open(&forged).is_err());
    }

    #[test]
    fn replay_and_out_of_order_sequence_numbers_are_rejected() {
        let (initiator, responder) = pair();
        let (mut a, mut b) = handshake(&initiator, &responder, "controller", "host");
        let ready_a = a.seal("ready", &fields(json!({}))).unwrap();
        let ready_b = b.seal("ready", &fields(json!({}))).unwrap();
        let _ = b.open(&ready_a).unwrap();
        let _ = a.open(&ready_b).unwrap();

        let first = a.seal("session.prompt", &fields(json!({"n": 1}))).unwrap();
        let second = a.seal("session.prompt", &fields(json!({"n": 2}))).unwrap();
        assert_eq!(b.open(&first).unwrap().seq, 2);
        assert_eq!(b.open(&second).unwrap().seq, 3);
        let replay = b.open(&first).unwrap_err();
        assert_eq!(replay.code, "decrypt_failed");
        let replay_again = b.open(&second).unwrap_err();
        assert_eq!(replay_again.code, "decrypt_failed");
    }

    #[test]
    fn first_message_must_be_ready_and_duplicate_ready_is_rejected() {
        let (initiator, responder) = pair();
        let (mut a, mut b) = handshake(&initiator, &responder, "controller", "host");
        assert_eq!(
            a.seal("sessions.list", &fields(json!({})))
                .unwrap_err()
                .code,
            "ready_required"
        );
        let ready_a = a.seal("ready", &fields(json!({}))).unwrap();
        let opened = b.open(&ready_a).unwrap();
        assert_eq!(opened.kind, "ready");
        assert_eq!(opened.seq, 1);
        assert_eq!(b.recv_seq(), 1);

        // A second ready from the same direction is rejected.
        let duplicate = a.seal("ready", &fields(json!({}))).unwrap();
        assert_eq!(b.open(&duplicate).unwrap_err().code, "unexpected_ready");
        assert_eq!(b.recv_seq(), 1);

        // Normal traffic is accepted after ready on a fresh session.
        let (mut c, mut d) = handshake(&initiator, &responder, "controller", "host");
        let ready_c = c.seal("ready", &fields(json!({}))).unwrap();
        let _ = d.open(&ready_c).unwrap();
        let next = c
            .seal("sessions.list", &fields(json!({"requestId": "r-1"})))
            .unwrap();
        let opened = d.open(&next).unwrap();
        assert_eq!(opened.kind, "sessions.list");
        assert_eq!(opened.seq, 2);
        assert_eq!(
            opened.fields.get("requestId").and_then(|v| v.as_str()),
            Some("r-1")
        );
    }

    #[test]
    fn low_order_public_keys_are_rejected() {
        let identity = Identity::generate();
        let ephemeral = Ephemeral::generate();
        // All-zero point.
        let zero = [0u8; KEY_LEN];
        let error = derive_initiator_keys(
            &identity,
            &ephemeral,
            &zero,
            &ephemeral.public_bytes(),
            "controller",
            "host",
        )
        .err()
        .unwrap();
        assert_eq!(error.code, "low_order_key");

        // RFC 7748 low-order point (order 8).
        let low_order: [u8; KEY_LEN] = [
            0xe0, 0xeb, 0x7a, 0x7c, 0x3b, 0x41, 0xb8, 0xae, 0x16, 0x56, 0xe3, 0xfa, 0xf1, 0x9f,
            0xc4, 0x6a, 0xda, 0x09, 0x8d, 0xeb, 0x9c, 0x32, 0xb1, 0xfd, 0x86, 0x62, 0x05, 0x16,
            0x5f, 0x49, 0xb8, 0x00,
        ];
        let error = derive_responder_keys(
            &identity,
            &ephemeral,
            &low_order,
            &ephemeral.public_bytes(),
            "controller",
            "host",
        )
        .err()
        .unwrap();
        assert_eq!(error.code, "low_order_key");
    }

    #[test]
    fn reserved_fields_and_oversized_payloads_are_rejected() {
        let (initiator, responder) = pair();
        let (mut a, _) = handshake(&initiator, &responder, "controller", "host");
        let _ = a.seal("ready", &fields(json!({}))).unwrap();
        let error = a.seal("x", &fields(json!({"seq": 99}))).err().unwrap();
        assert_eq!(error.code, "reserved_field");
        let big = "a".repeat(MAX_RELAY_PAYLOAD_CHARS);
        let error = a.seal("x", &fields(json!({"text": big}))).err().unwrap();
        assert_eq!(error.code, "payload_too_large");
    }

    #[test]
    fn handshake_messages_round_trip_and_validate_shape() {
        let ephemeral = Ephemeral::generate();
        let payload =
            HandshakeMessage::encode("hs1", "controller", "host", &ephemeral.public_bytes())
                .unwrap();
        let decoded = super::super::protocol::decode_relay_payload(&payload).unwrap();
        let message = HandshakeMessage::parse(&decoded).unwrap();
        assert_eq!(message.t, "hs1");
        assert_eq!(message.v, 1);
        assert_eq!(message.from, "controller");
        assert_eq!(message.to, "host");
        assert_eq!(message.ephemeral, ephemeral.public_key());
    }
}
