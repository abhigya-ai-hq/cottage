//! Entitlement tokens.
//!
//! The core verifies these. The local proxy forwards the token inside the
//! sealed envelope and never parses or logs it. This implementation exists so
//! the vectors are checked in both languages and so the format has one written
//! definition.

use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};

use crate::b64;
use crate::{Error, Result, ED25519_KEY_LEN, MAX_TOKEN_LEN};

/// The verified claims of an entitlement token.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Claims {
    /// Subject, the user the token authorises.
    pub sub: String,
    /// Expiry, Unix seconds.
    pub exp: i64,
    /// Authorised scope, `chat` for chat completions.
    pub scope: String,
}

/// Split a token into its payload and signature bytes.
pub fn split(token: &str) -> Result<(Vec<u8>, Vec<u8>)> {
    if token.len() > MAX_TOKEN_LEN {
        return Err(Error::TooLarge {
            field: "token",
            got: token.len(),
            limit: MAX_TOKEN_LEN,
        });
    }
    let mut parts = token.split('.');
    let payload = parts.next().ok_or(Error::Json("token"))?;
    let signature = parts.next().ok_or(Error::Json("token"))?;
    if parts.next().is_some() {
        return Err(Error::Json("token"));
    }
    Ok((b64::decode_url(payload)?, b64::decode_url(signature)?))
}

/// Verify a token and return its claims.
pub fn verify(token: &str, public_key: &[u8], now: i64, required_scope: &str) -> Result<Claims> {
    if public_key.len() != ED25519_KEY_LEN {
        return Err(Error::Attestation("entitlement key"));
    }
    let key_bytes: [u8; ED25519_KEY_LEN] = public_key
        .try_into()
        .map_err(|_| Error::Attestation("entitlement key"))?;
    let key =
        VerifyingKey::from_bytes(&key_bytes).map_err(|_| Error::Attestation("entitlement key"))?;
    let (payload, signature_bytes) = split(token)?;
    let signature = Signature::from_slice(&signature_bytes).map_err(|_| Error::Signature)?;
    key.verify_strict(&payload, &signature)
        .map_err(|_| Error::Signature)?;
    let claims: Claims = serde_json::from_slice(&payload).map_err(|_| Error::Json("claims"))?;
    if claims.sub.is_empty() {
        return Err(Error::Attestation("subject missing"));
    }
    if claims.exp <= now {
        return Err(Error::Expired("token"));
    }
    if claims.scope != required_scope {
        return Err(Error::Attestation("scope"));
    }
    Ok(claims)
}

#[cfg(test)]
mod tests {
    use super::*;

    const VECTORS: &str = include_str!("../../../spec/vectors/entitlement.json");

    #[derive(Deserialize)]
    struct Vectors {
        public_key_b64: String,
        scope: String,
        valid: Case,
        expired: Case,
        wrong_scope: Case,
        bad_signature: Case,
        missing_sub: Case,
    }

    #[derive(Deserialize)]
    struct Case {
        token: String,
        exp: i64,
    }

    fn vectors() -> Vectors {
        serde_json::from_str(VECTORS).unwrap()
    }

    fn key(vectors: &Vectors) -> Vec<u8> {
        b64::decode_url(&vectors.public_key_b64).unwrap()
    }

    #[test]
    fn valid_token_verifies() {
        let vectors = vectors();
        let claims = verify(
            &vectors.valid.token,
            &key(&vectors),
            1_700_000_000,
            &vectors.scope,
        )
        .unwrap();
        assert_eq!(claims.sub, "user-test-1");
        assert_eq!(claims.exp, vectors.valid.exp);
    }

    #[test]
    fn expired_token_is_rejected() {
        let vectors = vectors();
        assert!(matches!(
            verify(
                &vectors.expired.token,
                &key(&vectors),
                vectors.expired.exp + 1,
                &vectors.scope
            ),
            Err(Error::Expired(_))
        ));
    }

    #[test]
    fn wrong_scope_is_rejected() {
        let vectors = vectors();
        assert!(matches!(
            verify(
                &vectors.wrong_scope.token,
                &key(&vectors),
                1_700_000_000,
                &vectors.scope
            ),
            Err(Error::Attestation("scope"))
        ));
    }

    #[test]
    fn bad_signature_is_rejected() {
        let vectors = vectors();
        assert!(matches!(
            verify(
                &vectors.bad_signature.token,
                &key(&vectors),
                1_700_000_000,
                &vectors.scope
            ),
            Err(Error::Signature)
        ));
        let other = vec![0x11u8; ED25519_KEY_LEN];
        assert!(verify(&vectors.valid.token, &other, 1_700_000_000, &vectors.scope).is_err());
    }

    #[test]
    fn missing_subject_is_rejected() {
        let vectors = vectors();
        assert!(verify(
            &vectors.missing_sub.token,
            &key(&vectors),
            1_700_000_000,
            &vectors.scope
        )
        .is_err());
    }

    #[test]
    fn malformed_tokens_are_rejected() {
        let vectors = vectors();
        let key = key(&vectors);
        for token in ["", "only-one-part", "a.b.c", "!!!.???", "."] {
            assert!(
                verify(token, &key, 1_700_000_000, &vectors.scope).is_err(),
                "{token}"
            );
        }
        assert!(verify(
            &vectors.valid.token,
            &[0u8; 31],
            1_700_000_000,
            &vectors.scope
        )
        .is_err());
    }
}
