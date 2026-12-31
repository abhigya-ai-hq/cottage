# Measurements

A client sends plaintext only to an image whose measurement it recognises. Two
manifests describe that decision.

## `dev-manifest.json`

The reference dev harness. It names the dev root id and the measurement
`dev-measurement-v1`, and it pins nothing: the dev root is generated per run and
handed to the local proxy through `COTTAGE_DEV_ROOT`. A dev build trusts whoever
holds that root. There is no production key here, and there is no protection:
dev mode exists to prove the protocol plumbing.

## `nitro-manifest.json` and its pin inputs

`nitro-manifest.json` in the repository is a **placeholder**: it sets
`"placeholder": true` and pins no PCRs. Three tracked placeholder pin inputs
live next to it:

| File | Placeholder value | Purpose |
| --- | --- | --- |
| `nitro-manifest.json` | `placeholder: true`, measurement `unreleased-placeholder`, no PCRs | Exact manifest bytes; the Ed25519 signature covers these raw bytes. |
| `nitro-manifest.sig.json` | `key_id: placeholder-not-a-release-key`, signature of 64 zero bytes, digest of the placeholder bytes | Detached signature sidecar schema. |
| `release-public-key.hex` | 64 lowercase zero hex characters | 32-byte Ed25519 release public key, lowercase hex plus newline. |

The placeholder values are deliberately fake. All three files are embedded at
build time by every client; **there is no runtime manifest fetch, cache, or
trust-on-first-use**:

- **Local proxy / protocol crate**: `local-proxy/build.rs` reads the manifest
  (default `../measurements/nitro-manifest.json`), the sidecar (default
  `../measurements/nitro-manifest.sig.json`), and the public key (default
  `../measurements/release-public-key.hex`, or `COTTAGE_RELEASE_PUBLIC_KEY`
  base64 matching the 32 raw bytes). It embeds the exact manifest bytes
  (base64 internally so signed whitespace survives), the sidecar, and the key.
  For a non-placeholder manifest it verifies the sidecar schema, digest, and
  Ed25519 signature over the exact manifest bytes with the key at build time;
  a missing or invalid sidecar/key, an all-zero/placeholder key, the public
  test-vector key, or a synthetic/dev `key_id` fails the build.
- **Tauri Rust client**: `src-tauri/src/core_proxy/attestation.rs` includes the
  same three files with `include_bytes!`/`include_str!`.
  `Verifier::from_env()` returns a `Result`. In release builds (`cfg(not(debug_assertions))`)
  or with `COTTAGE_RELEASE_BUILD=1`, a missing, invalid, placeholder, or
  poorly signed pin is a hard error and no dev root is carried. In debug builds
  the optional out-of-band `COTTAGE_DEV_ROOT` dev verifier may still be built,
  but a placeholder/invalid pin leaves Nitro unavailable (`nitro = None`), so
  Nitro verification fails closed. `Verifier::from_pinned_artifacts` refuses
  the committed public test-vector key and `placeholder`/`test-only`/
  `synthetic`/`dev-*`/`*-dev` `key_id` markers before accepting a policy;
  release tests use a fresh non-test synthetic key. `NitroPolicy::from_signed_manifest_json`
  verifies the signature over the exact raw bytes with the pinned key before
  trusting any manifest field, while the Tauri tests also validate the shared
  test vector at that lower layer.
- **TypeScript client**: `scripts/generate-client-pins.ts` generates
  `src/m1/coreProxy/pinnedManifest.generated.ts` from the same three tracked
  files. `verifySignedNitroManifest` in
  `src/m1/coreProxy/nitro.ts` verifies the sidecar digest, schema, canonical
  base64 signature, and strict Ed25519 signature (`zip215: false`, matching
  Rust `verify_strict`) over the exact raw manifest UTF-8 bytes with the pinned
  public key before the Nitro document is trusted. Production
  `verifyAttestationResponse` uses only the embedded signed pin; the legacy
  unsigned `nitroManifest` override is rejected. Synthetic signed inputs are
  accepted only through `src/m1/coreProxy/attestationTestSupport.ts`, which is
  not exported from the public package index and is gated on both
  `NODE_ENV=test` and the explicit `COTTAGE_ATTESTATION_TEST_PIN=1` flag.
  Normal/dev builds
  (`bun run build`) accept the placeholder pin and fail closed when Nitro
  verification runs. `COTTAGE_RELEASE_BUILD=1 bun run build`
  (`bun run build:release`) or `COTTAGE_RELEASE_BUILD=1 bun scripts/check-client-pins.ts`
  rejects a placeholder, missing, invalid, or public test-vector-key signed pin
  before building.

