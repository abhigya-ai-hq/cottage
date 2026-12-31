# Build inputs

Container inputs for the attested proxy. They are **build inputs, not a
deployment**: releases must pin the base images by digest, build the enclave
image reproducibly, and publish the measurement manifest next to the **core**
image digest. The manifest `oci_image_digest` binds only the measured core
image. See `../measurements/README.md`.

| File | Builds |
| --- | --- |
| `Dockerfile.core` | The core (`MODE=dev` harness, `MODE=nitro` release, `MODE=off` tests). |
| `Dockerfile.mocks` | Dev harness binaries: mock upstream, key and token tools, request and replay probes. Non-deployable. |
| `compose.yaml` | Local dev stack on loopback only. |

## Pinned base images and toolchains

Every Dockerfile pins its base images by digest. The readable tag is kept in
the comment and in the `ARG` default so a reader knows which release the digest
came from. To verify or refresh a pin:

```bash
docker buildx imagetools inspect golang:1.27.5-trixie
docker buildx imagetools inspect debian:bookworm-slim
```

| Build arg | Pinned image | Why |
| --- | --- | --- |
| `GO_IMAGE` | `golang:1.27.5-trixie@sha256:9e90ede802d84ae4c908cea5ebd9751386bd5c925d94e51c45b38844341e4e50` | Matches `go 1.27.5` in `go.mod`. |
| runtime | `debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e` | Minimal runtime; the CA bundle is copied from the digest-pinned build image. |

Go builds use `CGO_ENABLED=0`, `GOFLAGS="-trimpath -buildvcs=false -mod=readonly"`,
`GOTOOLCHAIN=local`, `SOURCE_DATE_EPOCH` (default `0`), and
`-ldflags="-s -w -buildid="`. The runtime stages do **not** run
`apt-get update` or install packages; each copies
`/etc/ssl/certs/ca-certificates.crt` from its digest-pinned build stage so the
runtime CA bundle cannot drift with a moving package repository.
`.dockerignore` keeps `target/` and VCS metadata out of the build context.

## Build modes

`Dockerfile.core` requires an explicit `MODE` build argument. There is no
default and no fallback: an unset or unknown value fails the build.

| `MODE` | Core build | Release |
| --- | --- | --- |
| `dev` | default Go build | rejected |
| `nitro` | `-tags nitro` | the only release mode |
| `off` | `-tags off` | rejected |

Release pins are compiled into the Cottage clients, not the core image. The
signed manifest, verification rules, and signing commands are in
`../measurements/README.md`. `scripts/prepare-release-pin.sh` requires a clean
worktree, installs validated real release pin files only in the working tree
(never commit them), restores the originals if a later check fails, and runs
client pin build checks; `scripts/verify-release-pin.sh` fails closed on
placeholder, invalid, or public-test-vector-key pins and dirty worktrees. The
TypeScript client uses generated pins (`bun scripts/generate-client-pins.ts`)
and release builds require `COTTAGE_RELEASE_BUILD=1` with a non-placeholder,
non-test-vector pin.

## Release bundle runtime mount

No Dockerfile copies a signed release bundle into the core image. The bundle
is supplied at runtime as one complete JSON file mounted read-only, with
`COTTAGE_RELEASE_BUNDLE_PATH` naming that file for the core process. For
example, an operator-supplied mount:

```bash
docker run --rm -p 127.0.0.1:8080:8080 \
  -v /secure/cottage/release-bundle.json:/run/cottage/release-bundle.json:ro \
  -e COTTAGE_RELEASE_BUNDLE_PATH=/run/cottage/release-bundle.json \
  cottage-core:nitro
```

The core serves the file's exact bytes at `GET` and `HEAD /release/v1/bundle`
with `Cache-Control: no-store`, reading it per request (maximum 16 KiB) so an
atomic rename publishes a new bundle without restarting the process. Unset,
missing, unreadable, empty, or oversized files answer 503. The bundle is
unmeasured runtime data and remains untrusted until clients verify its
signature and floor checks. The file is not part of the measured image and
must not be baked into it. `build/compose.yaml` is a dev harness and mounts no
bundle.

## Building by hand

```bash
# dev core (harness only)
docker build -f build/Dockerfile.core -t cottage-core:dev --build-arg MODE=dev .

# release core
docker build -f build/Dockerfile.core -t cottage-core:nitro --build-arg MODE=nitro .

# non-deployable mocks
docker build -f build/Dockerfile.mocks -t cottage-dev-mocks:dev .
```

An unknown mode fails closed, for example:

```bash
docker build -f build/Dockerfile.core --build-arg MODE=bogus .
```

## Reproducibility checks and limits

Every Dockerfile defaults `SOURCE_DATE_EPOCH=0`; override it with
`--build-arg SOURCE_DATE_EPOCH=<unix-seconds>` for both compared builds. Use the
double-build script to compare two clean builds of one target:

