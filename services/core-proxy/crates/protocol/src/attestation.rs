//! Attestation: the response shape, the dev document, and the Nitro document.
//!
//! A caller fetches `/attestation`, parses [`AttestationResponse`], checks the
//! bindings, and then runs either [`verify_dev_document`] or
//! [`verify_nitro_document`] against the policy of its build. A failure is
//! fatal for the request.

use std::collections::{BTreeMap, HashSet};
use std::fmt;

use ed25519_dalek::{Signature, VerifyingKey};
use serde::de::{MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};
use time::OffsetDateTime;

use crate::b64;
use crate::{
    Error, Result, CLOCK_SKEW_SECS, ED25519_KEY_LEN, MODE_DEV, MODE_NITRO, NONCE_LEN,
    SESSION_ID_LEN, VERSION, X25519_KEY_LEN,
};

/// The JSON served by `GET /attestation`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AttestationResponse {
    /// Protocol version, must be 1.
    pub version: u8,
    /// Build mode of the core: `dev`, `nitro`, or `off`.
    pub mode: String,
    /// base64url session id, 16 bytes.
    pub session_id: String,
    /// base64url X25519 public key, 32 bytes.
    pub session_public_key: String,
    /// base64 attestation document.
    pub attestation_document: String,
    /// Unix seconds after which the response is invalid.
    pub expires_at: i64,
}

/// Decoded, length-checked fields of an [`AttestationResponse`].
#[derive(Debug, Clone)]
pub struct Bindings {
    /// Raw session id bytes.
    pub session_id: Vec<u8>,
    /// Raw X25519 public key bytes.
    pub session_public_key: Vec<u8>,
    /// Raw attestation document bytes.
    pub document: Vec<u8>,
    /// Unix seconds after which the response is invalid.
    pub expires_at: i64,
}

impl AttestationResponse {
    /// Parse the response body.
    pub fn parse(body: &[u8]) -> Result<Self> {
        let parsed: Self = serde_json::from_slice(body).map_err(|_| Error::Json("attestation"))?;
        if parsed.version != VERSION {
            return Err(Error::UnsupportedMode("attestation version"));
        }
        Ok(parsed)
    }

    /// Decode and length-check the encoded fields.
    pub fn bindings(&self) -> Result<Bindings> {
        Ok(Bindings {
            session_id: b64::decode_url_fixed(&self.session_id, SESSION_ID_LEN)?,
            session_public_key: b64::decode_url_fixed(&self.session_public_key, X25519_KEY_LEN)?,
            document: b64::decode_std(&self.attestation_document)?,
            expires_at: self.expires_at,
        })
    }

    /// Require a specific mode string.
    pub fn require_mode(&self, mode: &str) -> Result<()> {
        if self.mode == mode {
            return Ok(());
        }
        Err(Error::UnsupportedMode("attestation mode"))
    }

    /// Require the response to be unexpired at `now`.
    pub fn require_fresh(&self, now: i64, skew_secs: i64) -> Result<()> {
        if self.expires_at <= now - skew_secs {
            return Err(Error::Expired("attestation"));
        }
        Ok(())
    }
}

/// The signed payload of a dev attestation document.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DevPayload {
    /// Protocol version, must be 1.
    pub version: u8,
    /// Mode, must be `dev`.
    pub mode: String,
    /// base64url nonce the caller requested.
    pub nonce: String,
    /// base64url session id.
    pub session_id: String,
    /// base64url X25519 session key.
    pub session_public_key: String,
    /// Measurement of the running image.
    pub measurement: String,
    /// Unix seconds the document was issued.
    pub issued_at: i64,
    /// Unix seconds after which the document is invalid.
    pub expires_at: i64,
}

/// The unsigned wrapper of a dev attestation document.
#[derive(Debug, Serialize, Deserialize)]
struct DevDocument {
    payload: String,
    signature: String,
}

/// What a dev verifier must be given, out of band.
#[derive(Debug, Clone)]
pub struct DevPolicy {
    /// Ed25519 root public key, 32 raw bytes. No default.
    pub root_public_key: Vec<u8>,
    /// The measurement the build accepts.
    pub measurement: String,
    /// How far the clock may be off, in seconds.
    pub max_skew_secs: i64,
}

impl DevPolicy {
    /// Build a policy from a base64url or base64 root and a measurement.
    pub fn new(root_public_key: &str, measurement: &str) -> Result<Self> {
        let raw = b64::decode_url_fixed(root_public_key, ED25519_KEY_LEN)
            .or_else(|_| b64::decode_std(root_public_key))?;
        if raw.len() != ED25519_KEY_LEN {
            return Err(Error::Length {
                field: "dev root",
                want: ED25519_KEY_LEN,
                got: raw.len(),
            });
        }
        Ok(Self {
            root_public_key: raw,
            measurement: measurement.to_string(),
            max_skew_secs: CLOCK_SKEW_SECS,
        })
    }
}

/// What the caller asked for and expects the dev document to bind to.
#[derive(Debug, Clone)]
pub struct DevExpected<'a> {
    /// base64url nonce that was sent to `/attestation`.
    pub nonce: &'a str,
    /// base64url session id from the response.
    pub session_id: &'a str,
    /// base64url session public key from the response.
    pub session_public_key: &'a str,
}

