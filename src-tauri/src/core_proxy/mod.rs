//! Native client for the Cottage core proxy protocol v1.
//!
//! This module implements the client side of `services/core-proxy/spec/protocol.md`
//! independently of the server crate: attestation verification, the HPKE
//! session, sealed request envelopes, and response frames. Every request fetches
//! a fresh attestation with a fresh nonce and establishes a fresh HPKE session;
//! there is no verified-session cache and no TOFU.

pub mod attestation;
pub mod client;
pub mod release;
pub mod session;
#[cfg(test)]
pub mod test_support;

pub use attestation::{Measurement, Verifier};
pub use client::{sealed_client, CoreError, CoreHttp, ReqwestCoreHttp, SealedClient};
pub use release::{
    verify_and_admit, verify_quote_against, verify_release_bundle, Admission, CoreRelease,
    PinnedRoots, QuoteResponse, ReleaseError, ReleaseErrorCode, ReleaseIdentity, VerifiedRelease,
};
pub use session::Route;
