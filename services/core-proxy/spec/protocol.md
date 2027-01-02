# Core proxy protocol v1

This document is the wire contract for the Cottage attested proxy. The code in
`crates/protocol`, the app clients, and `core` implements it; the test vectors
in `spec/vectors` and `spec/fixtures` are checked against it.

Normative language: **MUST**, **MUST NOT**, **SHOULD**, and **MAY** are used as
in RFC 2119.

### Wire revisions

`VERSION` stays `1` while the protocol is pre-release; the wire has changed
under it, so a peer that implements an older revision is not compatible.

| Revision | Change |
| --- | --- |
| 1 | Initial envelope, attestation, and response framing. |
| 2 | One request per `enc`; a repeated `enc` is refused with a sealed `replayed`. |
| 3 | Response frames carry `len \|\| nonce[12] \|\| ciphertext`, and the nonce is random per frame instead of the sequence number. Frame bodies gain 12 bytes. |
| 4 | The sealed request envelope gains `route`; every upstream HTTP response starts with a sealed response head frame followed by exact body frames; `upstream_error` is reserved and non-2xx upstream responses keep their status. |
| 5 | Sealed web routes `web_search` (`POST /v1/tools/web/search`) and `web_open` (`POST /v1/tools/web/open`) with Kagi API v1 egress and the sealed error code `web_unavailable`. |

## 1. Roles

```text
client -> core (enclave) -> Tinfoil
                       \--> Kagi API v1 (web routes only)
```

- The **client** (the Cottage app) verifies the core's attestation and seals
  requests. It should verify attestation on every request, decrypts the
  response, and never talks to Tinfoil or Kagi.
- The **core** runs inside the TEE. It decrypts the request, checks the
  entitlement token, calls Tinfoil for model routes or Kagi API v1 for web
  routes, and seals the response.

Only the core sees plaintext, the entitlement token, the Tinfoil API key, and
the Kagi API key in the same trust domain. Any untrusted forwarder in the path
sees sealed bytes plus the headers in §3.4.

## 2. Primitives

| Purpose | Algorithm |
| --- | --- |
| Session establishment | HPKE RFC 9180, mode `Base` |
| KEM | `DHKEM(X25519, HKDF-SHA256)` — `0x0020` |
| KDF | `HKDF-SHA256` — `0x0001` |
| AEAD | `AES-256-GCM` — `0x0002` |
| HPKE `info` | `confide/core/v1` |
| Session export label | `confide/core/v1` (32 bytes) |
| Dev attestation signature | Ed25519 |
| Entitlement signature | Ed25519 |

Byte strings are encoded as follows, and the two encodings are never mixed:

- **base64url** means RFC 4648 §5 without padding (`URL_SAFE_NO_PAD`). Used for
  `nonce`, `session_id`, `session_public_key`, `X-Confide-Session`,
  `X-Confide-Enc`, and every part of an entitlement token.
- **base64** means RFC 4648 §4 with padding (`STANDARD`). Used for
  `attestation_document` and for the fields inside a dev attestation document.

Lengths: `nonce` 32 bytes, `session_id` 16 bytes, X25519 keys 32 bytes, Ed25519
public keys 32 bytes, AEAD nonces 12 bytes, AEAD tags 16 bytes.

## 3. Attestation

### 3.1 Request

```http
GET /attestation?nonce=<base64url, 32 random bytes> HTTP/1.1
```

The caller MUST generate `nonce` from a cryptographic RNG per request. A
missing, malformed, or wrongly sized nonce is rejected with HTTP 400 before any
attestation is produced.

### 3.2 Response

```json
{
  "version": 1,
  "mode": "dev",
  "session_id": "<base64url 16 bytes>",
  "session_public_key": "<base64url X25519 public key, 32 bytes>",
  "attestation_document": "<base64>",
  "expires_at": 1700000000
}
```

- `mode` is `dev`, `nitro`, or `off`, and matches the build of the core.
- `session_id` is 16 random bytes, generated when the core boots.
- `session_public_key` is the X25519 key whose private half lives only inside
  the core. The core MAY reuse it for the process lifetime; the `nonce` proves
  freshness of each response.
- `expires_at` is a Unix timestamp in seconds; the response is not valid after
  it. The value the document carries is authoritative; the field is a duplicate
  for callers that do not parse the document.

The response is not sealed. It is public by construction: a verifier must be
able to check it without a prior key.

### 3.3 Dev document

`attestation_document` is base64 of this JSON:

```json
{ "payload": "<base64>", "signature": "<base64 Ed25519 signature>" }
```

`payload` is base64 of the canonical payload bytes:

