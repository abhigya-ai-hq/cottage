//! Dev mode: an Ed25519 dev root and the dev measurement.

use cottage_protocol::attestation::{
    verify_dev_document, AttestationResponse, Bindings, DevExpected, DevPolicy as ProtocolDevPolicy,
};
use cottage_protocol::{Error as ProtocolError, DEV_MEASUREMENT};

use crate::error::ProxyError;
use crate::modes::{AttestationPolicy, Expectation};

/// A dev root supplied by the environment.
pub struct DevPolicy {
    policy: ProtocolDevPolicy,
}

impl DevPolicy {
    /// Read `COTTAGE_DEV_ROOT` and fail closed when it is absent.
    pub fn from_env() -> Result<Self, ProxyError> {
        let root = std::env::var("COTTAGE_DEV_ROOT")
            .map_err(|_| ProxyError::startup("COTTAGE_DEV_ROOT is required in dev mode"))?;
        if root.is_empty() {
            return Err(ProxyError::startup(
                "COTTAGE_DEV_ROOT is required in dev mode",
            ));
        }
        let policy = ProtocolDevPolicy::new(&root, DEV_MEASUREMENT)
            .map_err(|_| ProxyError::startup("COTTAGE_DEV_ROOT must be 32 base64 bytes"))?;
        Ok(Self { policy })
    }

    /// Build a policy from a root and measurement, for tests.
    #[cfg(test)]
    pub fn new(root: &str, measurement: &str) -> std::result::Result<Self, ProtocolError> {
        Ok(Self {
            policy: ProtocolDevPolicy::new(root, measurement)?,
        })
    }
}

impl AttestationPolicy for DevPolicy {
    fn mode(&self) -> &'static str {
        cottage_protocol::MODE_DEV
    }

    fn verify(
        &self,
        expectation: &Expectation<'_>,
        _response: &AttestationResponse,
        bindings: &Bindings,
        now: i64,
    ) -> std::result::Result<(), ProtocolError> {
        if bindings.session_id != expectation.session_id {
            return Err(ProtocolError::Mismatch("session id"));
        }
        verify_dev_document(
            &bindings.document,
            &self.policy,
            &DevExpected {
                nonce: expectation.nonce_b64,
                session_id: expectation.session_id_b64,
                session_public_key: expectation.session_public_key_b64,
            },
            now,
        )?;
        Ok(())
    }
}
