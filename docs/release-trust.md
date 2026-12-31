# Release trust contract

This document defines the signed release-policy trust layer for the Cottage
core proxy. It is the contract shared by the TypeScript client, the Tauri Rust
client, the Go release tooling, and the shared vectors in
`services/core-proxy/spec/release-trust-vectors.json`. The append-only schemas
are in `services/core-proxy/release/schema/`; the trust-root build input is
documented in `services/core-proxy/release/README.md`.

The layer binds three things to one canonical origin: a build-time-pinned
Ed25519 root, a root-signed release-key certificate, and exact release-policy
bytes signed by that release key. A client accepts a policy only after a fresh
attestation quote for that origin matches an entry in the exact admitted
policy. Existing attestation freshness, nonce, session-binding, sealed
transport, and quote verification rules are unchanged.

Normative terms **MUST**, **MUST NOT**, **SHOULD**, and **MAY** follow RFC 2119.

## 1. One authority per origin

A certificate and the policy it signs bind one **canonical origin**. An origin
consists of a lowercase scheme and host, plus an explicit port only when it is
not the scheme's default port. It has no path, query, fragment, credentials,
trailing dot, percent-encoding, or explicit default port.

Examples of valid origins:

- `https://core.example`
- `https://core.example:8443`
- `http://127.0.0.1:8080`
- `https://[2001:db8::1]:8443`

Examples that MUST be rejected: `https://Core.example`, `https://core.example/`,
`https://core.example/v1`, `https://core.example.`, `https://user@core.example`,
`https://core.example:443`, `http://core.example:80`, `https://core%2eexample`,
`https://core.example?x=1`, `HTTPS://core.example`.

Hosts follow WHATWG URL host ambiguity rules. Only canonical dotted IPv4
(`127.0.0.1`, no leading zeros or shorthand) and canonical bracketed IPv6
(`[2001:db8::1]`) are accepted as IP literals. A DNS-like host whose last
label is all decimal digits (for example `foo.123`) or is `0x`/`0X` followed
by hex digits (for example `foo.0x10`) MUST be rejected, even if the full host
is not a valid dotted IPv4. This rejects WHATWG numeric forms such as
`http://0x7f.1`, `https://127.000.0.1`, `https://2130706433`,
`https://0x7f000001`, `https://127.1`, and `https://foo.123` so browsers,
TypeScript, Rust, and Go cannot disagree about which origin a host names.

Each origin has its own sequence stream, signer ledger, and floor record, even
when two origins share a release key or root. A policy or bundle for one origin
MUST NOT be used at another origin.

A client accepts only an origin configured for core connections. The allowed
set is owned by the native/configuration layer: build configuration plus an
explicit server choice entered through a native-owned settings flow and stored
natively. JavaScript, remote-control messages, and command arguments cannot add
an origin. They may only name an exact stored canonical origin. Any alternative
textual form of an allowed origin canonicalizes to the same stored value and
therefore the same floor. Missing, unconfigured, or ambiguous origins fail
before network access.

## 2. Build-time trust roots

The selected trust-root file is the one source consumed by both the TypeScript
and Rust builds:

```json
{
  "version": 1,
  "roots": [
    {
      "id": "release-root-2026-01",
      "public_key": "<base64url of 32 Ed25519 bytes>"
    }
  ]
}
```

Rules:

- Object keys are exactly `version` and `roots`; `version` MUST be `1`; `roots`
  MUST be non-empty.
- Each entry has exact keys `id` and `public_key`.
- Root IDs match `[a-z0-9][a-z0-9._-]{0,63}` and are unique.
- `public_key` is canonical unpadded base64url of exactly 32 non-zero Ed25519
  public-key bytes (`^[A-Za-z0-9_-]{43}$`). One public key maps to at most one
  root entry.
- Duplicate keys at any nesting level, unknown fields, missing fields,
  non-UTF-8 bytes, non-canonical base64url, and trailing data MUST be rejected.

Before compiling, one repository generator reads either the owner-supplied
path in `COTTAGE_TRUST_ROOTS_FILE` or, for debug/test builds only, the
committed `services/core-proxy/release/trust-roots.dev.json`. The dev file
contains only the canonical published test root `release-root-dev-2026-01`
with public key `JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0` and seed
`QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8` from
`services/core-proxy/spec/vectors/dev-attestation.json`. The dev serving bundle
and the shared vectors use the same root. Do not invent a replacement dev root.
The generator validates the file and writes ignored generated source consumed
by TypeScript and Rust
(`src/m1/releaseTrust/trustRoots.generated.ts` and
`src-tauri/src/core_proxy/trust_roots.generated.rs`). The generated artifact,
not an arbitrary runtime setting, is the build input.

