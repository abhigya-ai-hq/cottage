# Threat model

Scope: the attested proxy service in this directory. Client threat modelling is
out of scope.

## Assets

1. **Prompt and completion content.** Must not exist in plaintext outside the
   core's process memory and the client.
2. **The Cottage entitlement token.** Carries the user's authorisation. The core
   must not log it, the gateway must not need it, and the local proxy must not
   write it to disk.
3. **The Tinfoil API key.** Held only by the core; never sent to the client and
   never logged.
4. **The Kagi API key.** Held only by the core for the web routes; never sent to
   the client and never logged.
5. **Session keys.** Derived per request; compromise reveals one request and its
   response, not the process.
6. **Measurement integrity.** A client decides whether to send plaintext based on
   the attestation it verifies. A wrong measurement decision is the worst failure
   in the system.

## Adversaries

| Adversary | Capability | Mitigation |
| --- | --- | --- |
| Host operator | Full control of the VM, hypervisor, disk, and network outside the enclave | Enclave isolation; Nitro attestation binds the session key to a measured image |
| Gateway operator | Reads and rewrites all forwarded bytes | Sees only sealed bodies plus `session_id` and `enc` headers; cannot decrypt or re-seal |
| Network attacker | Drops, reorders, replays, or mutates traffic | AEAD with a fresh random nonce per frame, per-frame AAD and sequence, and separate request-id and single-use-`enc` caches; the attestation nonce is signed into the document |
| Malicious core | Lies about what it runs | Out of scope for the client: the client verifies the measurement, not the operator's word |
| Malicious client | Sends malformed or hostile requests | Bounded body, bounded frame, bounded token, strict JSON, no recursion |
| Stolen entitlement token | Can authenticate as the user until `exp` | Token is only useful inside a request sealed to a verified core; scope is checked; short expiry is the issuer's control |
| Stolen Tinfoil key | Direct Tinfoil access, bypassing Cottage | Key custody is an operational control; the proxy cannot prevent it |
| Stolen Kagi key | Direct Kagi API access, spending the account's balance | Key custody is an operational control; the key is read only by core boot code and never logged or returned |
| Untrusted web content | Prompt injection or hostile page text reaching the model | The core treats provider content as data: it is bounded, sanitized, schema-normalized, and returned only to the requesting client. The client wraps tool output as untrusted content and escapes closing markers; users opt in per session |
| Malicious web URL / SSRF | Making Kagi fetch localhost, private, metadata, or non-HTTPS targets | Strict public HTTPS URL policy on request and result URLs before any Kagi call (§4.6 of the protocol). Kagi performs the fetch, so DNS rebinding by Kagi's fetcher remains a residual risk outside the core's control |

## What the TEE protects

- Plaintext prompt and completion bytes, for the lifetime of the request, from
  everyone outside the enclave.
- The Tinfoil API key, the Kagi API key, and the entitlement token, from the
  host and the gateway.
- The session private key, so a stolen `enc` is useless without the session key.

## What the TEE does not protect

- **Metadata.** The gateway and the core operator learn request timing, sizes,
  the client IP, and the model name if it is visible in the OpenAI body's size
  pattern. The body itself is sealed in transit; once inside the core it is
  plaintext, and the core makes an outbound call to Tinfoil whose size is
  observable by the host network.
- **Usage sink egress.** When `CORE_PROXY_USAGE_SINK_URL` is configured, the
  core sends the authenticated user subject, request id, action, model, and
  measured usage metadata (and the bearer token) to the operator-configured
  usage sink over TLS, or over loopback HTTP for local development only. The
  host network can observe that a sink call happened and its approximate size
  and timing. Prompt and completion content are never sent. The sink is not
  hosted by this repository.
- **Upstream trust.** The core attests Tinfoil, then sends plaintext to it.
  Tinfoil's own guarantees, not Cottage's, cover that hop.
- **Web search egress.** When the web routes are enabled, the search query or
  page URL and the bearer key leave the enclave for Kagi API v1 over TLS. Kagi
  processes queries and URLs under its own privacy policy; Cottage keeps no
  query, URL, or content logs. The host network can observe that a Kagi call
  happened and its approximate size and timing.
- **DNS rebinding on page fetch.** Kagi fetches the page, not the core. The URL
  policy rejects private, loopback, link-local, metadata, and reserved targets
  as literals and reserved hostnames, but it cannot pin Kagi's DNS resolution;
  a hostname that resolves differently inside Kagi's fetcher is a residual
  risk accepted in v1.
- **Web prompt injection.** Search results and page text are attacker-
  controlled data. The core bounds and normalizes them, but model safety against
  injected instructions depends on the client's untrusted-content wrapper,
  allowlist, and session budget. No web content is trusted as instructions.
- **A compromised measurement key or signing process.** A release that pins a
  manifest for a malicious image defeats attestation. That is why the manifest
  is signed and reviewed, and why there is no runtime fetch.
- **Side channels inside the enclave.** No attempt is made at constant-time
  JSON parsing, allocation-free framing, or cache-flush defences.
- **Availability.** An operator can refuse to serve, or serve an old build with
  the same image id only until the measurement changes. The client can detect
  the latter, not the former.
- **The `dev` and `off` modes.** They prove the protocol plumbing, not trust.
  `dev` trusts an Ed25519 root handed to the local proxy; `off` seals to a
  static key. Both are rejected by `scripts/check-release.sh`, and neither is a
  security claim. A user running a `dev` build is not protected by anything.