```json
{
  "version": 1,
  "mode": "dev",
  "nonce": "<base64url>",
  "session_id": "<base64url>",
  "session_public_key": "<base64url>",
  "measurement": "<string>",
  "issued_at": 1700000000,
  "expires_at": 1700000300
}
```

The signature is Ed25519 over the **exact payload bytes** that are
base64-encoded in `payload`. A verifier MUST verify the signature over the
decoded bytes, then parse them; it MUST NOT re-serialize the JSON before
verifying. Field order is therefore not part of the contract, but the bytes are.

The dev root is an Ed25519 public key (32 raw bytes, base64) supplied to the
client out of band, for example by `COTTAGE_DEV_ROOT`. **A client in `dev` mode
MUST fail closed when no root is configured.** There is no default root and no
fallback root.

Dev mode is a test harness. `measurement` is `dev-measurement-v1` in the
reference harness, and clients pin that value at build time. A document with
any other measurement is rejected.

### 3.4 Nitro document

`attestation_document` is base64 of a COSE `Sign1` attestation document as
produced by the AWS Nitro Security Module. The verifier:

1. validates the certificate chain up to the AWS Nitro root, the COSE signature,
   and certificate validity at the current time;
2. requires `nonce` to equal the requested nonce bytes;
3. requires `public_key` to equal the `session_public_key` bytes from §3.2;
4. requires `user_data` to be empty;
5. requires `PCR0`, `PCR1`, and `PCR2` to equal the values pinned in the
   build-time measurement manifest (§7).

The manifest is compiled in at build time. There is no runtime manifest fetch,
no TOFU, and no cache of a previous document. Any failure is fatal for that
request.

### 3.5 Release bundle and policy admission

Production Nitro verification additionally requires quote-bound admission of
the signed release policy from §6 of `docs/release-trust.md`, fetched from the
same canonical core origin as attestation:

```http
GET /release/v1/bundle HTTP/1.1
```

The canonical core origin serves the bundle at `GET` and `HEAD`
`/release/v1/bundle`. `GET` returns one document of at most 16 KiB with exact
keys `version` (`1`), `root_id`, `certificate`, `certificate_signature`,
`policy`, and `policy_signature`; `HEAD` returns the same status and headers
without a body. `certificate` and `policy` are canonical unpadded base64url of
the exact UTF-8 JSON payload bytes; both signatures are canonical unpadded
base64url of 64 bytes. The origin sends `Cache-Control: no-store` and returns
`503` for absent, unreadable, malformed, or oversized data.

The client trusts only root public keys generated into its build from the
owner-supplied trust-root file (`services/core-proxy/release/README.md`); it
never accepts a runtime root key. The root signs
`ASCII("cottage-core-release-key-v1\0") || certificate payload bytes` and the
release key signs
`ASCII("cottage-core-release-policy-v1\0") || policy payload bytes`. The
certificate binds `origin`, `root_id`, `key_id`, `release_public_key`, and an
inclusive sequence range; the policy binds the same origin, a sequence inside
that range, and one or more PCR entries.

One fresh attestation quote for the canonical origin MUST match PCRs of an
entry in that exact policy before a per-origin durable floor may be created or
advanced. A valid future policy alone never advances the floor. The admitted
session captures the exact policy bytes and hash; later fresh attestations in
the session must match an entry in that policy. Floors, origin rules, session
capture, legacy digest migration, reports, and error codes are specified in
`docs/release-trust.md`. The `dev` and `off` modes keep their behavior and are
not production release policies.

## 4. Sealed session

### 4.1 Establishment

The client:

1. reads `session_public_key` (`core_pk`) and `session_id` from §3.2;
2. runs HPKE `SetupBaseS(core_pk, info = "confide/core/v1")`, which returns
   `(enc, ctx)`;
3. exports 32 bytes with label `confide/core/v1` to get `session_secret`;
4. derives the directional keys:

```text
c2s_key = HKDF-SHA256(ikm = session_secret, salt = session_id,
                      info = "confide/core/v1/c2s", L = 32)
s2c_key = HKDF-SHA256(ikm = session_secret, salt = session_id,
                      info = "confide/core/v1/s2c", L = 32)
```

`HKDF-SHA256` here is the two-step construction of RFC 5869: `PRK =
HMAC-SHA256(salt, ikm)`, `OKM = HMAC-SHA256` expansion to 32 bytes. Both sides
MUST use the raw `session_id` bytes as the salt.

### 4.2 Request

```http
POST /v1/chat/completions | /v1/models | /v1/audio/speech | /v1/tools/web/search | /v1/tools/web/open HTTP/1.1
Content-Type: application/x-confide-envelope
X-Confide-Session: <base64url session_id>
X-Confide-Enc: <base64url enc, 32 bytes>
```

The active sealed routes are:

