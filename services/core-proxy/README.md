# Core proxy

Open-source thin attested proxy for Cottage.

Status: **in development**. No production deployment. Production attestation is
AWS Nitro. The dev attestation mode is a test harness, not a security claim.

## Scope

The client attests the proxy. The proxy attests Tinfoil. The proxy decrypts the
client envelope inside the enclave, re-seals the same body to Tinfoil, and
streams the response back sealed. The active routes are sealed chat
completions, the sealed model catalog, sealed speech synthesis (binary WAV),
and sealed opt-in web search and page opening through Kagi API v1. Web search
is off unless the client enables it and the core has `KAGI_API_KEY`; queries
and opened page URLs leave the enclave to Kagi under Kagi's policy. Cottage
keeps no search logs, no query, URL, or page-content logs, and no storage.

```text
client -> local proxy -> gateway -> core (enclave) -> Tinfoil
                                                \--> Kagi API v1 (web routes)
```

- The **local proxy** is the client-facing OpenAI-compatible endpoint. It
  verifies the core's attestation, seals the request, and decrypts the response.
  It never talks to Tinfoil.
- The **gateway** forwards sealed bytes. It has no keys and cannot read a body.
- The **core** runs inside the TEE: unseal, entitlement check, Tinfoil or Kagi,
  re-seal.

The wire contract is [`spec/protocol.md`](spec/protocol.md); the reasoning is
[`spec/threat-model.md`](spec/threat-model.md). Read those first.

## Layout

```text
crates/protocol/   Rust protocol library: attestation, HPKE session, framing
local-proxy/       Rust OpenAI-compatible local endpoint
core/              Go core: unseal, entitlement, upstream, re-seal
core/cmd/core      the core binary
gateway/           Go untrusted sealed-byte routing, rate limits, metrics
mocks/             Go dev harness: attestor, upstream, mock Kagi, keys, tokens, replay probe
spec/              protocol, threat model, vectors, fixtures
build/             container build inputs (dev stack; not a deployment)
measurements/      dev manifest, Nitro manifest schema, release process
scripts/           e2e and release checks
```

## Modes

The mode is a compile-time feature. It selects the verifier and never disables
encryption. There is no runtime switch and no fallback between modes.

| Mode | What it is | Release |
| --- | --- | --- |
| `dev` | test harness: an Ed25519 dev root signs Nitro-shaped documents | rejected |
| `nitro` | the real AWS Nitro root plus a signed, pinned PCR manifest | the only release mode |
| `off` | a pinned X25519 key for local tests, no attestation | rejected |

```bash
cargo build --locked --release -p cottage-local-proxy --no-default-features --features nitro
go build -tags nitro ./core/cmd/core
./scripts/check-release.sh
```

For a release manifest, pass the signed manifest, its detached signature
sidecar, and the pinned public key to the build and release check:

```bash
COTTAGE_NITRO_MANIFEST=/secure/release/nitro-manifest.json \
COTTAGE_NITRO_MANIFEST_SIGNATURE=/secure/release/nitro-manifest.sig.json \
COTTAGE_RELEASE_PUBLIC_KEY="$(tr -d '[:space:]' </secure/release/release-2026-01.pub)" \
  cargo build --locked --release -p cottage-local-proxy \
    --no-default-features --features nitro

COTTAGE_NITRO_MANIFEST=/secure/release/nitro-manifest.json \
COTTAGE_NITRO_MANIFEST_SIGNATURE=/secure/release/nitro-manifest.sig.json \
COTTAGE_RELEASE_PUBLIC_KEY_FILE=/secure/release/release-2026-01.pub \
  ./scripts/check-release.sh
```

`COTTAGE_NITRO_MANIFEST_SIGNATURE` defaults to
`../measurements/nitro-manifest.sig.json` relative to `local-proxy/` in
`local-proxy/build.rs` (and `measurements/nitro-manifest.sig.json` in
`scripts/check-release.sh`). Those defaults do not follow a custom
`COTTAGE_NITRO_MANIFEST`, so always set `COTTAGE_NITRO_MANIFEST` and
`COTTAGE_NITRO_MANIFEST_SIGNATURE` explicitly for a custom manifest.