Release builds (`COTTAGE_RELEASE_BUILD=1` or `--release`) derive the path from
the release profile, require the owner file, and reject fixture root IDs and
fixture public-key fingerprints in generated output. The committed dev file
contains only the published test root; its test private key remains only in
`services/core-proxy/spec/fixtures/release-test-keys.json` and is marked
non-production. No committed file supplies production roots.

Root rotation is a breaking trust transition: a client can accept only roots
already in its build. Ship clients pinning old and new roots before switching
bundles. Old-only clients then fail until updated. Desktop has no updater, so
this is expected and tested, not avoided. Removing a root is also a client
release. Multiple roots do not make root rotation invisible.

The `dev` attestation mode is a compile-time development mode that never ships
and keeps its dev-root behavior. The `off` mode stays rejected in release.
Dev/off policies are not added to the production release schema.

## 3. Certificates

Certificate payload bytes are strict UTF-8 JSON with exact keys:

```json
{
  "version": 1,
  "purpose": "cottage-core-release-key-v1",
  "service": "core-proxy",
  "origin": "https://core.example",
  "root_id": "release-root-2026-01",
  "key_id": "core-example-2026-01-a",
  "release_public_key": "<base64url of 32 Ed25519 bytes>",
  "min_sequence": "1",
  "max_sequence": "100"
}
```

Rules:

- `version` MUST be `1`; `purpose` MUST be `cottage-core-release-key-v1`;
  `service` MUST be `core-proxy`.
- `root_id` is signed inside the payload. It MUST equal the bundle's `root_id`
  and a unique pinned root entry in the client's build-time trust roots.
- `key_id` matches `[a-z0-9][a-z0-9._-]{0,63}` and is unique and never reused
  for another key or origin.
- `release_public_key` is canonical unpadded base64url of exactly 32 non-zero
  Ed25519 bytes.
- `min_sequence` and `max_sequence` are canonical decimal strings from `1`
  through `9007199254740991` (maximum safe integer, `2^53 - 1`), with no leading
  zero, sign, or whitespace, and `min_sequence <= max_sequence`.
- `origin` MUST be canonical as defined in §1.
- Duplicate keys at every nesting level, unknown or missing fields, and
  trailing data MUST be rejected before any field is trusted.

The root issues at most one active certificate for an origin at a time,
assigning a disjoint inclusive sequence range `[min_sequence, max_sequence]`.
A new certificate starts above every previously issued range for that origin.
The root's issuance ledger enforces this, so two release keys cannot claim the
same sequence.

The root signs:

```text
ASCII("cottage-core-release-key-v1\0") || exact certificate payload bytes
```

The NUL byte is part of the domain-separation prefix.

## 4. Policies

Policy payload bytes are strict UTF-8 JSON with exact keys:

```json
{
  "version": 2,
  "purpose": "cottage-core-release-policy-v1",
  "origin": "https://core.example",
  "sequence": "41",
  "entries": [
    {
      "release_id": "core-2026-12-a",
      "image_sha256": "<64 lowercase hex>",
      "measurement": "<non-empty id up to 128 chars>",
      "pcrs": { "0": "<hex>", "1": "<hex>", "2": "<hex>" }
    }
  ]
}
```

Rules:

- `version` MUST be `2`; `purpose` MUST be `cottage-core-release-policy-v1`.
- `origin` MUST be canonical and equal the certificate origin.
- `sequence` is a canonical decimal string from `1` through `9007199254740991`
  and MUST satisfy `min_sequence <= sequence <= max_sequence`.
- `entries` MUST contain at least one entry.
- `release_id` matches `[a-z0-9][a-z0-9._-]{0,63}` and is unique within the
  policy.
- `image_sha256` is 64 lowercase hex characters and is signed metadata only.
- `measurement` is 1 to 128 non-control characters (Unicode code points).
- `pcrs` has exact keys `"0"`, `"1"`, and `"2"`. Each value is the existing
  48-byte lowercase hex form (96 lowercase hex characters).
- The complete PCR tuple is unique within the policy.
- `image_sha256` and `measurement` are signed metadata. Admission compares
  quote PCRs to an entry's PCR tuple. Multiple entries allow old and new images
  during a roll.
- Duplicate keys at every nesting level, unknown or missing fields, and
  trailing data MUST be rejected before trusting any field.

The release key signs:

```text
ASCII("cottage-core-release-policy-v1\0") || exact policy bytes
```

Sequence identifies exact policy bytes. An identical signature under the same
certificate keeps that identity. No later certificate may cover an earlier
sequence. Changed policy bytes at the same sequence are a conflict.