| `route` | Method and path | Workload |
| --- | --- | --- |
| `chat` | `POST /v1/chat/completions` | chat completions, streaming or non-streaming |
| `models` | `POST /v1/models` | model catalog; request body is a JSON object, usually `{}` |
| `speech` | `POST /v1/audio/speech` | speech synthesis; binary WAV response |
| `web_search` | `POST /v1/tools/web/search` | Kagi web search; normalized JSON results |
| `web_open` | `POST /v1/tools/web/open` | Kagi Extract for one public page; bounded JSON content |

The envelope `route` MUST equal the route selected by the HTTP path. A missing,
unknown, or mismatched route is rejected. Dormant paths such as `/v1/responses`
and `/v1/audio/transcriptions` are not part of this revision.

`X-Confide-Session` MUST equal the `session_id` in the attestation response the
client verified, and the core MUST compare it in constant time to its own
session id. A request that names another id is not bound to that document and is
rejected as `sealed_session_required` before any HPKE work.

The body is the AES-256-GCM ciphertext (ciphertext followed by the 16-byte tag)
of this JSON:

```json
{
  "version": 1,
  "request_id": "<UUID string>",
  "issued_at": 1700000000,
  "token": "<entitlement token>",
  "route": "chat",
  "body": <the OpenAI request JSON object, byte for byte as the client sent it>
}
```

- `route` is `chat`, `models`, `speech`, `web_search`, or `web_open` and MUST
  match §4.2's path table.
- Key: `c2s_key`.
- Nonce: 4 zero bytes followed by the 8-byte big-endian sequence number `0`.
- AAD: `session_id` bytes followed by the ASCII bytes `req`.
- `body` MUST be embedded without re-serialisation. The client builds the
  envelope by concatenating bytes around the original request body so that the
  upstream receives an identical byte string. For the web routes the body is
  the Cottage web JSON object in §4.6, not an OpenAI request.
- Whitespace **after** the JSON object is not part of the value and cannot
  survive the envelope, so the client trims trailing spaces, tabs, CR, and LF
  before embedding. Everything inside the object is preserved byte for byte,
  and the core forwards exactly the `body` value bytes.
- The sealed body MUST be at most 4 MiB. A larger body is rejected.

One request per session. The request nonce is fixed at `0`, so a second request
that reused the same `enc` would reuse the request key, nonce, and AAD. The core
MUST reject a repeated `enc` with a sealed `replayed` (409) before it unseals
the body (it may read the body first, §5.3), and a client MUST NOT seal a
second request on a session; it
establishes a new one instead. The session id stays the same while the core
runs, so this rule is per `enc`, not per session id.

A rejection MUST NOT create a key and nonce reuse. Response frames carry a
random nonce each (§4.3), so sealing the `replayed` error under the session's
`s2c_key` is safe: it never shares a key and nonce with a frame of an earlier
response. No frame, on any path, may reuse a response key and nonce.
Implementations MUST NOT derive the response nonce from the sequence number, and
MUST draw a fresh nonce for every frame, including error frames.

### 4.3 Response

```http
HTTP/1.1 200 OK
Content-Type: application/x-confide-frames
```

The body is a sequence of frames. Each frame is a 4-byte big-endian length
followed by that many bytes of frame body:

```text
frame body = nonce[12] || AES-256-GCM ciphertext (plaintext || 16-byte tag)
```

- Key: `s2c_key`.
- Nonce: 12 random bytes, transmitted at the start of the frame body. The core
  MUST draw them from a cryptographically secure generator for every frame, and
  MUST NOT derive them from the sequence number. A nonce MUST NOT repeat under
  one `s2c_key`.
- AAD: `session_id` bytes, then the ASCII bytes `res`, then the 8-byte
  big-endian frame sequence number, starting at `0` and incrementing by one per
  frame. The sequence number is authenticated by the AAD even though it is not
  the nonce.
- For an accepted upstream HTTP response, the first frame (sequence `0`) is the
  response head JSON object described below. Later frames carry the upstream
  response body bytes exactly as received, with no re-encoding or decoding.
  An empty upstream body has only the head frame. Accepted web route responses
  also use this shape: a head frame with status `200` and `content-type:
  application/json`, followed by body frames carrying the bounded JSON body.
- For a pre-upstream policy or transport failure, the only frame (sequence `0`)
  is exactly one sealed error JSON object (§5.2). Web provider failures also
  return a single sealed error frame.

The response head is:

```json
{ "version": 1, "status": 429, "headers": { "content-type": "application/json", "retry-after": "7" } }
```