`scripts/check-release.sh` fails when a release binary still contains the dev
measurement, the dev root, or any dev/off environment hook. With the in-repo
placeholder manifest it requires no signature or key and fails when a release
proxy starts with the placeholder. With a non-placeholder manifest it requires
the detached signature sidecar and `COTTAGE_RELEASE_PUBLIC_KEY_FILE`, rejects
placeholder/dev/test markers and the public test-vector key, requires a clean
git worktree, verifies the signature chain with the Go tool before building,
and fails when either artifact is missing or invalid. `local-proxy/build.rs`
also verifies the strict sidecar schema, digest, and Ed25519 signature over the
exact manifest bytes at build time and rejects all-zero/placeholder/test-vector
keys. It builds the dev and off binaries as positive controls and
decodes the dev root key to raw bytes with bash alone, so the raw-byte checks
always run. The live Tinfoil adapter (`core/upstream_tinfoil.go`, `nitro` build)
is not exercised offline: it needs a Tinfoil API key and network access to a
verified router.

## Container build inputs

`build/Dockerfile.core` and `build/Dockerfile.local-proxy` require an explicit
`MODE` build argument: `dev`, `nitro`, or `off`. There is no default and an
unset or unknown `MODE` fails the build; `MODE=off` builds the off harness, not
dev. Only `MODE=nitro` is a release build, and the local proxy embeds its signed
`COTTAGE_NITRO_MANIFEST`, `COTTAGE_NITRO_MANIFEST_SIGNATURE`, and
`COTTAGE_RELEASE_PUBLIC_KEY` into the binary (placeholder builds need no
signature or key and refuse to start). Base images and toolchains are pinned
by digest: Go `golang:1.27.5-trixie` (matching `go.mod`), Rust
`rust:1.94.1-bookworm` (matching the CI toolchain and `Cargo.lock`), and runtime
`debian:bookworm-slim`. Exact digests, mode table, and build commands are in
`build/README.md`.

The core, gateway, and local proxy binaries accept `--healthcheck`. It probes
the local `/healthz` on `COTTAGE_LISTEN` using only loopback TCP, reads no
token or key, never contacts the metrics listener, and exits 0 only on HTTP 200
with `"status":"ok"`. Each Dockerfile has a `HEALTHCHECK` with that flag and
`build/compose.yaml` wires the same probe with `interval: 10s`, `timeout: 3s`,
`retries: 5`, and `start_period: 5s`. The mocks image is clearly marked
non-deployable and declares `HEALTHCHECK NONE`.

## Running it locally

The end-to-end script builds everything, generates a dev root and an entitlement
key, starts the mock upstream, the core, the gateway, and the local proxy on
loopback, and asserts the good path and the failure paths:

```bash
./scripts/e2e.sh
```

By hand:

```bash
eval "$(go run ./mocks/cmd/gen-keys --format shell)"
export COTTAGE_TOKEN="$(go run ./mocks/cmd/mint-token --seed "$ENTITLEMENT_SEED")"

go run ./mocks/cmd/mock-upstream -listen 127.0.0.1:8081 &
go run ./mocks/cmd/mock-kagi -listen 127.0.0.1:8082 &
COTTAGE_DEV_ROOT_PRIVATE_KEY="$DEV_ROOT_SEED" \
COTTAGE_ENTITLEMENT_PUBLIC_KEY="$ENTITLEMENT_PUBLIC" \
COTTAGE_UPSTREAM_URL=http://127.0.0.1:8081 \
KAGI_API_KEY=test-kagi-key \
COTTAGE_KAGI_BASE_URL=http://127.0.0.1:8082/api/v1 \
  go run ./core/cmd/core &

COTTAGE_CORE_URL=http://127.0.0.1:8080 \
COTTAGE_DEV_ROOT="$DEV_ROOT_PUBLIC" \
  cargo run -p cottage-local-proxy &
```

