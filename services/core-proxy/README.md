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
client -> core (enclave) -> Tinfoil
                       \--> Kagi API v1 (web routes only)
```

- The **client** verifies the core's attestation, seals the request, and
  decrypts the response. It never talks to Tinfoil or Kagi.
- The **core** runs inside the TEE: unseal, entitlement check, Tinfoil or Kagi,
  re-seal.

The wire contract is [`spec/protocol.md`](spec/protocol.md); the reasoning is
[`spec/threat-model.md`](spec/threat-model.md). Read those first.

## Layout

```text
crates/protocol/   Rust protocol library: attestation, HPKE session, framing
core/              Go core: unseal, entitlement, upstream, re-seal
core/cmd/core      the core binary
mocks/             Go dev harness: attestor, upstream, mock Kagi, keys, tokens, request and replay probes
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
| `nitro` | the real AWS Nitro root; clients verify the signed release policy against build-time trust roots | the only release mode |
| `off` | a pinned X25519 key for local tests, no attestation | rejected |

```bash
go build -tags nitro ./core/cmd/core
./scripts/check-release.sh
```

Client trust is established by the signed release-policy bundle served at
`GET` and `HEAD /release/v1/bundle` and by the client's build-time trust roots;
the core uses the Nitro attestation root directly at runtime and makes no
client-policy decision from a compiled Nitro manifest. The full contract is in
[`docs/release-trust.md`](../../docs/release-trust.md), with root input handling
in [`release/README.md`](release/README.md).

`scripts/check-release.sh` checks the release-profile binary: it fails when the
release binary still contains the dev measurement, the dev root, or any dev/off
environment hook. It builds the dev and off binaries as positive controls and
decodes the dev root key to raw bytes with bash alone, so the raw-byte checks
always run. It does not require, inspect, or accept a compiled Nitro manifest,
detached signature, or release public key. The live Tinfoil adapter
(`core/upstream_tinfoil.go`, `nitro` build) is not exercised offline: it needs a
Tinfoil API key and network access to a verified router.

## Container build inputs

`build/Dockerfile.core` requires an explicit `MODE` build argument: `dev`,
`nitro`, or `off`. There is no default and an unset or unknown `MODE` fails the
build; `MODE=off` builds the off harness, not dev. Only `MODE=nitro` is a
release build. Base images are pinned by digest: Go `golang:1.27.5-trixie`
(matching `go.mod`) and runtime `debian:bookworm-slim`. The Rust protocol crate
is tested in CI with toolchain 1.94.1 and `Cargo.lock`. Exact digests, mode
table, and build commands are in `build/README.md`.

The core binary accepts `--healthcheck`. It probes the local `/healthz` on
`COTTAGE_LISTEN` using only loopback TCP, reads no token or key, never contacts
the metrics listener, and exits 0 only on HTTP 200 with `"status":"ok"`. Its
Dockerfile has a `HEALTHCHECK` with that flag and `build/compose.yaml` wires the
same probe with `interval: 10s`, `timeout: 3s`, `retries: 5`, and
`start_period: 5s`. The mocks image is clearly marked non-deployable and
declares `HEALTHCHECK NONE`.

## Running it locally

The end-to-end script builds everything, generates a dev root and an entitlement
key, starts the mock upstream, mock Kagi, and the core on loopback, and drives
sealed requests through the Go reference client:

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
```

The core serves `GET /healthz`, `GET /attestation?nonce=...`, the unauthenticated
release bundle route `GET` and `HEAD /release/v1/bundle`, and the sealed routes
`POST /v1/chat/completions`, `POST /v1/models`, `POST /v1/audio/speech`,
`POST /v1/tools/web/search`, and `POST /v1/tools/web/open`. Prove a request
with the reference client command:

```bash
go run ./mocks/cmd/probe \
  --core http://127.0.0.1:8080 \
  --root "$DEV_ROOT_PUBLIC" \
  --token "$COTTAGE_TOKEN" \
  --route models \
  --body-file /tmp/models.json \
  --head /tmp/models.head \
  --out /tmp/models.out