- `status` is the upstream HTTP status, preserved even when it is non-2xx.
- `headers` contains only present allowlisted upstream headers, with lowercase
  names: `content-type`, `retry-after`, and `x-tinfoil-usage-metrics`. Absent
  headers are omitted. Other upstream headers are not forwarded.
- The upstream body follows byte for byte, including an upstream error body.
  The core's HTTP transport MUST NOT request or transparently decode
  compression (`Accept-Encoding: identity`, compression disabled).
- Trailer usage is not placed in the head. Client-visible usage comes from the
  head `x-tinfoil-usage-metrics` header when present, or from the response body
  (for example SSE usage fields) when requested.

A frame body MUST NOT carry more than 65536 ciphertext bytes (65520 plaintext
bytes), so the transmitted body is at most 65548 bytes.

The reader takes the first 12 bytes of the body as the nonce. Frames are written
in order and MUST NOT be reordered, merged, or replayed. The reader decrypts in
order; a wrong sequence number, a wrong AAD, or a truncated frame is fatal.

A stream that ends exactly on a frame boundary is indistinguishable from a
clean end of response. An attacker who can drop the end of a response can
therefore truncate it at a frame boundary without the reader noticing. This is
an availability-only gap, not a confidentiality break: every byte the reader
accepted was authentic, and the truncated prefix is a prefix of the real
response. `threat-model.md` records it as a known gap.

A reader MUST stop at the first failure. There is no plaintext fallback: a
failed handshake, a failed attestation, a failed decryption, or a failed
upstream call ends the request.

### 4.4 Frame splitting

The core writes the head frame, flushes it, then reads upstream body bytes and
writes sealed body frames as they arrive without buffering the whole response.
It MAY split the body at any offset up to 32 KiB of plaintext per frame. The
split boundaries are not part of the contract: a reader MUST treat the
decrypted concatenation of all body frames as the upstream response body.

### 4.5 Upstream hints and usage

After unsealing and policy checks, the core forwards the original request body
for the `chat`, `models`, and `speech` routes to the selected Tinfoil upstream
route and adds fixed request hints. The `web_search` and `web_open` routes do
not call Tinfoil and carry no Tinfoil hints; they call Kagi API v1 (§4.6).

- `X-Tinfoil-Model` is derived from the request body's top-level `model` string
  when it is present and safe. `models` requests without a model field do not
  carry it.
- Chat only: `X-Tinfoil-Max-Output-Tokens` (from
  `COTTAGE_MAX_OUTPUT_TOKENS`, default `1024`), `X-Tinfoil-Completion-Count: 1`,
  and `X-Tinfoil-Request-Usage-Metrics: true`. These chat-only hints MUST NOT be
  sent on `models` or `speech`.
- `Accept-Encoding: identity` on every route.

The core reads `X-Tinfoil-Usage-Metrics` from the upstream response header when
present and logs sanitized key/value fields (`usage_header`). After the body
reaches EOF it also reads the same name from `response.Trailer` and logs
sanitized fields (`usage_trailer`). Usage logging is bounded fixed-size
`k=v` fields and never includes the body, prompt, completion, token, or raw
unparsed header text. Trailer usage is logged only; it is never added to the
response head.


### 4.6 Web search and open routes

The web routes reuse §4.2–§4.3: the same sealed envelope, HPKE session, §4.3
response framing, entitlement token, clock window, replay caches, and one
request per `enc`. They require the same `chat` scope; there is no new
entitlement scope in v1, so any valid chat token can spend web calls. There is
no per-subject web quota in this service; session call budgets are enforced by
the client.

Search request body (max 8 KiB):

```json
{"version":1,"query":"rust hpke","limit":5}
```

- `version` MUST be `1`.
- `query` is required, trimmed of surrounding whitespace, 1..512 Unicode
  characters, and MUST NOT contain control characters.
- `limit` is optional, 1..8, default `5`.

Search response body (head status `200`, `content-type: application/json`):

```json
{"version":1,"results":[{"title":"...","url":"https://...","snippet":"..."}]}
```

Open request body (max 4 KiB):

```json
{"version":1,"url":"https://example.com/page"}
```

Open response body:

```json
{"version":1,"url":"https://example.com/page","content":"...","truncated":false}
```

- Request and result URLs MUST pass the public URL policy: HTTPS only; no
  credentials, fragment, opaque form, or explicit port other than `443`;
  ASCII host with at least two labels; reject `localhost`, `*.localhost`,
  `*.local`, `*.internal`, `*.lan`, `*.home.arpa`, `*.test`, `*.invalid`; reject
  private, loopback, link-local, CGNAT, multicast, unspecified, reserved, and
  metadata literals for IPv4 and IPv6, including IPv4-mapped IPv6 and
  ULA/link-local IPv6. Scheme and host are lowercased, explicit `:443` is
  stripped, and path and query are preserved. Invalid search results are
  dropped.