## Known gaps and limits

These are accepted limits, recorded so they are not mistaken for protections.

- **Truncation exactly on a frame boundary.** The frame stream has no end
  sentinel, so a response cut at a frame boundary looks like a clean end of
  response. An attacker who can drop the tail of a response can truncate it
  without detection. This is availability-only: every accepted byte was
  authentic, and the visible prefix is a real prefix of the real response. It
  can not inject, reorder, or reveal bytes. A future version can add a
  zero-length end frame.
- **Plaintext copies in the Go runtime.** The core wipes the buffers it owns,
  but Go strings and `json.RawMessage` values can be copied by the allocator and
  the garbage collector, and a copy can outlive the wipe. The same applies to
  any buffer the runtime copies when a slice grows. Wiping is best-effort, not a
  guarantee, and the enclave boundary — not the wipe — is what protects the
  plaintext.
- **`expires_at` in the attestation response is a hint.** A client checks it for
  a fast rejection, but the trust source is the signed document: the Nitro
  certificate validity and the signed timestamp inside the COSE payload, and the
  signed `expires_at` in a dev document. A response whose unsigned `expires_at`
  looks fresh does not make an expired document valid, and vice versa.
- **Entitlement tokens carry no `iss` or `aud`.** Any key the core is configured
  with can mint a token for any scope, and a token is valid for whichever core
  verifies it. Issuer separation and audience binding are the next version's
  work; today the core pins exactly one key and the token is only useful inside
  a request sealed to a verified core.
- **One request per `enc`.** The request nonce is fixed at `0`, so an `enc` is
  single use. The core enforces it with its own bounded `enc` set, separate from
  the request-id replay cache, and the client refuses to seal twice. The marker
  is claimed after the body is read, released on every failure before a forward,
  and kept for 900 s; a replay of the same sealed body after that is
  `stale_request`. A client that re-seals on a spent `enc` with a fresh request
  id and timestamp after the TTL is forwarded again: only the holder of the
  HPKE sender can build it, every reference client refuses it, so the marker is
  defence in depth. A dropped response still needs a new attestation and a new
  session. A caller can claim markers without authentication, but a marker is
  kept only for a forwarded request, so filling the set needs sustained
  forwarded traffic (about 111 per second at the default capacity and TTL);
  filling it returns `overloaded` until one TTL after the last forward, or a
  restart.
- **Nonce freshness is a random draw, not a counter.** Response frames carry a
  random 96-bit nonce, so nonce reuse is a probabilistic event rather than an
  impossibility. The probability is negligible at this volume, the AAD binds the
  sequence number as well, and the alternative — a counter shared across the
  error paths of one session — is exactly the reuse that a second request on one
  `enc` used to cause.

## Search, web egress, storage, and logs

Web search and page opening are implemented only in the Go core through Kagi
API v1. The Kagi key is read from the core environment at boot and stays in the
enclave. The `chat` entitlement scope is reused for the web routes; v1 has no
per-subject web quota, so the gateway per-peer rate limit and client session
budgets bound abuse only partially. Disabling web routes is a key removal in
the core or turning off the client setting; a missing key returns sealed
`web_unavailable` while model routes keep working.

Storage is out of scope: the core holds one request in memory at a time, plus
a bounded `request_id` replay set. Nothing is written to disk, and no query,
URL, or page content is retained after the response.

The core logs one line per request with: route label, `request_id`, outcome,
status, frame/byte counts, duration, and when present sanitized bounded
key/value usage fields (`usage_header`, `usage_trailer`). It never logs the
Kagi key, the usage sink token or URL, the prompt, the completion, the token,
the query, a result URL, an opened URL, page content, a body, a body hash,
provider headers, or raw provider bytes. Provider and usage sink errors and
logs are reduced to fixed error classes and copied into fixed-size safe tokens,
never verbatim. The gateway logs only route,
method, status, duration, and byte counts; unknown `/v1/*` paths stay `other`.
The local proxy logs the route, outcome, status, mode, stream flag, stage, and
duration, and never the token or body.

## Host is untrusted

Everything outside the enclave boundary is hostile by assumption: the kernel, the
scheduler, the disk, the hypervisor, and the link to Tinfoil. The design keeps
plaintext out of all of them, with the single exception of the outbound Tinfoil
connection, which is protected by the EHBP/TLS transport the Tinfoil client
selects, not by this protocol.

## Non-goals

- Hiding the fact that Cottage is being used.
- Protecting a client whose local machine is compromised: the local proxy holds
  plaintext by definition.
- Pricing, plans, quota, or account management. The entitlement token is
  verified, not issued, here; admission and usage recording are delegated to
  the optional operator-configured usage sink. There is no per-subject web quota
  in v1.
- Post-quantum migration. The suite is fixed by this version; a future version
  can add a hybrid KEM and a new `info` label.

## Failure policy

Every failure is closed. A missing root, a bad signature, an expired document, a
wrong nonce, a wrong measurement, an unknown PCR, a bad AAD, a wrong sequence, an
unparseable frame, a failed Tinfoil attestation, a missing Tinfoil API key, or
a missing or rejected Kagi key ends the request (for web routes a missing or
rejected Kagi key ends the web request with sealed `web_unavailable` while
model routes keep working). A denied, failed, or invalid usage sink admission
ends the request with sealed `usage_denied` or `usage_sink_unavailable`. There
is no plaintext path, no unsealed retry, and no downgrade to a weaker mode at
runtime.
