//! Off mode: a pinned X25519 key, for local tests only.
//!
//! There is no attestation to check, so the only thing that can be checked is
//! that the core reports the key the caller pinned. That still keeps the mode
//! sealed: it never falls back to plaintext.

use cottage_protocol::attestation::{AttestationResponse, Bindings};
use cottage_protocol::b64;
use cottage_protocol::{Error as ProtocolError, X25519_KEY_LEN};

use crate::error::ProxyError;
use crate::modes::{AttestationPolicy, Expectation};

/// A pinned session key.
pub struct OffPolicy {
    public_key: Vec<u8>,
}

impl OffPolicy {
    /// Read `COTTAGE_OFF_PUBLIC_KEY`.
    pub fn from_env() -> Result<Self, ProxyError> {
        let value = std::env::var("COTTAGE_OFF_PUBLIC_KEY")
            .map_err(|_| ProxyError::startup("COTTAGE_OFF_PUBLIC_KEY is required in off mode"))?;
        let public_key = b64::decode_url_fixed(&value, X25519_KEY_LEN).map_err(|_| {
            ProxyError::startup("COTTAGE_OFF_PUBLIC_KEY must be 32 base64url bytes")
        })?;
        Ok(Self { public_key })
    }

    /// Build a policy from a raw key, for tests.
    #[cfg(test)]
    pub fn new(public_key: &[u8]) -> std::result::Result<Self, ProtocolError> {
        if public_key.len() != X25519_KEY_LEN {
            return Err(ProtocolError::Length {
                field: "off public key",
                want: X25519_KEY_LEN,
                got: public_key.len(),
            });
        }
        Ok(Self {
            public_key: public_key.to_vec(),
        })
    }
}

impl AttestationPolicy for OffPolicy {
    fn mode(&self) -> &'static str {
        cottage_protocol::MODE_OFF
    }

    fn verify(
        &self,
        _expectation: &Expectation<'_>,
        _response: &AttestationResponse,
        bindings: &Bindings,
        _now: i64,
    ) -> std::result::Result<(), ProtocolError> {
        if bindings.session_public_key != self.public_key {
            return Err(ProtocolError::Mismatch("pinned session public key"));
        }
        Ok(())
    }
}