- Result URLs are at most 2048 bytes, titles at most 256 bytes, snippets at
  most 1024 bytes, truncated on a UTF-8 boundary. Results are deduplicated by
  normalized URL and bounded by `limit`.
- Page content is at most 128 KiB of UTF-8, truncated on a character boundary
  with `truncated: true`.

Provider: the core calls Kagi API v1 from the enclave only:
`POST https://kagi.com/api/v1/search` with a bearer `KAGI_API_KEY`, and
`POST https://kagi.com/api/v1/extract` for the one URL. The HTTP client never
follows redirects, uses TLS 1.2 or newer, enforces a 10 s search timeout, a
15 s extract timeout with a 10 s provider timeout, and caps provider responses
at 1 MiB (search) and 2 MiB (extract). Provider responses are parsed strictly;
provider error bodies, headers, and error text are never returned or logged.

Egress and privacy: web routes send the query or page URL, and the Kagi bearer
key, from the enclave to Kagi. Kagi processes queries and URLs under its own
policy and Cottage keeps no query, URL, or content logs. The core logs only the
route label, request id, outcome, status, frame/byte counts, duration, and a
fixed error class; it never logs the Kagi key, token, query, result URL, opened
URL, page content, or provider body/headers. Disable web routes by removing
`KAGI_API_KEY` or leaving the client setting off.

### 4.7 Usage sink lifecycle

The public usage sink is an optional operator-configured HTTP integration. The
core treats it as generic accounting infrastructure: pricing, plans, quotas,
holds, and balances are owned by the sink, not by the core. The core sends
calls to the configured base URL with `Authorization: Bearer <token>`,
`Content-Type: application/json`, a 5 s timeout per call, a 64 KiB response
body cap, strict JSON responses with no unknown or trailing fields, and no
redirect following.

- **Admit.** After entitlement and replay checks, and before any upstream or
  web provider call, the core calls `POST {base}/v1/admit` with
  `{ "userId", "requestId", "action", "model" }`, where `model` is `null` when
  absent, `userId` is the entitlement subject, and `requestId` is the sealed
  envelope request id. The response MUST be `{ "allowed": bool }`. All routes
  (`chat`, `models`, `speech`, `web_search`, `web_open`) are admitted before
  forwarding. `allowed: false` returns sealed `usage_denied` (402); any
  transport, timeout, non-200, or invalid response returns sealed
  `usage_sink_unavailable` (503). A denied or failed admission makes no terminal
  sink call.
- **Record.** A completed 2xx upstream response on `chat`, `models`, or
  `speech`, or a completed web provider response, calls
  `POST {base}/v1/record` with `{ "userId", "requestId", "action", "model",
  "costMicros"?, "promptTokens"?, "completionTokens"? }`. Cost is converted from
  `X-Tinfoil-Usage-Metrics` header (then trailer) `cost_usd` to integer
  micro-USD, rounding fractional micros up; missing or unparseable cost and
  token fields are omitted so the sink applies its fallback. An upstream 2xx
  stream that fails mid-stream or whose client disconnects is still recorded
  with any available metrics, because upstream work may be billable. The
  response MUST be `{ "ok": true }`. Recording is asynchronous after the client
  response, never holds the response open, and makes at most two attempts (one
  retry).
- **Release.** Failure after admission but before a billable upstream stream is
  established calls `POST {base}/v1/release` with `{ "userId", "requestId" }`.
  This includes an upstream setup or connection error, an upstream non-2xx
  response, post-admission web body validation errors, a missing or nil web
  provider, web provider failures, and a response pre-write or seal failure.
  The response MUST be `{ "ok": true }`. Release is idempotent.
- **Context and logging.** Record and Release run on a bounded background
  context, not the request context, so client disconnect does not cancel a
  terminal call. Terminal failures log only a fixed failure class with the
  request id; the token, sink URL, reason, response body, and payload are never
  logged. If the bounded retry is exhausted, the core leaves cleanup to
  sink-side expiry and does not fail or delay the client response; sustained
  sink outage can undercount usage.
- **Configuration.** `CORE_PROXY_USAGE_SINK_URL` and
  `CORE_PROXY_USAGE_SINK_TOKEN` (or `_FILE`) enable the sink. By default the
  sink is optional and an unset URL and token leave metering disabled with
  unchanged behavior in every mode. `CORE_PROXY_USAGE_SINK_REQUIRED=true`
  makes startup fail unless both URL and token are set; deployments where every
  request must be admitted set it to `true`, while local, development, and test
  runs leave it `false`.

## 5. Errors

### 5.1 Plaintext errors

These failures are answered in plaintext, because no session exists yet:

| Condition | Status | Body |
| --- | --- | --- |
| `/attestation` with a missing or malformed `nonce` | 400 | `{"error":{"code":"invalid_nonce","message":"..."}}` |
| `/attestation` when the attestor cannot produce a document | 500 | `{"error":{"code":"attestation_unavailable","message":"..."}}` |
| `POST` on an active sealed route without usable `X-Confide-Session` / `X-Confide-Enc` | 400 | `{"error":{"code":"sealed_session_required","message":"..."}}` |
| Unknown path | 404 | `{"error":{"code":"not_found","message":"..."}}` |

These bodies contain no user data. An untrusted forwarder passes them through
unchanged.

### 5.2 Sealed errors

Once the headers parse and the HPKE receiver is set up, **every** outcome is
sealed, including failures. The response is HTTP 200 with
`Content-Type: application/x-confide-frames`, and the single frame is this
JSON:

```json
{ "version": 1, "error": { "code": "unauthorized", "message": "...", "status": 401 } }
```

| `code` | `status` | Condition |
| --- | --- | --- |
| `bad_request` | 400 | envelope is not JSON, `version` is not 1, `request_id` is not a UUID, the envelope carries an unknown or duplicate top-level key, `route` is missing, unknown, or does not match the HTTP path, the sealed body does not authenticate (wrong key, nonce, AAD, or tag), or a web request has malformed JSON, an invalid query or limit, or an invalid/non-public URL |
| `unauthorized` | 401 | token missing, malformed, bad signature, expired, missing `sub`, or wrong scope |
| `payload_too_large` | 413 | sealed body over 4 MiB, envelope `body` over 4 MiB - 4096 bytes, a web request body over 8 KiB (search) or 4 KiB (open), or an oversized provider response |
| `replayed` | 409 | `request_id` seen inside the replay window, or the `enc` already carried a request |
| `overloaded` | 503 | the single-use `enc` set is full; a new session cannot be admitted, or Kagi returned `429` on a web route |
| `stale_request` | 400 | `issued_at` more than 300 s away from the core clock |
| `upstream_unavailable` | 502 | Tinfoil attestation, discovery, or connection failed before an upstream HTTP response, or Kagi had a network error, timeout, or `5xx` on a web route |
| `web_unavailable` | 503 | web routes are disabled, `KAGI_API_KEY` is missing in the core, or Kagi returned `401`/`403` on a web route |
| `usage_denied` | 402 | the configured usage sink denied admission; the message is fixed `usage is not allowed` and never includes a plan, quota, subscription, reason, or sink payload |
| `usage_sink_unavailable` | 503 | usage sink admission failed (unreachable, timeout, non-200, or invalid response); the message is fixed `usage sink is unavailable` and never includes sink error text, token, or URL |
| `upstream_error` | 502 | Kagi returned another `4xx`, `3xx`, or a malformed/empty response on a web route; reserved for Tinfoil routes, where non-2xx responses use the sealed response head with the upstream status and body |
| `internal` | 500 | anything else |

The `message` is a fixed, generic string. It MUST NOT echo the token, the
prompt, the request body, or upstream response bytes.

A sealed error is the only frame of a pre-upstream policy or transport failure
and is the last frame of that response. No upstream call happens before a
sealed policy error, so a denied request never reaches Tinfoil or Kagi. On the
Tinfoil routes, after an upstream HTTP response exists, including a non-2xx
response, the response uses the head-plus-body framing of §4.3 instead of a
sealed error. On the web routes, provider failures use a single sealed error
frame with a fixed code and message; provider text is never included.

`web_unavailable` is the only sealed error code added for web search. Every
other web error reuses an existing code above. `usage_denied` and
`usage_sink_unavailable` apply to every sealed route; clients preserve the
sealed error code and status from the error frame and must not expect a sink
reason, plan, quota, or subscription detail.

### 5.3 Replay

The core keeps two separate in-memory sets, both per process and both lost on
restart:

- **Request ids.** Accepted `request_id` values with their `issued_at`, for
  600 s, bounded to 100000 entries. Entries expire by time first, then by
  insertion order when the bound is reached. `issued_at` is bounded to ±300 s,
  so the time window covers every request that can still be accepted. A
  duplicate is rejected with `replayed` before the upstream call.