/// Verify a dev attestation document and return its payload.
pub fn verify_dev_document(
    document: &[u8],
    policy: &DevPolicy,
    expected: &DevExpected<'_>,
    now: i64,
) -> Result<DevPayload> {
    if policy.root_public_key.len() != ED25519_KEY_LEN {
        return Err(Error::Attestation("dev root"));
    }
    let document: DevDocument =
        serde_json::from_slice(document).map_err(|_| Error::Json("dev document"))?;
    let payload_bytes = b64::decode_std(&document.payload)?;
    let signature_bytes = b64::decode_std(&document.signature)?;
    let signature = Signature::from_slice(&signature_bytes).map_err(|_| Error::Signature)?;
    let key_bytes: [u8; ED25519_KEY_LEN] = policy
        .root_public_key
        .as_slice()
        .try_into()
        .map_err(|_| Error::Attestation("dev root"))?;
    let key = VerifyingKey::from_bytes(&key_bytes).map_err(|_| Error::Attestation("dev root"))?;
    key.verify_strict(&payload_bytes, &signature)
        .map_err(|_| Error::Signature)?;

    let payload: DevPayload =
        serde_json::from_slice(&payload_bytes).map_err(|_| Error::Json("dev payload"))?;

    if payload.version != VERSION {
        return Err(Error::Attestation("dev version"));
    }
    if payload.mode != MODE_DEV {
        return Err(Error::Attestation("dev mode"));
    }
    if payload.nonce != expected.nonce {
        return Err(Error::Mismatch("nonce"));
    }
    if payload.session_id != expected.session_id {
        return Err(Error::Mismatch("session id"));
    }
    if payload.session_public_key != expected.session_public_key {
        return Err(Error::Mismatch("session public key"));
    }
    if payload.measurement != policy.measurement {
        return Err(Error::Attestation("measurement"));
    }
    b64::decode_url_fixed(&payload.nonce, NONCE_LEN)?;
    b64::decode_url_fixed(&payload.session_id, SESSION_ID_LEN)?;
    b64::decode_url_fixed(&payload.session_public_key, X25519_KEY_LEN)?;
    if payload.expires_at <= now - policy.max_skew_secs {
        return Err(Error::Expired("dev attestation"));
    }
    if payload.issued_at > now + policy.max_skew_secs {
        return Err(Error::NotYetValid("dev attestation"));
    }
    Ok(payload)
}

/// The PCR values a Nitro build accepts.
#[derive(Debug, Clone, Default)]
pub struct NitroPolicy {
    /// PCR index to expected digest.
    pub pcrs: BTreeMap<u16, Vec<u8>>,
    /// The measurement id this manifest describes, for logs.
    pub measurement: String,
    /// Git revision the measured image was built from.
    pub source_revision: String,
    /// SHA-256 digest of the enclave image (EIF) the PCRs describe.
    pub image_sha256: String,
    /// OCI registry digest of the measured core proxy image (`sha256:<hex>`).
    /// Binds only the core image; local-proxy and gateway digests are recorded
    /// separately and never compared with this field.
    pub oci_image_digest: String,
    /// Exact proxy release tag.
    pub source_tag: String,
    /// SHA-256 digest of the build recipe inputs.
    pub build_recipe_sha256: String,
    /// Repository-relative lockfile paths to lowercase hex SHA-256 digests.
    pub lockfile_hashes: BTreeMap<String, String>,
}

/// Facts returned by a successful Nitro verification.
#[derive(Debug, Clone)]
pub struct NitroFacts {
    /// NSM module id, e.g. an instance and enclave id.
    pub module_id: String,
    /// Signed timestamp of the document, in Unix seconds.
    pub timestamp: i64,
    /// Verified PCRs.
    pub pcrs: BTreeMap<u16, Vec<u8>>,
}

/// The release measurement manifest.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NitroManifest {
    /// Manifest schema version.
    pub version: u8,
    /// Human-readable measurement id.
    pub measurement: String,
    /// True for the in-repo placeholder, which trusts nothing.
    pub placeholder: bool,
    /// Git revision the enclave image was built from.
    #[serde(default)]
    pub source_revision: Option<String>,
    /// SHA-256 digest of the enclave image the PCRs describe.
    #[serde(default)]
    pub image_sha256: Option<String>,
    /// OCI registry digest of the measured core proxy image
    /// (`sha256:<64 lowercase hex>`). Binds only the core image; local-proxy
    /// and gateway digests are recorded separately and never compared with
    /// this field.
    #[serde(default)]
    pub oci_image_digest: Option<String>,
    /// Exact proxy release tag.
    #[serde(default)]
    pub source_tag: Option<String>,
    /// SHA-256 digest of the build recipe inputs.
    #[serde(default)]
    pub build_recipe_sha256: Option<String>,
    /// Repository-relative lockfile paths to their SHA-256 digests.
    #[serde(default)]
    pub lockfile_hashes: Option<BTreeMap<String, String>>,
    /// PCR index (as a decimal string) to lowercase hex digest.
    pub pcrs: BTreeMap<String, String>,
}

/// The detached Ed25519 signature sidecar for the raw manifest bytes.
///
/// The signature is over the exact manifest file bytes, never normalized JSON.
/// `manifest_sha256` is the SHA-256 of those same bytes and binds the published
/// payload to the signature.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ManifestSignature {
    /// Signature schema version, must be 1.
    pub version: u8,
    /// Signature algorithm, must be `ed25519`.
    pub algorithm: String,
    /// Identifier of the release signing key, for rotation.
    pub key_id: String,
    /// Lowercase hex SHA-256 of the exact manifest file bytes.
    pub manifest_sha256: String,
    /// Standard base64 of the 64-byte Ed25519 signature over the exact manifest bytes.
    pub signature: String,
}

/// PCR indices a release must pin.
pub const REQUIRED_PCRS: [u16; 3] = [0, 1, 2];

