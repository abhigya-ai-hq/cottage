# Threat model

Scope: the attested proxy service in this directory. Client threat modelling is
out of scope.

## Assets

1. **Prompt and completion content.** Must not exist in plaintext outside the
   core's process memory and the client.
2. **The Cottage entitlement token.** Carries the user's authorisation. The core
   must not log it, an untrusted forwarder must not need it, and the client must
   not write it to disk.
3. **The Tinfoil API key.** Held only by the core; never sent to the client and
   never logged.
4. **The Kagi API key.** Held only by the core for the web routes; never sent to
   the client and never logged.
5. **Session keys.** Derived per request; compromise reveals one request and its
   response, not the process.
6. **Measurement integrity.** A client decides whether to send plaintext based on
   the attestation it verifies. A wrong measurement decision is the worst failure
   in the system.
7. **Release policy authority.** A client accepts a core measurement only when a
   fresh quote matches an entry in the exact policy signed by a release key
   certified under a build-time-pinned root, and only when that policy does not
   roll back the per-origin floor.

## Adversaries

| Adversary | Capability | Mitigation |
| --- | --- | --- |
| Host operator | Full control of the VM, hypervisor, disk, and network outside the enclave | Enclave isolation; Nitro attestation binds the session key to a measured image |
| Untrusted forwarder operator | Reads and rewrites all forwarded bytes | Sees only sealed bodies plus `session_id` and `enc` headers; cannot decrypt or re-seal |
| Network attacker | Drops, reorders, replays, or mutates traffic | AEAD with a fresh random nonce per frame, per-frame AAD and sequence, and separate request-id and single-use-`enc` caches; the attestation nonce is signed into the document |
| Malicious core | Lies about what it runs | Out of scope for the client: the client verifies the measurement, not the operator's word |
| Malicious client | Sends malformed or hostile requests | Bounded body, bounded frame, bounded token, strict JSON, no recursion |
| Stolen entitlement token | Can authenticate as the user until `exp` | Token is only useful inside a request sealed to a verified core; scope is checked; short expiry is the issuer's control |
| Stolen Tinfoil key | Direct Tinfoil access, bypassing Cottage | Key custody is an operational control; the proxy cannot prevent it |
| Stolen Kagi key | Direct Kagi API access, spending the account's balance | Key custody is an operational control; the key is read only by core boot code and never logged or returned |
| Untrusted web content | Prompt injection or hostile page text reaching the model | The core treats provider content as data: it is bounded, sanitized, schema-normalized, and returned only to the requesting client. The client wraps tool output as untrusted content and escapes closing markers; users opt in per session |
| Malicious web URL / SSRF | Making Kagi fetch localhost, private, metadata, or non-HTTPS targets | Strict public HTTPS URL policy on request and result URLs before any Kagi call (§4.6 of the protocol). Kagi performs the fetch, so DNS rebinding by Kagi's fetcher remains a residual risk outside the core's control |
| Stale or rewritten release bundle | Canonical core origin serves an older valid policy or swaps policy bytes between replicas | Clients bind the policy sequence and SHA-256 to a per-origin durable floor and require a fresh quote matching an entry in that exact policy; unchanged core responses are served as signed bytes only. Serving convergence and old-core drain remain a backend release gate the client cannot prove |
| Release-key or root-key compromise | Attacker signs a malicious policy or certificate | Root private keys stay outside clients, core, CI, and runtime hosts; release keys sign only in one release environment; root issuance and signer ledgers prevent reusing sequence ranges; clients pin roots at build time. Compromise of a pinned root or signing authority is not recoverable without a client release because there is no revocation |
| Local floor or legacy pin tampering | Prior floor erased, restored from an old snapshot, or legacy digest corrupted | Floor and legacy storage fail closed on corruption; the signer ledger tooling documents restore risk; storage loss resets a fresh profile to first use, which is an explicit limitation |

## What the TEE protects

- Plaintext prompt and completion bytes, for the lifetime of the request, from
  everyone outside the enclave.
- The Tinfoil API key, the Kagi API key, and the entitlement token, from the
  host and any untrusted forwarder.
- The session private key, so a stolen `enc` is useless without the session key.

