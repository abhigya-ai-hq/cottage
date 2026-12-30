//! Attestation parsing and verification for the native core proxy client.

use std::collections::{BTreeMap, HashSet};
use std::fmt;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::de::{MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use sha2::{Digest, Sha256};
use time::OffsetDateTime;

use super::client::CoreError;
use super::session::{
    decode_url_fixed, encode_url, CLOCK_SKEW_SECS, ED25519_KEY_LEN, NONCE_LEN, SESSION_ID_LEN,
    VERSION, X25519_KEY_LEN,
};

pub const DEV_MEASUREMENT: &str = "dev-measurement-v1";
pub const DEV_ROOT_VARIABLE: &str = "COTTAGE_DEV_ROOT";
pub const MODE_DEV: &str = "dev";
pub const MODE_NITRO: &str = "nitro";
pub const MODE_OFF: &str = "off";
const REQUIRED_PCRS: [u16; 3] = [0, 1, 2];
/// Public key of the checked-in synthetic test-vector seed. It can never
/// anchor a release pin.
const TEST_VECTOR_PUBLIC_KEY_HEX: &str =
    "700c955399a5361ad6969e61399fc7786fc4d52979818cbc1a88541f51c35048";

fn decode_std(value: &str) -> Result<Vec<u8>, CoreError> {
    STANDARD
        .decode(value.as_bytes())
        .map_err(|_| CoreError::Attestation("base64 document"))
}

/// The identity a verified attestation proves for the running core.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Measurement {
    /// Attestation mode: `dev` or `nitro`.
    pub mode: &'static str,
    /// Human-readable measurement or manifest name.
    pub label: String,
    /// Lowercase SHA-256 digest over the verified measurement, the value the
    /// install pins.
    pub digest: String,
}

/// A verified `/attestation` response.
#[derive(Debug, Clone)]
pub struct VerifiedAttestation {
    pub session_id: Vec<u8>,
    pub session_public_key: Vec<u8>,
    pub measurement: Measurement,
}

#[derive(Debug, Deserialize)]
struct AttestationResponse {
    version: u8,
    mode: String,
    session_id: String,
    session_public_key: String,
    attestation_document: String,
    expires_at: i64,
}

/// The PCRs and release bindings a Nitro build accepts.
#[derive(Debug, Clone, Default)]
pub struct NitroPolicy {
    pub pcrs: BTreeMap<u16, Vec<u8>>,
    pub measurement: String,
    pub source_revision: String,
    pub image_sha256: String,
    pub oci_image_digest: String,
    pub source_tag: String,
    pub build_recipe_sha256: String,
    pub lockfile_hashes: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct NitroManifest {
    version: u8,
    measurement: String,
    placeholder: bool,
    #[serde(default)]
    source_revision: Option<String>,
    #[serde(default)]
    image_sha256: Option<String>,
    #[serde(default)]
    oci_image_digest: Option<String>,
    #[serde(default)]
    source_tag: Option<String>,
    #[serde(default)]
    build_recipe_sha256: Option<String>,
    #[serde(default)]
    lockfile_hashes: Option<BTreeMap<String, String>>,
    pcrs: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ManifestSignature {
    version: u8,
    algorithm: String,
    key_id: String,
    manifest_sha256: String,
    signature: String,
}

fn decode_hex(value: &str) -> Result<Vec<u8>, CoreError> {
    if !value.len().is_multiple_of(2) {
        return Err(CoreError::Attestation("hex"));
    }
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for index in (0..bytes.len()).step_by(2) {
        let high = hex_digit(bytes[index])?;
        let low = hex_digit(bytes[index + 1])?;
        out.push((high << 4) | low);
    }
    Ok(out)
}

fn hex_digit(byte: u8) -> Result<u8, CoreError> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => Err(CoreError::Attestation("hex")),
    }
}

fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn is_lower_hex_exact(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn decode_lower_hex_fixed(value: &str, bytes: usize) -> Result<Vec<u8>, CoreError> {
    if !is_lower_hex_exact(value, bytes * 2) {
        return Err(CoreError::Attestation("manifest hex"));
    }
    decode_hex(value)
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

fn key_id_has_dev_or_test_marker(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    lower.contains("placeholder")
        || lower.starts_with("test-only")
        || lower.starts_with("synthetic")
        || lower.starts_with("dev-")
        || lower.ends_with("-dev")
}

fn valid_source_tag(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("core-proxy-v") else {
        return false;
    };
    let Some(first) = rest.as_bytes().first() else {
        return false;
    };
    first.is_ascii_digit()
        && rest
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'+' | b'-'))
}

fn valid_lockfile_path(value: &str) -> bool {
    if value.is_empty() || value.len() > 256 || value.starts_with('/') || value.ends_with('/') {
        return false;
    }
    value.split('/').all(|segment| {
        let Some(first) = segment.as_bytes().first() else {
            return false;
        };
        (first.is_ascii_alphanumeric() || matches!(first, b'_' | b'+' | b'-'))
            && segment.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'+' | b'-')
            })
    })
}

