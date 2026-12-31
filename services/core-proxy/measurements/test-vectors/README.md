# Synthetic manifest test vectors

This directory is test-only and is never a trust anchor. It holds a fixed,
synthetic Nitro release manifest, its detached Ed25519 signature, the matching
public key, and the deterministic signing seed used to create both. The seed
is derived from a public string and exists only so Rust and TypeScript tests
can share one verifier fixture and sign negative cases such as a placeholder
manifest. Never use this key for a release. Measurement signing and
verification paths reject the public test-vector key in addition to
manifest/sidecar dev/test markers, and the release trust-root generator rejects
every fixture root ID and public-key fingerprint. These vectors are for
measurement/tool tests only and are not client trust anchors.

Files:

- `nitro-manifest.test-release.json` — exact manifest bytes the signature covers.
- `nitro-manifest.test-release.sig.json` — detached signature sidecar.
- `test-release-public-key.hex` — 32-byte public key as 64 lowercase hex.
- `test-signing-seed.hex` — test-only 32-byte Ed25519 seed.

Regenerate only intentionally. The manifest text includes a trailing newline;
any byte change invalidates the signature.
