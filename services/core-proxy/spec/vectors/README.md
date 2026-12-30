# Test vectors

Fixed seeds, published on purpose. Both implementations (Rust in
`crates/protocol`, Go in `core`) check these files, so a change to the format
that only updates one language fails a test.

**These are test keys.** They sign nothing real, they are not provisioned
anywhere, and they are worthless as a trust anchor. Do not add a vector built
from a key that exists outside a test.

## `entitlement.json`

| Field | Meaning |
| --- | --- |
| `seed_hex` | Ed25519 seed, 32 bytes, `00 01 02 … 1f`. |
| `public_key_b64` | base64url public key derived from that seed. |
| `scope` | The scope the core requires. |
| `valid` | A token for `user-test-1` expiring in 2100. |
| `expired` | A token that expired in 2001. |
| `wrong_scope` | A signed token with `scope: "admin"`. |
| `bad_signature` | The same payload signed by a different key. |
| `missing_sub` | A signed token with an empty subject. |

Each entry carries `token`, `exp`, and usually `sub` and `scope`. The token
format is `base64url(payload) "." base64url(signature)` and the signature covers
the exact payload bytes, so a verifier compares bytes, not re-serialised JSON.

## `dev-attestation.json`

| Field | Meaning |
| --- | --- |
| `root_seed_hex` | Ed25519 dev root seed, `40 41 42 … 5f`. |
| `root_seed_b64url` / `root_seed_b64` | The same seed in base64url and standard base64. |
| `root_public_key_b64` | base64url root public key. |
| `root_public_key_b64_std` / `root_public_key_hex` | The same public key in standard base64 and hex. |
| `measurement` | `dev-measurement-v1`, the value the local proxy pins. |
| `nonce` | base64url of bytes `00 … 1f`. |
| `session_id` | base64url of bytes `a0 … af`. |
| `session_public_key` | base64url of bytes `01 … 20`. |
| `valid` | A document issued at 1700000000 that expires 300 s later. |
| `expired` | A document with a 10 s lifetime. |
| `different_measurement` | A correctly signed document that claims `rogue-measurement`. |

The extra root encodings exist so `scripts/check-release.sh` can forbid each
form in a release binary and prove each pattern against this file, which really
contains it. They are the same published test material in another alphabet.

The document is base64 of `{"payload":"<base64>","signature":"<base64>"}` and
the signature covers the decoded payload bytes. Because the payload is signed
first and parsed second, a verifier must verify before it trusts a field.

The tests use the `issued_at` / `expires_at` values in the file, never the wall
clock, so the vectors do not rot.

## `session.json`

| Field | Meaning |
| --- | --- |
| `shared_secret` | The 32-byte HPKE exporter secret, `80 81 … 9f`. |
| `session_id` | base64url of bytes `a0 … af`. |
| `c2s_key` / `s2c_key` | HKDF-SHA256 of the secret and session id under the `c2s` / `s2c` info strings. |
| `request.plaintext` / `.aad` / `.ciphertext` | One revision 4 request envelope plaintext with `route: "chat"`, the request AAD, and its AES-256-GCM ciphertext at nonce `0`. |
| `response.nonce` | A fixed 12-byte frame nonce, `70 71 … 7b`. |
| `response.plaintext` / `.aad` / `.ciphertext` | One sealed response head frame plaintext, the response AAD at sequence `0`, and its ciphertext under `response.nonce`. |
| `response.frame` | The frame body (`nonce || ciphertext`) with the 4-byte big-endian length prefix. |

`shared_secret` is the exporter output, not an X25519 private key: the vector
starts after the HPKE handshake so it can be checked without a key exchange.
Both implementations derive the keys and seal these bytes; the Rust test is in
`crates/protocol/src/session.rs`, the Go test in `core/session_vectors_test.go`.

The HPKE handshake itself (the `info` and exporter labels) has no vector and is
covered only by `scripts/e2e.sh`, which runs the Rust client against the Go
core. This vector deliberately does not claim to pin those labels.

## Regenerating

```bash
go run ./mocks/cmd/gen-vectors   # rewrites spec/vectors/*.json
```

`gen-vectors` is deterministic: same seeds, same payloads, same documents. If a
regeneration produces different bytes, the format changed on purpose — the
protocol document needs the same change.