The local proxy with the placeholder compiles and then refuses to start with
`startup_failed`. The Tauri client with a debug placeholder build may still
construct the dev verifier when `COTTAGE_DEV_ROOT` is set, but Nitro fails
closed; a release Tauri build or `COTTAGE_RELEASE_BUILD=1` rejects the
placeholder at startup. CI and local Nitro tests need no real signature or
real key to compile the placeholder.

`measurements/test-vectors/` contains fixed **test-only** synthetic signed
vectors shared by Rust and TypeScript tests: a non-placeholder manifest, its
sidecar, a test-only public key hex, and the test-only signing seed. They are
never a trust anchor and must never be used for a release. The release scripts,
release build script, and TS release pin check explicitly reject the public
test-vector key; the manifest/sidecar dev/test markers are rejected too.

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
| `oci_image_digest` | OCI registry digest of the measured **core** proxy image, `sha256:` followed by 64 lowercase hex characters. Binds only the core image; `local-proxy` and `gateway` digests are recorded separately and never compared with this field. |
| `source_tag` | Exact proxy release tag, matching `^core-proxy-v[0-9][0-9A-Za-z.+-]*$`. |
| `build_recipe_sha256` | SHA-256 of the reproducible build recipe inputs, 64 lowercase hex characters. |
| `lockfile_hashes` | Non-empty object mapping repository-relative lockfile paths to 64 lowercase hex SHA-256 values. Paths use `/` segments matching `^[A-Za-z0-9_+-][A-Za-z0-9._+-]*(/[A-Za-z0-9_+-][A-Za-z0-9._+-]*)*$` (no leading slash, no `..`, no empty segment), for example `bun.lock`, `src-tauri/Cargo.lock`, `services/core-proxy/go.sum`, `services/core-proxy/Cargo.lock`. |
| `pcrs.0`, `pcrs.1`, `pcrs.2` | Required SHA-384 PCR values, each 96 lowercase hex characters. No other PCR keys are allowed. For a non-placeholder manifest exactly these three are required. |

`image_sha256` identifies the measured EIF/measurement artifact;
`oci_image_digest` identifies the OCI registry digest of the measured **core**
image only. They are different bindings and both are required for a release.
The `local-proxy` image embeds the signed manifest, so its digest is never
compared with `oci_image_digest`; `local-proxy` and `gateway` digests are
recorded as separate release metadata. `source_revision` binds the source
commit, `source_tag` the exact release tag, and
`build_recipe_sha256`/`lockfile_hashes` record the build recipe and lockfile
inputs used for a reproducible build.

The schema and the Go measurement tool validate the `oci_image_digest` format
(`sha256:<64 lowercase hex>`) only: a digest string cannot identify which image
it belongs to. Release image binding is enforced by
`scripts/verify-release-images.sh`, which compares the manifest
`oci_image_digest` with the built/pushed **core** registry digest (accepting
either `sha256:<64 lowercase hex>` or bare 64 lowercase hex for registry
inputs), fails closed on a missing or mismatched core digest, and records the
`local-proxy` and optional `gateway` digests separately without comparing them
to the manifest.

`PCR0` covers the enclave image, `PCR1` the kernel and bootstrap, and `PCR2`
the application. The verifier requires all three and refuses a document with a
different value. `PCR3` (the signing certificate) and `PCR4` (the parent
instance) are intentionally not pinned: the certificate chain is verified by the
Nitro root instead.

The Go tool, protocol crate, Tauri Rust client, and TypeScript client all
validate the payload strictly: unknown fields and duplicate JSON keys are
rejected, version must be `1`, `measurement` is 1 to 128 characters, hex fields
must be lowercase and exact length, PCR keys must be exactly `0`, `1`, `2` for
a release, and a placeholder is rejected on every trusted/release path even if
it is validly signed.

### Detached signature sidecar