```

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
| `CORE_PROXY_USAGE_SINK_REQUIRED` | optional boolean, default `false`; when `true`, startup fails unless both `CORE_PROXY_USAGE_SINK_URL` and `CORE_PROXY_USAGE_SINK_TOKEN` (or `_FILE`) are set; intended for deployments where every request must be admitted by a usage sink; local and test runs leave it `false` |
| `COTTAGE_RELEASE_BUNDLE_PATH` | optional operator-supplied path to a runtime-mounted signed release bundle served at `GET` and `HEAD /release/v1/bundle`; read per request and capped at 16 KiB; empty, unset, missing, unreadable, empty, or oversized files fail closed with 503 |

For each variable that has a `_FILE` form, set either the plain variable or the
`_FILE` variable, not both. The file value is trimmed of surrounding whitespace
and must not be empty.

The release bundle is supplied only at runtime and is never copied into the
core image, the binary, or measured code. The route is unauthenticated and
outside every sealed and entitlement check; no session header is required.
`GET` returns the file's exact bytes with `Cache-Control: no-store`, `HEAD`
returns the same headers with no body, and other methods return 405. The core
does not parse or validate the bundle: the content is unmeasured runtime data
and remains untrusted until clients verify its signature and floor checks.
Replace the file atomically (write a temporary file, then rename) to publish a
new bundle without restarting the core. The Dockerfiles do not copy a bundle
into the image; an operator mounts it read-only at `COTTAGE_RELEASE_BUNDLE_PATH`.
`build/compose.yaml` is a dev harness and mounts none, so the route answers 503
there unless a bundle is mounted.

The optional public usage sink is a generic configurable integration; the
implementation owns pricing, plans, quotas, holds, and balances. With no sink
configured (`CORE_PROXY_USAGE_SINK_URL` and token unset, and
`CORE_PROXY_USAGE_SINK_REQUIRED` false or unset), metering is disabled and
local behavior is unchanged in every mode, including `nitro`. Setting
`CORE_PROXY_USAGE_SINK_REQUIRED=true` requires both URL and token and fails
startup when either is missing; deployments where every request must be
admitted by a sink set it to `true`, while local, development, and test runs
leave it `false`. A partial, invalid, or non-boolean configuration fails
startup.

When configured, each sealed request on any route (`chat`, `models`, `speech`,
`web_search`, or `web_open`) is admitted once after entitlement and replay
checks and before any upstream or web provider call: `POST {base}/v1/admit`
with JSON `{userId, requestId, action, model}` (model is `null` when absent) and
the bearer token. `userId` is the entitlement subject and `requestId` is the
sealed envelope request id. The response must be a bounded JSON object
`{allowed: bool}` with no unknown or trailing fields; calls time out after 5 s,
responses are capped at 64 KiB, and redirects are never followed.
`allowed: false` seals `usage_denied` (402) with the fixed message
`usage is not allowed`. A transport error, non-200 response, timeout, or
invalid response seals `usage_sink_unavailable` (503) with the fixed message
`usage sink is unavailable`. Neither error echoes a reason, plan, quota,
subscription, sink response body, token, or URL. A denied or failed admission
makes no terminal sink call.

After admission, the core settles the request on one of two terminal paths:

- **Record.** A completed 2xx response on `chat`, `models`, or `speech`, or a
  completed web provider response, sends `POST {base}/v1/record` with JSON
  `{userId, requestId, action, model, costMicros?, promptTokens?,
  completionTokens?}`. `cost_usd` from `X-Tinfoil-Usage-Metrics` (header, then
  trailer) is converted to integer micro-USD, rounding fractional micros up, and
  token counts are included when present. Missing or unparseable cost is
  omitted so the sink can apply its own per-action fallback; web records carry
  no measured usage fields. An upstream 2xx stream that fails mid-stream or
  whose client disconnects is still recorded with whatever metrics are
  available, because the upstream may have billable work. The response must be
  `{ok: true}`. Recording is asynchronous after the client response, never holds
  the response open, and makes at most two attempts (one retry) on a bounded
  background context.
- **Release.** Failure after admission but before a billable upstream stream is
  established sends `POST {base}/v1/release` with JSON `{userId, requestId}`
  and the bearer token. This covers an upstream connection or setup error,
  upstream non-2xx responses, post-admission web request validation errors, a
  missing or nil web provider, web provider failures, and a response seal or
  pre-write failure. The response must be `{ok: true}`. Release is idempotent
  and runs asynchronously on a bounded background context so a client
  disconnect cannot cancel it; a failed release leaves cleanup to sink-side
  reservation expiry.

Both terminal calls use the same 5 s timeout, 64 KiB response cap, and
no-redirect policy as admission, with the bearer token in the `Authorization`
header. Failures after the bounded retry log only a fixed failure class with
the request id; no prompt, response body, usage header value beyond the
existing sanitized log field, token, or sink URL is logged. Terminal accounting
is best-effort: if the sink is unreachable for both record attempts, or a
release fails, the core does not delay or fail an already completed client
response and does not retry indefinitely. A sustained sink outage can leave
usage unrecorded or reservations until sink-side expiry, which the sink operator
must account for.

The core exports Prometheus metrics on its separate listener at `/metrics`:
request counts and durations by fixed route/outcome/status buckets (including
`web_search` and `web_open`), in-flight requests, attestation outcomes, bounded
entitlement and replay failure reasons, and upstream duration and failures. No
token, subject, email, request id, path, query, header, body, prompt, Kagi key,
web query, URL, or upstream error text is a label.

## Checks

```bash
gofmt -l core mocks measurements/tool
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
scratch files in a temporary directory that is removed on exit, and exercise
the `--healthcheck` flag (pass on a healthy listener, fail on a closed port).
Cargo writes its normal gitignored `target/` build output. CI runs the same
checks in `.github/workflows/ci.yml` on changes under `services/core-proxy/**`
or the workflow file, plus a build-only matrix for both container images.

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