impl ManifestSignature {
    /// Parse and verify the detached signature sidecar over `manifest_json`.
    ///
    /// Verifies the sidecar shape, the SHA-256 binding to the exact manifest
    /// bytes, and the Ed25519 signature with the pinned 32-byte release public
    /// key. A wrong-length or all-zero public key fails closed.
    pub fn parse_and_verify(
        manifest_json: &str,
        signature_json: &str,
        release_public_key: &[u8],
    ) -> Result<Self> {
        if release_public_key.len() != ED25519_KEY_LEN {
            return Err(Error::Attestation("manifest release key length"));
        }
        if release_public_key.iter().all(|byte| *byte == 0) {
            return Err(Error::Attestation("manifest release key"));
        }
        let key_bytes: [u8; ED25519_KEY_LEN] = release_public_key
            .try_into()
            .map_err(|_| Error::Attestation("manifest release key length"))?;
        let key = VerifyingKey::from_bytes(&key_bytes)
            .map_err(|_| Error::Attestation("manifest release key"))?;

        reject_duplicate_json_keys(signature_json, "manifest signature")?;
        let parsed: Self =
            serde_json::from_str(signature_json).map_err(|_| Error::Json("manifest signature"))?;
        if parsed.version != VERSION {
            return Err(Error::Attestation("manifest signature version"));
        }
        if parsed.algorithm != "ed25519" {
            return Err(Error::Attestation("manifest signature algorithm"));
        }
        if !valid_key_id(&parsed.key_id) {
            return Err(Error::Attestation("manifest signature key id"));
        }
        let expected_digest = decode_lower_hex_fixed(&parsed.manifest_sha256, 32)
            .map_err(|_| Error::Attestation("manifest signature hash"))?;
        let actual_digest = Sha256::digest(manifest_json.as_bytes());
        if expected_digest.as_slice() != actual_digest.as_slice() {
            return Err(Error::Mismatch("manifest sha256"));
        }
        if !valid_padded_signature(&parsed.signature) {
            return Err(Error::Signature);
        }
        let signature_bytes = b64::decode_std(&parsed.signature)?;
        let signature = Signature::from_slice(&signature_bytes).map_err(|_| Error::Signature)?;
        key.verify_strict(manifest_json.as_bytes(), &signature)
            .map_err(|_| Error::Signature)?;
        Ok(parsed)
    }
}

