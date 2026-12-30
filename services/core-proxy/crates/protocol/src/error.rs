//! Protocol errors.
//!
//! Every variant is a fail-closed outcome: the caller must end the request and
//! must not retry in plaintext.

use thiserror::Error as ThisError;

/// Result alias for the protocol crate.
pub type Result<T> = std::result::Result<T, Error>;

/// A protocol failure.
#[derive(Debug, ThisError)]
pub enum Error {
    /// A field was not encoded with the expected alphabet or padding.
    #[error("{0} encoding is invalid")]
    Encoding(&'static str),
    /// A fixed-length field had the wrong length.
    #[error("{field} must be {want} bytes, got {got}")]
    Length {
        /// Field name.
        field: &'static str,
        /// Expected length.
        want: usize,
        /// Observed length.
        got: usize,
    },
    /// A field exceeded its protocol limit.
    #[error("{field} is too large: {got} bytes, limit {limit}")]
    TooLarge {
        /// Field name.
        field: &'static str,
        /// Observed size.
        got: usize,
        /// Limit.
        limit: usize,
    },
    /// HPKE failed to set up or to process a message.
    #[error("hpke failure: {0}")]
    Hpke(&'static str),
    /// AEAD encryption or decryption failed.
    #[error("aead failure")]
    Aead,
    /// The key derivation failed.
    #[error("key derivation failed")]
    Kdf,
    /// JSON did not parse or did not have the expected shape.
    #[error("malformed {0}")]
    Json(&'static str),
    /// The attestation document failed verification.
    #[error("attestation rejected: {0}")]
    Attestation(&'static str),
    /// A signature did not verify.
    #[error("signature rejected")]
    Signature,
    /// A timestamp was outside its allowed window.
    #[error("{0} expired")]
    Expired(&'static str),
    /// A timestamp was too far in the future.
    #[error("{0} is not yet valid")]
    NotYetValid(&'static str),
    /// A nonce, session id, or key did not match the value that was requested.
    #[error("{0} mismatch")]
    Mismatch(&'static str),
    /// The framing was truncated or the sequence was wrong.
    #[error("framing rejected: {0}")]
    Framing(&'static str),
    /// A frame was larger than the reader accepts.
    #[error("frame is too large")]
    FrameTooLarge,
    /// The session already carried its one request.
    #[error("this session already carried a request")]
    SessionUsed,
    /// The build does not support the requested mode.
    #[error("unsupported mode: {0}")]
    UnsupportedMode(&'static str),
    /// The system random number generator failed.
    #[error("entropy failure")]
    Entropy,
}

impl Error {
    /// A stable machine-readable code for sealed errors and logs.
    pub fn code(&self) -> &'static str {
        match self {
            Error::Encoding(_) | Error::Length { .. } | Error::Json(_) => "bad_request",
            Error::TooLarge { .. } | Error::FrameTooLarge => "payload_too_large",
            Error::Signature | Error::Expired(_) | Error::NotYetValid(_) => "unauthorized",
            Error::SessionUsed => "replayed",
            Error::Attestation(_) | Error::Mismatch(_) | Error::UnsupportedMode(_) => {
                "attestation_failed"
            }
            Error::Hpke(_) | Error::Aead | Error::Kdf | Error::Entropy => "seal_failed",
            Error::Framing(_) => "frame_rejected",
        }
    }
}
