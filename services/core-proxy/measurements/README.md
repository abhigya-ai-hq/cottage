# Measurements

A client sends plaintext only to an image whose measurement it recognises. Two
manifests describe that decision.

## `dev-manifest.json`

The reference dev harness. It names the dev root id and the measurement
`dev-measurement-v1`, and it pins nothing: the dev root is generated per run and
handed to the client through `COTTAGE_DEV_ROOT`. A dev build trusts whoever
holds that root. There is no production key here, and there is no protection:
dev mode exists to prove the protocol plumbing.

## `nitro-manifest.json`: measurement and build input

`nitro-manifest.json` in the repository is a **placeholder measurement
manifest**: it sets `"placeholder": true` and pins no PCRs. It and its
placeholder sidecar fixtures are measurement/build-input test material, not a
client trust anchor:

| File | Placeholder value | Purpose |
| --- | --- | --- |
| `nitro-manifest.json` | `placeholder: true`, measurement `unreleased-placeholder`, no PCRs | Measurement manifest schema example and exact-bytes fixture for measurement tooling. |
| `nitro-manifest.sig.json` | `key_id: placeholder-not-a-release-key`, signature of 64 zero bytes, digest of the placeholder bytes | Detached measurement-signature sidecar schema example. |
| `release-public-key.hex` | 64 lowercase zero hex characters | Measurement-tool public-key fixture; not a client trust root. |

The placeholder values are deliberately fake. Client trust is defined by the
release-trust layer in `../../../docs/release-trust.md` and
`../release/README.md`: clients pin root public keys at build time through
`scripts/generate-trust-roots.ts`, receive the signed release-policy bundle
from `GET`/`HEAD /release/v1/bundle`, verify the root/certificate/policy chain
and floor, and match a fresh attestation quote to an admitted policy entry.
The measurement manifest is used to construct and inspect proxy build inputs
and record reproducible-build metadata; it is **not** copied into client trust
paths and does not decide client acceptance or connection policy. There is no
runtime fetch of trust roots and no unsigned override.

The Tauri Rust client and TypeScript client still contain legacy synthetic
manifest verification helpers and shared test vectors for measurement-tool
coverage. They reject placeholders and invalid signatures on those test paths.
The Rust `NitroPolicy::from_signed_manifest_json` path also rejects the public
test-vector key and dev/test/synthetic `key_id` markers. The TypeScript
`verifySignedNitroManifest` helper accepts the public test-vector key and
synthetic test markers for vector coverage; it is not a release-pin gate.
Production Nitro acceptance uses the signed release policy and trust roots
instead of an embedded compiled-manifest pin. The committed placeholder
measurement fixture produces a placeholder error if a synthetic verification
helper is run over it, and dev/test builds never treat it as accepted trust
material.

`measurements/test-vectors/` contains fixed **test-only** synthetic signed
vectors shared by Rust and TypeScript tests: a non-placeholder measurement
manifest, its sidecar, a test-only public key hex, and the test-only signing
seed. They are never a trust anchor and must never be used for a release. The
Go measurement tool's `sign`/`verify` commands and the TypeScript
`verifySignedNitroManifest` helper are measurement/test helpers: they accept
the public test-vector key and test-only/synthetic key IDs for vector coverage
and do not provide release-pin rejection; the old shell release guards that
previously rejected them were removed and are not recreated by these helpers.
Release hygiene lives in the release paths: the release trust-root generator
and `scripts/release/stage-client-trust-roots.ts` reject every fixture root ID
and public-key fingerprint from `../spec/fixtures/release-test-keys.json` plus
placeholder/test-only/synthetic/non-production marker input, and
`services/core-proxy/scripts/check-measurement-build-input.sh` rejects
placeholder/dev/test/synthetic/fixture marker classes in the inspected proxy
measurement fields and known fixture marker literals. These measurement
helpers must never be used as release trust anchors.

### Payload schema

The payload schema is `nitro-manifest.schema.json`. A placeholder is
schema-valid with only `version`, `measurement`, `placeholder`, and `pcrs`
(`source_revision`, `image_sha256`, and the other release fields may be
absent). A release manifest must have `"placeholder": false` and all of these
fields:

| Field | Meaning |
| --- | --- |
| `version` | Manifest schema version, must be `1`. |
| `measurement` | Human-readable id, nonempty and at most 128 characters. |
| `placeholder` | `true` only in the in-repo template; a release requires `false`. |
| `source_revision` | Git revision the image was built from, 7 to 64 lowercase hex characters. |
| `image_sha256` | Digest of the enclave image (EIF) / measurement artifact, 64 lowercase hex characters. |
| `oci_image_digest` | OCI registry digest of the measured **core** proxy image, `sha256:` followed by 64 lowercase hex characters. Binds only the core image. |
| `source_tag` | Exact proxy release tag, matching `^core-proxy-v[0-9][0-9A-Za-z.+-]*$`. |
| `build_recipe_sha256` | SHA-256 of the reproducible build recipe inputs, 64 lowercase hex characters. |
| `lockfile_hashes` | Non-empty object mapping repository-relative lockfile paths to 64 lowercase hex SHA-256 values. Paths use `/` segments matching `^[A-Za-z0-9_+-][A-Za-z0-9._+-]*(/[A-Za-z0-9_+-][A-Za-z0-9._+-]*)*$` (no leading slash, no `..`, no empty segment), for example `bun.lock`, `src-tauri/Cargo.lock`, `services/core-proxy/go.sum`, `services/core-proxy/Cargo.lock`. |
| `pcrs.0`, `pcrs.1`, `pcrs.2` | Required SHA-384 PCR values, each 96 lowercase hex characters. No other PCR keys are allowed. For a non-placeholder manifest exactly these three are required. |

`image_sha256` identifies the measured EIF/measurement artifact;
`oci_image_digest` identifies the OCI registry digest of the measured **core**
image only. They are different bindings and both are required for a release.
`source_revision` binds the source commit, `source_tag` the exact release tag,
and
`build_recipe_sha256`/`lockfile_hashes` record the build recipe and lockfile
inputs used for a reproducible build.

The schema and the Go measurement tool validate the `oci_image_digest` format
(`sha256:<64 lowercase hex>`) only: a digest string cannot identify which image
it belongs to. Build-input image binding is enforced by
`scripts/verify-release-images.sh`, which compares the measurement manifest
`oci_image_digest` with the built/pushed **core** registry digest (accepting
either `sha256:<64 lowercase hex>` or bare 64 lowercase hex for registry
inputs), and fails closed on a missing, invalid, or mismatched core digest.
This is a reproducibility/build-input check, not a client trust anchor.

`PCR0` covers the enclave image, `PCR1` the kernel and bootstrap, and `PCR2`
the application. The verifier requires all three and refuses a document with a
different value. `PCR3` (the signing certificate) and `PCR4` (the parent
instance) are intentionally not pinned: the certificate chain is verified by the
Nitro root instead.

The Go tool, protocol crate, Tauri Rust client, and TypeScript client manifest
helpers validate the payload strictly: unknown fields and duplicate JSON keys
are rejected, version must be `1`, `measurement` is 1 to 128 characters, hex
fields must be lowercase and exact length, and PCR keys must be exactly `0`,
`1`, `2` for a release. The Go `sign`/`verify` commands reject a placeholder
even if it is validly signed; `validate`/`inspect` accept placeholder manifests
for schema inspection and placeholder fixture tests. The Go measurement tool
and TypeScript `verifySignedNitroManifest` helper do not enforce release-specific
marker rejection; the release proxy check and client trust-root staging do. The
Rust legacy `NitroPolicy::from_signed_manifest_json` path rejects the public
test-vector key and dev/test/synthetic `key_id` markers.

### Detached measurement signature sidecar

The optional measurement signature sidecar lives in a separate JSON file. It
records measurement provenance for operators and is **not** a required client
or proxy release pin; release acceptance uses the signed release-policy bundle
and build-time trust roots instead. Its schema is
`nitro-manifest.sig.schema.json`:

```json
{
  "version": 1,
  "algorithm": "ed25519",
  "key_id": "release-2026-01",
  "manifest_sha256": "<64 lowercase hex sha256 of the exact manifest bytes>",
  "signature": "<standard base64 of the 64-byte Ed25519 signature over the exact manifest bytes>"
}
```

All five fields are required and no others are allowed. `key_id` matches
`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, `manifest_sha256` is 64 lowercase hex
characters, and `signature` is canonical standard padded base64 (exactly 88
characters: 86 base64 alphabet characters ending `==`) of exactly 64 bytes.
The measurement verification tools and tests enforce this shape.

**The signature is over the exact raw bytes of the manifest file, never
normalized or re-serialized JSON.** A whitespace change, key reorder, or
trailing newline added after signing invalidates it. `manifest_sha256` binds
the published payload bytes and is checked against the exact manifest bytes
before the Ed25519 signature is verified. Do not edit a manifest after signing:
change it, then sign it again.

The protocol verifier enforces the same rules in
`NitroPolicy::from_signed_manifest_json(manifest_json, signature_json,
release_public_key)`: it parses the signature strictly, requires version `1`
and algorithm `ed25519`, rejects an empty, zero, or wrong-length public key,
checks `manifest_sha256`, verifies Ed25519 over the exact manifest bytes with
the 32-byte release public key, then validates the payload and rejects a
placeholder even when it is validly signed. Production client trust comes from
the release-trust bundle and pinned roots, not from this measurement sidecar.

## Tooling

The Go CLI lives in `measurements/tool/` (standard library plus the pinned
`golang.org/x/sys` dependency for OS advisory locks; run from
`services/core-proxy`):

```bash
# Validate a payload without a key. Placeholders are allowed only with placeholder:true.
go run ./measurements/tool validate --manifest measurements/nitro-manifest.json