Then point any OpenAI client at `http://127.0.0.1:8787/v1`. The proxy serves
`POST /v1/chat/completions`, `POST /v1/models` (sealed upstream catalog),
`POST /v1/audio/speech`, a static `GET /v1/models`, and `GET /healthz`. Unknown
`/v1/*` paths answer an OpenAI JSON 404. The core and gateway also accept the
sealed `POST /v1/tools/web/search` and `POST /v1/tools/web/open` routes.

## Configuration

Core:

| Variable | Meaning |
| --- | --- |
| `COTTAGE_LISTEN` | listen address, default `127.0.0.1:8080` |
| `COTTAGE_METRICS_LISTEN` | metrics listen address, default `127.0.0.1:9091`; separate listener for Prometheus `/metrics`, never on the public handler |
| `COTTAGE_ENTITLEMENT_PUBLIC_KEY` | Ed25519 token key, required; `COTTAGE_ENTITLEMENT_PUBLIC_KEY_FILE` names a file holding the same value |
| `COTTAGE_DEV_ROOT_PRIVATE_KEY` | dev root seed, required in `dev`; `COTTAGE_DEV_ROOT_PRIVATE_KEY_FILE` names a file holding the same value |
| `COTTAGE_SESSION_PRIVATE_KEY` | optional `dev` session key; `COTTAGE_SESSION_PRIVATE_KEY_FILE` names a file holding the same value |
| `COTTAGE_DEV_MEASUREMENT` | dev measurement, default `dev-measurement-v1` |
| `COTTAGE_UPSTREAM_URL` | dev/mock upstream base or full chat URL, default `http://127.0.0.1:8081/v1/chat/completions`; the core joins the selected route path |
| `COTTAGE_MAX_OUTPUT_TOKENS` | chat-only `X-Tinfoil-Max-Output-Tokens` hint, positive integer, default `1024` |
| `COTTAGE_OFF_PRIVATE_KEY` | pinned X25519 key, required in `off` |
| `TINFOIL_API_KEY` | required in `nitro`; never logged; `TINFOIL_API_KEY_FILE` names a file holding the same value |
| `KAGI_API_KEY` | optional Kagi API v1 key in any mode; empty leaves web routes answering sealed `web_unavailable`; never logged; `KAGI_API_KEY_FILE` names a file holding the same value |
| `COTTAGE_KAGI_BASE_URL` | `dev`/`off` only: optional HTTPS base URL or loopback HTTP base URL (no credentials/query/fragment) for the mock Kagi server, default `https://kagi.com/api/v1`; ignored and compiled out in `nitro` |
| `COTTAGE_NSM_DEVICE` | NSM device path, default `/dev/nsm` |
| `CORE_PROXY_USAGE_SINK_URL` | optional public usage sink base URL: `https`, or loopback `http` for local development only, with no credentials, query, or fragment; unset disables usage metering and keeps local behavior unchanged; never logged |
| `CORE_PROXY_USAGE_SINK_TOKEN` | required when `CORE_PROXY_USAGE_SINK_URL` is set; sent as `Authorization: Bearer` on usage sink calls, never logged; `CORE_PROXY_USAGE_SINK_TOKEN_FILE` names a file holding the same value; setting the token without the URL fails startup |

For each variable that has a `_FILE` form, set either the plain variable or the
`_FILE` variable, not both. The file value is trimmed of surrounding whitespace
and must not be empty.

