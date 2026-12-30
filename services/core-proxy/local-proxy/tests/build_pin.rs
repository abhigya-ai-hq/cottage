use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};

#[path = "../build_support.rs"]
mod build_support;

const MANIFEST: &str =
    include_str!("../../measurements/test-vectors/nitro-manifest.test-release.json");

fn signing_key() -> SigningKey {
    // Deterministic synthetic test key, distinct from the checked-in
    // test-vector seed and never used for a real release.
    SigningKey::from_bytes(&[0x42; 32])
}

fn signature_json(manifest: &str, key: &SigningKey, key_id: &str) -> String {
    let digest = Sha256::digest(manifest.as_bytes());
    let hex_digest = digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let signature = STANDARD.encode(key.sign(manifest.as_bytes()).to_bytes());
    format!(
        r#"{{"version":1,"algorithm":"ed25519","key_id":"{key_id}","manifest_sha256":"{hex_digest}","signature":"{signature}"}}"#
    )
}

fn key_hex(key: &SigningKey) -> String {
    key.verifying_key()
        .as_bytes()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[test]
fn valid_signed_pin_verifies_and_accepts_all_documented_key_encodings() {
    let key = signing_key();
    let signature = signature_json(MANIFEST, &key, "release-2026-01");
    let raw = key.verifying_key().to_bytes();
    let expected = STANDARD.encode(raw);
    for key_input in [
        raw.to_vec(),
        expected.as_bytes().to_vec(),
        URL_SAFE_NO_PAD.encode(raw).into_bytes(),
        key_hex(&key).into_bytes(),
        format!("{}\n", key_hex(&key)).into_bytes(),
    ] {
        assert_eq!(
            build_support::validate_release_pin(MANIFEST, &signature, &key_input).unwrap(),
            expected
        );
    }
}

#[test]
fn placeholder_zero_and_test_vector_keys_are_rejected() {
    let key = signing_key();
    let signature = signature_json(MANIFEST, &key, "release-2026-01");
    let zero = [0u8; 32];
    for key_input in [
        zero.to_vec(),
        STANDARD.encode(zero).into_bytes(),
        "0".repeat(64).into_bytes(),
    ] {
        assert!(build_support::validate_release_pin(MANIFEST, &signature, &key_input).is_err());
    }
    let test_key = build_support::TEST_VECTOR_PUBLIC_KEY_HEX;
    let raw_test_key = (0..32)
        .map(|index| u8::from_str_radix(&test_key[index * 2..index * 2 + 2], 16).unwrap())
        .collect::<Vec<_>>();
    for key_input in [
        test_key.as_bytes().to_vec(),
        STANDARD.encode(&raw_test_key).into_bytes(),
        raw_test_key,
    ] {
        assert!(build_support::validate_release_pin(MANIFEST, &signature, &key_input).is_err());
    }
}

#[test]
fn wrong_key_bad_signature_bad_key_encoding_and_tampered_manifest_are_rejected() {
    let key = signing_key();
    let signature = signature_json(MANIFEST, &key, "release-2026-01");
    let key_bytes = key.verifying_key().to_bytes();
    let wrong_key = SigningKey::from_bytes(&[0x24; 32]);
    assert!(build_support::validate_release_pin(
        MANIFEST,
        &signature,
        wrong_key.verifying_key().as_bytes()
    )
    .is_err());
    assert!(build_support::validate_release_pin(MANIFEST, &signature, &[0u8; 31]).is_err());
    assert!(build_support::validate_release_pin(MANIFEST, &signature, b"not a key").is_err());
    assert!(
        build_support::validate_release_pin(&format!("{MANIFEST} "), &signature, &key_bytes)
            .is_err()
    );

    let wrong_signature = signature_json(MANIFEST, &wrong_key, "release-2026-01");
    assert!(build_support::validate_release_pin(MANIFEST, &wrong_signature, &key_bytes).is_err());

    let sig = key.sign(MANIFEST.as_bytes());
    let mut bad_bytes = signature.clone();
    let hex_signature = STANDARD.encode(sig.to_bytes());
    let replaced = if let Some(rest) = hex_signature.strip_prefix('A') {
        format!("B{rest}")
    } else if let Some(rest) = hex_signature.strip_prefix('B') {
        format!("A{rest}")
    } else {
        format!("A{}", &hex_signature[1..])
    };
    bad_bytes = bad_bytes.replace(&hex_signature, &replaced);
    assert!(build_support::validate_release_pin(MANIFEST, &bad_bytes, &key_bytes).is_err());
}

#[test]
fn signature_schema_duplicate_unknown_and_marker_fields_are_rejected() {
    let key = signing_key();
    let signature = signature_json(MANIFEST, &key, "release-2026-01");
    let key_bytes = key.verifying_key().to_bytes();
    for bad in [
        signature.replace("\"version\":1", "\"version\":2"),
        signature.replace("\"algorithm\":\"ed25519\"", "\"algorithm\":\"rsa\""),
        signature.replace(
            "\"key_id\":\"release-2026-01\"",
            "\"key_id\":\"placeholder-not-a-release-key\"",
        ),
        signature.replace(
            "\"key_id\":\"release-2026-01\"",
            "\"key_id\":\"test-only-synthetic-key\"",
        ),
        signature.replace("\"key_id\":\"release-2026-01\"", "\"key_id\":\"dev-local\""),
        signature.replacen('{', r#"{"extra":true,"#, 1),
        signature.replacen(
            r#""algorithm":"ed25519""#,
            r#""algorithm":"ed25519","algorithm":"ed25519""#,
            1,
        ),
        signature.replace("==", ""),
    ] {
        assert!(
            build_support::validate_release_pin(MANIFEST, &bad, &key_bytes).is_err(),
            "expected rejection for {bad}"
        );
    }
}