The signature lives in a separate JSON file. The build default is
`../measurements/nitro-manifest.sig.json` relative to `local-proxy/` (that is
`services/core-proxy/measurements/nitro-manifest.sig.json`), and
`scripts/check-release.sh` defaults to `measurements/nitro-manifest.sig.json`
from `services/core-proxy`. These defaults do **not** follow a custom
`COTTAGE_NITRO_MANIFEST` path, and the build never derives a sidecar path from
the manifest path: for any custom manifest, set
`COTTAGE_NITRO_MANIFEST_SIGNATURE` explicitly (absolute, or relative to
`local-proxy/` for `cargo build` and to `services/core-proxy/` for
`scripts/check-release.sh`). The payload stays flat and compatible with clients
that read `nitro-manifest.json`. Its schema is `nitro-manifest.sig.schema.json`:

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
All verifiers (Go tool, protocol crate, Tauri client, TS client, and the
local-proxy build script) enforce this shape.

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
placeholder even when it is validly signed. The unsigned payload parser is
private/test-only; production paths call the signed verifier. The local proxy
embeds the signed pin at build time and verifies it at startup; the Tauri client
calls `Verifier::from_env()` over its embedded pin; the TypeScript client calls
`verifySignedNitroManifest` over its generated embedded pin.

## Tooling

The stdlib-only Go CLI lives in `measurements/tool/` (run from
`services/core-proxy`):