The optional public usage sink is a generic configurable integration; the
implementation owns pricing, plans, quotas, holds, and balances. When
`CORE_PROXY_USAGE_SINK_URL` is set, each sealed request is admitted once after
entitlement and replay checks and before any upstream or web provider call:
`POST {base}/v1/admit` with JSON `{userId, requestId, action, model}` (model is
`null` when absent) and the bearer token. The response must be a bounded JSON
object `{allowed: bool}` with no unknown or trailing fields; calls time out
after 5 s, responses are capped at 64 KiB, and redirects are never followed.
`allowed: false` seals `usage_denied` (402) with a generic message. A transport
error, non-200 response, timeout, or invalid response seals
`usage_sink_unavailable` (503). After a successful forwarded request the core
asynchronously records measured usage best-effort at `POST {base}/v1/record`
with JSON `{userId, requestId, action, model, costMicros?, promptTokens?,
completionTokens?}`; `cost_usd` from `X-Tinfoil-Usage-Metrics` (header, then
trailer) is converted to integer micro-USD, rounding fractional micros up, and
token counts are included when present. A record response must be `{ok: true}`.
`web_search` and `web_open` record once the provider returns work. A non-2xx
upstream response or stream error records nothing. Record failures are
best-effort and log only a bounded failure class; no prompt, response body,
usage header value beyond the existing sanitized log field, token, or sink URL
is logged. The sink is optional in every mode, including `nitro`: unset URL and
token disable metering, and a partial or invalid configuration fails startup.

The core exports Prometheus metrics on its separate listener at `/metrics`:
request counts and durations by fixed route/outcome/status buckets (including
`web_search` and `web_open`), in-flight requests, attestation outcomes, bounded
entitlement and replay failure reasons, and upstream duration and failures. No
token, subject, email, request id, path, query, header, body, prompt, Kagi key,
web query, URL, or upstream error text is a label.

Gateway:

| Variable | Meaning |
| --- | --- |
| `CORE_URL` | core origin, default `http://127.0.0.1:8080` |
| `COTTAGE_LISTEN` | listen address, default `127.0.0.1:8088` |
| `COTTAGE_METRICS_LISTEN` | metrics address, default `127.0.0.1:9090` |
| `COTTAGE_RATE_PER_SECOND` | per-peer rate, default `50` |
| `COTTAGE_RATE_BURST` | per-peer burst, default `100` |
| `COTTAGE_ALLOWED_ORIGINS` | comma-separated exact CORS origin allowlist, default empty (no CORS headers) |
| `COTTAGE_TRUSTED_PROXIES` | comma-separated proxy IP/CIDR list trusted for `X-Forwarded-For`, default empty (TCP peer only) |

The gateway keys rate limits by the derived client IP. It trusts `X-Forwarded-For`
only when the TCP peer is in `COTTAGE_TRUSTED_PROXIES`, walks the header
right-to-left skipping trusted proxies, and falls back to the TCP peer on
malformed input. It never forwards a client-controlled `X-Forwarded-For` to the
core. CORS preflight is answered by the gateway without reaching the core.

Local proxy:

| Variable | Meaning |
| --- | --- |
| `COTTAGE_CORE_URL` | core or gateway origin, required |
| `COTTAGE_TOKEN` | fallback entitlement token; a bearer token wins |
| `COTTAGE_DEV_ROOT` | dev root public key, required in `dev` |
| `COTTAGE_OFF_PUBLIC_KEY` | pinned X25519 key, required in `off` |
| `COTTAGE_LISTEN` | listen address, default `127.0.0.1:8787` |
| `COTTAGE_MODELS` | comma-separated model list for `/v1/models` |

Every route accepts only a loopback `Host` (`127.0.0.1`, `localhost`, `[::1]`,
optional port) and a loopback `http://` `Origin` when one is sent, and answers
`forbidden` 403 otherwise. That defeats DNS rebinding. Native clients send no
`Origin`; app webview origins (`tauri://localhost`, `http://tauri.localhost`)
and a trailing-dot `localhost.` are refused by design, so call the proxy from a
native HTTP client or a local bridge.

## Checks

```bash
gofmt -l core gateway mocks measurements/tool
go vet ./...
go test ./...
go test -tags off ./...
go test -tags nitro ./...
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace --all-targets
cargo test --locked --workspace --all-targets --no-default-features --features nitro
cargo test --locked --workspace --all-targets --no-default-features --features off
./scripts/e2e.sh
./scripts/check-release.sh
bash ../../scripts/check-boundaries.sh
docker compose -f build/compose.yaml --env-file build/.env.example config
docker build -f build/Dockerfile.core -t cottage-core:dev --build-arg MODE=dev .
```