## What the TEE does not protect

- **Metadata.** An untrusted forwarder and the core operator learn request
  timing, sizes, the client IP, and the model name if it is visible in the
  OpenAI body's size
  pattern. The body itself is sealed in transit; once inside the core it is
  plaintext, and the core makes an outbound call to Tinfoil whose size is
  observable by the host network.
- **Usage sink egress.** When `CORE_PROXY_USAGE_SINK_URL` is configured, the
  core sends the authenticated user subject, request id, action, model, and
  measured usage metadata on admit and record calls, and the user subject and
  request id on release calls, with the bearer token to the operator-configured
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
  manifest or signs a policy for a malicious image defeats attestation. That is
  why trust roots are pinned at build time, policies are signed in one release
  environment with separate root and release keys, and ledgers enforce disjoint
  issuance ranges and reserved policy sequences. Signing ledgers cannot detect a
  restored snapshot; authoritative ledger storage must be non-rollback or
  write-once.
- **Root or release-key rotation and removal.** Root rotation is a breaking
  trust transition: clients accept only roots already in their build. There is
  no revocation; removing a root or release key requires a client release.
  Fixture keys and roots are rejected by release builds and owner-root
  generation.
- **Stale bundle at a fresh profile.** A client cannot prove every replica
  converged or old cores drained. A fresh floor may accept a stale but valid
  policy; publishing a roll policy (old and new entries), verifying replicas,
  draining old cores, and then removing the old entry is a backend release gate.
  Public release data, bundle signatures, and root pins are not secret; normal
  verification needs no hosted backend call beyond the canonical core origin's
  bundle route.
- **Side channels inside the enclave.** No attempt is made at constant-time
  JSON parsing, allocation-free framing, or cache-flush defences.
- **Availability.** An operator can refuse to serve, or serve an old build with
  the same image id only until the measurement changes. The client can detect
  the latter, not the former.
- **The `dev` and `off` modes.** They prove the protocol plumbing, not trust.
  `dev` trusts an Ed25519 root handed to the client; `off` seals to a static
  key. Both are rejected by client release builds and
  `scripts/check-release.sh`, and neither is a security claim. A user running a
  `dev` build is not protected by anything.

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
- **Best-effort terminal accounting.** Once an upstream 2xx stream starts, a
  mid-stream failure or client disconnect is recorded with whatever usage
  metrics are available, not released. Missing cost or token fields are omitted
  so the sink applies its own fallback. Record calls make at most two bounded
  async attempts and Release makes one; a sustained sink outage can therefore
  leave completed usage unrecorded or a reservation waiting for sink-side
  expiry. The core never delays or fails an already completed client response
  to retry terminal accounting.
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
per-subject web quota, so abuse is only partially bounded by client session
budgets; deployments should add an edge per-peer rate limit. Disabling web routes is a key removal in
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
never verbatim. The client must never log the token or body.

## Host is untrusted

Everything outside the enclave boundary is hostile by assumption: the kernel, the
scheduler, the disk, the hypervisor, and the link to Tinfoil. The design keeps
plaintext out of all of them, with the single exception of the outbound Tinfoil
connection, which is protected by the EHBP/TLS transport the Tinfoil client
selects, not by this protocol.

## Non-goals

- Hiding the fact that Cottage is being used.
- Protecting a client whose local machine is compromised: the client holds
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
model routes keep working). Release admission failures use the shared
`release-missing`, `release-untrusted`, `release-mismatch`,
`release-downgrade`, `release-conflict`, `release-migration-required`, and
`release-storage` codes and never fall back to accepting an unbound valid Nitro
quote or to memory-only floor state. A denied, failed, or invalid usage sink
admission ends the request with sealed `usage_denied` (402) or
`usage_sink_unavailable` (503), each with a fixed generic message and no sink
reason, plan, quota, or subscription detail. When
`CORE_PROXY_USAGE_SINK_REQUIRED=true`, a missing URL or token fails startup
rather than serving requests without admission. Terminal record and release
failures are logged only as bounded failure classes and never bypass admission
or upgrade a response. There is no plaintext path, no unsealed retry, and no
downgrade to a weaker mode at runtime.
