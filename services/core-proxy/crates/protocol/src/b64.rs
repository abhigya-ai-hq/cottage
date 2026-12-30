//! Base64 helpers for the two encodings the protocol uses.
//!
//! Everything that is not a document is base64url without padding. Documents
//! are standard base64 with padding. Mixing them is a protocol error, so the
//! two live in separate functions.

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;

use crate::{Error, Result};

/// Encode bytes as unpadded base64url.
pub fn encode_url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Decode unpadded base64url.
pub fn decode_url(value: &str) -> Result<Vec<u8>> {
    URL_SAFE_NO_PAD
        .decode(value.as_bytes())
        .map_err(|_| Error::Encoding("base64url"))
}

/// Encode bytes as padded standard base64.
pub fn encode_std(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

/// Decode padded standard base64.
pub fn decode_std(value: &str) -> Result<Vec<u8>> {
    STANDARD
        .decode(value.as_bytes())
        .map_err(|_| Error::Encoding("base64"))
}

/// Decode unpadded base64url and require an exact length.
pub fn decode_url_fixed(value: &str, len: usize) -> Result<Vec<u8>> {
    let bytes = decode_url(value)?;
    if bytes.len() != len {
        return Err(Error::Length {
            field: "base64url",
            want: len,
            got: bytes.len(),
        });
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_both_encodings() {
        let bytes = [0u8, 1, 2, 250, 251, 252, 253, 254, 255];
        assert_eq!(decode_url(&encode_url(&bytes)).unwrap(), bytes);
        assert_eq!(decode_std(&encode_std(&bytes)).unwrap(), bytes);
        assert!(!encode_url(&bytes).contains('='));
    }

    #[test]
    fn rejects_the_wrong_alphabet() {
        // Standard base64 padding is not accepted as base64url.
        assert!(decode_url("aa==").is_err());
        assert!(decode_std("-_").is_err());
    }

    #[test]
    fn enforces_exact_length() {
        assert!(decode_url_fixed(&encode_url(&[0u8; 16]), 16).is_ok());
        assert!(decode_url_fixed(&encode_url(&[0u8; 15]), 16).is_err());
    }
}