# Print validated flat fields for scripts (no key material).
go run ./measurements/tool inspect --manifest measurements/nitro-manifest.json

# Sign a non-placeholder manifest. The private seed is read ONLY from this env var.
COTTAGE_RELEASE_SIGNING_KEY_FILE=/secure/release-2026-01.seed \
  ./scripts/sign-manifest.sh \
    --manifest /secure/release/measurement-manifest.json \
    --out /secure/release/measurement-manifest.sig.json \
    --key-id release-2026-01

# Verify a signature and payload using only the public key.
./scripts/verify-manifest.sh \
  --manifest /secure/release/measurement-manifest.json \
  --signature /secure/release/measurement-manifest.sig.json \
  --public-key-file /secure/release/measurement-2026-01.pub
```

`sign` rejects placeholders and invalid payloads, signs the exact manifest file
bytes, writes the signature JSON atomically (temporary file in the destination
directory, then rename), and never prints key material.

Key encodings:

- **Signing seed file** (`COTTAGE_RELEASE_SIGNING_KEY_FILE`): raw 32-byte seed,
  or standard/base64url base64 (padded or unpadded) of the 32-byte seed. Any
  other length or format is rejected. Hex is rejected here.
- **Public key**: raw 32 bytes, standard/base64url base64 (padded or
  unpadded), or 64 lowercase hex characters. The Go tool's
  `--public-key-file` accepts raw/base64/base64url directly; the tracked
  measurement fixture format is 64 lowercase hex + newline
  (`release-public-key.hex`). `scripts/verify-manifest.sh` accepts all of these
  forms and never prints private key material.
  `go run ./measurements/tool key-to-hex --public-key-file <path>` prints the
  canonical lowercase public key hex (public data only) for scripts.

The optional measurement signing key stays with the release operator, outside
the repository, outside CI artifacts, and outside the build context. Only a
public key and detached signature are published if measurement provenance is
wanted; neither is required for client trust.

## Measurement build-input process

1. Build the enclave image and the core release image reproducibly from a
   tagged clean commit. Record the commit in `source_revision`, the exact tag
   in `source_tag`, the EIF digest in `image_sha256`, the measured **core**
   image's OCI registry digest in `oci_image_digest`, the recipe hash in
   `build_recipe_sha256`, and the lockfile file hashes in `lockfile_hashes`.
   See `../build/README.md` for the reproducibility flags and double-build
   script.
2. Read the PCRs from a booted enclave of that image
   (`nitro-cli describe-enclaves` or the NSM document). Never copy a PCR from
   another release.
3. Write the measurement manifest with `placeholder: false` and all required
   fields, then validate it:
   `go run ./measurements/tool validate --manifest /secure/release/measurement-manifest.json`.
4. Optionally sign the exact manifest bytes with the measurement key using
   `scripts/sign-manifest.sh` and a fresh `--key-id` (for example
   `release-2026-01`), then verify with `scripts/verify-manifest.sh`. Publish
   the measurement manifest as reproducibility/build-input metadata if desired;
   the detached signature and public key are optional measurement provenance,
   never required release pins or client trust anchors.
5. Store the owner-supplied measurement manifest as base64 in the protected
   release environment's `COTTAGE_MEASUREMENT_MANIFEST_B64`. The proxy release
   workflow decodes it to a runner-temp file, stages it only as a local build
   input, and runs `services/core-proxy/scripts/check-measurement-build-input.sh`
   to require `placeholder=false` and reject placeholder/dev/test/synthetic/
   fixture marker classes in every inspected measurement field plus known
   fixture marker literals. The workflow then checks `source_tag`,
   `source_revision`, and the core digest binding, and fails closed if the
   input is missing or invalid.
6. Run the release-profile check:

   ```bash
   ./scripts/check-release.sh
   ```

   It checks that the Nitro release binary contains no dev/off trust hooks or
   dev root material and builds the Nitro core. It does not require, inspect,
   or accept a Nitro manifest, detached signature, or release public-key pin.

7. Verify the release image digest binding before promotion. The measurement
   manifest `oci_image_digest` binds the measured core image as a build-input
   check:

   ```bash
   ./scripts/verify-release-images.sh \
     --manifest /secure/release/measurement-manifest.json \
     --core-digest sha256:<core-registry-digest> \
     --out image-digests.json
   ```

   The script validates the manifest schema strictly, accepts registry digest
   inputs as either `sha256:<64 lowercase hex>` or bare 64 lowercase hex, and
   fails closed when the core digest is missing, invalid, or does not match
   `oci_image_digest`. It records the manifest and core digests as a key=value
   stdout summary and optional JSON file for release build inputs.

Client trust is separate from this measurement process. The signed
release-policy bundle served at `GET`/`HEAD /release/v1/bundle`, the
root/certificate/policy chain, floor checks, and client build-time trust roots
are defined in `../../../docs/release-trust.md` and `../release/README.md`.
Build clients with owner roots by setting `COTTAGE_TRUST_ROOTS_FILE` and
`COTTAGE_RELEASE_BUILD=1`; the client release stages owner roots from
`COTTAGE_TRUST_ROOTS_B64` into a runner-temp file and fails closed when they
are missing, placeholder, or fixture roots.

### Reproducibility scope and honest gaps

- The proxy Dockerfiles pin base images by digest and avoid moving
  `apt-get update/install` in the runtime stage: the CA bundle is copied from
  the digest-pinned build image. Go uses `CGO_ENABLED=0`,
  `GOFLAGS="-trimpath -buildvcs=false -mod=readonly"`, `GOTOOLCHAIN=local`,
  `SOURCE_DATE_EPOCH`, and `-ldflags="-s -w -buildid="`.
- `scripts/verify-reproducible-build.sh` double-builds one Dockerfile with
  `--no-cache --provenance=false --sbom=false`, rewrites layer timestamps to
  `SOURCE_DATE_EPOCH`, and compares image IDs. It requires Docker BuildKit
  using the `docker` driver (local image store) and access to the pinned base
  images and is not run automatically by `check-release.sh` or CI. On success
  the verified image stays tagged `cottage-repro-<target>:first-<pid>` for the
  caller.
- Reproducibility is not proven by this repository's CI alone. Remaining gaps:
  Docker/BuildKit version and builder configuration can affect image output;
  the script does not fetch a registry-published digest; and
  `source_revision`, `source_tag`, `build_recipe_sha256`, and `lockfile_hashes`
  are validated for format/binding (rev/HEAD, exact tag, lockfile paths), but
  `build_recipe_sha256` and `lockfile_hashes` values are not recomputed by
  `check-release.sh`; the proxy release workflow inspects the owner-supplied
  measurement manifest's source tag and source revision as build inputs.
  Release operators must compute and record them.
  `scripts/verify-release-images.sh` compares a supplied built/pushed core
  registry digest with `oci_image_digest`; external EIF binding requires
  double-building the tagged commit or independent operator verification.
- The manifest and signature do not cover the host, network, or Tinfoil's own
  enclave.

## Rotation

Measurement manifests are not pinned by clients in the release-trust model, so
publishing a new measurement manifest and a new release-policy bundle does not
by itself require a client rebuild. Client trust transitions follow
`../../../docs/release-trust.md`: root rotation requires shipping clients with
the old and new roots before switching bundles, and release-key rotation uses a
root-signed certificate with a fresh `key_id` and sequence range. The root
private key never enters clients, CI, or runtime hosts; the release private key
signs policies only in one release environment. There is no revocation and no
runtime root fetch. The optional measurement-signing key is separate from the
client trust roots and can be rotated independently for measurement provenance.

## What a manifest does not do

- It does not prove the code is correct, only that it is the code that was
  measured.
- It does not cover the host, the network, or Tinfoil's own enclave.
- It does not make `dev` or `off` safe. Those modes are rejected by
  `scripts/check-release.sh`.
- It is not a client trust anchor, certificate, or connection policy. Clients
  accept Nitro attestation only through the signed release-policy bundle and
  build-time trust roots in `../../../docs/release-trust.md`.

## Release trust tooling (`certify` and `sign-release`)

The same Go tool carries the release-trust key authority (standard library plus
`golang.org/x/sys` for OS advisory locks). The full wire
contract is in `../../../docs/release-trust.md`; schemas are in
`../release/schema/` and shared signed vectors are in
`../spec/release-trust-vectors.json`.

Root and release keys are separate authorities:

- The **root private key** signs release-key certificates only. It never signs
  policies and never enters a client, core, CI, or runtime host.
- A **release private key** signs policies only in one release environment.
  The core serves signed bundle bytes unchanged and holds no private key.
- Clients pin root public keys at build time through the generator in
  `scripts/generate-trust-roots.ts`; no runtime root key is accepted. The
  client release decodes owner roots from `COTTAGE_TRUST_ROOTS_B64` into a
  runner-temp file used as `COTTAGE_TRUST_ROOTS_FILE` for the final build.

There is **no revocation**. Rotating or removing a root or release key is a
client trust transition: ship clients with the new roots first, then switch
signing. Removing a root also requires a client release.

### Certification

```bash
# Root issuance ledger directory; one subdirectory per canonical origin.
go run ./measurements/tool certify \
  --root-key-file /secure/root-2026-01.seed \
  --root-id release-root-2026-01 \
  --release-public-key /secure/core-example-2026-01-a.pub \
  --key-id core-example-2026-01-a \
  --origin https://core.example \
  --min-sequence 1 --max-sequence 100 \
  --issuance-ledger-dir /secure/release/issuance \
  --out certificate.json