impl NitroPolicy {
    /// Parse and validate the build-time manifest payload.
    ///
    /// A placeholder, a missing release binding field, a missing or extra PCR,
    /// a digest of the wrong length or case, an invalid hex string, or an
    /// empty or overlong measurement id is an error: a build without a real
    /// manifest must not verify anything. Validation of `oci_image_digest` is
    /// format-only and cannot identify which image the digest belongs to;
    /// release core-image binding is enforced by the release image check.
    /// Callers verifying a build policy use
    /// [`Self::from_signed_manifest_json`] so the raw bytes are signature
    /// checked first.
    fn parse_unsigned_manifest_json(json: &str) -> Result<Self> {
        reject_duplicate_json_keys(json, "nitro manifest")?;
        let manifest: NitroManifest =
            serde_json::from_str(json).map_err(|_| Error::Json("nitro manifest"))?;
        if manifest.version != VERSION {
            return Err(Error::Attestation("manifest version"));
        }
        if manifest.measurement.is_empty() || manifest.measurement.chars().count() > 128 {
            return Err(Error::Attestation("manifest measurement"));
        }
        if manifest.placeholder {
            return Err(Error::Attestation("manifest is a placeholder"));
        }
        let source_revision = manifest
            .source_revision
            .as_deref()
            .ok_or(Error::Attestation("manifest source revision missing"))?;
        if !valid_source_revision(source_revision) {
            return Err(Error::Attestation("manifest source revision"));
        }
        let image_sha256 = manifest
            .image_sha256
            .as_deref()
            .ok_or(Error::Attestation("manifest image digest missing"))?;
        if !is_lower_hex_exact(image_sha256, 32) {
            return Err(Error::Attestation("manifest image digest"));
        }
        let oci_image_digest = manifest
            .oci_image_digest
            .as_deref()
            .ok_or(Error::Attestation("manifest oci image digest missing"))?;
        if !valid_oci_image_digest(oci_image_digest) {
            return Err(Error::Attestation("manifest oci image digest"));
        }
        let source_tag = manifest
            .source_tag
            .as_deref()
            .ok_or(Error::Attestation("manifest source tag missing"))?;
        if !valid_source_tag(source_tag) {
            return Err(Error::Attestation("manifest source tag"));
        }
        let build_recipe_sha256 = manifest
            .build_recipe_sha256
            .as_deref()
            .ok_or(Error::Attestation("manifest build recipe digest missing"))?;
        if !is_lower_hex_exact(build_recipe_sha256, 32) {
            return Err(Error::Attestation("manifest build recipe digest"));
        }
        let lockfile_hashes = manifest
            .lockfile_hashes
            .as_ref()
            .ok_or(Error::Attestation("manifest lockfile hashes missing"))?;
        if lockfile_hashes.is_empty() {
            return Err(Error::Attestation("manifest lockfile hashes empty"));
        }
        for (path, digest) in lockfile_hashes {
            if !valid_lockfile_path(path) {
                return Err(Error::Attestation("manifest lockfile path"));
            }
            if !is_lower_hex_exact(digest, 32) {
                return Err(Error::Attestation("manifest lockfile digest"));
            }
        }
        if manifest.pcrs.len() != REQUIRED_PCRS.len() {
            return Err(Error::Attestation("manifest pcr count"));
        }
        let mut pcrs = BTreeMap::new();
        for index in REQUIRED_PCRS {
            let key = index.to_string();
            let hex = manifest
                .pcrs
                .get(&key)
                .ok_or(Error::Attestation("manifest pcr missing"))?;
            let bytes = decode_lower_hex_fixed(hex, 48)?;
            pcrs.insert(index, bytes);
        }
        for index in manifest.pcrs.keys() {
            if *index != "0" && *index != "1" && *index != "2" {
                return Err(Error::Attestation("manifest pcr unexpected"));
            }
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

    /// Parse and verify a detached signed manifest, then return its policy.
    ///
    /// The signature must cover the exact raw manifest bytes and verify with
    /// `release_public_key`. Placeholder manifests are rejected even when the
    /// signature is valid. This is the verification path production Nitro
    /// builds must use.
    pub fn from_signed_manifest_json(
        manifest_json: &str,
        signature_json: &str,
        release_public_key: &[u8],
    ) -> Result<Self> {
        ManifestSignature::parse_and_verify(manifest_json, signature_json, release_public_key)?;
        Self::parse_unsigned_manifest_json(manifest_json)
    }
}

/// Reject duplicate object keys at every nesting level before serde parses a
/// manifest or signature. Serde structs reject duplicate named fields, but a
/// map field such as `pcrs` would otherwise keep the last duplicate value.
fn reject_duplicate_json_keys(json: &str, field: &'static str) -> Result<()> {
    serde_json::from_str::<StrictJson>(json)
        .map(|_| ())
        .map_err(|_| Error::Json(field))
}

struct StrictJson;

impl<'de> Deserialize<'de> for StrictJson {
    fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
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

    fn visit_bool<E>(self, _: bool) -> std::result::Result<Self::Value, E> {
        Ok(StrictJson)
    }

    fn visit_i64<E>(self, _: i64) -> std::result::Result<Self::Value, E> {
        Ok(StrictJson)
    }

    fn visit_u64<E>(self, _: u64) -> std::result::Result<Self::Value, E> {
        Ok(StrictJson)
    }

    fn visit_f64<E>(self, _: f64) -> std::result::Result<Self::Value, E> {
        Ok(StrictJson)
    }

    fn visit_str<E>(self, _: &str) -> std::result::Result<Self::Value, E> {
        Ok(StrictJson)
    }

    fn visit_unit<E>(self) -> std::result::Result<Self::Value, E> {
        Ok(StrictJson)
    }

    fn visit_none<E>(self) -> std::result::Result<Self::Value, E> {
        Ok(StrictJson)
    }

    fn visit_seq<A>(self, mut sequence: A) -> std::result::Result<Self::Value, A::Error>
    where
        A: SeqAccess<'de>,
    {
        while sequence.next_element::<StrictJson>()?.is_some() {}
        Ok(StrictJson)
    }

    fn visit_map<A>(self, mut map: A) -> std::result::Result<Self::Value, A::Error>
    where
        A: MapAccess<'de>,
    {
        let mut seen = HashSet::new();
        while let Some(key) = map.next_key::<String>()? {
            if !seen.insert(key) {
                return Err(<A::Error as serde::de::Error>::custom(
                    "duplicate object key",
                ));
            }
            let _: StrictJson = map.next_value()?;
        }
        Ok(StrictJson)
    }
}

fn valid_padded_signature(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 88
        && bytes.ends_with(b"==")
        && bytes[..86]
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/'))
}

fn valid_key_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn valid_source_revision(value: &str) -> bool {
    (7..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn is_lower_hex_exact(value: &str, bytes: usize) -> bool {
    value.len() == bytes * 2
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

/// Validates the manifest format only; a digest string cannot identify which
/// image it belongs to. Release core-image binding is checked by the release
/// image verification script.
fn valid_oci_image_digest(value: &str) -> bool {
    value
        .strip_prefix("sha256:")
        .is_some_and(|digest| is_lower_hex_exact(digest, 32))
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

fn decode_lower_hex_fixed(value: &str, bytes: usize) -> Result<Vec<u8>> {
    if !is_lower_hex_exact(value, bytes) {
        return Err(Error::Attestation("manifest hex length"));
    }
    decode_hex(value)
}

fn decode_hex(value: &str) -> Result<Vec<u8>> {
    if !value.len().is_multiple_of(2) {
        return Err(Error::Encoding("hex"));
    }
    let mut out = Vec::with_capacity(value.len() / 2);
    let bytes = value.as_bytes();
    for index in (0..bytes.len()).step_by(2) {
        let high = hex_digit(bytes[index])?;
        let low = hex_digit(bytes[index + 1])?;
        out.push((high << 4) | low);
    }
    Ok(out)
}

fn hex_digit(byte: u8) -> Result<u8> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => Err(Error::Encoding("hex")),
    }
}

/// Verify a base64 COSE Sign1 Nitro document against `policy`.
///
/// `now` is the clock the certificate validity is evaluated at. A caller MUST
/// pass the current time in production; tests pass a timestamp inside the
/// document's certificate validity.
pub fn verify_nitro_document(
    document: &[u8],
    expected_nonce: &[u8],
    expected_public_key: &[u8],
    policy: &NitroPolicy,
    now: i64,
) -> Result<NitroFacts> {
    if policy.pcrs.len() != REQUIRED_PCRS.len() {
        return Err(Error::Attestation("nitro policy incomplete"));
    }
    let now = OffsetDateTime::from_unix_timestamp(now).map_err(|_| Error::Attestation("clock"))?;
    let parsed = nitro_attest::UnparsedAttestationDoc::from(document)
        .parse_and_verify(now)
        .map_err(|_| Error::Attestation("nitro document"))?;

    let nonce = parsed
        .nonce
        .as_ref()
        .ok_or(Error::Attestation("nonce missing"))?;
    if nonce.as_slice() != expected_nonce {
        return Err(Error::Mismatch("nonce"));
    }
    let public_key = parsed
        .public_key
        .as_ref()
        .ok_or(Error::Attestation("public key missing"))?;
    if public_key.as_slice() != expected_public_key {
        return Err(Error::Mismatch("session public key"));
    }
    if let Some(user_data) = parsed.user_data.as_ref() {
        if !user_data.is_empty() {
            return Err(Error::Attestation("user data must be empty"));
        }
    }

    let mut pcrs = BTreeMap::new();
    for (index, want) in &policy.pcrs {
        let have = parsed
            .pcrs
            .get(index)
            .ok_or(Error::Attestation("pcr missing"))?;
        if &have.value != want {
            return Err(Error::Attestation("pcr mismatch"));
        }
        pcrs.insert(*index, have.value.clone());
    }

    Ok(NitroFacts {
        module_id: parsed.module_id,
        timestamp: parsed.timestamp.unix_timestamp(),
        pcrs,
    })
}

/// Require that a Nitro response carries the `nitro` mode.
pub fn require_nitro_mode(response: &AttestationResponse) -> Result<()> {
    if response.mode != MODE_NITRO {
        return Err(Error::UnsupportedMode("attestation mode"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::Signer as _;

    const VECTORS: &str = include_str!("../../../spec/vectors/dev-attestation.json");
    const NITRO: &str = include_str!("../../../spec/fixtures/nitro-attestation.b64");
    const NITRO_META: &str = include_str!("../../../spec/fixtures/nitro-attestation.json");

    #[derive(Deserialize)]
    struct DevVectors {
        root_public_key_b64: String,
        measurement: String,
        nonce: String,
        session_id: String,
        session_public_key: String,
        #[serde(rename = "valid")]
        valid: DevVectorDocument,
        #[serde(rename = "expired")]
        expired: DevVectorDocument,
        #[serde(rename = "different_measurement")]
        different_measurement: DevVectorDocument,
    }

    #[derive(Deserialize)]
    struct DevVectorDocument {
        document: String,
        issued_at: i64,
        expires_at: i64,
    }

    fn vectors() -> DevVectors {
        serde_json::from_str(VECTORS).unwrap()
    }

    fn expected<'a>(vectors: &'a DevVectors) -> DevExpected<'a> {
        DevExpected {
            nonce: &vectors.nonce,
            session_id: &vectors.session_id,
            session_public_key: &vectors.session_public_key,
        }
    }

    fn policy(vectors: &DevVectors) -> DevPolicy {
        DevPolicy::new(&vectors.root_public_key_b64, &vectors.measurement).unwrap()
    }

    fn document(b64_document: &str) -> Vec<u8> {
        b64::decode_std(b64_document).unwrap()
    }

    #[test]
    fn dev_vector_verifies() {
        let vectors = vectors();
        let now = vectors.valid.issued_at + 1;
        let payload = verify_dev_document(
            &document(&vectors.valid.document),
            &policy(&vectors),
            &expected(&vectors),
            now,
        )
        .unwrap();
        assert_eq!(payload.measurement, vectors.measurement);
        assert_eq!(payload.expires_at, vectors.valid.expires_at);
    }

    #[test]
    fn dev_vector_rejects_a_bad_signature() {
        let vectors = vectors();
        let mut raw = document(&vectors.valid.document);
        let last = raw.len() - 2;
        raw[last] ^= 0x01;
        let now = vectors.valid.issued_at + 1;
        assert!(matches!(
            verify_dev_document(&raw, &policy(&vectors), &expected(&vectors), now),
            Err(Error::Signature) | Err(Error::Json(_)) | Err(Error::Encoding(_))
        ));
    }

    #[test]
    fn dev_vector_rejects_a_wrong_nonce() {
        let vectors = vectors();
        let now = vectors.valid.issued_at + 1;
        let wrong = b64::encode_url(&[9u8; NONCE_LEN]);
        let expected = DevExpected {
            nonce: &wrong,
            session_id: &vectors.session_id,
            session_public_key: &vectors.session_public_key,
        };
        assert!(matches!(
            verify_dev_document(
                &document(&vectors.valid.document),
                &policy(&vectors),
                &expected,
                now
            ),
            Err(Error::Mismatch("nonce"))
        ));
    }

    #[test]
    fn dev_vector_rejects_a_wrong_session_key() {
        let vectors = vectors();
        let now = vectors.valid.issued_at + 1;
        let wrong = b64::encode_url(&[3u8; X25519_KEY_LEN]);
        let expected = DevExpected {
            nonce: &vectors.nonce,
            session_id: &vectors.session_id,
            session_public_key: &wrong,
        };
        assert!(matches!(
            verify_dev_document(
                &document(&vectors.valid.document),
                &policy(&vectors),
                &expected,
                now
            ),
            Err(Error::Mismatch("session public key"))
        ));
    }

    #[test]
    fn dev_vector_rejects_a_wrong_session_id() {
        let vectors = vectors();
        let now = vectors.valid.issued_at + 1;
        let wrong = b64::encode_url(&[4u8; SESSION_ID_LEN]);
        let expected = DevExpected {
            nonce: &vectors.nonce,
            session_id: &wrong,
            session_public_key: &vectors.session_public_key,
        };
        assert!(matches!(
            verify_dev_document(
                &document(&vectors.valid.document),
                &policy(&vectors),
                &expected,
                now
            ),
            Err(Error::Mismatch("session id"))
        ));
    }

    #[test]
    fn dev_vector_rejects_expiry() {
        let vectors = vectors();
        let now = vectors.valid.expires_at + CLOCK_SKEW_SECS + 1;
        assert!(matches!(
            verify_dev_document(
                &document(&vectors.valid.document),
                &policy(&vectors),
                &expected(&vectors),
                now
            ),
            Err(Error::Expired(_))
        ));
        let already = vectors.expired.expires_at + CLOCK_SKEW_SECS + 1;
        assert!(matches!(
            verify_dev_document(
                &document(&vectors.expired.document),
                &policy(&vectors),
                &expected(&vectors),
                already
            ),
            Err(Error::Expired(_))
        ));
    }

    #[test]
    fn dev_vector_rejects_a_wrong_measurement() {
        let vectors = vectors();
        let now = vectors.different_measurement.issued_at + 1;
        assert!(matches!(
            verify_dev_document(
                &document(&vectors.different_measurement.document),
                &policy(&vectors),
                &expected(&vectors),
                now
            ),
            Err(Error::Attestation("measurement"))
        ));
    }

    #[test]
    fn dev_policy_requires_a_root() {
        assert!(DevPolicy::new("", "dev-measurement-v1").is_err());
        assert!(DevPolicy::new(&b64::encode_url(&[0u8; 31]), "dev-measurement-v1").is_err());
        assert!(DevPolicy::new(&b64::encode_url(&[0u8; 32]), "dev-measurement-v1").is_ok());
    }

    #[derive(Deserialize)]
    struct NitroMeta {
        nonce_utf8: String,
        timestamp_ms: i64,
        pcr0: String,
        pcr1: String,
        pcr2: String,
        nonce_b64url: String,
        public_key_b64url: String,
    }

    /// The policy pinned from the fixture file, not from the document under
    /// test.
    ///
    /// Pinning the expected values in `spec/fixtures/nitro-attestation.json`
    /// keeps the test honest: a verifier that derived its expectations from the
    /// document would accept any document.
    fn nitro_policy_for(meta: &NitroMeta) -> (NitroPolicy, Vec<u8>, Vec<u8>) {
        let mut pcrs = BTreeMap::new();
        for (index, expected) in [(0u16, &meta.pcr0), (1, &meta.pcr1), (2, &meta.pcr2)] {
            let digest = decode_hex(expected).expect("fixture pcr is hex");
            assert_eq!(digest.len(), 48);
            pcrs.insert(index, digest);
        }
        let policy = NitroPolicy {
            pcrs,
            measurement: "fixture".to_string(),
            ..NitroPolicy::default()
        };
        let nonce = b64::decode_url(&meta.nonce_b64url).expect("fixture nonce");
        let public_key = b64::decode_url(&meta.public_key_b64url).expect("fixture public key");
        (policy, nonce, public_key)
    }

    #[test]
    fn nitro_fixture_verifies_at_its_timestamp() {
        let meta: NitroMeta = serde_json::from_str(NITRO_META).unwrap();
        let document = document(NITRO.trim());
        let now = meta.timestamp_ms / 1000;
        let (policy, nonce, public_key) = nitro_policy_for(&meta);
        assert_eq!(policy.pcrs.len(), 3);

        // The document's own nonce is the UTF-8 UUID, not the binary form.
        assert_eq!(nonce, meta.nonce_utf8.as_bytes());
        let facts = verify_nitro_document(&document, &nonce, &public_key, &policy, now).unwrap();
        assert_eq!(facts.timestamp, now);
        assert!(!facts.module_id.is_empty());
    }

    #[test]
    fn nitro_fixture_rejects_a_tampered_document() {
        let meta: NitroMeta = serde_json::from_str(NITRO_META).unwrap();
        let mut document = document(NITRO.trim());
        let now = meta.timestamp_ms / 1000;
        let (policy, nonce, public_key) = nitro_policy_for(&meta);
        let last = document.len() - 3;
        document[last] ^= 0x80;
        assert!(verify_nitro_document(&document, &nonce, &public_key, &policy, now).is_err());
    }

    #[test]
    fn nitro_fixture_rejects_a_wrong_nonce_and_pcr() {
        let meta: NitroMeta = serde_json::from_str(NITRO_META).unwrap();
        let document = document(NITRO.trim());
        let now = meta.timestamp_ms / 1000;
        let (mut policy, nonce, public_key) = nitro_policy_for(&meta);
        assert!(verify_nitro_document(&document, b"wrong", &public_key, &policy, now).is_err());
        policy.pcrs.insert(0, vec![0u8; 48]);
        assert!(verify_nitro_document(&document, &nonce, &public_key, &policy, now).is_err());
    }

    #[test]
    fn nitro_fixture_is_rejected_after_its_certificates_expire() {
        let meta: NitroMeta = serde_json::from_str(NITRO_META).unwrap();
        let document = document(NITRO.trim());
        let now = meta.timestamp_ms / 1000;
        let (policy, nonce, public_key) = nitro_policy_for(&meta);
        let later = now + 365 * 24 * 60 * 60;
        assert!(verify_nitro_document(&document, &nonce, &public_key, &policy, later).is_err());
    }

    #[test]
    fn manifest_must_pin_three_pcrs() {
        assert!(NitroPolicy::parse_unsigned_manifest_json("{}").is_err());
        let placeholder = r#"{"version":1,"measurement":"m","placeholder":true,"pcrs":{}}"#;
        assert!(NitroPolicy::parse_unsigned_manifest_json(placeholder).is_err());
        let short = release_manifest_json().replace(&"ab".repeat(48), "00");
        assert!(NitroPolicy::parse_unsigned_manifest_json(&short).is_err());
        let good = release_manifest_json();
        let policy = NitroPolicy::parse_unsigned_manifest_json(&good).unwrap();
        assert_eq!(policy.pcrs.len(), 3);
        assert_eq!(policy.measurement, "release");
        assert_eq!(
            policy.source_revision,
            "0123456789abcdef0123456789abcdef01234567"
        );
        assert_eq!(
            policy.oci_image_digest,
            format!("sha256:{}", "ef".repeat(32))
        );
        assert_eq!(policy.lockfile_hashes.len(), 1);
    }

    fn test_signing_key() -> ed25519_dalek::SigningKey {
        let mut seed = [0u8; 32];
        getrandom::fill(&mut seed).unwrap();
        ed25519_dalek::SigningKey::from_bytes(&seed)
    }

    fn release_manifest_json() -> String {
        let source = "0123456789abcdef0123456789abcdef01234567";
        let image = "cd".repeat(32);
        let oci = "ef".repeat(32);
        let recipe = "12".repeat(32);
        let lockfile = "34".repeat(32);
        let pcr = "ab".repeat(48);
        format!(
            r#"{{"version":1,"measurement":"release","placeholder":false,"source_revision":"{source}","image_sha256":"{image}","oci_image_digest":"sha256:{oci}","source_tag":"core-proxy-v0.1.0","build_recipe_sha256":"{recipe}","lockfile_hashes":{{"bun.lock":"{lockfile}"}},"pcrs":{{"0":"{pcr}","1":"{pcr}","2":"{pcr}"}}}}"#
        )
    }

    fn signature_json(manifest: &str, key: &ed25519_dalek::SigningKey, key_id: &str) -> String {
        let digest = Sha256::digest(manifest.as_bytes());
        let signature = key.sign(manifest.as_bytes());
        format!(
            r#"{{"version":1,"algorithm":"ed25519","key_id":"{key_id}","manifest_sha256":"{}","signature":"{}"}}"#,
            hex_lower(&digest),
            b64::encode_std(&signature.to_bytes())
        )
    }

    fn hex_lower(bytes: &[u8]) -> String {
        let mut out = String::with_capacity(bytes.len() * 2);
        for byte in bytes {
            use std::fmt::Write as _;
            write!(&mut out, "{byte:02x}").unwrap();
        }
        out
    }

    #[test]
    fn signed_manifest_verifies() {
        let key = test_signing_key();
        let manifest = release_manifest_json();
        let signature = signature_json(&manifest, &key, "release-2026-01");
        let policy = NitroPolicy::from_signed_manifest_json(
            &manifest,
            &signature,
            key.verifying_key().as_bytes(),
        )
        .unwrap();
        assert_eq!(policy.measurement, "release");
        assert_eq!(policy.pcrs.len(), 3);
        assert_eq!(policy.source_tag, "core-proxy-v0.1.0");
        assert_eq!(policy.build_recipe_sha256, "12".repeat(32));
        let parsed = ManifestSignature::parse_and_verify(
            &manifest,
            &signature,
            key.verifying_key().as_bytes(),
        )
        .unwrap();
        assert_eq!(parsed.key_id, "release-2026-01");
    }

    #[test]
    fn signed_manifest_rejects_tampered_bytes() {
        let key = test_signing_key();
        let manifest = release_manifest_json();
        let signature = signature_json(&manifest, &key, "release-2026-01");
        let tampered = manifest.replace("\"release\"", "\"releasf\"");
        assert!(NitroPolicy::from_signed_manifest_json(
            &tampered,
            &signature,
            key.verifying_key().as_bytes()
        )
        .is_err());
        // Whitespace change alters the signed bytes even though JSON is equal.
        let padded = format!("{manifest}\n");
        assert!(NitroPolicy::from_signed_manifest_json(
            &padded,
            &signature,
            key.verifying_key().as_bytes()
        )
        .is_err());
        // A validly signed manifest with a duplicate key is still rejected.
        let duplicate = manifest.replacen(r#""version":1"#, r#""version":1,"version":1"#, 1);
        let duplicate_signature = signature_json(&duplicate, &key, "release-2026-01");
        assert!(NitroPolicy::from_signed_manifest_json(
            &duplicate,
            &duplicate_signature,
            key.verifying_key().as_bytes()
        )
        .is_err());
    }

    #[test]
    fn signed_manifest_rejects_wrong_key_and_zero_key() {
        let key = test_signing_key();
        let other = test_signing_key();
        let manifest = release_manifest_json();
        let signature = signature_json(&manifest, &key, "release-2026-01");
        assert!(NitroPolicy::from_signed_manifest_json(
            &manifest,
            &signature,
            other.verifying_key().as_bytes()
        )
        .is_err());
        assert!(NitroPolicy::from_signed_manifest_json(&manifest, &signature, &[]).is_err());
        assert!(NitroPolicy::from_signed_manifest_json(&manifest, &signature, &[0u8; 32]).is_err());
        assert!(NitroPolicy::from_signed_manifest_json(&manifest, &signature, &[1u8; 31]).is_err());
    }

    #[test]
    fn signed_manifest_rejects_wrong_manifest_sha256() {
        let key = test_signing_key();
        let manifest = release_manifest_json();
        let signature = signature_json(&manifest, &key, "release-2026-01");
        let wrong = signature.replace(
            &hex_lower(&Sha256::digest(manifest.as_bytes())),
            &"00".repeat(32),
        );
        assert!(NitroPolicy::from_signed_manifest_json(
            &manifest,
            &wrong,
            key.verifying_key().as_bytes()
        )
        .is_err());
    }

    #[test]
    fn signed_manifest_rejects_a_validly_signed_placeholder() {
        let key = test_signing_key();
        let placeholder =
            r#"{"version":1,"measurement":"unreleased-placeholder","placeholder":true,"pcrs":{}}"#;
        let signature = signature_json(placeholder, &key, "release-2026-01");
        assert!(NitroPolicy::from_signed_manifest_json(
            placeholder,
            &signature,
            key.verifying_key().as_bytes()
        )
        .is_err());
    }

    #[test]
    fn signature_rejects_malformed_and_extra_fields() {
        let key = test_signing_key();
        let manifest = release_manifest_json();
        let signature = signature_json(&manifest, &key, "release-2026-01");
        let verifying_key = key.verifying_key();
        let key_bytes = verifying_key.as_bytes();
        assert!(NitroPolicy::from_signed_manifest_json(&manifest, "{}", key_bytes).is_err());
        assert!(NitroPolicy::from_signed_manifest_json(&manifest, "not json", key_bytes).is_err());
        let extra = signature.replacen('{', r#"{"extra":true,"#, 1);
        assert!(NitroPolicy::from_signed_manifest_json(&manifest, &extra, key_bytes).is_err());
        let bad_version = signature.replace(r#""version":1"#, r#""version":2"#);
        assert!(
            NitroPolicy::from_signed_manifest_json(&manifest, &bad_version, key_bytes).is_err()
        );
        let bad_algorithm = signature.replace("ed25519", "rsa");
        assert!(
            NitroPolicy::from_signed_manifest_json(&manifest, &bad_algorithm, key_bytes).is_err()
        );
        for bad_key_id in ["", "-bad", "has space", &"a".repeat(65)] {
            let bad = signature.replace("release-2026-01", bad_key_id);
            assert!(NitroPolicy::from_signed_manifest_json(&manifest, &bad, key_bytes).is_err());
        }
        let bad_hash = signature.replace("\"manifest_sha256\":\"", "\"manifest_sha256\":\"00");
        assert!(NitroPolicy::from_signed_manifest_json(&manifest, &bad_hash, key_bytes).is_err());
        let bad_signature = signature.replace(
            &b64::encode_std(&key.sign(manifest.as_bytes()).to_bytes()),
            "!!!",
        );
        assert!(
            NitroPolicy::from_signed_manifest_json(&manifest, &bad_signature, key_bytes).is_err()
        );
        let signed = b64::encode_std(&key.sign(manifest.as_bytes()).to_bytes());
        let short_signature = signature.replace(&signed, &b64::encode_std(&[1u8; 63]));
        assert!(
            NitroPolicy::from_signed_manifest_json(&manifest, &short_signature, key_bytes).is_err()
        );
        for bad_shape in [
            signed.trim_end_matches("==").to_string(),
            format!("{signed}="),
            format!("{}\n", signed.trim_end_matches("==")),
            format!("!{}", &signed[1..]),
        ] {
            let bad = signature.replace(&signed, &bad_shape);
            assert!(
                NitroPolicy::from_signed_manifest_json(&manifest, &bad, key_bytes).is_err(),
                "signature shape should be strict padded base64: {bad_shape:?}"
            );
        }
        let duplicate_algorithm = signature.replacen(
            r#""algorithm":"ed25519""#,
            r#""algorithm":"ed25519","algorithm":"ed25519""#,
            1,
        );
        assert!(
            NitroPolicy::from_signed_manifest_json(&manifest, &duplicate_algorithm, key_bytes)
                .is_err()
        );
    }

    #[test]
    fn manifest_rejects_missing_release_fields_and_bad_pcrs() {
        let source = "0123456789abcdef0123456789abcdef01234567";
        let image = "cd".repeat(32);
        let pcr = "ab".repeat(48);
        let base = release_manifest_json();
        let cases = [
            base.replace(&format!(r#""source_revision":"{source}","#), ""),
            base.replace(&format!(r#""image_sha256":"{image}","#), ""),
            base.replace(
                &format!(r#""oci_image_digest":"sha256:{}","#, "ef".repeat(32)),
                "",
            ),
            base.replace(&format!("sha256:{}", "ef".repeat(32)), &"ef".repeat(32)),
            base.replace(
                &format!("sha256:{}", "ef".repeat(32)),
                &format!("sha256:{}", "EF".repeat(32)),
            ),
            base.replace(r#""source_tag":"core-proxy-v0.1.0","#, ""),
            base.replace("core-proxy-v0.1.0", "v0.1.0"),
            base.replace(
                &format!(r#""build_recipe_sha256":"{}","#, "12".repeat(32)),
                "",
            ),
            base.replace(&"12".repeat(32), &"zz".repeat(32)),
            base.replace(
                &format!(r#""lockfile_hashes":{{"bun.lock":"{}"}},"#, "34".repeat(32)),
                "",
            ),
            base.replace(r#""bun.lock":"#, r#""../bun.lock":"#),
            base.replace(&"34".repeat(32), &"34".repeat(31)),
            base.replace(
                &format!(r#""lockfile_hashes":{{"bun.lock":"{}"}},"#, "34".repeat(32)),
                r#""lockfile_hashes":{},"#,
            ),
            base.replace(source, "abc123"),
            base.replace(source, &source.to_uppercase()),
            base.replace(&image, &"zz".repeat(32)),
            base.replace(&image, &image[..62]),
            base.replace(&pcr, &pcr.to_uppercase()),
            base.replace(&pcr, &pcr[..94]),
            base.replace(r#""2":"#, r#""3":"#),
            base.replace(r#""2":"#, r#""9":"#),
            base.replace(r#""measurement":"release""#, r#""measurement":""#),
            base.replace(
                r#""measurement":"release""#,
                &format!(r#""measurement":"{}""#, "x".repeat(129)),
            ),
            base.replace(r#""version":1"#, r#""version":2"#),
            base.replace("}", r#","extra":true}"#),
            base.replacen(r#""version":1"#, r#""version":1,"version":1"#, 1),
            base.replacen(
                &format!(r#""2":"{pcr}""#),
                &format!(r#""2":"{pcr}","2":"{pcr}""#),
                1,
            ),
            base.replacen(
                &format!(r#""0":"{pcr}""#),
                &format!(r#""0":"{pcr}","0":"{}""#, "00".repeat(48)),
                1,
            ),
        ];
        for case in cases {
            assert!(
                NitroPolicy::parse_unsigned_manifest_json(&case).is_err(),
                "accepted {case}"
            );
        }
        // Extra PCR alongside the required three.
        let with_extra = base.replacen(
            r#""pcrs":{"0":"#,
            &format!(r#""pcrs":{{"9":"{pcr}","0":"#),
            1,
        );
        assert!(NitroPolicy::parse_unsigned_manifest_json(&with_extra).is_err());
    }

    #[test]
    fn attestation_response_bindings_are_checked() {
        let vectors = vectors();
        let body = format!(
            r#"{{"version":1,"mode":"dev","session_id":"{}","session_public_key":"{}","attestation_document":"{}","expires_at":{}}}"#,
            vectors.session_id,
            vectors.session_public_key,
            vectors.valid.document,
            vectors.valid.expires_at
        );
        let response = AttestationResponse::parse(body.as_bytes()).unwrap();
        let bindings = response.bindings().unwrap();
        assert_eq!(bindings.session_id.len(), SESSION_ID_LEN);
        assert_eq!(bindings.session_public_key.len(), X25519_KEY_LEN);
        assert_eq!(bindings.expires_at, vectors.valid.expires_at);
        assert!(response.require_mode(MODE_DEV).is_ok());
        assert!(response.require_mode(MODE_NITRO).is_err());
        assert!(response.require_fresh(vectors.valid.issued_at, 0).is_ok());
        assert!(response
            .require_fresh(vectors.valid.expires_at + 1, 0)
            .is_err());
        assert!(AttestationResponse::parse(b"{}").is_err());
    }
}
