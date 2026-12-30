//! Minimal construction tests for the Nitro build.
//!
//! The build compiles a manifest, its detached signature, and the pinned
//! release public key in. These tests prove the signed policy is usable when
//! the manifest is real and fails closed when it is not, without needing the
//! NSM device or the network. Test keys are generated per run and never
//! committed.

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use ed25519_dalek::{Signer as _, SigningKey};
use sha2::{Digest as _, Sha256};

use cottage_protocol::MODE_NITRO;

use crate::modes::nitro::{compiled_manifest_is_placeholder, NitroPolicy};
use crate::modes::{AttestationPolicy as _, Policy};

fn test_key() -> SigningKey {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).expect("random seed");
    SigningKey::from_bytes(&seed)
}

fn public_key_std(key: &SigningKey) -> String {
    STANDARD.encode(key.verifying_key().to_bytes())
}

fn public_key_url(key: &SigningKey) -> String {
    URL_SAFE_NO_PAD.encode(key.verifying_key().to_bytes())
}

fn release_manifest() -> String {
    let source = "0123456789abcdef0123456789abcdef01234567";
    let image = "cd".repeat(32);
    let oci = "ef".repeat(32);
    let recipe = "12".repeat(32);
    let lockfile = "34".repeat(32);
    let pcr = "ab".repeat(48);
    format!(
        "{{\n  \"version\": 1,\n  \"measurement\": \"release\",\n  \"placeholder\": false,\n  \"source_revision\": \"{source}\",\n  \"image_sha256\": \"{image}\",\n  \"oci_image_digest\": \"sha256:{oci}\",\n  \"source_tag\": \"core-proxy-v0.1.0\",\n  \"build_recipe_sha256\": \"{recipe}\",\n  \"lockfile_hashes\": {{\"bun.lock\": \"{lockfile}\"}},\n  \"pcrs\": {{\"0\": \"{pcr}\", \"1\": \"{pcr}\", \"2\": \"{pcr}\"}}\n}}\n"
    )
}

fn signature_json(manifest: &str, key: &SigningKey, key_id: &str) -> String {
    let digest = Sha256::digest(manifest.as_bytes());
    let signature = key.sign(manifest.as_bytes());
    format!(
        "{{\"version\":1,\"algorithm\":\"ed25519\",\"key_id\":\"{key_id}\",\"manifest_sha256\":\"{}\",\"signature\":\"{}\"}}",
        digest
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>(),
        STANDARD.encode(signature.to_bytes())
    )
}

#[test]
fn the_compiled_manifest_policy_matches_the_build_input() {
    let result = NitroPolicy::from_build();
    if compiled_manifest_is_placeholder() {
        // The manifest in this tree is a placeholder, so a build from it must
        // refuse to verify anything. This is the release fail-closed property:
        // a binary built without a real pinned manifest cannot serve
        // attestation.
        let error = result
            .err()
            .expect("the placeholder manifest must be refused");
        assert_eq!(error.code, "startup_failed");
    } else {
        // An externally pinned test-signed manifest must verify and name the
        // Nitro mode.
        let policy = result.expect("the pinned signed manifest must verify");
        assert_eq!(policy.mode(), MODE_NITRO);
        let boxed = Policy::boxed(Box::new(policy));
        assert_eq!(boxed.mode(), MODE_NITRO);
    }
}

#[test]
fn a_placeholder_manifest_is_refused() {
    let placeholder =
        r#"{"version":1,"measurement":"unreleased-placeholder","placeholder":true,"pcrs":{}}"#;
    let key = test_key();
    let signature = signature_json(placeholder, &key, "release-2026-01");
    assert!(
        NitroPolicy::from_signed_manifest(placeholder, &signature, &public_key_std(&key)).is_err()
    );
}

#[test]
fn a_signed_manifest_is_accepted_in_both_key_encodings() {
    let key = test_key();
    let manifest = release_manifest();
    let signature = signature_json(&manifest, &key, "release-2026-01");
    for encoded in [public_key_std(&key), public_key_url(&key)] {
        let policy = NitroPolicy::from_signed_manifest(&manifest, &signature, &encoded)
            .expect("signed policy");
        assert_eq!(policy.mode(), MODE_NITRO);
        let boxed = Policy::boxed(Box::new(policy));
        assert_eq!(boxed.mode(), MODE_NITRO);
    }
}

#[test]
fn a_tampered_signed_manifest_is_refused() {
    let key = test_key();
    let manifest = release_manifest();
    let signature = signature_json(&manifest, &key, "release-2026-01");
    let tampered = manifest.replace("\"release\"", "\"releasf\"");
    let error = NitroPolicy::from_signed_manifest(&tampered, &signature, &public_key_std(&key))
        .err()
        .expect("tampered manifest must be refused");
    assert_eq!(error.code, "startup_failed");
    // A whitespace-only change still alters the exact signed bytes.
    let padded = format!("{manifest} ");
    assert!(NitroPolicy::from_signed_manifest(&padded, &signature, &public_key_std(&key)).is_err());
}

#[test]
fn a_signed_manifest_with_wrong_or_missing_key_is_refused() {
    let key = test_key();
    let other = test_key();
    let manifest = release_manifest();
    let signature = signature_json(&manifest, &key, "release-2026-01");
    for bad_key in [
        public_key_std(&other),
        String::new(),
        STANDARD.encode([0u8; 32]),
        STANDARD.encode([1u8; 31]),
        "not base64".to_string(),
    ] {
        let error = NitroPolicy::from_signed_manifest(&manifest, &signature, &bad_key)
            .err()
            .expect("bad key must be refused");
        assert_eq!(error.code, "startup_failed");
    }
    assert!(NitroPolicy::from_signed_manifest(&manifest, "", &public_key_std(&key)).is_err());
}

#[test]
fn a_signed_manifest_with_missing_release_fields_is_refused() {
    let key = test_key();
    let source = "0123456789abcdef0123456789abcdef01234567";
    let manifest =
        release_manifest().replace(&format!("\"source_revision\": \"{source}\",\n  "), "");
    let signature = signature_json(&manifest, &key, "release-2026-01");
    assert!(
        NitroPolicy::from_signed_manifest(&manifest, &signature, &public_key_std(&key)).is_err()
    );
}

#[test]
fn a_signed_manifest_missing_new_release_bindings_is_refused() {
    let key = test_key();
    for marker in [
        "\"oci_image_digest\": \"sha256:",
        "\"source_tag\": \"core-proxy-v0.1.0\"",
        "\"build_recipe_sha256\": \"",
        "\"lockfile_hashes\": {\"bun.lock\": \"",
    ] {
        let manifest = release_manifest()
            .lines()
            .filter(|line| !line.contains(marker))
            .collect::<Vec<_>>()
            .join("\n");
        let signature = signature_json(&manifest, &key, "release-2026-01");
        assert!(
            NitroPolicy::from_signed_manifest(&manifest, &signature, &public_key_std(&key))
                .is_err()
        );
    }
}