fn reject_duplicate_json_keys(json: &str) -> Result<(), CoreError> {
    serde_json::from_str::<StrictJson>(json)
        .map(|_| ())
        .map_err(|_| CoreError::Attestation("duplicate or invalid JSON"))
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

impl ManifestSignature {
    fn parse_and_verify(
        manifest_json: &str,
        signature_json: &str,
        release_public_key: &[u8],
    ) -> Result<Self, CoreError> {
        if release_public_key.len() != ED25519_KEY_LEN
            || release_public_key.iter().all(|byte| *byte == 0)
        {
            return Err(CoreError::Attestation("manifest release key"));
        }
        let key_bytes: [u8; ED25519_KEY_LEN] = release_public_key
            .try_into()
            .map_err(|_| CoreError::Attestation("manifest release key"))?;
        let key = VerifyingKey::from_bytes(&key_bytes)
            .map_err(|_| CoreError::Attestation("manifest release key"))?;
        reject_duplicate_json_keys(signature_json)?;
        let parsed: Self = serde_json::from_str(signature_json)
            .map_err(|_| CoreError::Attestation("manifest signature"))?;
        if parsed.version != VERSION {
            return Err(CoreError::Attestation("manifest signature version"));
        }
        if parsed.algorithm != "ed25519" {
            return Err(CoreError::Attestation("manifest signature algorithm"));
        }
        if !valid_key_id(&parsed.key_id) {
            return Err(CoreError::Attestation("manifest signature key id"));
        }
        let expected_digest = decode_lower_hex_fixed(&parsed.manifest_sha256, 32)
            .map_err(|_| CoreError::Attestation("manifest signature hash"))?;
        if expected_digest.as_slice() != Sha256::digest(manifest_json.as_bytes()).as_slice() {
            return Err(CoreError::Attestation("manifest sha256"));
        }
        if parsed.signature.len() != 88 || !parsed.signature.ends_with("==") {
            return Err(CoreError::Attestation("manifest signature"));
        }
        let signature_bytes = decode_std(&parsed.signature)?;
        if signature_bytes.len() != 64 {
            return Err(CoreError::Attestation("manifest signature"));
        }
        let signature = Signature::from_slice(&signature_bytes)
            .map_err(|_| CoreError::Attestation("manifest signature"))?;
        key.verify_strict(manifest_json.as_bytes(), &signature)
            .map_err(|_| CoreError::Attestation("manifest signature"))?;
        Ok(parsed)
    }
}

impl NitroPolicy {
    /// Parse and validate a manifest after its signature was checked. A
    /// placeholder, missing release binding, missing PCR, wrong-length PCR,
    /// uppercase hex, unknown field, or unexpected PCR is rejected.
    fn from_manifest_json(json: &str) -> Result<Self, CoreError> {
        reject_duplicate_json_keys(json)?;
        let manifest: NitroManifest =
            serde_json::from_str(json).map_err(|_| CoreError::Attestation("manifest"))?;
        if manifest.version != VERSION {
            return Err(CoreError::Attestation("manifest version"));
        }
        if manifest.measurement.is_empty() || manifest.measurement.chars().count() > 128 {
            return Err(CoreError::Attestation("manifest measurement"));
        }
        if manifest.placeholder {
            return Err(CoreError::Attestation("manifest placeholder"));
        }
        let source_revision = manifest
            .source_revision
            .as_deref()
            .ok_or(CoreError::Attestation("manifest source revision"))?;
        if !is_lower_hex_exact(source_revision, source_revision.len())
            || !(7..=64).contains(&source_revision.len())
        {
            return Err(CoreError::Attestation("manifest source revision"));
        }
        let image_sha256 = manifest
            .image_sha256
            .as_deref()
            .ok_or(CoreError::Attestation("manifest image digest"))?;
        if !is_lower_hex_exact(image_sha256, 64) {
            return Err(CoreError::Attestation("manifest image digest"));
        }
        let oci_image_digest = manifest
            .oci_image_digest
            .as_deref()
            .ok_or(CoreError::Attestation("manifest oci image digest"))?;
        if !oci_image_digest
            .strip_prefix("sha256:")
            .is_some_and(|digest| is_lower_hex_exact(digest, 64))
        {
            return Err(CoreError::Attestation("manifest oci image digest"));
        }
        let source_tag = manifest
            .source_tag
            .as_deref()
            .ok_or(CoreError::Attestation("manifest source tag"))?;
        if !valid_source_tag(source_tag) {
            return Err(CoreError::Attestation("manifest source tag"));
        }
        let build_recipe_sha256 = manifest
            .build_recipe_sha256
            .as_deref()
            .ok_or(CoreError::Attestation("manifest build recipe"))?;
        if !is_lower_hex_exact(build_recipe_sha256, 64) {
            return Err(CoreError::Attestation("manifest build recipe"));
        }
        let lockfile_hashes = manifest
            .lockfile_hashes
            .as_ref()
            .ok_or(CoreError::Attestation("manifest lockfile hashes"))?;
        if lockfile_hashes.is_empty() {
            return Err(CoreError::Attestation("manifest lockfile hashes"));
        }
        for (path, digest) in lockfile_hashes {
            if !valid_lockfile_path(path) || !is_lower_hex_exact(digest, 64) {
                return Err(CoreError::Attestation("manifest lockfile hashes"));
            }
        }
        if manifest.pcrs.len() != REQUIRED_PCRS.len() {
            return Err(CoreError::Attestation("manifest pcr count"));
        }
        let mut pcrs = BTreeMap::new();
        for index in REQUIRED_PCRS {
            let key = index.to_string();
            let hex = manifest
                .pcrs
                .get(&key)
                .ok_or(CoreError::Attestation("manifest pcr missing"))?;
            let bytes = decode_lower_hex_fixed(hex, 48)
                .map_err(|_| CoreError::Attestation("manifest pcr"))?;
            pcrs.insert(index, bytes);
        }
        Ok(Self {
            pcrs,
            measurement: manifest.measurement,
            source_revision: source_revision.to_string(),
            image_sha256: image_sha256.to_string(),
            oci_image_digest: oci_image_digest.to_string(),
            source_tag: source_tag.to_string(),
            build_recipe_sha256: build_recipe_sha256.to_string(),
            lockfile_hashes: lockfile_hashes.clone(),
        })
    }

    /// Verify the detached signature over the exact manifest bytes with the
    /// pinned release public key, then validate and return the policy.
    pub fn from_signed_manifest_json(
        manifest_json: &str,
        signature_json: &str,
        release_public_key: &[u8],
    ) -> Result<Self, CoreError> {
        ManifestSignature::parse_and_verify(manifest_json, signature_json, release_public_key)?;
        Self::from_manifest_json(manifest_json)
    }
}

/// Decode a pinned release public key from 64 lowercase hex characters.
pub fn decode_release_public_key_hex(value: &str) -> Result<[u8; ED25519_KEY_LEN], CoreError> {
    let bytes = decode_lower_hex_fixed(value.trim(), ED25519_KEY_LEN)
        .map_err(|_| CoreError::Attestation("manifest release key"))?;
    let key: [u8; ED25519_KEY_LEN] = bytes
        .try_into()
        .map_err(|_| CoreError::Attestation("manifest release key"))?;
    if key.iter().all(|byte| *byte == 0) || encode_hex(&key) == TEST_VECTOR_PUBLIC_KEY_HEX {
        return Err(CoreError::Attestation("manifest release key"));
    }
    Ok(key)
}

fn verify_nitro_document(
    document: &[u8],
    expected_nonce: &[u8],
    expected_public_key: &[u8],
    policy: &NitroPolicy,
    now: i64,
) -> Result<(), CoreError> {
    if policy.pcrs.len() != REQUIRED_PCRS.len() {
        return Err(CoreError::Attestation("nitro policy incomplete"));
    }
    let now =
        OffsetDateTime::from_unix_timestamp(now).map_err(|_| CoreError::Attestation("clock"))?;
    let parsed = nitro_attest::UnparsedAttestationDoc::from(document)
        .parse_and_verify(now)
        .map_err(|_| CoreError::Attestation("nitro document"))?;

    let nonce = parsed
        .nonce
        .as_ref()
        .ok_or(CoreError::Attestation("nonce missing"))?;
    if nonce.as_slice() != expected_nonce {
        return Err(CoreError::Attestation("nonce mismatch"));
    }
    let public_key = parsed
        .public_key
        .as_ref()
        .ok_or(CoreError::Attestation("public key missing"))?;
    if public_key.as_slice() != expected_public_key {
        return Err(CoreError::Attestation("session public key mismatch"));
    }
    if let Some(user_data) = parsed.user_data.as_ref() {
        if !user_data.is_empty() {
            return Err(CoreError::Attestation("user data not empty"));
        }
    }
    for (index, want) in &policy.pcrs {
        let have = parsed
            .pcrs
            .get(index)
            .ok_or(CoreError::Attestation("pcr missing"))?;
        if &have.value != want {
            return Err(CoreError::Attestation("pcr mismatch"));
        }
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
struct DevDocument {
    payload: String,
    signature: String,
}

#[derive(Debug, Deserialize)]
struct DevPayload {
    version: u8,
    mode: String,
    nonce: String,
    session_id: String,
    session_public_key: String,
    measurement: String,
    issued_at: i64,
    expires_at: i64,
}

fn verify_dev_document(
    document: &[u8],
    root: &[u8; ED25519_KEY_LEN],
    expected_nonce: &str,
    expected_session_id: &str,
    expected_session_public_key: &str,
    now: i64,
) -> Result<DevPayload, CoreError> {
    let document: DevDocument =
        serde_json::from_slice(document).map_err(|_| CoreError::Attestation("dev document"))?;
    let payload_bytes = decode_std(&document.payload)?;
    let signature_bytes = decode_std(&document.signature)?;
    let signature =
        Signature::from_slice(&signature_bytes).map_err(|_| CoreError::Attestation("signature"))?;
    let key = VerifyingKey::from_bytes(root).map_err(|_| CoreError::Attestation("dev root"))?;
    key.verify_strict(&payload_bytes, &signature)
        .map_err(|_| CoreError::Attestation("signature"))?;

    let payload: DevPayload = serde_json::from_slice(&payload_bytes)
        .map_err(|_| CoreError::Attestation("dev payload"))?;
    if payload.version != VERSION {
        return Err(CoreError::Attestation("dev version"));
    }
    if payload.mode != MODE_DEV {
        return Err(CoreError::Attestation("dev mode"));
    }
    if payload.nonce != expected_nonce {
        return Err(CoreError::Attestation("nonce mismatch"));
    }
    if payload.session_id != expected_session_id {
        return Err(CoreError::Attestation("session id mismatch"));
    }
    if payload.session_public_key != expected_session_public_key {
        return Err(CoreError::Attestation("session public key mismatch"));
    }
    if payload.measurement != DEV_MEASUREMENT {
        return Err(CoreError::Attestation("measurement mismatch"));
    }
    decode_url_fixed(&payload.nonce, NONCE_LEN)
        .map_err(|_| CoreError::Attestation("nonce length"))?;
    decode_url_fixed(&payload.session_id, SESSION_ID_LEN)
        .map_err(|_| CoreError::Attestation("session id length"))?;
    decode_url_fixed(&payload.session_public_key, X25519_KEY_LEN)
        .map_err(|_| CoreError::Attestation("session public key length"))?;
    if now >= payload.expires_at {
        return Err(CoreError::Attestation("expired"));
    }
    if payload.issued_at > now + CLOCK_SKEW_SECS {
        return Err(CoreError::Attestation("not yet valid"));
    }
    Ok(payload)
}

fn parse_dev_root(raw: &str) -> Option<[u8; ED25519_KEY_LEN]> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bytes = decode_url_fixed(trimmed, ED25519_KEY_LEN)
        .or_else(|_| {
            let decoded = STANDARD
                .decode(trimmed.as_bytes())
                .map_err(|_| CoreError::Attestation("dev root"))?;
            if decoded.len() != ED25519_KEY_LEN {
                return Err(CoreError::Attestation("dev root"));
            }
            Ok(decoded)
        })
        .ok()?;
    bytes.try_into().ok()
}

fn measurement_digest(mode: &str, label: &str, pcrs: Option<&BTreeMap<u16, Vec<u8>>>) -> String {
    let mut material = format!("confide/core/v1:measurement:{mode}:{label}\n");
    if let Some(pcrs) = pcrs {
        for index in REQUIRED_PCRS {
            if let Some(value) = pcrs.get(&index) {
                material.push_str(&encode_hex(value));
            }
            material.push('\n');
        }
    }
    encode_hex(&Sha256::digest(material.as_bytes()))
}

/// Raw manifest bytes, detached signature sidecar, and release public key
/// embedded at build time from the tracked pin inputs. No runtime fetch.
const PINNED_MANIFEST_BYTES: &[u8] =
    include_bytes!("../../../services/core-proxy/measurements/nitro-manifest.json");
const PINNED_SIGNATURE_BYTES: &[u8] =
    include_bytes!("../../../services/core-proxy/measurements/nitro-manifest.sig.json");
const PINNED_PUBLIC_KEY_HEX: &str =
    include_str!("../../../services/core-proxy/measurements/release-public-key.hex");

/// The attestation policy of this build. `dev` is only available in debug
/// builds with an out-of-band `COTTAGE_DEV_ROOT`; a release build has no dev
/// root and rejects `dev` attestations. `off` is always rejected.
#[derive(Debug, Clone)]
pub struct Verifier {
    dev_root: Option<[u8; ED25519_KEY_LEN]>,
    nitro: Option<NitroPolicy>,
}

impl Verifier {
    /// Verify explicit pinned artifacts and return the Nitro policy. Shared by
    /// `from_env` and release-configuration tests; every failure maps to a
    /// startup error instead of accepting an unsigned or placeholder manifest.
    pub fn from_pinned_artifacts(
        manifest: &[u8],
        signature_json: &str,
        public_key_hex: &str,
    ) -> Result<NitroPolicy, CoreError> {
        let manifest =
            std::str::from_utf8(manifest).map_err(|_| CoreError::Attestation("manifest utf8"))?;
        let key = decode_release_public_key_hex(public_key_hex)?;
        let signature = ManifestSignature::parse_and_verify(manifest, signature_json, &key)?;
        if key_id_has_dev_or_test_marker(&signature.key_id) {
            return Err(CoreError::Attestation("manifest release key id"));
        }
        NitroPolicy::from_manifest_json(manifest)
    }

    /// Assemble a verifier from an already verified pin. Release
    /// configurations (or an explicit `COTTAGE_RELEASE_BUILD=1`) refuse any
    /// placeholder or invalid pin and never carry a dev root. Debug builds
    /// keep the explicit out-of-band dev root and fail closed for Nitro by
    /// leaving `nitro` empty when the embedded pin is a placeholder or invalid.
    fn from_build_pin(
        pin: Result<NitroPolicy, CoreError>,
        release_profile: bool,
        dev_root: Option<[u8; ED25519_KEY_LEN]>,
    ) -> Result<Self, CoreError> {
        if release_profile {
            return Ok(Self {
                dev_root: None,
                nitro: Some(pin?),
            });
        }
        Ok(Self {
            dev_root,
            nitro: pin.ok(),
        })
    }

    /// Build the policy from build-time pins. The Nitro manifest is compiled
    /// in; no manifest is fetched at runtime. In release builds (or with
    /// `COTTAGE_RELEASE_BUILD=1`) a placeholder, missing, or invalid pin is a
    /// hard error. Debug builds may still select an explicit dev root while
    /// Nitro stays unavailable for the placeholder pin.
    pub fn from_env() -> Result<Self, CoreError> {
        let pin = std::str::from_utf8(PINNED_SIGNATURE_BYTES)
            .map_err(|_| CoreError::Attestation("manifest signature utf8"))
            .and_then(|signature| {
                Self::from_pinned_artifacts(PINNED_MANIFEST_BYTES, signature, PINNED_PUBLIC_KEY_HEX)
            });
        #[cfg(debug_assertions)]
        let dev_root = std::env::var(DEV_ROOT_VARIABLE)
            .ok()
            .and_then(|raw| parse_dev_root(&raw));
        #[cfg(not(debug_assertions))]
        let dev_root = None;
        let release_profile = !cfg!(debug_assertions)
            || std::env::var("COTTAGE_RELEASE_BUILD").is_ok_and(|value| value == "1");
        Self::from_build_pin(pin, release_profile, dev_root)
    }

    /// A dev policy with an explicit root, for tests and debug builds.
    #[cfg(test)]
    pub fn dev(root: [u8; ED25519_KEY_LEN]) -> Self {
        Self {
            dev_root: Some(root),
            nitro: None,
        }
    }

    /// A Nitro policy with an explicit manifest, for tests.
    #[cfg(test)]
    pub fn nitro(policy: NitroPolicy) -> Self {
        Self {
            dev_root: None,
            nitro: Some(policy),
        }
    }

    /// A policy that accepts nothing, to prove fail-closed behavior.
    #[cfg(test)]
    pub fn none() -> Self {
        Self {
            dev_root: None,
            nitro: None,
        }
    }

    /// Verify a raw `/attestation` response body for `requested_nonce`.
    pub fn verify_response(
        &self,
        body: &[u8],
        requested_nonce: &str,
        now: i64,
    ) -> Result<VerifiedAttestation, CoreError> {
        let nonce_raw = decode_url_fixed(requested_nonce, NONCE_LEN)
            .map_err(|_| CoreError::Attestation("requested nonce"))?;
        self.verify_response_parts(body, nonce_raw, now)
    }

    /// Verify a raw response against the raw requested nonce bytes. Public so
    /// tests can exercise the published Nitro fixture, whose nonce is a UUID.
    pub fn verify_response_parts(
        &self,
        body: &[u8],
        nonce_raw: Vec<u8>,
        now: i64,
    ) -> Result<VerifiedAttestation, CoreError> {
        let parsed: AttestationResponse =
            serde_json::from_slice(body).map_err(|_| CoreError::Attestation("response json"))?;
        if parsed.version != VERSION {
            return Err(CoreError::Attestation("response version"));
        }
        let session_id = decode_url_fixed(&parsed.session_id, SESSION_ID_LEN)
            .map_err(|_| CoreError::Attestation("session id"))?;
        let session_public_key = decode_url_fixed(&parsed.session_public_key, X25519_KEY_LEN)
            .map_err(|_| CoreError::Attestation("session public key"))?;
        let document = decode_std(&parsed.attestation_document)?;
        if now >= parsed.expires_at {
            return Err(CoreError::Attestation("expired"));
        }

        match parsed.mode.as_str() {
            MODE_DEV => {
                let root = self
                    .dev_root
                    .as_ref()
                    .ok_or(CoreError::Attestation("dev root unavailable"))?;
                let expected_nonce = encode_url(&nonce_raw);
                let payload = verify_dev_document(
                    &document,
                    root,
                    &expected_nonce,
                    &parsed.session_id,
                    &parsed.session_public_key,
                    now,
                )?;
                let _ = payload.expires_at;
                Ok(VerifiedAttestation {
                    session_id,
                    session_public_key,
                    measurement: Measurement {
                        mode: "dev",
                        label: DEV_MEASUREMENT.to_string(),
                        digest: measurement_digest("dev", DEV_MEASUREMENT, None),
                    },
                })
            }
            MODE_NITRO => {
                let policy = self
                    .nitro
                    .as_ref()
                    .ok_or(CoreError::Attestation("nitro manifest unavailable"))?;
                verify_nitro_document(&document, &nonce_raw, &session_public_key, policy, now)?;
                Ok(VerifiedAttestation {
                    session_id,
                    session_public_key,
                    measurement: Measurement {
                        mode: "nitro",
                        label: policy.measurement.clone(),
                        digest: measurement_digest(
                            "nitro",
                            &policy.measurement,
                            Some(&policy.pcrs),
                        ),
                    },
                })
            }
            MODE_OFF => Err(CoreError::Attestation("off mode rejected")),
            _ => Err(CoreError::Attestation("unknown mode")),
        }
    }
}

/// The nonce request parameter for `/attestation`.
pub fn nonce_parameter(nonce: &[u8; NONCE_LEN]) -> String {
    encode_url(nonce)
}

#[cfg(test)]
mod tests {
    use super::*;

    const DEV_VECTORS: &str =
        include_str!("../../../services/core-proxy/spec/vectors/dev-attestation.json");
    const NITRO_B64: &str =
        include_str!("../../../services/core-proxy/spec/fixtures/nitro-attestation.b64");
    const NITRO_META: &str =
        include_str!("../../../services/core-proxy/spec/fixtures/nitro-attestation.json");
    const PLACEHOLDER_MANIFEST: &str =
        include_str!("../../../services/core-proxy/measurements/nitro-manifest.json");

    #[derive(Deserialize)]
    struct DevVectorDocument {
        document: String,
        issued_at: i64,
        expires_at: i64,
    }

    #[derive(Deserialize)]
    struct DevVectors {
        root_seed_hex: String,
        measurement: String,
        nonce: String,
        session_id: String,
        session_public_key: String,
        valid: DevVectorDocument,
        expired: DevVectorDocument,
        different_measurement: DevVectorDocument,
    }

    #[derive(Deserialize)]
    struct NitroMeta {
        nonce_utf8: String,
        timestamp_ms: i64,
        pcr0: String,
        pcr1: String,
        pcr2: String,
        public_key_b64url: String,
    }

    fn dev_vectors() -> DevVectors {
        serde_json::from_str(DEV_VECTORS).unwrap()
    }

    fn dev_root(vectors: &DevVectors) -> [u8; 32] {
        let bytes = decode_hex(&vectors.root_seed_hex).unwrap();
        let signing = ed25519_dalek::SigningKey::from_bytes(&bytes.try_into().unwrap());
        signing.verifying_key().to_bytes()
    }

    fn dev_response(vectors: &DevVectors, document: &str, expires_at: i64) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "version": 1,
            "mode": "dev",
            "session_id": vectors.session_id,
            "session_public_key": vectors.session_public_key,
            "attestation_document": document,
            "expires_at": expires_at,
        }))
        .unwrap()
    }

    #[test]
    fn dev_vector_verifies() {
        let vectors = dev_vectors();
        let verifier = Verifier::dev(dev_root(&vectors));
        let now = vectors.valid.issued_at + 1;
        let verified = verifier
            .verify_response(
                &dev_response(&vectors, &vectors.valid.document, vectors.valid.expires_at),
                &vectors.nonce,
                now,
            )
            .expect("the published dev vector verifies");
        assert_eq!(verified.session_id.len(), SESSION_ID_LEN);
        assert_eq!(verified.session_public_key.len(), X25519_KEY_LEN);
        assert_eq!(verified.measurement.label, vectors.measurement);
        assert_eq!(verified.measurement.mode, "dev");
        assert_eq!(verified.measurement.digest.len(), 64);
        assert_eq!(
            verified.measurement.digest,
            "9de67c93a324374048dbde177590a1f34c765b51740f7afdc7e77ddaa7acb677"
        );
    }

    #[test]
    fn dev_vector_rejects_wrong_nonce_key_id_and_bad_signature() {
        let vectors = dev_vectors();
        let verifier = Verifier::dev(dev_root(&vectors));
        let now = vectors.valid.issued_at + 1;
        let body = dev_response(&vectors, &vectors.valid.document, vectors.valid.expires_at);

        let wrong_nonce = encode_url(&[9u8; NONCE_LEN]);
        assert!(verifier.verify_response(&body, &wrong_nonce, now).is_err());

        let wrong = encode_url(&[3u8; X25519_KEY_LEN]);
        let mut response: serde_json::Value = serde_json::from_slice(&body).unwrap();
        response["session_public_key"] = serde_json::json!(wrong);
        assert!(verifier
            .verify_response(&serde_json::to_vec(&response).unwrap(), &vectors.nonce, now)
            .is_err());

        let mut response: serde_json::Value = serde_json::from_slice(&body).unwrap();
        response["session_id"] = serde_json::json!(encode_url(&[4u8; SESSION_ID_LEN]));
        assert!(verifier
            .verify_response(&serde_json::to_vec(&response).unwrap(), &vectors.nonce, now)
            .is_err());

        let mut raw = decode_std(&vectors.valid.document).unwrap();
        let last = raw.len() - 2;
        raw[last] ^= 0x01;
        let bad_doc = STANDARD.encode(&raw);
        assert!(verifier
            .verify_response(
                &dev_response(&vectors, &bad_doc, vectors.valid.expires_at),
                &vectors.nonce,
                now
            )
            .is_err());

        // Without a dev root the same response fails closed.
        assert!(Verifier::none()
            .verify_response(&body, &vectors.nonce, now)
            .is_err());
    }

    #[test]
    fn dev_vector_rejects_expiry_and_wrong_measurement() {
        let vectors = dev_vectors();
        let verifier = Verifier::dev(dev_root(&vectors));
        let valid = dev_response(&vectors, &vectors.valid.document, vectors.valid.expires_at);
        // One second before expiry is still valid.
        assert!(verifier
            .verify_response(&valid, &vectors.nonce, vectors.valid.expires_at - 1)
            .is_ok());
        // At and after expires_at is rejected with no grace skew.
        assert!(verifier
            .verify_response(&valid, &vectors.nonce, vectors.valid.expires_at)
            .is_err());
        assert!(verifier
            .verify_response(&valid, &vectors.nonce, vectors.valid.expires_at + 1)
            .is_err());
        let expired = dev_response(
            &vectors,
            &vectors.expired.document,
            vectors.expired.expires_at,
        );
        assert!(verifier
            .verify_response(&expired, &vectors.nonce, vectors.expired.expires_at)
            .is_err());
        assert!(verifier
            .verify_response(&expired, &vectors.nonce, vectors.expired.expires_at + 1)
            .is_err());

        let different = vectors.different_measurement.issued_at + 1;
        assert!(verifier
            .verify_response(
                &dev_response(
                    &vectors,
                    &vectors.different_measurement.document,
                    vectors.different_measurement.expires_at
                ),
                &vectors.nonce,
                different
            )
            .is_err());
    }

    #[test]
    fn off_mode_is_always_rejected() {
        let vectors = dev_vectors();
        let now = vectors.valid.issued_at + 1;
        let mut response: serde_json::Value = serde_json::from_slice(&dev_response(
            &vectors,
            &vectors.valid.document,
            vectors.valid.expires_at,
        ))
        .unwrap();
        response["mode"] = serde_json::json!("off");
        assert!(Verifier::dev(dev_root(&vectors))
            .verify_response(&serde_json::to_vec(&response).unwrap(), &vectors.nonce, now)
            .is_err());
    }

    fn fixture_policy(meta: &NitroMeta) -> NitroPolicy {
        let mut pcrs = BTreeMap::new();
        for (index, hex) in [(0u16, &meta.pcr0), (1, &meta.pcr1), (2, &meta.pcr2)] {
            let digest = decode_hex(hex).unwrap();
            assert_eq!(digest.len(), 48);
            pcrs.insert(index, digest);
        }
        NitroPolicy {
            pcrs,
            measurement: "fixture".to_string(),
            ..NitroPolicy::default()
        }
    }

    fn fixture_response(body_pk: &str, now: i64) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "version": 1,
            "mode": "nitro",
            "session_id": encode_url(&[7u8; SESSION_ID_LEN]),
            "session_public_key": body_pk,
            "attestation_document": NITRO_B64.trim(),
            "expires_at": now + 300,
        }))
        .unwrap()
    }

    #[test]
    fn nitro_fixture_verifies_at_its_timestamp() {
        let meta: NitroMeta = serde_json::from_str(NITRO_META).unwrap();
        let now = meta.timestamp_ms / 1000;
        let verifier = Verifier::nitro(fixture_policy(&meta));
        let verified = verifier
            .verify_response_parts(
                &fixture_response(&meta.public_key_b64url, now),
                meta.nonce_utf8.as_bytes().to_vec(),
                now,
            )
            .expect("the real Nitro fixture verifies");
        assert_eq!(verified.measurement.mode, "nitro");
        assert_eq!(verified.measurement.label, "fixture");
        assert_eq!(verified.session_public_key.len(), 32);
        // The public key in the response and the nonce are both bound.
        assert!(verifier
            .verify_response_parts(
                &fixture_response(&encode_url(&[1u8; 32]), now),
                meta.nonce_utf8.as_bytes().to_vec(),
                now,
            )
            .is_err());
        assert!(verifier
            .verify_response_parts(
                &fixture_response(&meta.public_key_b64url, now),
                b"wrong-nonce".to_vec(),
                now,
            )
            .is_err());
    }

    #[test]
    fn nitro_fixture_rejects_tampering_wrong_pcr_and_expiry() {
        let meta: NitroMeta = serde_json::from_str(NITRO_META).unwrap();
        let now = meta.timestamp_ms / 1000;
        let document = decode_std(NITRO_B64.trim()).unwrap();
        let nonce = meta.nonce_utf8.as_bytes();
        let public_key = decode_url_fixed(&meta.public_key_b64url, 32).unwrap();

        let mut tampered = document.clone();
        let last = tampered.len() - 3;
        tampered[last] ^= 0x80;
        let policy = fixture_policy(&meta);
        assert!(verify_nitro_document(&tampered, nonce, &public_key, &policy, now).is_err());

        let mut wrong_pcr = fixture_policy(&meta);
        wrong_pcr.pcrs.insert(0, vec![0u8; 48]);
        assert!(verify_nitro_document(&document, nonce, &public_key, &wrong_pcr, now).is_err());

        let later = now + 365 * 24 * 60 * 60;
        assert!(verify_nitro_document(&document, nonce, &public_key, &policy, later).is_err());

        // The response is not valid at its expires_at boundary either.
        let verifier = Verifier::nitro(fixture_policy(&meta));
        assert!(verifier
            .verify_response_parts(
                &fixture_response(&meta.public_key_b64url, now),
                nonce.to_vec(),
                now + 300
            )
            .is_err());

        // The compiled-in placeholder pin never verifies anything.
        assert!(NitroPolicy::from_manifest_json(PLACEHOLDER_MANIFEST).is_err());
        // The placeholder build never gets a Nitro policy. Debug builds may
        // still carry an explicit dev root; release configurations must fail.
        if cfg!(debug_assertions)
            && std::env::var("COTTAGE_RELEASE_BUILD").ok().as_deref() != Some("1")
        {
            assert!(Verifier::from_env()
                .expect("debug placeholder verifier")
                .nitro
                .is_none());
        } else {
            assert!(Verifier::from_env().is_err());
        }
        let empty = Verifier::nitro(NitroPolicy::default());
        assert!(empty
            .verify_response_parts(
                &fixture_response(&meta.public_key_b64url, now),
                nonce.to_vec(),
                now
            )
            .is_err());
    }

    const TEST_MANIFEST: &[u8] = include_bytes!(
        "../../../services/core-proxy/measurements/test-vectors/nitro-manifest.test-release.json"
    );
    const TEST_SIGNATURE: &str = include_str!(
        "../../../services/core-proxy/measurements/test-vectors/nitro-manifest.test-release.sig.json"
    );
    const TEST_PUBLIC_KEY: &str = include_str!(
        "../../../services/core-proxy/measurements/test-vectors/test-release-public-key.hex"
    );

    fn release_manifest_json() -> String {
        let source = "0123456789abcdef0123456789abcdef01234567";
        let image = "cd".repeat(32);
        let oci = "ef".repeat(32);
        let recipe = "12".repeat(32);
        let lock = "34".repeat(32);
        let pcr = "ab".repeat(48);
        format!(
            r#"{{"version":1,"measurement":"m","placeholder":false,"source_revision":"{source}","image_sha256":"{image}","oci_image_digest":"sha256:{oci}","source_tag":"core-proxy-v0.1.0","build_recipe_sha256":"{recipe}","lockfile_hashes":{{"bun.lock":"{lock}"}},"pcrs":{{"0":"{pcr}","1":"{pcr}","2":"{pcr}"}}}}"#
        )
    }

    fn sign_manifest_with_key(
        manifest: &str,
        seed: [u8; ED25519_KEY_LEN],
        key_id: &str,
    ) -> (String, String) {
        let key = ed25519_dalek::SigningKey::from_bytes(&seed);
        use ed25519_dalek::Signer as _;
        let signature = key.sign(manifest.as_bytes());
        let signature_json = format!(
            r#"{{"version":1,"algorithm":"ed25519","key_id":"{key_id}","manifest_sha256":"{}","signature":"{}"}}"#,
            encode_hex(&Sha256::digest(manifest.as_bytes())),
            STANDARD.encode(signature.to_bytes())
        );
        (signature_json, encode_hex(key.verifying_key().as_bytes()))
    }

    fn signature_for(manifest: &str) -> String {
        let seed = decode_hex(
            include_str!(
                "../../../services/core-proxy/measurements/test-vectors/test-signing-seed.hex"
            )
            .trim(),
        )
        .unwrap();
        sign_manifest_with_key(
            manifest,
            seed.try_into().unwrap(),
            "test-only-synthetic-key",
        )
        .0
    }

    fn fresh_synthetic_release_key() -> ([u8; ED25519_KEY_LEN], String) {
        loop {
            let mut seed = [0u8; ED25519_KEY_LEN];
            getrandom::fill(&mut seed).expect("test key material");
            let public = ed25519_dalek::SigningKey::from_bytes(&seed)
                .verifying_key()
                .to_bytes();
            let public_hex = encode_hex(&public);
            if public_hex != TEST_VECTOR_PUBLIC_KEY_HEX && public_hex != "0".repeat(64) {
                return (seed, public_hex);
            }
        }
    }

    #[test]
    fn manifest_requires_three_full_pcrs_and_rejects_placeholder() {
        assert!(NitroPolicy::from_manifest_json("{}").is_err());
        let placeholder = r#"{"version":1,"measurement":"m","placeholder":true,"pcrs":{}}"#;
        assert!(NitroPolicy::from_manifest_json(placeholder).is_err());
        let good = release_manifest_json();
        let policy = NitroPolicy::from_manifest_json(&good).unwrap();
        assert_eq!(policy.pcrs.len(), 3);
        assert_eq!(policy.measurement, "m");
        assert_eq!(policy.source_revision.len(), 40);
        assert_eq!(
            policy.oci_image_digest,
            format!("sha256:{}", "ef".repeat(32))
        );
        assert_eq!(policy.lockfile_hashes.len(), 1);
    }

    #[test]
    fn pinned_artifacts_verify_the_shared_synthetic_vector() {
        let manifest = std::str::from_utf8(TEST_MANIFEST).unwrap();
        let test_key = decode_lower_hex_fixed(TEST_PUBLIC_KEY.trim(), ED25519_KEY_LEN).unwrap();
        let policy = NitroPolicy::from_signed_manifest_json(manifest, TEST_SIGNATURE, &test_key)
            .expect("synthetic signed vector verifies");
        assert_eq!(policy.measurement, "synthetic-test-release");
        assert_eq!(policy.source_tag, "core-proxy-v0.1.0");
        assert_eq!(
            policy.source_revision,
            "0123456789abcdef0123456789abcdef01234567"
        );
        assert_eq!(policy.lockfile_hashes.len(), 2);

        // The release path refuses the public test-vector key even with a
        // valid signature and a non-placeholder manifest.
        assert!(
            Verifier::from_pinned_artifacts(TEST_MANIFEST, TEST_SIGNATURE, TEST_PUBLIC_KEY)
                .is_err()
        );

        // Exact bytes, not parsed JSON, are signed: trailing space fails.
        let padded = format!("{manifest} ");
        assert!(
            NitroPolicy::from_signed_manifest_json(&padded, TEST_SIGNATURE, &test_key).is_err()
        );
        // Wrong key, tampered signature, and non-hex or zero key fail closed.
        let wrong_key = "1".repeat(64);
        assert!(
            Verifier::from_pinned_artifacts(TEST_MANIFEST, TEST_SIGNATURE, &wrong_key).is_err()
        );
        assert!(
            Verifier::from_pinned_artifacts(TEST_MANIFEST, TEST_SIGNATURE, &"0".repeat(64))
                .is_err()
        );
        assert!(Verifier::from_pinned_artifacts(TEST_MANIFEST, TEST_SIGNATURE, "not-hex").is_err());
        let marker = "\"signature\": \"";
        let sig_start = TEST_SIGNATURE.find(marker).expect("signature field") + marker.len();
        let mut bad_sig = TEST_SIGNATURE.to_string();
        let flip = if bad_sig.as_bytes()[sig_start] == b'A' {
            "B"
        } else {
            "A"
        };
        bad_sig.replace_range(sig_start..sig_start + 1, flip);
        assert!(NitroPolicy::from_signed_manifest_json(manifest, &bad_sig, &test_key).is_err());
        // A validly signed placeholder is still refused.
        let placeholder = PLACEHOLDER_MANIFEST;
        let placeholder_sig = signature_for(placeholder);
        assert!(
            NitroPolicy::from_signed_manifest_json(placeholder, &placeholder_sig, &test_key)
                .is_err()
        );
        // Tracked release pin files are placeholders and never verify.
        if cfg!(debug_assertions)
            && std::env::var("COTTAGE_RELEASE_BUILD").ok().as_deref() != Some("1")
        {
            assert!(Verifier::from_env()
                .expect("debug placeholder verifier")
                .nitro
                .is_none());
        } else {
            assert!(Verifier::from_env().is_err());
        }
    }

    #[test]
    fn debug_placeholder_keeps_dev_root_and_refuses_nitro() {
        let root = [7u8; ED25519_KEY_LEN];
        let verifier = Verifier::from_build_pin(
            Err(CoreError::Attestation("placeholder pin")),
            false,
            Some(root),
        )
        .expect("debug placeholder still builds a dev verifier");
        assert_eq!(verifier.dev_root, Some(root));
        assert!(verifier.nitro.is_none());
        assert!(verifier
            .verify_response_parts(b"{}", vec![1u8; NONCE_LEN], 0)
            .is_err());
    }

    #[test]
    fn release_configuration_rejects_placeholder_bad_signature_bad_key_and_test_markers() {
        let tracked_signature = std::str::from_utf8(PINNED_SIGNATURE_BYTES).unwrap();
        let placeholder_pin = Verifier::from_pinned_artifacts(
            PINNED_MANIFEST_BYTES,
            tracked_signature,
            PINNED_PUBLIC_KEY_HEX,
        );
        assert!(placeholder_pin.is_err());
        assert!(Verifier::from_build_pin(placeholder_pin, true, Some([7u8; 32])).is_err());

        // The publicly known test-vector key is refused even with its valid
        // signed manifest.
        let test_vector_pin =
            Verifier::from_pinned_artifacts(TEST_MANIFEST, TEST_SIGNATURE, TEST_PUBLIC_KEY);
        assert!(test_vector_pin.is_err());
        assert!(Verifier::from_build_pin(test_vector_pin, true, None).is_err());

        let manifest = release_manifest_json();
        let (seed, public_key) = fresh_synthetic_release_key();
        let (good_signature, _) = sign_manifest_with_key(&manifest, seed, "release-2026-01");

        // Test/dev key_id markers are refused even with a fresh key.
        for marker in [
            "test-only-release",
            "synthetic-release",
            "dev-local",
            "release-dev",
            "placeholder-key",
        ] {
            let (signature, _) = sign_manifest_with_key(&manifest, seed, marker);
            assert!(
                Verifier::from_pinned_artifacts(manifest.as_bytes(), &signature, &public_key)
                    .is_err(),
                "accepted test key_id {marker}"
            );
        }

        let marker = "\"signature\":\"";
        let sig_start = good_signature.find(marker).expect("signature field") + marker.len();
        let mut bad_signature = good_signature.clone();
        let flip = if bad_signature.as_bytes()[sig_start] == b'A' {
            "B"
        } else {
            "A"
        };
        bad_signature.replace_range(sig_start..sig_start + 1, flip);
        let bad_signature_pin =
            Verifier::from_pinned_artifacts(manifest.as_bytes(), &bad_signature, &public_key);
        assert!(bad_signature_pin.is_err());
        assert!(Verifier::from_build_pin(bad_signature_pin, true, None).is_err());

        for bad_key in ["0".repeat(64), "1".repeat(64), "not-hex".to_string()] {
            let pin =
                Verifier::from_pinned_artifacts(manifest.as_bytes(), &good_signature, &bad_key);
            assert!(pin.is_err());
            assert!(Verifier::from_build_pin(pin, true, None).is_err());
        }

        // Release configuration accepts a fresh non-test synthetic key and
        // refuses to retain a dev root.
        let good_pin =
            Verifier::from_pinned_artifacts(manifest.as_bytes(), &good_signature, &public_key)
                .expect("fresh synthetic release key verifies");
        let release = Verifier::from_build_pin(Ok(good_pin), true, Some([7u8; 32]))
            .expect("synthetic release key accepted in release configuration");
        assert!(release.dev_root.is_none());
        assert!(release.nitro.is_some());
    }

    const RELEASE_ENV_CHILD: &str = "COTTAGE_LANE13_RELEASE_ENV_CHILD";

    #[test]
    fn from_env_release_env_flag_rejects_placeholder_pin_in_subprocess() {
        if std::env::var(RELEASE_ENV_CHILD).ok().as_deref() == Some("1") {
            return;
        }
        let exe = std::env::current_exe().expect("test binary path");
        let output = std::process::Command::new(exe)
            .arg("--exact")
            .arg("core_proxy::attestation::tests::from_env_release_env_flag_child")
            .arg("--nocapture")
            .env(RELEASE_ENV_CHILD, "1")
            .env("COTTAGE_RELEASE_BUILD", "1")
            .output()
            .expect("run child test");
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "child failed: {stdout}\n{stderr}");
        assert!(
            stdout.contains("1 passed"),
            "child test did not run: {stdout}\n{stderr}"
        );
    }

    #[test]
    fn from_env_release_env_flag_child() {
        if std::env::var(RELEASE_ENV_CHILD).ok().as_deref() != Some("1") {
            return;
        }
        assert_eq!(
            std::env::var("COTTAGE_RELEASE_BUILD").ok().as_deref(),
            Some("1")
        );
        let error = Verifier::from_env().expect_err("release profile must reject placeholder pin");
        match error {
            CoreError::Attestation(reason) => {
                assert!(
                    reason.contains("manifest") || reason.contains("key"),
                    "unexpected release error: {reason}"
                );
            }
            other => panic!("unexpected release error: {other:?}"),
        }
    }

    #[test]
    fn manifest_rejects_missing_bindings_bad_hex_and_duplicate_keys() {
        let base = release_manifest_json();
        let source = "0123456789abcdef0123456789abcdef01234567";
        let pcr = "ab".repeat(48);
        let cases = [
            base.replace(&format!(r#""source_revision":"{source}","#), ""),
            base.replace(&format!(r#""image_sha256":"{}","#, "cd".repeat(32)), ""),
            base.replace(
                &format!(r#""oci_image_digest":"sha256:{}","#, "ef".repeat(32)),
                "",
            ),
            base.replace("sha256:", ""),
            base.replace(&"ef".repeat(32), &"EF".repeat(32)),
            base.replace(r#""source_tag":"core-proxy-v0.1.0","#, ""),
            base.replace("core-proxy-v0.1.0", "v0.1.0"),
            base.replace(
                &format!(r#""build_recipe_sha256":"{}","#, "12".repeat(32)),
                "",
            ),
            base.replace(&"12".repeat(32), &"AB".repeat(32)),
            base.replace(
                &format!(r#""lockfile_hashes":{{"bun.lock":"{}"}},"#, "34".repeat(32)),
                r#""lockfile_hashes":{},"#,
            ),
            base.replace(r#""bun.lock":"#, r#""../bun.lock":"#),
            base.replace(&"34".repeat(32), &"34".repeat(31)),
            base.replace(&pcr, &pcr.to_uppercase()),
            base.replace(&pcr, &pcr[..94]),
            base.replace(r#""2":"#, r#""3":"#),
            base.replace(r#""2":"#, r#""9":"#),
            base.replace(r#""version":1"#, r#""version":2"#),
            base.replace("}", r#","extra":true}"#),
            base.replacen(r#""version":1"#, r#""version":1,"version":1"#, 1),
            base.replacen(
                &format!(r#""2":"{pcr}""#),
                &format!(r#""2":"{pcr}","2":"{pcr}""#),
                1,
            ),
        ];
        for case in cases {
            assert!(
                NitroPolicy::from_manifest_json(&case).is_err(),
                "accepted {case}"
            );
        }
    }
}
