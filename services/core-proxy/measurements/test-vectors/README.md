# Synthetic manifest test vectors

This directory is test-only and is never a trust anchor. It holds a fixed,
synthetic Nitro release manifest, its detached Ed25519 signature, the matching
public key, and the deterministic signing seed used to create both. The seed
is derived from a public string and exists only so Rust and TypeScript tests
can share one verifier fixture and sign negative cases such as a placeholder
manifest. Never use this key for a release. The Go measurement tool's
`sign`/`verify` commands and the TypeScript `verifySignedNitroManifest` helper
accept this public test-vector key and test-only/synthetic key IDs for vector
tests; they do not provide release-pin rejection. The old shell release guards
that rejected these fixtures were removed and are not replaced by those
measurement helpers. Release hygiene lives in the release paths: the release
trust-root generator and staging script reject fixture roots/fingerprints and
placeholder/test-only/synthetic/non-production markers for client trust roots,
and the proxy measurement build-input check rejects placeholder/dev/test/
synthetic/fixture marker classes in inspected measurement fields. The Rust
`NitroPolicy::from_signed_manifest_json` test path also rejects the public
test-vector key and dev/test/synthetic `key_id` markers. These vectors are for
measurement/tool tests only and are not client trust anchors.

Files:

- `nitro-manifest.test-release.json` — exact manifest bytes the signature covers.
- `nitro-manifest.test-release.sig.json` — detached signature sidecar.
- `test-release-public-key.hex` — 32-byte public key as 64 lowercase hex.
- `test-signing-seed.hex` — test-only 32-byte Ed25519 seed.

Regenerate only intentionally. The manifest text includes a trailing newline;
any byte change invalidates the signature.
