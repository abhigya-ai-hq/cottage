//! Attestation modes.
//!
//! The mode is a build feature, never a runtime switch, and there is no
//! fallback between modes.

use cottage_protocol::attestation::{AttestationResponse, Bindings};
use cottage_protocol::Error as ProtocolError;

use crate::error::ProxyError;

#[cfg(feature = "dev")]
pub(crate) mod dev;
#[cfg(feature = "nitro")]
pub(crate) mod nitro;
#[cfg(feature = "off")]
pub(crate) mod off;

/// What the caller asked the core to attest.
///
/// Each policy reads the fields it needs, so a given build has a few unused
/// ones by construction.
#[allow(dead_code)]
pub struct Expectation<'a> {
    /// Raw nonce bytes. The Nitro verifier compares the document against them.
    pub nonce: &'a [u8],
    /// base64url nonce, as the document carries it.
    pub nonce_b64: &'a str,
    /// Raw session id bytes.
    pub session_id: &'a [u8],
    /// base64url session id, as the document carries it.
    pub session_id_b64: &'a str,
    /// Raw session public key bytes. The Nitro verifier compares the document
    /// against them.
    pub session_public_key: &'a [u8],
    /// base64url session public key, as the document carries it.
    pub session_public_key_b64: &'a str,
}

/// The verifier for one build mode.
pub trait AttestationPolicy: Send + Sync {
    /// The mode string this policy accepts.
    fn mode(&self) -> &'static str;

    /// Verify one attestation response.
    fn verify(
        &self,
        expectation: &Expectation<'_>,
        response: &AttestationResponse,
        bindings: &Bindings,
        now: i64,
    ) -> std::result::Result<(), ProtocolError>;
}

/// The selected policy.
pub struct Policy(Box<dyn AttestationPolicy>);

impl Policy {
    /// Wrap a policy, for tests that need a specific verifier.
    #[cfg(test)]
    pub fn boxed(policy: Box<dyn AttestationPolicy>) -> Self {
        Self(policy)
    }

    /// Build the policy for this build's features.
    #[cfg(feature = "dev")]
    pub fn from_env() -> Result<Self, ProxyError> {
        Ok(Self(Box::new(dev::DevPolicy::from_env()?)))
    }

    /// Build the policy for this build's features.
    #[cfg(feature = "nitro")]
    pub fn from_env() -> Result<Self, ProxyError> {
        Ok(Self(Box::new(nitro::NitroPolicy::from_build()?)))
    }

    /// Build the policy for this build's features.
    #[cfg(feature = "off")]
    pub fn from_env() -> Result<Self, ProxyError> {
        Ok(Self(Box::new(off::OffPolicy::from_env()?)))
    }

    /// The accepted mode string.
    pub fn mode(&self) -> &'static str {
        self.0.mode()
    }

    /// Verify one attestation response.
    pub fn verify(
        &self,
        expectation: &Expectation<'_>,
        response: &AttestationResponse,
        bindings: &Bindings,
        now: i64,
    ) -> std::result::Result<(), ProtocolError> {
        if response.mode != self.0.mode() {
            return Err(ProtocolError::UnsupportedMode("attestation mode"));
        }
        self.0.verify(expectation, response, bindings, now)
    }
}