4 MiB sealed request body at the core, leaving at most 4 MiB - 4096 bytes of
chat body before the envelope adds the request id, token, and tag, 64 KiB for
sealed `POST /v1/models`, and 16 KiB for sealed `POST /v1/audio/speech`. Web routes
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
The client must never log a prompt, a completion, a token, the Kagi key, a web
query, a result URL, an opened URL, page content, a body, or upstream content.
`spec/threat-model.md` explains why.

## Releases

Client and proxy releases are independent. Proxy tags use `core-proxy-v<version>`.
A proxy release publishes reproducible build inputs, an owner-supplied
measurement manifest build input, SBOMs, digest metadata, checksums, and
attestations. The measurement manifest records the measured image and core
digest for build/reproducibility inspection only; it is **not** a client trust
anchor or connection policy. The full schema, measurement construction, and
known reproducibility limits are in `measurements/README.md`; Docker build
inputs are in `build/README.md`.

### Measurement manifest build input

1. Build the enclave image and the core release image reproducibly from a
   tagged clean commit. Record the commit in `source_revision`, the exact tag
   in `source_tag`, the EIF digest in `image_sha256`, the measured **core**
   image's OCI registry digest in `oci_image_digest`, the recipe hash in
   `build_recipe_sha256`, and the lockfile file hashes in `lockfile_hashes`.
   Validate the manifest without a key:

   ```bash
   go run ./measurements/tool validate --manifest /secure/release/measurement-manifest.json
   ```

   `oci_image_digest` binds only the measured core image; the schema and
   measurement tool validate its `sha256:<64 lowercase hex>` format and cannot
   identify which image a digest belongs to. Release image binding is enforced
   by `scripts/verify-release-images.sh`: it compares the built/pushed core
   registry digest with the measurement manifest (bare or `sha256:`-prefixed
   registry inputs are normalized) and fails closed on missing, mismatch, or
   invalid input. The proxy release workflow validates the owner-supplied
   measurement manifest with `scripts/check-measurement-build-input.sh`
   (non-placeholder and no placeholder/dev/test/synthetic/fixture marker
   classes in inspected fields), inspects its `source_tag` and `source_revision`
   against the tag and `HEAD`, and uses `verify-release-images.sh` for the core
   digest binding.

