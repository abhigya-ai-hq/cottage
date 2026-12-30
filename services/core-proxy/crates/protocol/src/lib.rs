//! Cottage core proxy protocol v1.
//!
//! This crate is the shared definition of the wire contract in
//! `spec/protocol.md`: attestation verification, the HPKE session, the sealed
//! request envelope, response framing, and entitlement verification.
//!
//! The client half (this crate) and the core half (Go, in `core/`) implement
//! the same bytes. Nothing here holds a long-lived secret: session keys live in
//! [`session::ClientSession`] and are zeroized when it drops.

#![deny(unsafe_code)]
#![warn(missing_docs)]

// Exactly one attestation mode must be selected. A build with none has no
// verifier, and a build with two could accept a document under the wrong
// policy, so both are compile errors rather than a runtime check.

#[cfg(not(any(feature = "dev", feature = "nitro", feature = "off")))]
compile_error!("select an attestation mode: dev (default), nitro, or off");

#[cfg(any(
    all(feature = "dev", feature = "nitro"),
    all(feature = "dev", feature = "off"),
    all(feature = "nitro", feature = "off")
))]
compile_error!("select exactly one attestation mode");

pub mod attestation;
pub mod b64;
pub mod entitlement;
pub mod error;
pub mod session;

pub use error::{Error, Result};

/// Protocol version carried in attestation documents and request envelopes.
pub const VERSION: u8 = 1;

/// HPKE `info` string for `SetupBaseS`.
pub const HPKE_INFO: &[u8] = b"confide/core/v1";

/// HPKE exporter label for the 32-byte session secret.
pub const EXPORT_LABEL: &[u8] = b"confide/core/v1";

/// HKDF info for the client-to-core key.
pub const C2S_INFO: &[u8] = b"confide/core/v1/c2s";

/// HKDF info for the core-to-client key.
pub const S2C_INFO: &[u8] = b"confide/core/v1/s2c";

/// ASCII suffix appended to the AAD of a request.
pub const AAD_REQUEST: &[u8] = b"req";

/// ASCII suffix appended to the AAD of a response frame.
pub const AAD_RESPONSE: &[u8] = b"res";

/// Length of a `session_id`.
pub const SESSION_ID_LEN: usize = 16;

/// Length of an attestation `nonce`.
pub const NONCE_LEN: usize = 32;

/// Length of an X25519 public key.
pub const X25519_KEY_LEN: usize = 32;

/// Length of an Ed25519 public key.
pub const ED25519_KEY_LEN: usize = 32;

/// Length of an AES-256-GCM key.
pub const AEAD_KEY_LEN: usize = 32;

/// Length of an AES-256-GCM tag.
pub const AEAD_TAG_LEN: usize = 16;

/// Largest sealed request body accepted by the core.
pub const MAX_SEALED_REQUEST: usize = 4 * 1024 * 1024;

/// Largest plaintext the core puts in one response frame.
pub const MAX_FRAME_PLAINTEXT: usize = 32 * 1024;

/// Largest ciphertext in one response frame.
pub const MAX_FRAME_CIPHERTEXT: usize = 64 * 1024;

/// Length of the random nonce that prefixes a response frame.
pub const FRAME_NONCE_LEN: usize = 12;

/// Largest frame body a reader accepts: the random nonce plus the ciphertext.
pub const MAX_FRAME_BODY: usize = FRAME_NONCE_LEN + MAX_FRAME_CIPHERTEXT;

/// Largest entitlement token accepted by the core.
pub const MAX_TOKEN_LEN: usize = 4 * 1024;

/// Allowed difference between the client and core clocks, in seconds.
pub const CLOCK_SKEW_SECS: i64 = 300;

/// Validity window of a freshly issued attestation, in seconds.
pub const ATTESTATION_TTL_SECS: i64 = 300;

/// Replay window for `request_id` values, in seconds.
pub const REPLAY_TTL_SECS: i64 = 600;

/// The measurement reported by the reference dev harness.
#[cfg(feature = "dev")]
pub const DEV_MEASUREMENT: &str = "dev-measurement-v1";

/// Mode string for a dev attestation document.
pub const MODE_DEV: &str = "dev";

/// Mode string for a Nitro attestation document.
pub const MODE_NITRO: &str = "nitro";

/// Mode string for the static-key test mode.
pub const MODE_OFF: &str = "off";