The Go commands run from the repository root or from `services/core-proxy`;
the Rust, script, compose, and docker commands run from `services/core-proxy`.
`scripts/e2e.sh` and `scripts/check-release.sh` are non-interactive, keep
scratch files in a temporary directory that is removed on exit, build with
`--locked`, and exercise the `--healthcheck` flag (pass on a healthy listener,
fail on a closed port). Cargo writes its normal gitignored `target/` build
output. CI runs the same checks in `.github/workflows/ci.yml` on changes under
`services/core-proxy/**` or the workflow file, plus a build-only matrix for all
four container images.

`build/.env.example` holds placeholders; fill in dev keys before `up`. See
`build/README.md` for the generation command, pinned digests, and the published
test vectors.

`dev` is the default feature, so a mode build must clear it: `cargo test
--features nitro` would enable `dev` and `nitro` together, which the protocol
crate rejects at compile time. The mode-specific commands above are the
supported form.

The live Tinfoil adapter (`core/upstream_tinfoil.go`, `nitro` build) is not
exercised against real Tinfoil by offline CI: a live check needs a Tinfoil API
key and network access to a verified router. Offline `-tags nitro` tests use an
injected router client and the real `tinfoil.NewRouterHTTPClient` constructor
with mock attestation fetchers to prove fail-closed behavior for fetch errors,
forged or invalid documents, verification rejection, transport failures, and
context timeouts. They never fake a successful Tinfoil attestation; success
cryptography is covered by `tinfoil-go`'s verifier tests. Verification-check
rejection after a cryptographically valid document is only reachable with a
valid attestation fixture, so offline tests cover the rejection error mapping
through the injected router client and prove the constructor fails before the
check on untrusted documents.

To run the opt-in live check against real Tinfoil (it prints only status,
route, model, and timing, never the key or bodies):

```bash
TINFOIL_LIVE_TEST=1 TINFOIL_API_KEY=... ./scripts/tinfoil-live.sh
# optional: TINFOIL_LIVE_MODEL=<tinfoil-model> (default gpt-oss-120b)
```

The script skips with a clear message when either environment variable is
absent. Everything else in the checks above runs offline.

## Limits and logging

4 MiB sealed request body at the core, 4 MiB - 4096 chat body at the proxy
(the envelope adds the request id, token, and tag), 64 KiB for sealed
`POST /v1/models`, and 16 KiB for sealed `POST /v1/audio/speech`. Web routes
accept at most 8 KiB (`web_search`) or 4 KiB (`web_open`) request bodies:
search queries are 1..512 trimmed characters with no control characters,
`limit` is 1..8 (default 5), URLs are public HTTPS only (at most 2048 bytes, no
credentials/fragment/non-443 port), result titles are at most 256 bytes and
snippets 1024 bytes, and page content is at most 128 KiB UTF-8, truncated on a
character boundary. Kagi search responses are capped at 1 MiB with a 10 s
timeout; extract responses at 2 MiB with a 15 s timeout and a 10 s provider
timeout; redirects are never followed. Responses start with a sealed head frame
carrying the upstream status and allowlisted headers, followed by exact upstream
body frames of at most 32 KiB of plaintext plus a 12-byte random nonce. Web
routes use the same head-plus-body shape with status 200 and
`application/json`. Replay protection uses a 600 s request-id window and a
separate bounded single-use `enc` set whose markers live 900 s and fail closed
at capacity. The core adds `X-Tinfoil-Model` when the body names a model and
chat-only output/usage hints on chat; it logs a request id, outcome, upstream
status, frame count, duration, and sanitized usage metrics when present, and for
web routes the route label, outcome, status, byte/frame counts, and duration.
The local proxy logs route, outcome, status, mode, stream flag, stage, and
duration; the gateway logs a route, status, and byte count (unknown `/v1/*`
paths stay `other`). None logs a prompt, a completion, a token, the Kagi key, a
web query, a result URL, an opened URL, page content, a body, or upstream
content. `spec/threat-model.md` explains why.