2. Optionally sign the exact measurement manifest bytes for measurement
   provenance. The Ed25519 private seed stays outside the repository, CI, and
   build artifacts; it is read only from the file named by
   `COTTAGE_RELEASE_SIGNING_KEY_FILE` (raw 32-byte seed or standard/base64url
   base64 of the 32-byte seed; hex is rejected):

   ```bash
   COTTAGE_RELEASE_SIGNING_KEY_FILE=/secure/release/release-2026-01.seed \
     ./scripts/sign-manifest.sh \
       --manifest /secure/release/measurement-manifest.json \
       --out /secure/release/measurement-manifest.sig.json \
       --key-id release-2026-01
   ```

   Verify a measurement signature with the public key only (raw 32 bytes,
   standard/base64url base64, or 64 lowercase hex):

   ```bash
   ./scripts/verify-manifest.sh \
     --manifest /secure/release/measurement-manifest.json \
     --signature /secure/release/measurement-manifest.sig.json \
     --public-key-file /secure/release/measurement-2026-01.pub
   ```

   The detached sidecar is measurement metadata, not a required release pin or
   client trust anchor. Clients do not read it and release acceptance does not
   require it. Its schema has exactly five fields:

   ```json
   {
     "version": 1,
     "algorithm": "ed25519",
     "key_id": "release-2026-01",
     "manifest_sha256": "<64 lowercase hex sha256 of exact manifest bytes>",
     "signature": "<standard padded base64 of 64-byte Ed25519 signature>"
   }
   ```

   The signature covers the exact raw manifest bytes, never normalized JSON.
   The Go measurement tool and legacy TypeScript/Rust manifest helpers reject
   duplicate keys, unknown fields, uppercase hex, wrong versions, wrong PCR keys
   or lengths, invalid keys, non-canonical/unpadded or invalid signatures, and
   placeholders on signing/verification paths. They are measurement/test
   helpers, not release-pin gates: the Go `sign`/`verify` commands and the
   TypeScript `verifySignedNitroManifest` helper accept the public test-vector
   key and test-only/synthetic key IDs for vector coverage, while the Rust
   `NitroPolicy::from_signed_manifest_json` path rejects those test markers.
   The old shell release guards were removed and are not recreated by these
   helpers. Release-path hygiene is enforced by
   `scripts/release/stage-client-trust-roots.ts` for client trust roots and
   `services/core-proxy/scripts/check-measurement-build-input.sh` for proxy
   measurement build inputs.

3. `scripts/check-release.sh` checks that the Nitro release binary carries no
   dev/off trust hooks or dev root material. It builds the Nitro core with those
   checks and never needs the private signing key or a manifest trust chain.
   The admin-gated CI release check and the proxy release workflow run it.

The Dockerfiles pin base images by digest, avoid moving runtime `apt-get`
installs (copying the CA bundle from the pinned build image instead), and set
deterministic Go flags. `scripts/verify-reproducible-build.sh <target>`
double-builds one Dockerfile and compares image IDs after rewriting layer
timestamps to `SOURCE_DATE_EPOCH`; it requires Docker BuildKit using the
`docker` driver (local image store) and is not run automatically. Remaining
honest gaps are documented in `measurements/README.md` and `build/README.md`:
CI does not run Docker double builds, registry-published core digests are
compared by `scripts/verify-release-images.sh` in the proxy release workflow,
and `build_recipe_sha256`/`lockfile_hashes` are format-validated but not
recomputed by `check-release.sh`.

### Client trust roots and release policy

Clients verify Nitro attestation against the signed release-policy bundle and
build-time-pinned trust roots; the normative contract is
[`docs/release-trust.md`](../../docs/release-trust.md). Before compiling,
`scripts/generate-trust-roots.ts` selects and validates either the owner file
named by `COTTAGE_TRUST_ROOTS_FILE` or, for debug/test builds only, the
committed `release/trust-roots.dev.json`. Release builds
(`COTTAGE_RELEASE_BUILD=1` or `--release`) require the owner file, have no dev
fallback, and reject every fixture root ID and public-key fingerprint from
`spec/fixtures/release-test-keys.json`. The generator writes ignored
TypeScript and Rust modules consumed by the clients; no production root or
private key is committed. Client release staging decodes
`COTTAGE_TRUST_ROOTS_B64` into a runner-temp file, validates it with the
generator, and passes it as `COTTAGE_TRUST_ROOTS_FILE` to the final packaged
build. Root rotation is a breaking trust transition; see
`docs/release-trust.md` and `release/README.md`.

## Boundary

This service is the only server code allowed in this repository. Hosted
deployment, identity and account management, the usage sink implementation, and
infrastructure are out of scope here. See the repository `AGENTS.md`.
