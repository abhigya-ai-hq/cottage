# Release trust inputs

This directory holds the build-time trust-root input and JSON schemas for the
release-policy trust layer. The normative contract is
[`docs/release-trust.md`](../../../docs/release-trust.md).

## Files

| Path | Purpose |
| --- | --- |
| `trust-roots.dev.json` | Canonical published test root for debug/test builds only: id `release-root-dev-2026-01`, public key `JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0` from `spec/vectors/dev-attestation.json`. Contains no production key. |
| `schema/trust-roots.schema.json` | Shape of a selected trust-root file. |
| `schema/certificate.schema.json` | Shape of the root-signed certificate payload. |
| `schema/policy.schema.json` | Shape of the release-signed policy payload. |
| `schema/bundle.schema.json` | Shape of the `GET`/`HEAD` `/release/v1/bundle` document. |
| `schema/floor.schema.json` | Shape of the per-origin durable floor record. |

Schemas cover JSON shape only. Duplicate keys at every nesting level, unknown or
missing fields, canonical base64url, exact signed bytes, origin canonicalization,
sequence bounds, the 16 KiB bundle ceiling, root/certificate/policy signatures,
and uniqueness are verifier rules enforced in code.

## Production root source and build selection

Production trust roots come only from an owner-supplied file named by the
`COTTAGE_TRUST_ROOTS_FILE` environment variable:

```bash
COTTAGE_TRUST_ROOTS_FILE=/secure/cottage/trust-roots.json \
  bun scripts/generate-trust-roots.ts
```

No production public key is committed to this repository. The committed
`trust-roots.dev.json` contains only the canonical published test root
(`release-root-dev-2026-01`, public key
`JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0`, seed
`QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8` published in
`spec/vectors/dev-attestation.json`) and is selected only for debug/test builds.
Do not invent a replacement dev root; the dev serving bundle and the shared
vectors use this same root.

Selection rules implemented by `scripts/generate-trust-roots.ts`:

- **Debug/test build** (`COTTAGE_RELEASE_BUILD` is not `1` and `--release` is
  absent):
  - With `COTTAGE_TRUST_ROOTS_FILE` set, that explicit owner path is validated
    and fixture root IDs/fingerprints are rejected.
  - Without it, `services/core-proxy/release/trust-roots.dev.json` is selected.
- **Release build** (`COTTAGE_RELEASE_BUILD=1` or `--release`):
  - `COTTAGE_TRUST_ROOTS_FILE` is required. There is no fallback to the dev
    file.
  - The owner file is validated and every fixture root ID and every fixture
    public-key fingerprint recorded in
    `services/core-proxy/spec/fixtures/release-test-keys.json` is rejected.
  - The generator never emits a production key when the variable is missing.

Relative owner paths are resolved from the repository root.

Client release staging uses the protected `release` environment secret
`COTTAGE_TRUST_ROOTS_B64`, which holds standard base64 of one owner
trust-root JSON file. `scripts/release/stage-client-trust-roots.ts` decodes it
to `$RUNNER_TEMP/cottage-release-trust-roots/trust-roots.json` (mode 0600),
rejects missing, empty, invalid-base64, placeholder, test-only, synthetic, or
fixture-root input, and validates the file with release-mode generator rules.
The release workflow then runs `bun run trust-roots:generate` and the packaged
build with `COTTAGE_RELEASE_BUILD=1` and `COTTAGE_TRUST_ROOTS_FILE` pointing at
that staged file. Typecheck and test steps run before staging and use the
committed dev root. The staged file is never committed and no production root
or private key is stored in the repository.

The selected file must be strict UTF-8 JSON with exact shape:

```json
{
  "version": 1,
  "roots": [
    {
      "id": "release-root-2026-01",
      "public_key": "<43-character unpadded base64url of 32 Ed25519 bytes>"
    }
  ]
}
```

It must have at least one root, unique root IDs matching
`[a-z0-9][a-z0-9._-]{0,63}`, unique non-zero 32-byte Ed25519 public keys in
canonical unpadded base64url, no duplicate JSON keys, and no unknown or missing
fields.

## Generated outputs

The generator writes deterministic, ignored modules consumed by the clients:

| Output | Consumer |
| --- | --- |
| `src/m1/releaseTrust/trustRoots.generated.ts` | TypeScript / browser build |
| `src-tauri/src/core_proxy/trust_roots.generated.rs` | Rust / Tauri build |

Both files export/declare `TRUST_ROOTS_RELEASE_BUILD`, `TRUST_ROOTS_SOURCE`
(`"dev"` or `"owner"`), and the root list. They contain root IDs and public keys
only, never an input path or private key. Do not commit them; the build
regenerates them from the selected input.

Fixture roots are test-only. Their private seeds live only in
`services/core-proxy/spec/fixtures/release-test-keys.json`, marked
`non_production: true`. The canonical root entry is the published dev root above
(`role: "published_dev_root_test_only"`). The other fixture roots are never
trusted dev roots: one test-only rotation root pinned only by the
`valid-two-pinned-roots` and `valid-two-pinned-roots-rotation` vectors (`role:
"test_only_rotation_root_never_dev"`, and rejected when only the dev root is
pinned) and one negative untrusted root (`role:
"test_only_untrusted_negative_root"`). Release builds reject every
fixture root ID and fingerprint even if an owner file accidentally names one.

## Rotation

Root rotation is a breaking trust transition. Ship clients pinning both the old
and new roots, then start signing bundles under the new root. Remove the old
root only in a later client release. There is no runtime root fetch and no
revocation in this version.

## Tests

```bash
bun test ./scripts/generate-trust-roots.test.ts
```

The test covers debug selection, release selection, duplicate root IDs and
keys, malformed input, fixture rejection in release mode, deterministic output,
and syntax/shape lint for the shared release vectors in
`services/core-proxy/spec/release-trust-vectors.json`. Client release staging
is covered by `bun test ./scripts/release/stage-client-trust-roots.test.ts`.