- **Single-use `enc` values.** One marker per HPKE encapsulated key, bounded to
  100000 live entries. The lifecycle is claim, release, expire:

  - **Claim.** The core claims the marker after it has read the body and before
    it unseals it. A body that cannot be read claims nothing.
  - **Release.** Every failure before an upstream forward releases the marker:
    a body that does not authenticate, an invalid or oversized envelope, a
    stale `issued_at`, a rejected token, and a duplicate `request_id`. A marker
    is kept only when the request is forwarded.
  - **Expire.** A kept marker lives for 900 s, three times the ±300 s
    `issued_at` bound. The TTL must be strictly greater than twice the skew plus
    the gap between the claim and the stale check: a request stamped at the
    maximum future skew is still inside its own ±300 s window just after
    `claim + 600 s`, so a shorter TTL would let a captured body be forwarded
    again once its request id had been evicted. At 900 s the envelope is outside
    the window with a 300 s margin, and the replay is refused as
    `stale_request` before any forward.

    This makes a second forward on one `enc` impossible while the marker is
    live: a replay and a fresh seal of the same `enc` are both `replayed`. After
    the TTL, a client that *re-seals* on a spent `enc` with a fresh request id
    and timestamp is a new request and is forwarded. Only the holder of the HPKE
    sender context can build it, every reference client refuses it
    (`Error::SessionUsed`), and the marker is defence in depth rather than the
    only control.

  The set fails closed: when it is full of live markers, a new `enc` is refused
  with a sealed `overloaded` (503) and no live marker is evicted. A repeat of a
  remembered `enc` is `replayed` (409) even at capacity, because the duplicate
  check runs first. A restart clears both sets.

  Insertion is unauthenticated: any caller that can read the public
  `session_id` can claim a marker with any well-formed 32-byte `enc`, and a
  failed request releases it again. A kept marker lives for the full TTL, so
  filling the set needs sustained *forwarded* requests — a valid token and a
  real upstream call — at roughly `EncCapacity / EncTTLSeconds`, about 111 per
  second for 100000 markers and 900 s. When the set is full the core fails
  closed: new sessions are refused for everyone with `overloaded` until a marker
  expires or the core restarts, and after the last forward the set clears one
  TTL later. Sizing `EncCapacity` against the peak forwarded session rate times
  the TTL is an operator control; abuse with a valid credential is the issuer's
  quota, which this service does not administer.

The sets are separate: an unauthenticated caller can insert `enc` markers, but
cannot evict remembered request ids.

## 6. Entitlement token

```text
token = base64url(payload) "." base64url(signature)
```

`payload` is the JSON object `{"sub":"<id>","exp":<unix>,"scope":"chat"}`,
serialised by the issuer, and `signature` is Ed25519 over the **exact payload
bytes**. The core:

1. splits the token at the single `.`;
2. base64url-decodes both parts;
3. verifies the signature with `COTTAGE_ENTITLEMENT_PUBLIC_KEY`;
4. parses the payload;
5. requires `sub` to be non-empty, `exp` to be greater than the current time,
   and `scope` to equal the channel's required scope. The required scope stays
   `chat` for every active sealed route: `/v1/chat/completions`, `/v1/models`,
   and `/v1/audio/speech`.

Any failure, including a missing public key, is `unauthorized`. The client
does **not** verify the token; it sends the string inside the sealed envelope
only, and never logs it.

## 7. Modes and build policy

| Mode | Attestation | Key source | Release |
| --- | --- | --- | --- |
| `dev` | dev document, Ed25519 root from the environment | core generates an X25519 key per boot | rejected |
| `nitro` | real Nitro document | core generates an X25519 key per boot, NSM signs it | only accepted release mode |
| `off` | none; `/attestation` reports `mode: "off"` | core X25519 key from `COTTAGE_OFF_PRIVATE_KEY` | rejected |

The mode is chosen at build time:

```bash
go build -tags nitro ./core/cmd/core
```

There is no runtime mode switch and no fallback from `nitro` to `dev` or to
plaintext. `scripts/check-release.sh` fails when a release binary contains the
dev measurement string or the dev root.

Client release builds also embed the release trust roots generated by
`scripts/generate-trust-roots.ts` from the owner-supplied
`COTTAGE_TRUST_ROOTS_FILE`. Release generation refuses to fall back to the
committed dev root, rejects fixture root IDs and fixture public-key
fingerprints, and writes ignored TypeScript and Rust build inputs. The dev
build selects the canonical published test root `release-root-dev-2026-01`
(public key `JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0`) from
`spec/vectors/dev-attestation.json`. Root rotation requires shipping clients
that pin both roots; no root is fetched at runtime.

`off` seals to a static key pair. It exists so tests can run without an
attestation signer. It makes no trust claim and MUST NOT be built into a
release.

Web search is optional in every mode. The core reads `KAGI_API_KEY` (or
`KAGI_API_KEY_FILE`) only at boot. A missing key leaves the model routes
working and makes `web_search` and `web_open` answer sealed `web_unavailable`.
`dev` and `off` builds may also set `COTTAGE_KAGI_BASE_URL` to an HTTPS base URL
or a loopback HTTP base URL with no credentials, query, or fragment for a local
mock. The `nitro` build hardcodes `https://kagi.com/api/v1` and compiles out the
override.