## 5. Bundle and serving

`GET` and `HEAD` `/release/v1/bundle` on the canonical core origin serve one
document of at most 16 KiB (16384 bytes). `GET` returns the document below;
`HEAD` returns the same status and headers without a body:

```json
{
  "version": 1,
  "root_id": "release-root-2026-01",
  "certificate": "<base64url of exact certificate bytes>",
  "certificate_signature": "<base64url of 64 bytes>",
  "policy": "<base64url of exact policy bytes>",
  "policy_signature": "<base64url of 64 bytes>"
}
```

- Top-level keys are exact. `version` is `1`.
- Base64url is canonical and unpadded. Certificate and policy fields decode to
  the exact signed bytes; signature fields decode to exactly 64 bytes.
- Duplicate keys are rejected at every level before validation. Unknown or
  missing fields, wrong types, non-UTF-8 payloads, and trailing data are
  rejected.
- Absent, unreadable, malformed, or oversized data returns `503`.
- The canonical core origin returns `Cache-Control: no-store`.

The canonical core origin that serves attestation MUST also serve this route
from the same origin. Verification clients connect to that canonical core
origin directly; there is no separate forwarding tier. The bundle is served at
request time and is not part of the measured image: a runtime-mounted file is
not in the measured image and cannot be covered by attestation. The bundle is
not built into the measured enclave.

Every replica serving one origin reads the same atomically replaced document.
Rollout: publish a higher-sequence policy containing old and new entries, verify
from outside that every replica serves that exact policy, roll core images,
confirm no old image remains, then publish a higher sequence removing the old
entry. Clients cannot prove serving convergence or old-core drain, and a fresh
floor can accept a stale valid policy. These checks are a backend release gate,
not a client guarantee.

## 6. Quote-bound admission and floors

The durable floor record per canonical origin is:

```json
{
  "version": 1,
  "sequence": "41",
  "policy_sha256": "<64 lowercase hex>"
}
```

`policy_sha256` is the SHA-256 of the exact admitted policy payload bytes.

Advancement requires **one admitted release object** produced only after:

1. Strictly parsing bundle, certificate, and policy and checking chain, domain
   prefixes, origins, ceiling, uniqueness, signatures, and bounds.
2. Fetching a fresh attestation quote for that origin using a client-generated
   nonce and verifying it through existing quote rules.
3. Matching the quote PCR tuple to an entry in that exact policy.
4. Comparing `(origin, sequence, policy_sha256)` with the durable floor.

Floor rules:

- First valid admission may create a floor.
- A higher valid sequence advances the floor.
- An identical sequence is allowed only for an identical policy hash.
- A lower sequence or a conflicting same-sequence policy rejects.
- Persist durably before returning admission.
- Corrupt or unreadable state fails closed. Memory fallback is forbidden.
- Two concurrent responses MUST NOT let a lower release sequence replace a
  higher one.

### Storage owner

Every Tauri build, desktop and mobile, has Rust as the owner of the floor.
Ownership is fixed at compile time. A Tauri build has no IndexedDB admission
path, and failure to invoke the native command is terminal. Native connection
paths use the store directly.

For the webview, `release_floor_admit(origin)` looks up the exact canonical
origin already owned by native configuration, fetches a fresh quote and current
bundle, performs all four steps, and returns the complete verified policy bytes
plus release identity. It accepts no caller bundle, sequence, hash, or
unconfigured origin. The webview verifies its own connection quote against that
**exact returned policy hash**, not merely against a reported identity. A
mismatch re-runs admission against the current origin; after a bounded retry
it fails, so a split origin cannot seal one policy while reporting another.

The compile-time browser-only build uses IndexedDB as sole owner. Read, check,
and write occur in one read/write transaction with strict durability, serialized
across tabs. Verification, admission, and exact policy capture happen in-page.

Fresh domains accept the first valid admission. Storage loss or profile closing
resets to first use. This limitation stays explicit.

### Session capture

Each admitted session stores the exact policy bytes and hash used for its
current quote. Every later fresh attestation during that session MUST match an
entry in that policy, without fetching a new bundle. If it does not, the
request asks the owner for fresh admission; the new exact policy MUST match
that same fresh quote or the request fails. An already admitted in-flight
request may finish after a newer policy removes its measurement. Removal
governs new admissions and re-verification, not established transport.

## 7. Legacy migration

Old digest records keep their old keys and formats. New floors use new files and
stores. Never parse a legacy digest record as a floor and never delete it.

