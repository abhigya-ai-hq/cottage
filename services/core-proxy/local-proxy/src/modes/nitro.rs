//! Nitro mode: the AWS Nitro certificate chain and the pinned PCR manifest.
//!
//! The manifest, its detached signature, and the pinned release public key are
//! compiled in at build time. There is no runtime fetch, no trust-on-first-use,
//! and no cache across a failure.

use cottage_protocol::attestation::{
    verify_nitro_document, AttestationResponse, Bindings, NitroPolicy as ProtocolNitroPolicy,
};
use cottage_protocol::b64;
use cottage_protocol::Error as ProtocolError;

use crate::error::ProxyError;
use crate::modes::{AttestationPolicy, Expectation};

/// The exact measurement manifest bytes that this binary was built with,
/// base64 encoded so newlines in the signed file survive the build.
const MANIFEST_B64: &str = env!("COTTAGE_NITRO_MANIFEST_B64");
/// Whether the compiled-in manifest was detected as the in-repo placeholder.
#[cfg(test)]
const MANIFEST_PLACEHOLDER: &str = env!("COTTAGE_NITRO_MANIFEST_PLACEHOLDER");
/// The detached signature sidecar JSON, if the build pinned a release manifest.
const MANIFEST_SIGNATURE_JSON: &str = env!("COTTAGE_NITRO_MANIFEST_SIGNATURE_JSON");
/// The pinned release Ed25519 public key, base64url or standard base64.
const RELEASE_PUBLIC_KEY: &str = env!("COTTAGE_RELEASE_PUBLIC_KEY");

const KEY_LEN: usize = 32;

/// A Nitro policy pinned from the release manifest.
pub struct NitroPolicy {
    policy: ProtocolNitroPolicy,
}

impl NitroPolicy {
    /// Build the policy from the compiled-in signed manifest, signature, and
    /// pinned release public key. A placeholder or any missing or invalid
    /// piece fails closed with `startup_failed`.
    pub fn from_build() -> Result<Self, ProxyError> {
        let manifest = compiled_manifest_utf8()?;
        if MANIFEST_SIGNATURE_JSON.trim().is_empty() || RELEASE_PUBLIC_KEY.trim().is_empty() {
            return Err(ProxyError::startup(
                "the pinned Nitro manifest is not signed",
            ));
        }
        let key = decode_release_public_key(RELEASE_PUBLIC_KEY).map_err(|_| {
            ProxyError::startup("the pinned Nitro release public key is not usable")
        })?;
        verify_signed(&manifest, MANIFEST_SIGNATURE_JSON, &key)
    }

    /// Signed verification helper for tests only, with a textual public key.
    #[cfg(test)]
    pub(crate) fn from_signed_manifest(
        manifest: &str,
        signature: &str,
        public_key: &str,
    ) -> Result<Self, ProxyError> {
        let key = decode_release_public_key(public_key).map_err(|_| {
            ProxyError::startup("the pinned Nitro release public key is not usable")
        })?;
        verify_signed(manifest, signature, &key)
    }
}

fn verify_signed(
    manifest: &str,
    signature: &str,
    public_key: &[u8; KEY_LEN],
) -> Result<NitroPolicy, ProxyError> {
    let policy = ProtocolNitroPolicy::from_signed_manifest_json(manifest, signature, public_key)
        .map_err(|_| ProxyError::startup("the pinned Nitro manifest is not usable"))?;
    Ok(NitroPolicy { policy })
}

fn compiled_manifest_utf8() -> Result<String, ProxyError> {
    let bytes = b64::decode_std(MANIFEST_B64)
        .map_err(|_| ProxyError::startup("the pinned Nitro manifest is not usable"))?;
    String::from_utf8(bytes)
        .map_err(|_| ProxyError::startup("the pinned Nitro manifest is not usable"))
}

/// Decode the pinned release public key from standard base64 or unpadded
/// base64url. Wrong lengths and the all-zero key fail closed.
fn decode_release_public_key(value: &str) -> Result<[u8; KEY_LEN], ()> {
    let value = value.trim();
    if value.is_empty() {
        return Err(());
    }
    let bytes = b64::decode_url_fixed(value, KEY_LEN)
        .or_else(|_| b64::decode_std(value))
        .map_err(|_| ())?;
    let key: [u8; KEY_LEN] = bytes.try_into().map_err(|_| ())?;
    if key.iter().all(|byte| *byte == 0) {
        return Err(());
    }
    Ok(key)
}

#[cfg(test)]
pub(crate) fn compiled_manifest_is_placeholder() -> bool {
    MANIFEST_PLACEHOLDER == "true"
}

impl AttestationPolicy for NitroPolicy {
    fn mode(&self) -> &'static str {
        cottage_protocol::MODE_NITRO
    }

    fn verify(
        &self,
        expectation: &Expectation<'_>,
        _response: &AttestationResponse,
        bindings: &Bindings,
        now: i64,
    ) -> std::result::Result<(), ProtocolError> {
        verify_nitro_document(
            &bindings.document,
            expectation.nonce,
            &bindings.session_public_key,
            &self.policy,
            now,
        )
        .map(|_| ())
    }
}