## Releases

Client and proxy releases are independent. Proxy tags use `core-proxy-v<version>`.
A release publishes the reproducible build inputs, the signed measurement
manifest, and the manifest hash. The full schema, pin procedures, and known
reproducibility limits are in `measurements/README.md`; Docker build inputs are
in `build/README.md`.

The Nitro measurement manifest is a signed release chain:

1. Write `nitro-manifest.json` with `placeholder: false` and all release
   fields: `source_revision`, `image_sha256` (EIF/measurement digest),
   `oci_image_digest` (OCI registry digest of the measured **core** image),
   `source_tag` (`core-proxy-v<version>`), `build_recipe_sha256`,
   `lockfile_hashes` (non-empty repository-relative lockfile path map), and
   PCRs `0`, `1`, `2`. Validate it without a key:

   ```bash
   go run ./measurements/tool validate --manifest /secure/release/nitro-manifest.json
   ```

   `oci_image_digest` binds only the measured core image; the schema and
   measurement tool validate its `sha256:<64 lowercase hex>` format and cannot
   identify which image a digest belongs to. The local-proxy image embeds the
   signed manifest, so its digest is never compared with `oci_image_digest`.
   Release image binding is enforced by `scripts/verify-release-images.sh`:
   it compares the built/pushed core registry digest with the manifest (bare or
   `sha256:`-prefixed registry inputs are normalized), fails closed on
   missing/mismatch/invalid input, and records local-proxy and optional gateway
   digests separately. Client pin staging verifies signature, source tag, and
   source ancestry; proxy release enforces the core digest binding.

2. Sign the exact manifest file bytes. The Ed25519 private seed stays outside
   the repository, CI, and build artifacts; it is read only from the file named
   by `COTTAGE_RELEASE_SIGNING_KEY_FILE` (raw 32-byte seed or standard/base64url
   base64 of the 32-byte seed; hex is rejected):

   ```bash
   COTTAGE_RELEASE_SIGNING_KEY_FILE=/secure/release/release-2026-01.seed \
     ./scripts/sign-manifest.sh \
       --manifest /secure/release/nitro-manifest.json \
       --out /secure/release/nitro-manifest.sig.json \
       --key-id release-2026-01
   ```

3. Publish and verify with the public key only (raw 32 bytes, standard/base64url
   base64, or 64 lowercase hex; no private key is needed):

   ```bash
   ./scripts/verify-manifest.sh \
     --manifest /secure/release/nitro-manifest.json \
     --signature /secure/release/nitro-manifest.sig.json \
     --public-key-file /secure/release/release-2026-01.pub
   ```

The detached sidecar is JSON with exactly five fields:

```json
{
  "version": 1,
  "algorithm": "ed25519",
  "key_id": "release-2026-01",
  "manifest_sha256": "<64 lowercase hex sha256 of exact manifest bytes>",
  "signature": "<standard padded base64 of 64-byte Ed25519 signature>"
}
```

The signature covers the exact raw manifest bytes, never normalized JSON. JSON
duplicate keys, unknown fields, uppercase hex, wrong versions, wrong PCR keys
or lengths, placeholder payloads, invalid keys, non-canonical/unpadded or
invalid signatures, and dev/test/synthetic `key_id`s are rejected by the Go
tool, protocol crate, Tauri Rust client, TypeScript client, and local-proxy
build script. The TypeScript client verifies Ed25519 with `zip215: false`
(strict, matching Rust `verify_strict`) and exposes only the embedded signed
pin through `verifyAttestationResponse`; synthetic signed tests use the
test-support module `attestationTestSupport.ts` (not exported from the package
index and gated by `NODE_ENV=test` plus `COTTAGE_ATTESTATION_TEST_PIN=1`). The
Tauri release verifier also rejects the committed public test-vector key and
test/dev `key_id` markers before accepting a policy. The tracked placeholder pin
inputs (`measurements/nitro-manifest.json`,
`measurements/nitro-manifest.sig.json`, `measurements/release-public-key.hex`,
and the generated TS module `src/m1/coreProxy/pinnedManifest.generated.ts`)
compile in dev/test builds and fail closed. In debug Tauri builds an explicit
`COTTAGE_DEV_ROOT` dev verifier may still load while Nitro stays unavailable;
release-profile builds (non-debug or `COTTAGE_RELEASE_BUILD=1`) reject an
invalid/placeholder pin, and `COTTAGE_RELEASE_BUILD=1 bun run build` requires a
valid signed non-placeholder pin signed by a non-test vector key. There is no
runtime fetch or unsigned override.