For an origin with no new floor, every readable legacy core pin for that origin
MUST match. Tauri has two legacy sources: the native `CORE_PIN_HOST` record and
browser storage. Before any native admission, the trusted app bootstrap copies
browser legacy core records to native through an import command. Native combines
them with its own, validating canonical origin and digest syntax, and durably
stores them as pending migration constraints. Native refuses admission until
bootstrap marks import complete. Unreadable native or browser legacy storage
during import fails closed. Records for another origin do not constrain this
origin. A record that exists but cannot be read fails migration.

Both known legacy digest encodings are computed from each policy entry using
that entry's `measurement` as the label and its PCR tuple:

- TypeScript browser formatting (with `0:`/`1:`/`2:` PCR prefixes): lowercase
  hex SHA-256 of
  `confide/core/v1:measurement:nitro:<measurement>\n0:<pcr0>\n1:<pcr1>\n2:<pcr2>\n`.
- Rust native formatting (bare hex PCR lines): lowercase hex SHA-256 of
  `confide/core/v1:measurement:nitro:<measurement>\n<pcr0>\n<pcr1>\n<pcr2>\n`.

Acceptance depends on the recorded digest value plus both encodings, never
assumed provenance; native records may hold values seeded from the browser.
Report which encoding matched (`browser` or `native`).

Then:

- The policy MUST contain an entry matching every pending legacy digest. If an
  entry is missing, admission fails as `migration-required` until such a policy
  is served. Do not start a fresh floor.
- The current quote may match any entry in that same policy. This lets a roll
  policy contain the old accepted measurement and the new measurement, then
  admit the new image.
- After the floor write succeeds, leave legacy records untouched and clear only
  native pending constraints. Presence of old records beside an existing floor
  has no effect.
- Unrelated host pins keep their current behavior. Stop writing or seeding the
  synthetic core digest pin (`CORE_PIN_HOST` and the `agent_seed_pin` core
  handoff); do not add a consumed marker.
- Browser-only builds perform the same check against their own legacy store
  before their first IndexedDB floor.

## 8. Reports and error codes

`verified_facts.release` is added to report JSON:

```json
{
  "origin": "https://core.example",
  "sequence": "41",
  "release_id": "core-2026-12-a",
  "key_id": "core-example-2026-01-a",
  "root_id": "release-root-2026-01",
  "policy_sha256": "<64 hex>"
}
```

Rust `VerifiedAttestation` carries the same typed release identity. A failure
report adds `verified_facts.release_error` with one shared TypeScript/Rust code:

| Code | Meaning |
| --- | --- |
| `release-missing` | Bundle **envelope** read/parse/shape/encoding failures only: fetch failure/absent/unreadable, empty, oversized beyond 16 KiB, invalid UTF-8/JSON, duplicate/unknown/missing/wrong-type top-level bundle keys, or non-canonical/padded/wrong-length base64url in envelope fields. |
| `release-untrusted` | Decoded certificate or policy payload, chain, or signature failures after the envelope decodes: invalid UTF-8/JSON inside payloads; duplicate/unknown/missing keys at decoded certificate, policy, entry, or pcrs levels; wrong version/purpose/service; bad identifiers, measurement, PCR encoding, or PCR/release_id uniqueness; bad origin encoding; malformed sequence syntax; wrong domain prefix; invalid certificate or policy signature; untrusted/unpinned root; root ID mismatch; or fixture root in release mode. |
| `release-mismatch` | Release binding or fresh quote mismatch after structure and trust pass: certificate/policy origin mismatch, quote origin mismatch, policy sequence outside the certificate range, or quote PCR tuple matching no policy entry. |
| `release-downgrade` | Valid policy sequence is lower than the durable floor. |
| `release-conflict` | Same sequence as the durable floor with different exact policy bytes. |
| `release-migration-required` | A pending legacy digest matches no entry in the policy. |
| `release-storage` | Durable floor storage is corrupt, unreadable, or unwritable. |

Precedence makes duplicate/unknown keys at different levels unambiguous:

1. **Envelope first (`release-missing`).** Read the outer bundle bytes, enforce
   the 16 KiB ceiling, parse strict JSON, and validate the exact outer key set
   and base64url envelope fields. Any failure here returns `release-missing` and
   stops. Duplicate/unknown/missing keys in the outer bundle JSON map here.
2. **Decoded payloads (`release-untrusted`).** Decode certificate then policy
   bytes and validate exact keys, UTF-8/JSON, values, identifiers, origin
   syntax, PCRs, uniqueness, and sequence syntax. Duplicate/unknown/missing
   keys inside decoded certificate, policy, entry, or pcrs objects map here,
   never `release-missing`.
3. **Chain and signatures (`release-untrusted`).** Check both domain prefixes,
   certificate root pin/root binding, fixture-root release rejection, and both
   Ed25519 signatures.