## 8. HTTP surface

The core serves:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/attestation` | §3 |
| `GET`, `HEAD` | `/release/v1/bundle` | §3.5 (served by the canonical core origin on the attestation origin; `503` when unavailable) |
| `POST` | `/v1/chat/completions` | §4, `route: "chat"` |
| `POST` | `/v1/models` | §4, `route: "models"` |
| `POST` | `/v1/audio/speech` | §4, `route: "speech"` |
| `POST` | `/v1/tools/web/search` | §4.6, `route: "web_search"` |
| `POST` | `/v1/tools/web/open` | §4.6, `route: "web_open"` |
| `GET` | `/healthz` | liveness, no user data |

Every sealed POST route accepts only a JSON object body and carries its matching
`route` in the envelope. The client decrypts the first response frame: a sealed
error uses the error mapping in §5; a response head carries the upstream HTTP
status and allowlisted headers (`Content-Type`, `Retry-After`, and
`X-Tinfoil-Usage-Metrics`), followed by body frames unchanged, including binary
WAV bytes. A missing `Content-Type` may fall back to `text/event-stream` for a
streaming chat request and `application/json` otherwise. A client MUST verify
attestation on **every** request. It keeps no verified session cache: a cache
would let a stale measurement or a rotated session be reused.

## 9. Limits

| Limit | Value |
| --- | --- |
| Client chat request body (`/v1/chat/completions`) | 4 MiB - 4096 |
| Client models request body (`POST /v1/models`) | 64 KiB |
| Client speech request body (`POST /v1/audio/speech`) | 16 KiB |
| Sealed request body accepted by the core | 4 MiB |
| Envelope `body` accepted by the core | 4 MiB - 4096 |
| Response frame plaintext | 32 KiB (writer) |
| Response frame ciphertext accepted | 64 KiB (reader) |
| Response frame body on the wire | 12-byte nonce + ciphertext, 64 KiB + 12 (reader) |
| Entitlement token | 4 KiB |
| `request_id` lifetime | ±300 s, 600 s replay window |
| Single-use `enc` markers | 100000 live, 900 s TTL, fail closed when full |
| Attestation validity | 300 s |
| Release bundle (`GET`/`HEAD` `/release/v1/bundle`) | 16 KiB (16384 bytes) |
| Web search request body | 8 KiB |
| Web open request body | 4 KiB |
| Web search query | 1..512 characters after trim; no control characters |
| Web search result limit | 1..8, default 5 |
| Web result URL / open URL | public HTTPS, 2048 bytes |
| Web result title / snippet | 256 bytes / 1024 bytes UTF-8 |
| Core page content | 128 KiB UTF-8, truncated on a char boundary |
| Client tool output / response collection | 32 KiB / 256 KiB (client-side) |
| Kagi search response | 1 MiB, timeout 10 s |
| Kagi extract response | 2 MiB, timeout 15 s, provider timeout 10 s |
| Usage sink call timeout | 5 s per call |
| Usage sink response body | 64 KiB |
| Usage sink record attempts | 2 (one async retry) |
| Usage sink redirects | never followed |
| Upstream redirects | never followed (Tinfoil and Kagi) |

## 10. Known-answer vectors

- `spec/vectors/entitlement.json` — fixed Ed25519 seed, one valid token, and
  the negative cases (expired, wrong scope, bad signature, missing `sub`).
- `spec/vectors/dev-attestation.json` — fixed dev root seed, one valid document
  and one expired document for a fixed nonce, session id, and session key.
- `spec/vectors/session.json` — the key schedule and the sealing bytes: fixed
  shared secret and session id, expected `c2s` and `s2c` keys, one revision 4
  request plaintext/ciphertext (including `route: "chat"`), and one response
  head plaintext/ciphertext/frame. Both languages assert it.
- `spec/fixtures/nitro-attestation.b64` — a real 2024 Nitro document with a
  known nonce, used to test parsing, chain validation, and the clock policy.
  The metadata file omits the production module id; the signed bytes retain it.
- `spec/release-trust-vectors.json` — signed release-trust vectors for first
  use, roll policies, repeat identity, disjoint certificate ranges, endpoints,
  two pinned roots, and legacy migration, plus invalid vectors with one
  documented failure class each. Test-only fixture seeds and public-key
  fingerprints live in `spec/fixtures/release-test-keys.json`; they are never
  production trust anchors and are rejected by release builds.

The vectors are test material. The seeds are published so both languages derive
the same values; they are not production keys and MUST NOT be used for
anything else.