```bash
# Validate a payload without a key. Placeholders are allowed only with placeholder:true.
go run ./measurements/tool validate --manifest measurements/nitro-manifest.json

# Print validated flat fields for scripts (no key material).
go run ./measurements/tool inspect --manifest measurements/nitro-manifest.json

# Sign a non-placeholder manifest. The private seed is read ONLY from this env var.
COTTAGE_RELEASE_SIGNING_KEY_FILE=/secure/release-2026-01.seed \
  ./scripts/sign-manifest.sh \
    --manifest /secure/release/nitro-manifest.json \
    --out /secure/release/nitro-manifest.sig.json \
    --key-id release-2026-01

# Verify a signature and payload using only the public key.
./scripts/verify-manifest.sh \
  --manifest /secure/release/nitro-manifest.json \
  --signature /secure/release/nitro-manifest.sig.json \
  --public-key-file /secure/release/release-2026-01.pub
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
  `--public-key-file` accepts raw/base64/base64url directly; the tracked pin
  file format is 64 lowercase hex + newline (`release-public-key.hex`).
  `scripts/verify-manifest.sh`, `scripts/check-release.sh`,
  `scripts/verify-release-pin.sh`, and `scripts/prepare-release-pin.sh` accept
  all of these forms and never print private key material.
  `go run ./measurements/tool key-to-hex --public-key-file <path>` prints the
  canonical lowercase public key hex (public data only) for scripts.

The private signing key stays with the release operator, outside the
repository, outside CI artifacts, and outside the build context. Only the
public key and detached signature are published or handed to builds.

## Release process

1. Build the enclave image and the core, local-proxy, and gateway release
   images reproducibly from a tagged clean commit. Record the commit in
   `source_revision`, the exact tag in `source_tag`, the EIF digest in
   `image_sha256`, the measured **core** image's OCI registry digest in
   `oci_image_digest`, the recipe hash in `build_recipe_sha256`, and the
   lockfile file hashes in `lockfile_hashes`. Record the local-proxy and
   gateway registry digests separately, never in `oci_image_digest`. See
   `build/README.md` for the reproducibility flags and double-build script.
2. Read the PCRs from a booted enclave of that image
   (`nitro-cli describe-enclaves` or the NSM document). Never copy a PCR from
   another release.
3. Write the manifest with `placeholder: false` and all required fields, then
   validate it:
   `go run ./measurements/tool validate --manifest /secure/release/nitro-manifest.json`.
4. Sign the exact manifest bytes with the release key using
   `scripts/sign-manifest.sh` and a fresh `--key-id` (for example
   `release-2026-01`). Publish `nitro-manifest.json`,
   `nitro-manifest.sig.json`, and the public key with the release artifacts,
   next to the reproducible build inputs in `build/`.
5. Verify the release pin inputs with the public key only:

   ```bash
   COTTAGE_NITRO_MANIFEST=/secure/release/nitro-manifest.json \
   COTTAGE_NITRO_MANIFEST_SIGNATURE=/secure/release/nitro-manifest.sig.json \
   COTTAGE_RELEASE_PUBLIC_KEY_FILE=/secure/release/release-2026-01.pub \
   COTTAGE_OCI_IMAGE_DIGEST=sha256:<published-core-image-digest> \
   COTTAGE_EIF_SHA256=<measured-eif-digest> \
     ./scripts/verify-release-pin.sh
   ```

   `verify-release-pin.sh` fails closed on placeholders, dev/test markers,
   the public test-vector key, invalid JSON, bad signatures, wrong keys, a
   dirty git worktree, a `source_revision` that does not match git `HEAD` (full
   commit or a prefix), a `source_tag` that differs from the exact tag when
   `git describe --tags --exact-match HEAD` has one, and any supplied OCI/EIF
   digest mismatch. `COTTAGE_OCI_IMAGE_DIGEST` must be the **core** image
   digest. If `COTTAGE_OCI_IMAGE_DIGEST` or
   `COTTAGE_EIF_SHA256`/`COTTAGE_EIF_FILE` are not supplied it says so and only
   validates their manifest format; it never claims an unperformed comparison.
   With the default tracked pin paths it also requires the generated TS pin
   module to be in sync and valid (`COTTAGE_RELEASE_BUILD=1 bun scripts/check-client-pins.ts`).
   Client pin staging verifies the manifest signature, source tag, and source
   ancestry; proxy release enforces the core digest binding.

6. Prepare and test a working-tree release pin (never commit real pins):

   ```bash
   COTTAGE_NITRO_MANIFEST=/secure/release/nitro-manifest.json \
   COTTAGE_NITRO_MANIFEST_SIGNATURE=/secure/release/nitro-manifest.sig.json \
   COTTAGE_RELEASE_PUBLIC_KEY_FILE=/secure/release/release-2026-01.pub \
   COTTAGE_OCI_IMAGE_DIGEST=sha256:<published-core-image-digest> \
   COTTAGE_EIF_SHA256=<measured-eif-digest> \
     ./scripts/prepare-release-pin.sh
   ```

   `prepare-release-pin.sh` requires a clean git worktree and validates first,
   then atomically installs the exact manifest/sidecar bytes and canonical key
   hex over the three tracked pin files in the working tree, regenerates
   `src/m1/coreProxy/pinnedManifest.generated.ts`, runs `verify-release-pin.sh`,
   builds the TS client with `COTTAGE_RELEASE_BUILD=1 bun run build`, and runs a
   Nitro local-proxy `cargo check`. Missing, invalid, placeholder, dev/test, or
   test-vector-key inputs fail before any file is replaced. If a later build
   check fails, an exit trap restores the original pin files and generated TS
   module. On success the real pins remain in the working tree only; restore
   the placeholder pin files (and generated module) before committing. Real
   release pins belong in release artifacts, not in this public repository.

7. Run the full release check with the signed pin and optional real-world
   digest bindings:

   ```bash
   COTTAGE_NITRO_MANIFEST=/secure/release/nitro-manifest.json \
   COTTAGE_NITRO_MANIFEST_SIGNATURE=/secure/release/nitro-manifest.sig.json \
   COTTAGE_RELEASE_PUBLIC_KEY_FILE=/secure/release/release-2026-01.pub \
   COTTAGE_OCI_IMAGE_DIGEST=sha256:<published-core-image-digest> \
   COTTAGE_EIF_SHA256=<measured-eif-digest> \
     ./scripts/check-release.sh
   ```

   For a non-placeholder manifest, `check-release.sh` requires both
   `COTTAGE_NITRO_MANIFEST_SIGNATURE` (default
   `measurements/nitro-manifest.sig.json`, not derived from the manifest path)
   and `COTTAGE_RELEASE_PUBLIC_KEY_FILE`, rejects placeholders/dev/test markers
   and the public test-vector key, requires a clean git worktree, verifies the
   signature with the Go tool, checks `source_revision`/`source_tag` and any
   supplied OCI/EIF bindings, and builds the Nitro local proxy with the exact
   manifest, sidecar, and canonical public key from the pin. It never
   needs the private signing key. With the in-repo placeholder it keeps the
   explicit dev/test behavior: no key or signature is required and the release
   proxy must refuse the placeholder at startup. To require a signed pin even
   when the tracked placeholder is present, use `verify-release-pin.sh` (or set
   `COTTAGE_NITRO_MANIFEST`/`COTTAGE_NITRO_MANIFEST_SIGNATURE`/`COTTAGE_RELEASE_PUBLIC_KEY_FILE`
   to real release inputs and run `COTTAGE_RELEASE_BUILD=1 bun run build` for
   the clients).

8. Verify the release image digests before promotion. The manifest
   `oci_image_digest` binds only the measured core image; never compare the
   manifest with the local-proxy image digest:

   ```bash
   ./scripts/verify-release-images.sh \
     --manifest /secure/release/nitro-manifest.json \
     --core-digest sha256:<core-registry-digest> \
     --local-proxy-digest sha256:<local-proxy-registry-digest> \
     --gateway-digest sha256:<gateway-registry-digest> \
     --out image-digests.json
   ```

   The script validates the manifest schema strictly, accepts registry digest
   inputs as either `sha256:<64 lowercase hex>` or bare 64 lowercase hex, and
   fails closed when the core digest is missing, invalid, or does not match
   `oci_image_digest`. It records the local-proxy and optional gateway digests
   separately as a key=value stdout summary and optional JSON file for release
   assets. The local-proxy image embeds the signed manifest, so comparing its
   digest to `oci_image_digest` would be circular and is never done.

9. Build the release binaries by hand when needed:

   ```bash
   COTTAGE_NITRO_MANIFEST=/secure/release/nitro-manifest.json \
   COTTAGE_NITRO_MANIFEST_SIGNATURE=/secure/release/nitro-manifest.sig.json \
   COTTAGE_RELEASE_PUBLIC_KEY_FILE=/secure/release/release-public-key.hex \
     cargo build --locked --release -p cottage-local-proxy \
       --no-default-features --features nitro
   ```

   `local-proxy/build.rs` reads `COTTAGE_NITRO_MANIFEST` (default
   `../measurements/nitro-manifest.json` from `local-proxy/`),
   `COTTAGE_NITRO_MANIFEST_SIGNATURE` (default
   `../measurements/nitro-manifest.sig.json` from `local-proxy/`, independent of
   the manifest path), and `COTTAGE_RELEASE_PUBLIC_KEY` (base64/base64url of 32
   bytes) or `COTTAGE_RELEASE_PUBLIC_KEY_FILE` (default
   `../measurements/release-public-key.hex`, 64 lowercase hex characters). It
   requires the sidecar and key for a non-placeholder manifest and verifies the
   strict signature schema, digest, and Ed25519 signature over the exact
   manifest bytes at build time; all-zero/placeholder keys, the public
   test-vector key, and dev/test/synthetic `key_id`s fail the build. Always
   pass both env vars explicitly for a custom manifest. It embeds the exact
   manifest bytes, the signature sidecar, and the public key in the binary.
   **There is no runtime manifest fetch, no cache, and no trust-on-first-use.**

10. Publish the manifest SHA-256 from the sidecar, the public key, the core
    image digest bound by `oci_image_digest`, and the separately recorded
    local-proxy/gateway digests and EIF digest in the release notes.

### Reproducibility scope and honest gaps

- The proxy Dockerfiles pin base images by digest and avoid moving
  `apt-get update/install` in the runtime stage: the CA bundle is copied from
  the digest-pinned build image. Go uses `CGO_ENABLED=0`,
  `GOFLAGS="-trimpath -buildvcs=false -mod=readonly"`, `GOTOOLCHAIN=local`,
  `SOURCE_DATE_EPOCH`, and `-ldflags="-s -w -buildid="`. Rust uses `--locked`,
  `CARGO_INCREMENTAL=0`, `--remap-path-prefix`, and `SOURCE_DATE_EPOCH`.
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
  `check-release.sh`. Release operators must compute and record them.
  `scripts/verify-release-images.sh` compares a supplied built/pushed core
  registry digest with `oci_image_digest` and records local-proxy/gateway
  digests separately; external EIF binding requires supplied
  `COTTAGE_EIF_SHA256`/`COTTAGE_EIF_FILE` (and `COTTAGE_OCI_IMAGE_DIGEST` for
  the pin scripts) or double-building the tagged commit.
- The manifest and signature do not cover the host, network, or Tinfoil's own
  enclave.

## Rotation

Rotating a measurement means publishing a new release: a new manifest, a new
image, and a new signature. If a client pins the manifest at build time, it
accepts a rotated image only after it is updated; a client that reads the
published manifest is not pinned to an old image. There is no runtime refresh
and no override flag.

Rotating the release signing key means generating a new Ed25519 key pair,
assigning it a new `key_id` (for example `release-2026-07`), and updating any
client that pins the release public key. `key_id` identifies which release key
signed a sidecar for operators and release notes; it is not itself a trust
anchor, and a `key_id` must never be reused for a different key. Rotation
requires review from a repository owner: the pinned release public key and the
published manifest hash are the anchor. The old private key is retired,
never committed, and never copied into CI artifacts.

## What a manifest does not do

- It does not prove the code is correct, only that it is the code that was
  measured.
- It does not cover the host, the network, or Tinfoil's own enclave.
- It does not make `dev` or `off` safe. Those modes are rejected by
  `scripts/check-release.sh`.
