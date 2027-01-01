//! Signed release bundle verification and quote-bound admission.
//!
//! The build-time trust roots are compiled from the generated module produced by
//! `scripts/generate-trust-roots.ts`; no runtime flag can replace them. A
//! [`VerifiedRelease`] can only be constructed by [`verify_release_bundle`] and
//! an [`Admission`] can only be produced by [`verify_and_admit`] after a fresh
//! quote matches an entry in the exact admitted policy and the durable floor
//! CAS succeeds.

use std::collections::{BTreeMap, HashSet};
use std::fmt;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::agent::release_floor::{FloorDecision, FloorRecord, LegacyMatch, ReleaseFloors};
#[cfg(test)]
use crate::agent::release_floor::PendingMigration;

use super::attestation::{reject_duplicate_json_keys, VerifiedAttestation};
use super::Verifier;

mod generated {
    include!("trust_roots.generated.rs");
}

pub use generated::{TRUST_ROOTS_RELEASE_BUILD, TRUST_ROOTS_SOURCE};

pub const MAX_RELEASE_BUNDLE_BYTES: usize = 16 * 1024;
pub const MAX_RELEASE_SEQUENCE: u64 = 9_007_199_254_740_991;
pub const CERTIFICATE_PURPOSE: &str = "cottage-core-release-key-v1";
pub const POLICY_PURPOSE: &str = "cottage-core-release-policy-v1";
pub const RELEASE_SERVICE: &str = "core-proxy";
const CERTIFICATE_PREFIX: &[u8] = b"cottage-core-release-key-v1\0";
const POLICY_PREFIX: &[u8] = b"cottage-core-release-policy-v1\0";

const FIXTURE_ROOT_IDS: &[&str] = &[
    "release-root-dev-2026-01",
    "release-root-fixture-rotation-2026-02",
    "release-root-fixture-untrusted-2026-01",
];
// SHA-256 of raw 32-byte public keys from the public test fixture index.
const FIXTURE_PUBLIC_KEY_FINGERPRINTS: &[&str] = &[
    "03396219237f75a64f12aeb7f39723abf400b160c364980a765dac24aeba2464",
    "81adaf4ee89571db83a31ec55a26771b2ea78281a3868f558f94c9825d6e3a36",
    "6e356b862c783c0dfe9cfd5cbe0d6a3df9c1f19817705a8c1be118cc94eb6d35",
    "8bcec6025a8794f789e634b853c6ca0acb19ec33fdae3e9d93e97629e15c2b04",
    "1ea1ca1003d7517aec8448dbbfce132f2d78b90af070518171e9ca75a7e0e13a",
    "eb35680f5b80a818f14bcdbff6c07b6ace90f27eb96ab39b5e7ad72ba06cc7b1",
    "e530224def2dbc480e901ce73f0ac3e70d017780c17c1a7f521d911143ded302",
    "57465af0928901238e17fb052504e340f9d1c3def80d3e4e080ee28ad4c5649e",
];

/// The shared release failure codes from `docs/release-trust.md` §8.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum ReleaseErrorCode {
    #[serde(rename = "release-missing")]
    Missing,
    #[serde(rename = "release-untrusted")]
    Untrusted,
    #[serde(rename = "release-mismatch")]
    Mismatch,
    #[serde(rename = "release-downgrade")]
    Downgrade,
    #[serde(rename = "release-conflict")]
    Conflict,
    #[serde(rename = "release-migration-required")]
    MigrationRequired,
    #[serde(rename = "release-storage")]
    Storage,
}

impl ReleaseErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Missing => "release-missing",
            Self::Untrusted => "release-untrusted",
            Self::Mismatch => "release-mismatch",
            Self::Downgrade => "release-downgrade",
            Self::Conflict => "release-conflict",
            Self::MigrationRequired => "release-migration-required",
            Self::Storage => "release-storage",
        }
    }
}

impl From<ReleaseErrorCode> for ReleaseError {
    fn from(code: ReleaseErrorCode) -> Self {
        Self::new(code, "")
    }
}

impl fmt::Display for ReleaseErrorCode {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

/// A typed release-trust rejection carrying one shared code.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReleaseError {
    pub code: ReleaseErrorCode,
    pub detail: &'static str,
}

impl ReleaseError {
    pub(crate) const fn new(code: ReleaseErrorCode, detail: &'static str) -> Self {
        Self { code, detail }
    }

    pub(crate) const fn missing(detail: &'static str) -> Self {
        Self::new(ReleaseErrorCode::Missing, detail)
    }

    pub(crate) const fn untrusted(detail: &'static str) -> Self {
        Self::new(ReleaseErrorCode::Untrusted, detail)
    }

    pub(crate) const fn mismatch(detail: &'static str) -> Self {
        Self::new(ReleaseErrorCode::Mismatch, detail)
    }

    pub(crate) const fn downgrade(detail: &'static str) -> Self {
        Self::new(ReleaseErrorCode::Downgrade, detail)
    }

    pub(crate) const fn conflict(detail: &'static str) -> Self {
        Self::new(ReleaseErrorCode::Conflict, detail)
    }

    pub(crate) const fn migration_required(detail: &'static str) -> Self {
        Self::new(ReleaseErrorCode::MigrationRequired, detail)
    }

    pub(crate) const fn storage(detail: &'static str) -> Self {
        Self::new(ReleaseErrorCode::Storage, detail)
    }
}

impl fmt::Display for ReleaseError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code, self.detail)
    }
}

impl std::error::Error for ReleaseError {}

/// One pinned release root compiled from the generated artifact.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PinnedRoot {
    pub id: String,
    pub key: [u8; 32],
    pub fingerprint_sha256: String,
}

/// The selected build-time trust roots.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PinnedRoots {
    release_build: bool,
    roots: Vec<PinnedRoot>,
}

impl PinnedRoots {
    /// Load the roots emitted by `scripts/generate-trust-roots.ts` into this
    /// build. Rejects malformed generated output and fixture roots in a release
    /// build; a runtime flag is never consulted.
    pub fn generated() -> Result<Self, ReleaseError> {
        Self::from_pairs(generated::TRUST_ROOTS, generated::TRUST_ROOTS_RELEASE_BUILD)
    }

    /// Validate a trust-root pair list. Used by tests and the vector runner.
    pub fn from_pairs(pairs: &[(&str, &str)], release_build: bool) -> Result<Self, ReleaseError> {
        if pairs.is_empty() {
            return Err(ReleaseError::untrusted("trust roots empty"));
        }
        let mut seen_ids = HashSet::new();
        let mut seen_keys = HashSet::new();
        let mut roots = Vec::with_capacity(pairs.len());
        for (id, public_key) in pairs {
            if !is_identifier(id) {
                return Err(ReleaseError::untrusted("trust root id"));
            }
            if !seen_ids.insert((*id).to_string()) {
                return Err(ReleaseError::untrusted("duplicate trust root id"));
            }
            let key_bytes = decode_public_key(public_key)
                .map_err(|_| ReleaseError::untrusted("trust root public key"))?;
            if !seen_keys.insert(key_bytes) {
                return Err(ReleaseError::untrusted("duplicate trust root key"));
            }
            let fingerprint = sha256_hex(&key_bytes);
            if release_build
                && (FIXTURE_ROOT_IDS.contains(id)
                    || FIXTURE_PUBLIC_KEY_FINGERPRINTS.contains(&fingerprint.as_str()))
            {
                return Err(ReleaseError::untrusted("fixture root in release build"));
            }
            roots.push(PinnedRoot {
                id: (*id).to_string(),
                key: key_bytes,
                fingerprint_sha256: fingerprint,
            });
        }
        Ok(Self {
            release_build,
            roots,
        })
    }