```

`certificate.json` contains `root_id`, base64url `certificate` payload bytes,
and base64url `certificate_signature` over
`ASCII("cottage-core-release-key-v1\0") || exact payload bytes`.

The per-origin issuance ledger lives at
`<issuance-ledger-dir>/<sha256(canonical-origin)>/issuance.json` with an OS
`flock` lock beside it. A global key-ID index at
`<issuance-ledger-dir>/key-ids.json` with `<issuance-ledger-dir>/key-ids.lock`
records `(key_id, origin, release_public_key fingerprint)` under a durable
exclusive lock. Certification takes the key-ID index lock first, then the
per-origin issuance lock. Under those locks the tool reloads both records,
requires the first issuance to start at `min_sequence` `1` and every later
issuance to start above the durable high-water mark, rejects reusing a `key_id`
for another origin or another release public key (an identical
key_id/origin/key binding may renew at a higher range), and fsyncs the key-ID
binding and new maximum before signing or writing the certificate. Overlapping,
below-high-water, corrupt, unreadable, reused-key-id, or live-locked ledgers or
indexes fail closed. A crash after a durable write may burn a range or key
binding (safe gap); it never reuses an issued range or key ID.

### Policy signing

```bash
go run ./measurements/tool sign-release \
  --policy policy.json \
  --certificate certificate.json \
  --trust-roots /secure/trust-roots.json \
  --release-key-file /secure/core-example-2026-01-a.seed \
  --ledger-dir /secure/release/signer \
  --out bundle.json