`scripts/verify-release-pin.sh` validates release inputs (or the installed
tracked pins) and fails closed on placeholder/dev/test markers, the public
test-vector key, bad signatures/keys, a dirty git worktree, a
`source_revision` mismatch with git `HEAD`, a `source_tag` mismatch with an
exact git tag, or supplied OCI/EIF digest mismatches. It checks OCI/EIF
bindings when `COTTAGE_OCI_IMAGE_DIGEST` (the **core** image digest),
`COTTAGE_EIF_SHA256`, or `COTTAGE_EIF_FILE` are supplied and says when they
are not. `scripts/verify-release-images.sh` is the release gate that compares
the manifest to the built/pushed core registry digest and records local-proxy
and optional gateway digests separately; it never compares the manifest with
the local-proxy digest.
`scripts/prepare-release-pin.sh` requires a clean worktree, validates real
inputs, installs the exact manifest/sidecar bytes and canonical public key hex
over the tracked placeholder pin files in the working tree, regenerates the TS
pin module, and runs client and Nitro proxy build checks. If a later check
fails, its exit trap restores the original pin files and generated module. Real
pins must never be committed; restore the placeholders before committing.

`scripts/check-release.sh` keeps the explicit placeholder/dev path for the
in-repo placeholder (no key or signature required; the release proxy must
refuse it at startup) and for a non-placeholder manifest requires
`COTTAGE_NITRO_MANIFEST_SIGNATURE` and `COTTAGE_RELEASE_PUBLIC_KEY_FILE`,
verifies the signature with the Go tool, checks clean-worktree and
digest bindings, and builds the Nitro local proxy with the signed pin embedded.
It accepts public key files in raw, base64, or lowercase hex form. Build and check with
`COTTAGE_NITRO_MANIFEST`, `COTTAGE_NITRO_MANIFEST_SIGNATURE`, and
`COTTAGE_RELEASE_PUBLIC_KEY` (base64/base64url 32 bytes) or
`COTTAGE_RELEASE_PUBLIC_KEY_FILE` (64 lowercase hex characters) for
`cargo build`; `COTTAGE_RELEASE_PUBLIC_KEY_FILE` is also accepted by
`build/Dockerfile.local-proxy` as a path inside the build stage. The public key
is pinned at build time and embedded; there is no runtime fetch or override.
Rotating keys means generating a new key pair, assigning a fresh `key_id` (for
example `release-2026-07`), and rebuilding clients with the new public key
pinned; never reuse a `key_id` for a different key.

The Dockerfiles pin base images by digest, avoid moving runtime `apt-get`
installs (copying the CA bundle from the pinned build image instead), and set
deterministic Go/Rust flags. `scripts/verify-reproducible-build.sh <target>`
double-builds one Dockerfile and compares image IDs after rewriting layer
timestamps to `SOURCE_DATE_EPOCH`; it requires Docker BuildKit using the
`docker` driver (local image store) and is not run automatically. Remaining
honest gaps are documented in
`measurements/README.md` and `build/README.md`: CI does not run Docker double
builds, registry-published core digests are compared only when supplied to
`scripts/verify-release-images.sh` or the pin scripts via env, and
`build_recipe_sha256`/`lockfile_hashes` are format-validated but not recomputed
by `check-release.sh`.

## Boundary

This service is the only server code allowed in this repository. Hosted
deployment, identity and account management, the usage sink implementation, and
infrastructure are out of scope here. See the repository `AGENTS.md`.
