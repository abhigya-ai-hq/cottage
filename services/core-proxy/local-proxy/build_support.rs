//! Build-time verification of signed Nitro release pins.
//!
//! The build script uses these helpers to reject placeholder/test keys and
//! invalid signatures before a release binary is produced. Tests include this
//! file directly to cover the negative cases without compiling the binary.

use std::collections::HashSet;
use std::fmt;

use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::de::{MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use sha2::{Digest, Sha256};

/// Public key of the checked-in synthetic test-vector signing seed. It must
/// never anchor a release pin.
pub const TEST_VECTOR_PUBLIC_KEY_HEX: &str =
    "700c955399a5361ad6969e61399fc7786fc4d52979818cbc1a88541f51c35048";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ManifestSignature {
    version: u8,
    algorithm: String,
    key_id: String,
    manifest_sha256: String,
    signature: String,
}

struct StrictJson;

impl<'de> Deserialize<'de> for StrictJson {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_any(StrictJsonVisitor)
    }
}

struct StrictJsonVisitor;

impl<'de> Visitor<'de> for StrictJsonVisitor {
    type Value = StrictJson;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("valid JSON without duplicate object keys")
    }

    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
        Ok(StrictJson)
    }

    fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
        Ok(StrictJson)
    }

    fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
        Ok(StrictJson)
    }

    fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
        Ok(StrictJson)
    }

    fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
        Ok(StrictJson)
    }

    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(StrictJson)
    }

    fn visit_none<E>(self) -> Result<Self::Value, E> {
        Ok(StrictJson)
    }

    fn visit_seq<A>(self, mut sequence: A) -> Result<Self::Value, A::Error>
    where
        A: SeqAccess<'de>,
    {
        while sequence.next_element::<StrictJson>()?.is_some() {}
        Ok(StrictJson)
    }

    fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
    where
        A: MapAccess<'de>,
    {
        let mut seen = HashSet::new();
        while let Some(key) = map.next_key::<String>()? {
            if !seen.insert(key) {
                return Err(serde::de::Error::custom("duplicate object key"));
            }
            let _: StrictJson = map.next_value()?;
        }
        Ok(StrictJson)
    }
}

fn decode_lower_hex_32(value: &str) -> Option<[u8; 32]> {
    if value.len() != 64 {
        return None;
    }
    let bytes = value.as_bytes();
    let mut out = [0u8; 32];
    for (index, slot) in out.iter_mut().enumerate() {
        let high = match bytes[index * 2] {
            b'0'..=b'9' => bytes[index * 2] - b'0',
            b'a'..=b'f' => bytes[index * 2] - b'a' + 10,
            _ => return None,
        };
        let low = match bytes[index * 2 + 1] {
            b'0'..=b'9' => bytes[index * 2 + 1] - b'0',
            b'a'..=b'f' => bytes[index * 2 + 1] - b'a' + 10,
            _ => return None,
        };
        *slot = (high << 4) | low;
    }
    Some(out)
}

fn decode_public_key(input: &[u8]) -> Result<[u8; 32], String> {
    let key = if input.len() == 32 {
        let mut key = [0u8; 32];
        key.copy_from_slice(input);
        key
    } else {
        let text = std::str::from_utf8(input)
            .map_err(|_| "public key file is not 32 raw bytes or UTF-8 text".to_string())?
            .trim();
        if text.is_empty() {
            return Err("public key is empty".to_string());
        }
        if let Some(key) = decode_lower_hex_32(text) {
            key
        } else {
            let decoded = [
                STANDARD.decode(text).ok(),
                STANDARD_NO_PAD.decode(text).ok(),
                URL_SAFE.decode(text).ok(),
                URL_SAFE_NO_PAD.decode(text).ok(),
            ]
            .into_iter()
            .flatten()
            .find(|bytes| bytes.len() == 32)
            .ok_or_else(|| {
                "public key must be 32 raw bytes, standard/base64url base64, or 64 lowercase hex characters".to_string()
            })?;
            let mut key = [0u8; 32];
            key.copy_from_slice(&decoded);
            key
        }
    };
    if key.iter().all(|byte| *byte == 0) {
        return Err("public key must not be all zero".to_string());
    }
    if key
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>()
        == TEST_VECTOR_PUBLIC_KEY_HEX
    {
        return Err(
            "public key is the public test-vector key and cannot anchor a release".to_string(),
        );
    }
    VerifyingKey::from_bytes(&key)
        .map_err(|_| "public key is not a valid Ed25519 point".to_string())?;
    Ok(key)
}

fn valid_key_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 || !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn key_id_has_placeholder_marker(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    lower.contains("placeholder")
        || lower.starts_with("test-only")
        || lower.starts_with("synthetic")
        || lower.starts_with("dev-")
        || lower.ends_with("-dev")
}

/// Verify a non-placeholder release pin at build time.
///
/// Returns the canonical standard base64 encoding of the 32-byte public key
/// embedded for runtime verification.
pub fn validate_release_pin(
    manifest: &str,
    signature_json: &str,
    key_input: &[u8],
) -> Result<String, String> {
    let public_key = decode_public_key(key_input)?;
    let verifying_key = VerifyingKey::from_bytes(&public_key)
        .map_err(|_| "public key is not a valid Ed25519 point".to_string())?;

    serde_json::from_str::<StrictJson>(signature_json)
        .map_err(|_| "signature sidecar is not strict JSON without duplicate keys".to_string())?;
    let parsed: ManifestSignature = serde_json::from_str(signature_json)
        .map_err(|_| "signature sidecar does not match the required schema".to_string())?;
    if parsed.version != 1 {
        return Err("signature sidecar version must be 1".to_string());
    }
    if parsed.algorithm != "ed25519" {
        return Err("signature sidecar algorithm must be ed25519".to_string());
    }
    if !valid_key_id(&parsed.key_id) || key_id_has_placeholder_marker(&parsed.key_id) {
        return Err(
            "signature sidecar key_id is invalid or carries a placeholder/dev marker".to_string(),
        );
    }
    let expected_digest = decode_lower_hex_32(&parsed.manifest_sha256)
        .ok_or_else(|| "signature sidecar manifest_sha256 is invalid".to_string())?;
    let actual_digest = Sha256::digest(manifest.as_bytes());
    if expected_digest.as_slice() != actual_digest.as_slice() {
        return Err(
            "signature sidecar manifest_sha256 does not match the manifest bytes".to_string(),
        );
    }
    let sig = parsed.signature.as_bytes();
    if sig.len() != 88
        || !sig.ends_with(b"==")
        || !sig[..86]
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/'))
    {
        return Err(
            "signature sidecar signature must be 88-character padded standard base64".to_string(),
        );
    }
    let signature_bytes = STANDARD
        .decode(&parsed.signature)
        .map_err(|_| "signature sidecar signature is not valid base64".to_string())?;
    if signature_bytes.len() != 64 {
        return Err("signature sidecar signature must decode to 64 bytes".to_string());
    }
    let signature = Signature::from_slice(&signature_bytes)
        .map_err(|_| "signature sidecar signature has invalid length".to_string())?;
    verifying_key
        .verify_strict(manifest.as_bytes(), &signature)
        .map_err(|_| {
            "manifest signature does not verify with the pinned release public key".to_string()
        })?;
    Ok(STANDARD.encode(public_key))
}