    pub fn release_build(&self) -> bool {
        self.release_build
    }

    pub fn roots(&self) -> &[PinnedRoot] {
        &self.roots
    }

    fn find(&self, root_id: &str) -> Option<&PinnedRoot> {
        self.roots.iter().find(|root| root.id == root_id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PcrTuple {
    pcr0: String,
    pcr1: String,
    pcr2: String,
}

impl PcrTuple {
    fn from_hex(pcr0: String, pcr1: String, pcr2: String) -> Self {
        Self { pcr0, pcr1, pcr2 }
    }

    fn from_bytes(tuple: &[[u8; 48]; 3]) -> Self {
        Self {
            pcr0: encode_hex(&tuple[0]),
            pcr1: encode_hex(&tuple[1]),
            pcr2: encode_hex(&tuple[2]),
        }
    }

    fn from_map(map: &BTreeMap<&str, &str>) -> Option<Self> {
        Some(Self {
            pcr0: map.get("0")?.to_string(),
            pcr1: map.get("1")?.to_string(),
            pcr2: map.get("2")?.to_string(),
        })
    }

    fn same(&self, other: &Self) -> bool {
        self.pcr0 == other.pcr0 && self.pcr1 == other.pcr1 && self.pcr2 == other.pcr2
    }

    /// The TypeScript browser legacy measurement digest (PCR lines carry
    /// `0:`/`1:`/`2:` prefixes).
    pub(crate) fn browser_digest(&self, measurement: &str) -> String {
        let material = format!(
            "confide/core/v1:measurement:nitro:{measurement}\n0:{}\n1:{}\n2:{}\n",
            self.pcr0, self.pcr1, self.pcr2
        );
        sha256_hex(material.as_bytes())
    }

    /// The Rust native legacy measurement digest (bare hex PCR lines).
    pub(crate) fn native_digest(&self, measurement: &str) -> String {
        let material = format!(
            "confide/core/v1:measurement:nitro:{measurement}\n{}\n{}\n{}\n",
            self.pcr0, self.pcr1, self.pcr2
        );
        sha256_hex(material.as_bytes())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ReleaseIdentity {
    pub origin: String,
    pub sequence: String,
    pub release_id: String,
    pub key_id: String,
    pub root_id: String,
    pub policy_sha256: String,
}

/// The release identity carried on `VerifiedAttestation`.
pub type CoreRelease = ReleaseIdentity;

#[derive(Clone, Debug)]
struct PolicyEntry {
    release_id: String,
    image_sha256: String,
    measurement: String,
    pcrs: PcrTuple,
}

/// A fully verified release bundle. Construction is private to
/// [`verify_release_bundle`]; it retains the exact signed policy bytes.
#[derive(Clone, Debug)]
pub struct VerifiedRelease {
    origin: String,
    root_id: String,
    key_id: String,
    sequence: String,
    sequence_value: u64,
    min_sequence: u64,
    max_sequence: u64,
    policy_bytes: Vec<u8>,
    policy_sha256: String,
    entries: Vec<PolicyEntry>,
}

impl VerifiedRelease {
    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub fn root_id(&self) -> &str {
        &self.root_id
    }

    pub fn key_id(&self) -> &str {
        &self.key_id
    }

    pub fn sequence(&self) -> &str {
        &self.sequence
    }

    pub fn min_sequence(&self) -> u64 {
        self.min_sequence
    }

    pub fn max_sequence(&self) -> u64 {
        self.max_sequence
    }

    pub fn policy_bytes(&self) -> &[u8] {
        &self.policy_bytes
    }

    pub fn policy_sha256(&self) -> &str {
        &self.policy_sha256
    }

    pub fn release_identity_for(&self, release_id: &str) -> ReleaseIdentity {
        ReleaseIdentity {
            origin: self.origin.clone(),
            sequence: self.sequence.clone(),
            release_id: release_id.to_string(),
            key_id: self.key_id.clone(),
            root_id: self.root_id.clone(),
            policy_sha256: self.policy_sha256.clone(),
        }
    }

    fn match_quote(
        &self,
        quote_origin: &str,
        pcrs: Option<&[[u8; 48]; 3]>,
        dev_measurement: bool,
    ) -> Result<ReleaseIdentity, ReleaseError> {
        if canonical_origin(quote_origin).as_deref() != Some(self.origin.as_str()) {
            return Err(ReleaseError::mismatch("quote origin mismatch"));
        }
        if let Some(pcrs) = pcrs {
            let tuple = PcrTuple::from_bytes(pcrs);
            let entry = self
                .entries
                .iter()
                .find(|entry| entry.pcrs.same(&tuple))
                .ok_or_else(|| ReleaseError::mismatch("quote matches no policy entry"))?;
            return Ok(self.release_identity_for(&entry.release_id));
        }
        if dev_measurement {
            let entry = self
                .entries
                .iter()
                .find(|entry| entry.measurement == super::attestation::DEV_MEASUREMENT)
                .ok_or_else(|| ReleaseError::mismatch("dev quote matches no policy entry"))?;
            return Ok(self.release_identity_for(&entry.release_id));
        }
        Err(ReleaseError::mismatch("quote carries no PCR tuple"))
    }

    pub(crate) fn legacy_matches_against(
        &self,
        pending: &[String],
    ) -> (Vec<LegacyMatch>, Vec<String>) {
        let mut matches = Vec::new();
        let mut missing = Vec::new();
        for digest in pending {
            let mut matched = None;
            for entry in &self.entries {
                if entry.pcrs.browser_digest(&entry.measurement) == *digest {
                    matched = Some(LegacyMatch {
                        digest: digest.clone(),
                        encoding: "browser".to_string(),
                        release_id: entry.release_id.clone(),
                    });
                    break;
                }
                if entry.pcrs.native_digest(&entry.measurement) == *digest {
                    matched = Some(LegacyMatch {
                        digest: digest.clone(),
                        encoding: "native".to_string(),
                        release_id: entry.release_id.clone(),
                    });
                    break;
                }
            }
            match matched {
                Some(found) => matches.push(found),
                None => missing.push(digest.clone()),
            }
        }
        (matches, missing)
    }
}

/// One fresh quote response bound to an origin and verifier.
pub struct QuoteResponse<'a> {
    pub origin: &'a str,
    pub body: &'a [u8],
    pub verifier: &'a Verifier,
}

/// The result of a quote-bound admission. Only [`verify_and_admit`] produces
/// one; the fields are read-only accessors.
#[derive(Clone, Debug)]
pub struct Admission {
    release: VerifiedRelease,
    identity: ReleaseIdentity,
    floor: FloorRecord,
    decision: FloorDecision,
}

impl Admission {
    pub fn release(&self) -> &VerifiedRelease {
        &self.release
    }

    pub fn identity(&self) -> &ReleaseIdentity {
        &self.identity
    }

    pub fn floor(&self) -> &FloorRecord {
        &self.floor
    }

    pub fn decision(&self) -> &FloorDecision {
        &self.decision
    }

    pub fn legacy_matches(&self) -> &[LegacyMatch] {
        match &self.decision {
            FloorDecision::Created { legacy_matches } => legacy_matches,
            _ => &[],
        }
    }

    pub fn into_release(self) -> VerifiedRelease {
        self.release
    }
}

// ---------------------------------------------------------------------------
// Strict parsers
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct BundleEnvelope {
    version: u64,
    root_id: String,
    certificate: String,
    certificate_signature: String,
    policy: String,
    policy_signature: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CertificateDocument {
    version: u64,
    purpose: String,
    service: String,
    origin: String,
    root_id: String,
    key_id: String,
    release_public_key: String,
    min_sequence: String,
    max_sequence: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PolicyDocument {
    version: u64,
    purpose: String,
    origin: String,
    sequence: String,
    entries: Vec<PolicyEntryDocument>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PolicyEntryDocument {
    release_id: String,
    image_sha256: String,
    measurement: String,
    pcrs: PcrDocument,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PcrDocument {
    #[serde(rename = "0")]
    pcr0: String,
    #[serde(rename = "1")]
    pcr1: String,
    #[serde(rename = "2")]
    pcr2: String,
}

fn reject_duplicates_in_bytes(bytes: &[u8], code: ReleaseErrorCode) -> Result<&str, ReleaseError> {
    let text = std::str::from_utf8(bytes).map_err(|_| ReleaseError::new(code, "invalid utf8"))?;
    reject_duplicate_json_keys(text).map_err(|_| ReleaseError::new(code, "duplicate json key"))?;
    Ok(text)
}

fn decode_b64url(value: &str, expected_len: Option<usize>) -> Result<Vec<u8>, ()> {
    if value.is_empty()
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(());
    }
    let decoded = URL_SAFE_NO_PAD.decode(value.as_bytes()).map_err(|_| ())?;
    if URL_SAFE_NO_PAD.encode(&decoded) != value {
        return Err(());
    }
    if let Some(len) = expected_len {
        if decoded.len() != len {
            return Err(());
        }
    }
    Ok(decoded)
}

fn decode_public_key(value: &str) -> Result<[u8; 32], ReleaseError> {
    let bytes = decode_b64url(value, Some(32))
        .map_err(|_| ReleaseError::untrusted("public key encoding"))?;
    let key: [u8; 32] = bytes
        .try_into()
        .map_err(|_| ReleaseError::untrusted("public key length"))?;
    if key.iter().all(|byte| *byte == 0) {
        return Err(ReleaseError::untrusted("zero public key"));
    }
    Ok(key)
}

fn is_identifier(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return false;
    }
    bytes[1..].iter().all(|byte| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-')
    })
}

fn is_lower_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn parse_sequence(value: &str) -> Result<u64, ReleaseError> {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 16 || bytes[0] == b'0' {
        return Err(ReleaseError::untrusted("sequence syntax"));
    }
    if !bytes.iter().all(|byte| byte.is_ascii_digit()) {
        return Err(ReleaseError::untrusted("sequence syntax"));
    }
    let parsed: u64 = value
        .parse()
        .map_err(|_| ReleaseError::untrusted("sequence syntax"))?;
    if parsed == 0 || parsed > MAX_RELEASE_SEQUENCE {
        return Err(ReleaseError::untrusted("sequence range"));
    }
    Ok(parsed)
}

fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn sha256_hex(bytes: &[u8]) -> String {
    encode_hex(&Sha256::digest(bytes))
}

/// Validate a canonical origin exactly as `docs/release-trust.md` §1 requires.
pub fn canonical_origin(origin: &str) -> Option<String> {
    if origin.is_empty()
        || !origin.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
        || origin.contains(['?', '#', '@', '%', '\\'])
    {
        return None;
    }
    let (scheme, rest) = origin.split_once("://")?;
    if scheme != "http" && scheme != "https" {
        return None;
    }
    if rest.is_empty() || rest.contains('/') {
        return None;
    }
    let (host, port) = if let Some(after_open) = rest.strip_prefix('[') {
        let close = after_open.find(']')?;
        let literal = &after_open[..close];
        let address: std::net::Ipv6Addr = literal.parse().ok()?;
        if address.to_string() != literal {
            return None;
        }
        let host = format!("[{}]", literal);
        let rest = &after_open[close + 1..];
        if rest.is_empty() {
            (host, None)
        } else {
            let port = rest.strip_prefix(':')?;
            if port.is_empty() {
                return None;
            }
            (host, Some(port))
        }
    } else {
        if rest.matches(':').count() > 1 {
            return None;
        }
        let (host, port) = match rest.rsplit_once(':') {
            Some((host, port)) if !port.is_empty() => (host, Some(port)),
            Some(_) => return None,
            None => (rest, None),
        };
        if host.is_empty() {
            return None;
        }
        if let Ok(address) = host.parse::<std::net::Ipv4Addr>() {
            if address.to_string() != host {
                return None;
            }
        } else {
            let last_label = host.rsplit('.').next().unwrap_or("");
            if is_whatwg_numeric_label(last_label) {
                return None;
            }
            if host.len() > 253 || host.starts_with('.') || host.ends_with('.') {
                return None;
            }
            for label in host.split('.') {
                if !is_dns_label(label) {
                    return None;
                }
            }
        }
        (host.to_string(), port)
    };
    if let Some(port) = port {
        if port.is_empty() || port.len() > 5 || !port.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        if port.len() > 1 && port.starts_with('0') {
            return None;
        }
        let number: u16 = port.parse().ok()?;
        if number == 0 {
            return None;
        }
        if (scheme == "https" && number == 443) || (scheme == "http" && number == 80) {
            return None;
        }
        return Some(format!("{scheme}://{host}:{number}"));
    }
    Some(format!("{scheme}://{host}"))
}

fn is_dns_label(label: &str) -> bool {
    if label.is_empty() || label.len() > 63 {
        return false;
    }
    let bytes = label.as_bytes();
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return false;
    }
    if !(bytes[bytes.len() - 1].is_ascii_lowercase() || bytes[bytes.len() - 1].is_ascii_digit()) {
        return false;
    }
    bytes
        .iter()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

fn is_whatwg_numeric_label(label: &str) -> bool {
    if label.is_empty() {
        return false;
    }
    if label.bytes().all(|byte| byte.is_ascii_digit()) {
        return true;
    }
    if label.len() > 2 && (label.starts_with("0x") || label.starts_with("0X")) {
        return label[2..].bytes().all(|byte| byte.is_ascii_hexdigit());
    }
    false
}

fn verify_ed25519(key: &[u8; 32], prefix: &[u8], payload: &[u8], signature: &[u8]) -> bool {
    let Ok(verifying) = VerifyingKey::from_bytes(key) else {
        return false;
    };
    let Ok(signature) = Signature::from_slice(signature) else {
        return false;
    };
    let mut message = Vec::with_capacity(prefix.len() + payload.len());
    message.extend_from_slice(prefix);
    message.extend_from_slice(payload);
    verifying.verify_strict(&message, &signature).is_ok()
}

/// Strictly verify one release bundle against the build-pinned roots.
pub fn verify_release_bundle(
    bytes: &[u8],
    pinned_roots: &PinnedRoots,
) -> Result<VerifiedRelease, ReleaseError> {
    // 1. Envelope first: every failure here is release-missing.
    if bytes.len() > MAX_RELEASE_BUNDLE_BYTES {
        return Err(ReleaseError::missing("bundle oversized"));
    }
    if bytes.is_empty() {
        return Err(ReleaseError::missing("bundle empty"));
    }
    let text = reject_duplicates_in_bytes(bytes, ReleaseErrorCode::Missing)?;
    let envelope: BundleEnvelope =
        serde_json::from_str(text).map_err(|_| ReleaseError::missing("bundle shape"))?;
    if envelope.version != 1 {
        return Err(ReleaseError::missing("bundle version"));
    }
    let certificate_bytes = decode_b64url(&envelope.certificate, None)
        .map_err(|_| ReleaseError::missing("certificate base64url"))?;
    if certificate_bytes.is_empty() {
        return Err(ReleaseError::missing("certificate empty"));
    }
    let certificate_signature = decode_b64url(&envelope.certificate_signature, Some(64))
        .map_err(|_| ReleaseError::missing("certificate signature base64url"))?;
    let policy_bytes = decode_b64url(&envelope.policy, None)
        .map_err(|_| ReleaseError::missing("policy base64url"))?;
    if policy_bytes.is_empty() {
        return Err(ReleaseError::missing("policy empty"));
    }
    let policy_signature = decode_b64url(&envelope.policy_signature, Some(64))
        .map_err(|_| ReleaseError::missing("policy signature base64url"))?;

    // 2. Decoded payloads: every failure here is release-untrusted.
    let certificate_text =
        reject_duplicates_in_bytes(&certificate_bytes, ReleaseErrorCode::Untrusted)?;
    let certificate: CertificateDocument = serde_json::from_str(certificate_text)
        .map_err(|_| ReleaseError::untrusted("certificate shape"))?;
    if certificate.version != 1
        || certificate.purpose != CERTIFICATE_PURPOSE
        || certificate.service != RELEASE_SERVICE
    {
        return Err(ReleaseError::untrusted("certificate header"));
    }
    if canonical_origin(&certificate.origin).as_deref() != Some(certificate.origin.as_str()) {
        return Err(ReleaseError::untrusted("certificate origin"));
    }
    if !is_identifier(&certificate.root_id) || !is_identifier(&certificate.key_id) {
        return Err(ReleaseError::untrusted("certificate identifier"));
    }
    let release_key = decode_public_key(&certificate.release_public_key)?;
    let min_sequence = parse_sequence(&certificate.min_sequence)?;
    let max_sequence = parse_sequence(&certificate.max_sequence)?;
    if min_sequence > max_sequence {
        return Err(ReleaseError::untrusted("certificate sequence range"));
    }
    if !is_identifier(&envelope.root_id) {
        return Err(ReleaseError::untrusted("bundle root id"));
    }
    if certificate.root_id != envelope.root_id {
        return Err(ReleaseError::untrusted("certificate root id mismatch"));
    }

    let policy_text = reject_duplicates_in_bytes(&policy_bytes, ReleaseErrorCode::Untrusted)?;
    let policy: PolicyDocument =
        serde_json::from_str(policy_text).map_err(|_| ReleaseError::untrusted("policy shape"))?;
    if policy.version != 2 || policy.purpose != POLICY_PURPOSE {
        return Err(ReleaseError::untrusted("policy header"));
    }
    if canonical_origin(&policy.origin).as_deref() != Some(policy.origin.as_str()) {
        return Err(ReleaseError::untrusted("policy origin"));
    }
    let sequence_value = parse_sequence(&policy.sequence)?;
    if policy.entries.is_empty() {
        return Err(ReleaseError::untrusted("policy entries empty"));
    }
    let mut release_ids = HashSet::new();
    let mut pcrs_seen = HashSet::new();
    let mut entries = Vec::with_capacity(policy.entries.len());
    for entry in policy.entries {
        if !is_identifier(&entry.release_id) {
            return Err(ReleaseError::untrusted("release id"));
        }
        if !release_ids.insert(entry.release_id.clone()) {
            return Err(ReleaseError::untrusted("duplicate release id"));
        }
        if !is_lower_hex(&entry.image_sha256, 64) {
            return Err(ReleaseError::untrusted("image digest"));
        }
        let chars: Vec<char> = entry.measurement.chars().collect();
        if chars.is_empty() || chars.len() > 128 || chars.iter().any(|ch| ch.is_control()) {
            return Err(ReleaseError::untrusted("measurement"));
        }
        for pcr in [&entry.pcrs.pcr0, &entry.pcrs.pcr1, &entry.pcrs.pcr2] {
            if !is_lower_hex(pcr, 96) {
                return Err(ReleaseError::untrusted("pcr encoding"));
            }
        }
        let tuple = PcrTuple::from_hex(entry.pcrs.pcr0, entry.pcrs.pcr1, entry.pcrs.pcr2);
        if !pcrs_seen.insert((tuple.pcr0.clone(), tuple.pcr1.clone(), tuple.pcr2.clone())) {
            return Err(ReleaseError::untrusted("duplicate pcr tuple"));
        }
        entries.push(PolicyEntry {
            release_id: entry.release_id,
            image_sha256: entry.image_sha256,
            measurement: entry.measurement,
            pcrs: tuple,
        });
    }

    // 3. Chain and signatures.
    let root = pinned_roots
        .find(&certificate.root_id)
        .ok_or_else(|| ReleaseError::untrusted("untrusted root"))?;
    if pinned_roots.release_build
        && (FIXTURE_ROOT_IDS.contains(&root.id.as_str())
            || FIXTURE_PUBLIC_KEY_FINGERPRINTS.contains(&root.fingerprint_sha256.as_str()))
    {
        return Err(ReleaseError::untrusted("fixture root in release build"));
    }
    if !verify_ed25519(
        &root.key,
        CERTIFICATE_PREFIX,
        &certificate_bytes,
        &certificate_signature,
    ) {
        return Err(ReleaseError::untrusted("certificate signature"));
    }
    if !verify_ed25519(
        &release_key,
        POLICY_PREFIX,
        &policy_bytes,
        &policy_signature,
    ) {
        return Err(ReleaseError::untrusted("policy signature"));
    }

    // 4. Binding between certificate and policy.
    if certificate.origin != policy.origin {
        return Err(ReleaseError::mismatch("certificate origin mismatch"));
    }
    if sequence_value < min_sequence || sequence_value > max_sequence {
        return Err(ReleaseError::mismatch(
            "policy sequence outside certificate range",
        ));
    }

    Ok(VerifiedRelease {
        origin: certificate.origin,
        root_id: certificate.root_id,
        key_id: certificate.key_id,
        sequence: policy.sequence,
        sequence_value,
        min_sequence,
        max_sequence,
        policy_sha256: sha256_hex(&policy_bytes),
        policy_bytes,
        entries,
    })
}

/// Verify a fresh quote response and match it to an entry in the verified
/// release's exact policy. Returns the typed release identity.
pub fn verify_quote_against(
    verified_release: &VerifiedRelease,
    quote_response: &QuoteResponse<'_>,
    expected_nonce: &str,
    now: i64,
) -> Result<ReleaseIdentity, ReleaseError> {
    if canonical_origin(quote_response.origin).as_deref() != Some(verified_release.origin.as_str())
    {
        return Err(ReleaseError::mismatch("quote origin mismatch"));
    }
    let verified: VerifiedAttestation = quote_response
        .verifier
        .verify_response(quote_response.body, expected_nonce, now)
        .map_err(|_| ReleaseError::mismatch("fresh quote verification"))?;
    let dev_measurement = verified.measurement.mode == "dev";
    verified_release.match_quote(
        quote_response.origin,
        verified.pcrs.as_ref(),
        dev_measurement,
    )
}

/// Perform only steps 2-4 of admission on an already verified release: verify
/// the fresh quote, match its PCR tuple to the exact policy, compare the durable
/// floor, run legacy migration checks, and persist before returning.
pub fn verify_and_admit(
    verified_release: &VerifiedRelease,
    quote_response: &QuoteResponse<'_>,
    expected_nonce: &str,
    now: i64,
    floors: &ReleaseFloors,
) -> Result<Admission, ReleaseError> {
    let identity = verify_quote_against(verified_release, quote_response, expected_nonce, now)?;
    admit_verified_identity(verified_release.clone(), identity, floors)
}

fn admit_verified_identity(
    release: VerifiedRelease,
    identity: ReleaseIdentity,
    floors: &ReleaseFloors,
) -> Result<Admission, ReleaseError> {
    let decision = floors.advance(&release.origin, &release)?;
    let floor = match &decision {
        FloorDecision::Created { .. } => FloorRecord {
            version: 1,
            sequence: release.sequence.clone(),
            policy_sha256: release.policy_sha256.clone(),
        },
        FloorDecision::Advanced => FloorRecord {
            version: 1,
            sequence: release.sequence.clone(),
            policy_sha256: release.policy_sha256.clone(),
        },
        FloorDecision::Unchanged => floors
            .current_floor(&release.origin)?
            .ok_or_else(|| ReleaseError::storage("floor missing after unchanged"))?,
    };
    Ok(Admission {
        release,
        identity,
        floor,
        decision,
    })
}

/// Used by the shared-vector tests and the test-only admission setup to parse
/// one vector's quote tuple and exercise the exact same admission path.
#[cfg(test)]
pub(crate) fn test_match_quote(
    release: &VerifiedRelease,
    origin: &str,
    pcrs: &BTreeMap<&str, &str>,
) -> Result<ReleaseIdentity, ReleaseError> {
    let tuple =
        PcrTuple::from_map(pcrs).ok_or_else(|| ReleaseError::mismatch("quote pcr missing"))?;
    if canonical_origin(origin).as_deref() != Some(release.origin.as_str()) {
        return Err(ReleaseError::mismatch("quote origin mismatch"));
    }
    let entry = release
        .entries
        .iter()
        .find(|entry| entry.pcrs.same(&tuple))
        .ok_or_else(|| ReleaseError::mismatch("quote matches no policy entry"))?;
    Ok(release.release_identity_for(&entry.release_id))
}

#[cfg(test)]
pub(crate) fn test_admit_identity(
    release: VerifiedRelease,
    identity: ReleaseIdentity,
    floors: &ReleaseFloors,
) -> Result<Admission, ReleaseError> {
    admit_verified_identity(release, identity, floors)
}

#[cfg(test)]
pub(crate) fn test_pending_migration(pending: &[String]) -> PendingMigration {
    PendingMigration::complete_for_test(pending)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::release_floor::ReleaseFloors;
    use crate::core_proxy::attestation::NitroPolicy;
    use serde_json::Value;

    const VECTORS: &str =
        include_str!("../../../services/core-proxy/spec/release-trust-vectors.json");

    fn vectors() -> Value {
        serde_json::from_str(VECTORS).unwrap()
    }

    fn parse_roots(value: &Value, release_build: bool) -> PinnedRoots {
        let pairs: Vec<(String, String)> = value["roots"]
            .as_array()
            .unwrap()
            .iter()
            .map(|root| {
                (
                    root["id"].as_str().unwrap().to_string(),
                    root["public_key"].as_str().unwrap().to_string(),
                )
            })
            .collect();
        let borrowed: Vec<(&str, &str)> = pairs
            .iter()
            .map(|(id, key)| (id.as_str(), key.as_str()))
            .collect();
        let mut roots = PinnedRoots::from_pairs(&borrowed, false).unwrap();
        roots.release_build = release_build;
        roots
    }

    fn parse_pcrs<'a>(value: &'a Value) -> BTreeMap<&'a str, &'a str> {
        let object = value["quote"]["pcrs"].as_object().unwrap();
        let mut out = BTreeMap::new();
        for key in ["0", "1", "2"] {
            out.insert(key, object[key].as_str().unwrap());
        }
        out
    }

    fn prepare_floor(floors: &ReleaseFloors, prior: &Value, origin: &str) {
        if prior.is_null() {
            return;
        }
        let floor = FloorRecord {
            version: prior["version"].as_u64().unwrap() as u8,
            sequence: prior["sequence"].as_str().unwrap().to_string(),
            policy_sha256: prior["policy_sha256"].as_str().unwrap().to_string(),
        };
        floors.seed_floor_for_test(origin, &floor).unwrap();
    }

    #[test]
    fn shared_valid_vectors_admit_with_expected_identity_and_floor() {
        let vectors = vectors();
        for vector in vectors["valid"].as_array().unwrap() {
            let id = vector["id"].as_str().unwrap();
            let roots = match vector.get("trust_roots").filter(|v| !v.is_null()) {
                Some(override_roots) => parse_roots(override_roots, false),
                None => parse_roots(&vectors["trust_roots"], false),
            };
            let release =
                verify_release_bundle(vector["bundle_raw"].as_str().unwrap().as_bytes(), &roots)
                    .unwrap_or_else(|error| panic!("{id}: bundle rejected: {error}"));
            let origin = release.origin().to_string();
            let identity = test_match_quote(
                &release,
                &vector["quote"]["origin"].as_str().unwrap(),
                &parse_pcrs(vector),
            )
            .unwrap_or_else(|error| panic!("{id}: quote rejected: {error}"));
            let dir = tempfile::tempdir().unwrap();
            let floors = ReleaseFloors::new(dir.path().join("release-floors.json"));
            prepare_floor(&floors, &vector["prior_floor"], &origin);
            if let Some(legacy) = vector.get("legacy").filter(|v| !v.is_null()) {
                let pending: Vec<String> = legacy["pending_digests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|value| value.as_str().unwrap().to_string())
                    .collect();
                floors.seed_pending_for_test(&origin, &pending).unwrap();
            } else if vector["prior_floor"].is_null() {
                floors.seed_pending_for_test(&origin, &[]).unwrap();
            }
            let admission = test_admit_identity(release, identity, &floors)
                .unwrap_or_else(|error| panic!("{id}: admission rejected: {error}"));
            let expected = &vector["expected"];
            assert_eq!(
                serde_json::to_value(admission.identity()).unwrap(),
                expected["release"],
                "{id}: release identity"
            );
            assert_eq!(
                serde_json::to_value(admission.floor()).unwrap(),
                expected["floor"],
                "{id}: floor"
            );
            assert_eq!(
                admission.identity().release_id,
                expected["matched_release_id"].as_str().unwrap(),
                "{id}: matched release"
            );
            if let Some(expected_matches) = expected.get("legacy_matches").filter(|v| !v.is_null())
            {
                assert_eq!(
                    serde_json::to_value(admission.legacy_matches()).unwrap(),
                    *expected_matches,
                    "{id}: legacy matches"
                );
            }
            if expected
                .get("repeat")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                assert!(matches!(admission.decision(), FloorDecision::Unchanged));
            }
        }
    }

    #[test]
    fn shared_invalid_vectors_reject_with_expected_codes() {
        let vectors = vectors();
        for vector in vectors["invalid"].as_array().unwrap() {
            let id = vector["id"].as_str().unwrap();
            if vector["kind"].as_str() != Some("admission") {
                // The certification overlap vector belongs to the issuance ledger
                // tooling in Go; native verifiers never issue certificates.
                continue;
            }
            let mode = vector["mode"].as_str().unwrap_or("test");
            let release_mode = mode == "release";
            let roots = match vector.get("trust_roots").filter(|v| !v.is_null()) {
                Some(override_roots) => parse_roots(override_roots, release_mode),
                None => parse_roots(&vectors["trust_roots"], release_mode),
            };
            let expected_code = vector["expected"]["code"].as_str().unwrap();
            let bundle = vector["bundle_raw"].as_str().unwrap().as_bytes();
            let release = match verify_release_bundle(bundle, &roots) {
                Ok(release) => release,
                Err(error) => {
                    assert_eq!(error.code.as_str(), expected_code, "{id}: bundle error");
                    continue;
                }
            };
            let origin = release.origin().to_string();
            let identity = match test_match_quote(
                &release,
                vector["quote"]["origin"].as_str().unwrap(),
                &parse_pcrs(vector),
            ) {
                Ok(identity) => identity,
                Err(error) => {
                    assert_eq!(error.code.as_str(), expected_code, "{id}: quote error");
                    continue;
                }
            };
            let dir = tempfile::tempdir().unwrap();
            let floors = ReleaseFloors::new(dir.path().join("release-floors.json"));
            prepare_floor(&floors, &vector["prior_floor"], &origin);
            if let Some(legacy) = vector.get("legacy").filter(|v| !v.is_null()) {
                let pending: Vec<String> = legacy["pending_digests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|value| value.as_str().unwrap().to_string())
                    .collect();
                floors.seed_pending_for_test(&origin, &pending).unwrap();
            }
            let error = test_admit_identity(release, identity, &floors)
                .expect_err("invalid vector must reject admission");
            assert_eq!(error.code.as_str(), expected_code, "{id}: admission error");
        }
    }

    const DEV_ROOTS: &[(&str, &str)] = &[(
        "release-root-dev-2026-01",
        "JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0",
    )];

    fn fixture_seed(section: &str, key: &str, value: &str) -> String {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../services/core-proxy/spec/fixtures/release-test-keys.json"
        ))
        .unwrap();
        fixture[section]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry[key].as_str() == Some(value))
            .and_then(|entry| entry["seed_b64url"].as_str())
            .map(str::to_string)
            .expect("fixture seed")
    }

    fn decode_hex_test(value: &str) -> Vec<u8> {
        (0..value.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&value[index..index + 2], 16).unwrap())
            .collect()
    }

    fn seed(value: &str) -> [u8; 32] {
        URL_SAFE_NO_PAD
            .decode(value.as_bytes())
            .unwrap()
            .try_into()
            .unwrap()
    }

    fn sign_test_bundle(
        origin: &str,
        sequence: &str,
        entries: Vec<Value>,
    ) -> (Vec<u8>, PinnedRoots) {
        use ed25519_dalek::{Signer as _, SigningKey};
        let dev_root_seed = fixture_seed("roots", "id", "release-root-dev-2026-01");
        let release_seed = fixture_seed("release_keys", "key_id", "core-example-2026-01-a");
        let root = SigningKey::from_bytes(&seed(&dev_root_seed));
        let release = SigningKey::from_bytes(&seed(&release_seed));
        let certificate = serde_json::to_string(&serde_json::json!({
            "version": 1,
            "purpose": "cottage-core-release-key-v1",
            "service": "core-proxy",
            "origin": origin,
            "root_id": "release-root-dev-2026-01",
            "key_id": "core-example-2026-01-a",
            "release_public_key": URL_SAFE_NO_PAD.encode(release.verifying_key().to_bytes()),
            "min_sequence": "1",
            "max_sequence": "1000",
        }))
        .unwrap();
        let policy = serde_json::to_string(&serde_json::json!({
            "version": 2,
            "purpose": "cottage-core-release-policy-v1",
            "origin": origin,
            "sequence": sequence,
            "entries": entries,
        }))
        .unwrap();
        let cert_sig = root.sign(&[CERTIFICATE_PREFIX, certificate.as_bytes()].concat());
        let policy_sig = release.sign(&[POLICY_PREFIX, policy.as_bytes()].concat());
        let bundle = serde_json::to_vec(&serde_json::json!({
            "version": 1,
            "root_id": "release-root-dev-2026-01",
            "certificate": URL_SAFE_NO_PAD.encode(certificate.as_bytes()),
            "certificate_signature": URL_SAFE_NO_PAD.encode(cert_sig.to_bytes()),
            "policy": URL_SAFE_NO_PAD.encode(policy.as_bytes()),
            "policy_signature": URL_SAFE_NO_PAD.encode(policy_sig.to_bytes()),
        }))
        .unwrap();
        let roots = PinnedRoots::from_pairs(DEV_ROOTS, false).unwrap();
        (bundle, roots)
    }

    fn entry(release_id: &str, measurement: &str, pcr: &str) -> Value {
        serde_json::json!({
            "release_id": release_id,
            "image_sha256": "a1".repeat(32),
            "measurement": measurement,
            "pcrs": {
                "0": pcr.repeat(48),
                "1": "b1".repeat(48),
                "2": "c2".repeat(48),
            },
        })
    }

    fn dev_quote() -> (Vec<u8>, String, i64, Verifier) {
        let value: Value = serde_json::from_str(include_str!(
            "../../../services/core-proxy/spec/vectors/dev-attestation.json"
        ))
        .unwrap();
        let root_seed = decode_hex_test(value["root_seed_hex"].as_str().unwrap());
        let root = ed25519_dalek::SigningKey::from_bytes(&root_seed.try_into().unwrap());
        let verifier = Verifier::dev(root.verifying_key().to_bytes());
        let body = serde_json::to_vec(&serde_json::json!({
            "version": 1,
            "mode": "dev",
            "session_id": value["session_id"],
            "session_public_key": value["session_public_key"],
            "attestation_document": value["valid"]["document"],
            "expires_at": value["valid"]["expires_at"],
        }))
        .unwrap();
        (
            body,
            value["nonce"].as_str().unwrap().to_string(),
            value["valid"]["issued_at"].as_i64().unwrap() + 1,
            verifier,
        )
    }

    #[test]
    fn fresh_dev_quote_matches_exact_policy_and_mismatch_does_not_advance() {
        let origin = "https://core.example";
        let (bundle, roots) = sign_test_bundle(
            origin,
            "41",
            vec![entry("dev-release-a", "dev-measurement-v1", "a0")],
        );
        let release = verify_release_bundle(&bundle, &roots).unwrap();
        let (body, nonce, now, verifier) = dev_quote();
        let quote = QuoteResponse {
            origin,
            body: &body,
            verifier: &verifier,
        };
        let identity = verify_quote_against(&release, &quote, &nonce, now).unwrap();
        assert_eq!(identity.release_id, "dev-release-a");
        assert_eq!(identity.sequence, "41");

        let dir = tempfile::tempdir().unwrap();
        let floors = ReleaseFloors::new(dir.path().join("release-floors.json"));
        // No bootstrap import marker yet: admission fails closed.
        assert_eq!(
            verify_and_admit(&release, &quote, &nonce, now, &floors)
                .unwrap_err()
                .code,
            ReleaseErrorCode::MigrationRequired
        );
        floors.seed_pending_for_test(origin, &[]).unwrap();

        // Wrong origin and wrong nonce reject before the floor advances.
        let wrong_origin = QuoteResponse {
            origin: "https://other.example",
            body: &body,
            verifier: &verifier,
        };
        assert_eq!(
            verify_and_admit(&release, &wrong_origin, &nonce, now, &floors)
                .unwrap_err()
                .code,
            ReleaseErrorCode::Mismatch
        );
        assert_eq!(
            verify_and_admit(&release, &quote, "wrong-nonce", now, &floors)
                .unwrap_err()
                .code,
            ReleaseErrorCode::Mismatch
        );
        assert!(floors.current_floor(origin).unwrap().is_none());

        // A policy whose only entry carries another measurement cannot admit
        // this fresh quote and leaves the floor untouched.
        let (other_bundle, _) = sign_test_bundle(
            origin,
            "42",
            vec![entry("dev-release-other", "other-measurement", "a0")],
        );
        let other = verify_release_bundle(&other_bundle, &roots).unwrap();
        assert_eq!(
            verify_and_admit(&other, &quote, &nonce, now, &floors)
                .unwrap_err()
                .code,
            ReleaseErrorCode::Mismatch
        );
        assert!(floors.current_floor(origin).unwrap().is_none());

        let admission = verify_and_admit(&release, &quote, &nonce, now, &floors).unwrap();
        assert_eq!(admission.identity().policy_sha256, release.policy_sha256());
        assert_eq!(admission.floor().sequence, "41");
    }

    #[test]
    fn nitro_fixture_quote_matches_its_pcr_entry_and_wrong_tuple_rejects() {
        let meta: Value = serde_json::from_str(include_str!(
            "../../../services/core-proxy/spec/fixtures/nitro-attestation.json"
        ))
        .unwrap();
        let origin = "https://core.example";
        let pcr0 = meta["pcr0"].as_str().unwrap();
        let pcr1 = meta["pcr1"].as_str().unwrap();
        let pcr2 = meta["pcr2"].as_str().unwrap();
        let (bundle, roots) = sign_test_bundle(
            origin,
            "41",
            vec![serde_json::json!({
                "release_id": "nitro-release-a",
                "image_sha256": "a1".repeat(32),
                "measurement": "fixture",
                "pcrs": { "0": pcr0, "1": pcr1, "2": pcr2 },
            })],
        );
        let release = verify_release_bundle(&bundle, &roots).unwrap();
        let now = meta["timestamp_ms"].as_i64().unwrap() / 1000;
        let body = serde_json::to_vec(&serde_json::json!({
            "version": 1,
            "mode": "nitro",
            "session_id": URL_SAFE_NO_PAD.encode([7u8; 16]),
            "session_public_key": meta["public_key_b64url"],
            "attestation_document": include_str!("../../../services/core-proxy/spec/fixtures/nitro-attestation.b64").trim(),
            "expires_at": now + 300,
        }))
        .unwrap();
        let nonce = meta["nonce_utf8"].as_str().unwrap().to_string();
        // `verify_response` verifies against the raw nonce bytes for the
        // published Nitro fixture; the generic quote path takes the raw bytes.
        let mut policy = NitroPolicy {
            measurement: "fixture".to_string(),
            ..NitroPolicy::default()
        };
        for (index, hex) in [(0u16, pcr0), (1, pcr1), (2, pcr2)] {
            policy.pcrs.insert(index, decode_hex_test(hex));
        }
        let verifier = Verifier::nitro(policy);
        let verified = verifier
            .verify_response_parts(&body, nonce.as_bytes().to_vec(), now)
            .unwrap();
        assert!(verified.pcrs.is_some());
        let tuple = verified.pcrs.unwrap();
        let matched = release.match_quote(origin, Some(&tuple), false).unwrap();
        assert_eq!(matched.release_id, "nitro-release-a");
        assert_eq!(
            release
                .match_quote(origin, Some(&[[0u8; 48]; 3]), false)
                .unwrap_err()
                .code,
            ReleaseErrorCode::Mismatch
        );
    }

    #[test]
    fn two_concurrent_responses_never_replace_a_higher_sequence() {
        use std::sync::Arc;
        let origin = "https://core.example";
        let (low_bundle, roots) =
            sign_test_bundle(origin, "41", vec![entry("r41", "dev-measurement-v1", "a0")]);
        let (high_bundle, _) =
            sign_test_bundle(origin, "42", vec![entry("r42", "dev-measurement-v1", "a0")]);
        let low = Arc::new(verify_release_bundle(&low_bundle, &roots).unwrap());
        let high = Arc::new(verify_release_bundle(&high_bundle, &roots).unwrap());
        let dir = tempfile::tempdir().unwrap();
        let floors = Arc::new(ReleaseFloors::new(dir.path().join("release-floors.json")));
        floors.seed_pending_for_test(origin, &[]).unwrap();
        for round in 0..20 {
            let _ = round;
            std::fs::remove_file(floors.path()).ok();
            floors.seed_pending_for_test(origin, &[]).unwrap();
            let mut handles = Vec::new();
            for candidate in [low.clone(), high.clone(), low.clone(), high.clone()] {
                let floors = floors.clone();
                handles.push(std::thread::spawn(move || {
                    floors.advance(origin, &candidate)
                }));
            }
            let mut outcomes = Vec::new();
            for handle in handles {
                outcomes.push(handle.join().unwrap());
            }
            assert!(
                outcomes.iter().any(|outcome| outcome.is_ok()),
                "at least one admission wins"
            );
            let floor = floors.current_floor(origin).unwrap().unwrap();
            assert_eq!(floor.sequence, "42", "high sequence must win the race");
            for outcome in outcomes {
                if let Err(error) = outcome {
                    assert!(matches!(
                        error.code,
                        ReleaseErrorCode::Downgrade | ReleaseErrorCode::Conflict
                    ));
                }
            }
        }
    }

    #[test]
    fn concurrent_pending_import_is_not_lost_when_another_origin_creates_a_floor() {
        use std::sync::Arc;
        let origin = "https://core.example";
        let other = "https://other.example";
        let (bundle, roots) =
            sign_test_bundle(origin, "41", vec![entry("r41", "dev-measurement-v1", "a0")]);
        let release = Arc::new(verify_release_bundle(&bundle, &roots).unwrap());
        let digest = "a".repeat(64);
        for _ in 0..64 {
            let dir = tempfile::tempdir().unwrap();
            let floors = Arc::new(ReleaseFloors::new(dir.path().join("release-floors.json")));
            floors.seed_pending_for_test(origin, &[]).unwrap();
            let floor_thread = {
                let floors = floors.clone();
                let release = release.clone();
                std::thread::spawn(move || floors.advance(origin, &release))
            };
            let pending_thread = {
                let floors = floors.clone();
                let pending_digest = digest.clone();
                std::thread::spawn(move || {
                    floors.store_pending_constraints(other, &[pending_digest])
                })
            };
            floor_thread.join().unwrap().unwrap();
            pending_thread.join().unwrap().unwrap();
            assert_eq!(floors.pending_digests(other).unwrap(), vec![digest.clone()]);
        }
    }

    #[test]
    fn corrupt_and_read_only_storage_fail_closed_without_floor_fallback() {
        let origin = "https://core.example";
        let (bundle, roots) =
            sign_test_bundle(origin, "41", vec![entry("r41", "dev-measurement-v1", "a0")]);
        let release = verify_release_bundle(&bundle, &roots).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("release-floors.json");
        std::fs::write(&path, b"{not json").unwrap();
        let floors = ReleaseFloors::new(&path);
        assert_eq!(
            floors.advance(origin, &release).unwrap_err().code,
            ReleaseErrorCode::Storage
        );

        // A leftover temp file from a crash between write and rename is ignored
        // and replaced; the existing durable floor stays authoritative.
        let dir = tempfile::tempdir().unwrap();
        let floors = ReleaseFloors::new(dir.path().join("release-floors.json"));
        floors
            .seed_floor_for_test(
                origin,
                &FloorRecord {
                    version: 1,
                    sequence: "41".to_string(),
                    policy_sha256: release.policy_sha256().to_string(),
                },
            )
            .unwrap();
        std::fs::write(
            dir.path().join(".release-floors.json.tmp.999999"),
            b"partial",
        )
        .unwrap();
        assert!(matches!(
            floors.advance(origin, &release).unwrap(),
            FloorDecision::Unchanged
        ));
        let dir = tempfile::tempdir().unwrap();
        let floors = ReleaseFloors::new(dir.path().join("release-floors.json"));
        floors.seed_pending_for_test(origin, &[]).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o500)).unwrap();
        }
        let error = floors.advance(origin, &release);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
            assert_eq!(error.unwrap_err().code, ReleaseErrorCode::Storage);
        }
    }

    #[test]
    fn legacy_migration_accepts_both_encodings_and_clears_pending_after_floor() {
        let origin = "https://core.example";
        let (bundle, roots) =
            sign_test_bundle(origin, "42", vec![entry("r42", "dev-measurement-v1", "a0")]);
        let release = verify_release_bundle(&bundle, &roots).unwrap();
        let tuple = PcrTuple {
            pcr0: "a0".repeat(48),
            pcr1: "b1".repeat(48),
            pcr2: "c2".repeat(48),
        };
        let browser = tuple.browser_digest("dev-measurement-v1");
        let native = tuple.native_digest("dev-measurement-v1");
        let dir = tempfile::tempdir().unwrap();
        let floors = ReleaseFloors::new(dir.path().join("release-floors.json"));
        floors
            .seed_pending_for_test(origin, &[browser.clone(), native.clone()])
            .unwrap();
        let decision = floors.advance(origin, &release).unwrap();
        let FloorDecision::Created { legacy_matches } = decision else {
            panic!("first admission creates floor");
        };
        assert_eq!(legacy_matches.len(), 2);
        assert_eq!(legacy_matches[0].encoding, "browser");
        assert_eq!(legacy_matches[1].encoding, "native");
        assert!(floors.pending_digests(origin).unwrap().is_empty());
        let floor = floors.current_floor(origin).unwrap().unwrap();
        assert_eq!(floor.sequence, "42");
    }

    #[test]
    fn tauri_ownership_has_no_browser_admission_or_legacy_core_seed() {
        let client = include_str!("client.rs");
        assert!(!client.contains("admitViaBrowser"));
        assert!(!client
            .to_ascii_lowercase()
            .contains(&["indexed", "db"].concat()));
        let trust = include_str!("../agent/trust.rs");
        assert!(!trust.contains("admitViaBrowser"));
        assert!(!trust.contains("pin_or_check_core"));
        if !TRUST_ROOTS_RELEASE_BUILD {
            assert_eq!(TRUST_ROOTS_SOURCE, "dev");
        }
    }

    #[test]
    fn webview_capabilities_grant_no_fs_plugin_access() {
        for raw in [
            include_str!("../../capabilities/default.json"),
            include_str!("../../capabilities/mobile-android.json"),
            include_str!("../../capabilities/mobile-ios.json"),
        ] {
            let capability: Value = serde_json::from_str(raw).unwrap();
            for permission in capability["permissions"].as_array().unwrap() {
                if let Some(identifier) = permission.as_str() {
                    assert!(!identifier.starts_with("fs:"), "{identifier}");
                } else if let Some(identifier) = permission["identifier"].as_str() {
                    assert!(!identifier.starts_with("fs:"), "{identifier}");
                }
            }
        }
    }

    #[test]
    fn generated_roots_load_and_validate() {
        let roots = PinnedRoots::generated().expect("generated dev roots load");
        assert!(!roots.release_build());
        assert!(!roots.roots().is_empty());
        assert!(PinnedRoots::from_pairs(
            &[(
                "release-root-dev-2026-01",
                "JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0"
            )],
            true
        )
        .is_err());
    }
}