```bash
./scripts/verify-reproducible-build.sh core --build-arg MODE=nitro
./scripts/verify-reproducible-build.sh mocks
```

The script runs `docker build --no-cache --provenance=false --sbom=false
--output type=image,name=...,rewrite-timestamp=true,unpack=false` twice and
fails if the image IDs differ. The image exporter rewrites layer timestamps to
`SOURCE_DATE_EPOCH`; normalizing config/history timestamps alone is not enough.
It requires Docker with BuildKit using the `docker` driver (local image store)
and access to the pinned base images (the runner may be offline). On success the
verified image remains tagged `cottage-repro-<target>:first-<pid>` for the
caller; use an ephemeral runner or prune that tag afterward.

Honest limits: this is not part of `check-release.sh` or CI, so a passing CI
run does not prove bit-for-bit reproducibility. Docker/BuildKit version and
builder configuration can affect the output; registry-published image/EIF
digests are compared only when supplied to `scripts/verify-release-images.sh`
(core image digest only), or when `COTTAGE_OCI_IMAGE_DIGEST` (the core image
digest), `COTTAGE_EIF_SHA256`, or `COTTAGE_EIF_FILE` are supplied to
`scripts/verify-release-pin.sh` or `scripts/check-release.sh`; and
`build_recipe_sha256`/`lockfile_hashes` in the manifest are schema/binding
checked but not recomputed by `check-release.sh`. The manifest
`oci_image_digest` binds the core image only. To verify a published release
independently, compute the two clean build IDs on a
controlled builder at the manifest `source_revision` and compare the published
core OCI/EIF digests.

## Healthchecks

The core binary accepts `--healthcheck`. It probes the local `GET /healthz`
using only `COTTAGE_LISTEN` (default loopback address otherwise), exits 0 on
HTTP 200 with `"status":"ok"`, and exits 1 otherwise. It reads no key, token,
dev root, or core URL and never touches the metrics listener. A wildcard listen
address (`0.0.0.0`, `::`, empty host) is probed on loopback.

Each Dockerfile has a `HEALTHCHECK` using the binary flag. `compose.yaml` uses
the same command with `interval: 10s`, `timeout: 3s`, `retries: 5`, and
`start_period: 5s`. The mocks image is a non-deployable dev harness with no
liveness endpoint and declares `HEALTHCHECK NONE`.

## The dev stack

`build/.env.example` holds placeholders, not keys. Validate the compose file
without starting anything:

```bash
docker compose -f build/compose.yaml --env-file build/.env.example config
```

Fill in real dev values before starting the stack. Every value comes from one
place — the published test vectors — or from a fresh generation:

```bash
# Option 1: fresh throwaway keys (recommended)
eval "$(go run ./mocks/cmd/gen-keys --format shell)"
export DEV_ROOT_SEED DEV_ROOT_PUBLIC ENTITLEMENT_SEED ENTITLEMENT_PUBLIC
export COTTAGE_TOKEN="$(go run ./mocks/cmd/mint-token --seed "$ENTITLEMENT_SEED")"

# Option 2: the published test material, single-sourced from the vectors
#   DEV_ROOT_SEED      spec/vectors/dev-attestation.json  root_seed_b64url
#   DEV_ROOT_PUBLIC    spec/vectors/dev-attestation.json  root_public_key_b64
#   ENTITLEMENT_PUBLIC spec/vectors/entitlement.json      public_key_b64
#   COTTAGE_TOKEN      spec/vectors/entitlement.json      valid.token

docker compose -f build/compose.yaml up --build
```

The stack exposes the core on loopback, with no client bundled. Point a sealed
protocol client such as `mocks/cmd/probe` at `http://127.0.0.1:8080`.

The dev stack is a harness. It proves the wiring, not any trust property, and it
binds loopback ports only. `scripts/e2e.sh` covers the same path without Docker
and is what CI runs natively.

## CI checks

The proxy jobs in `.github/workflows/ci.yml` run on changes under
`services/core-proxy/**` or the workflow file itself:

```bash
# Go
gofmt -l core mocks measurements/tool
go vet ./...
go test ./...
go test -tags off ./...
go test -tags nitro ./...

# Rust (toolchain 1.94.1)
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace --all-targets
cargo test --locked --workspace --all-targets --no-default-features --features off
cargo test --locked --workspace --all-targets --no-default-features --features nitro

# End-to-end, release, and compose checks
./scripts/e2e.sh
./scripts/check-release.sh
./scripts/test-release-images.sh
docker compose -f build/compose.yaml --env-file build/.env.example config
```

A separate build-only CI job builds `Dockerfile.core` and `Dockerfile.mocks`
with no push. Release images must still be built in the release pipeline: the
release records the core digest and verifies manifest `oci_image_digest` against
the core image digest only with `scripts/verify-release-images.sh`.