4. **Binding (`release-mismatch`).** Check certificate/policy origin equality
   and certificate sequence range, then fetch and verify the fresh quote for
   the same origin and match its PCR tuple to an entry in that exact policy.
5. **Floor and migration.** Compare `(origin, sequence, policy_sha256)` with the
   durable floor (`release-downgrade` / `release-conflict`), check pending
   legacy digest coverage (`release-migration-required`), and fail
   `release-storage` on corrupt, unreadable, or unwritable durable state.

Missing release data or corrupt storage MUST NOT fall back to accepting any
valid Nitro quote. UI shows release sequence and identity; a signed higher
release is an update, not an unexpected image change.

## 9. Shared vectors and fixtures

`services/core-proxy/spec/release-trust-vectors.json` is the shared vector set
for browser, native, and Go tooling. It records:

- `domain_prefixes.certificate = "cottage-core-release-key-v1\0"` and
  `domain_prefixes.policy = "cottage-core-release-policy-v1\0"`.
- The declared failure classes and shared error codes.
- The default two-root trust-root document used by test vectors.
- `valid` admission scenarios: first use, a roll with two entries, exact repeat
  of identical policy bytes under the same certificate, disjoint sequential
  certificate ranges, exact min/max range endpoints, two pinned roots (a
  canonical-dev-root bundle and a second-pinned rotation-fixture-root bundle,
  both admitted when both pinned roots are configured), and legacy migration
  with old plus new entries.
- `invalid` admission and certification scenarios. Each vector has exactly one
  expected failure class. Bundle-level vectors carry `bundle_raw` as exact JSON
  text so duplicate keys, unknown/missing fields, oversized bundles, and
  non-canonical base64url stay representable. Each admission vector carries the
  `quote` PCR tuple and any `prior_floor`, `legacy.pending_digests`,
  `trust_roots` override, or `mode`. The single certification vector models
  overlapping certificate issuance against a prior high-water mark.
- Rotation-root vectors: `valid-two-pinned-roots-rotation` admits a
  certificate/bundle signed by `release-root-fixture-rotation-2026-02` when
  both roots are pinned; `invalid-rotation-root-unpinned` rejects the same
  chain as `untrusted-root` when only the canonical dev root is pinned.
  Numeric WHATWG-ambiguous host cases (`0x7f.1`, `127.000.0.1`, `foo.123`,
  integer/hex/short forms) appear as `bad-origin` invalid vectors for future
  TypeScript/Rust/Go verifiers.

`services/core-proxy/spec/fixtures/release-test-keys.json` holds the test-only
Ed25519 seeds for fixture roots and release keys, with `non_production: true`.
`public_key_fingerprint_sha256` is the lowercase hex SHA-256 of the raw 32-byte
public key. Its first root is the canonical published dev root
(`release-root-dev-2026-01`, `role: "published_dev_root_test_only"`). The other
roots are non-trusted test fixtures retained only for negative/rotation
coverage: a test-only rotation root pinned only by `valid-two-pinned-roots` and
`valid-two-pinned-roots-rotation` (and rejected alone in
`invalid-rotation-root-unpinned`) and a negative untrusted root used by
`invalid-untrusted-root`; neither is a dev root. Release builds and owner-input selection reject every fixture root ID and
every recorded fingerprint. Fixture keys and roots are never production trust
anchors.

The schemas in `services/core-proxy/release/schema/` define JSON shape only.
Duplicate keys, signatures, exact bytes, ceiling, origin canonicalization,
sequence bounds, and uniqueness are verifier rules enforced in code and tested
through these vectors.

## 10. Cryptographic tooling

The Go tool in `services/core-proxy/measurements/tool/` certifies release keys
and signs bundles for one origin at a time. Certification uses a per-origin
issuance ledger with an exclusive OS lock and durable high-water mark, plus a
durable locked global key-ID index at
`<issuance-ledger-dir>/key-ids.json` binding each `key_id` to exactly one
`(origin, release_public_key fingerprint)`. Reusing a `key_id` for another
origin or key fails closed; repeating the identical binding for a higher range
is allowed. Policy signing uses a per-origin signer ledger that durably
reserves `(sequence, policy_sha256)` before the release private key is invoked. The
authoritative ledgers must be non-rollback or write-once storage accessed by one
signer authority per origin and never restored from an old snapshot. The
tooling cannot detect a restored ledger. Root private keys never enter a
client, core, CI, or runtime host; release private keys sign policies only in
one release environment, and the core serves signed bytes unchanged. There is
no revocation in this version: rotating a root or removing a release key
requires a client release.