```

`sign-release` strictly parses the policy, certificate, and trust roots;
verifies the certificate under a listed root; checks origin and
`min_sequence <= policy.sequence <= max_sequence`; checks the release key file
matches `release_public_key`; and refuses a bundle over 16 KiB. It writes the
complete served bundle shape: `version`, `root_id`, `certificate`,
`certificate_signature`, `policy`, `policy_signature`, with both signatures
computed over their NUL-terminated domain prefixes and exact payload bytes.

The signer ledger is at
`<ledger-dir>/<sha256(canonical-origin)>/ledger.json` with an OS `flock` lock
beside it. It records `(sequence, policy_sha256)` reservations. Under the
exclusive lock the tool reloads and validates the ledger, rejects lower
sequences, rejects an existing sequence with a different policy hash, allows
an idempotent retry of the same sequence and hash at the current highest
sequence, and durably writes the new reservation (temp file, fsync file,
rename, fsync directory) **before** invoking the release private key. A crash
may leave an unused reservation (safe gap); it must never leave an emitted
signature absent from the ledger.

There is one signer authority per origin. Use an OS advisory lock that the
kernel releases on process death; a held lock makes later writers fail closed
and requires manual recovery or killing the holder. There is no automatic
stale-lock breaking. Reject corrupt or unreadable ledgers, concurrent writers,
lower sequences, conflicting reservations, and sequences outside the signed
range.

**Hard signing prerequisite:** the authoritative ledger storage must be a
non-rollback counter or write-once store, accessed by one signer authority and
never restored from an old snapshot. The tooling cannot detect a restored
ledger. Restoring an old ledger can legally re-sign a previously used sequence.

### Key file encodings

`certify` and `sign-release` key path flags (`--root-key-file`,
`--release-public-key`, `--release-key-file`) accept raw 32 bytes or standard
or URL-safe base64 (padded or unpadded) of exactly 32 non-zero bytes, the same
encoding accepted by `decodeKey32`. Hex is rejected for these flags. Key
material is never printed.
