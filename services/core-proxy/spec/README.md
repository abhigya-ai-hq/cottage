# Spec index

`services/core-proxy/spec` is the contract. The code implements it; the tests
check it.

| Path | Contents |
| --- | --- |
| [`protocol.md`](protocol.md) | Wire format: attestation, HPKE session, key schedule, request envelope, response framing, error codes, replay rules, limits. |
| [`threat-model.md`](threat-model.md) | Assets, adversaries, what the TEE protects and does not, host assumptions, non-goals. |
| [`vectors/`](vectors/) | Known-answer vectors with published test seeds: dev attestation documents and Ed25519 entitlement tokens. |
| [`fixtures/`](fixtures/) | A real 2024 AWS Nitro attestation document with attribution, used for chain, nonce, PCR, and clock tests. |

## Reading order

1. `protocol.md` §1–§4 for the bytes.
2. `threat-model.md` for why they are shaped that way.
3. `vectors/` and `fixtures/` if you are implementing a client.

## Conventions

- Normative language follows RFC 2119.
- Every base64url value is unpadded; every document is padded base64. §2 of
  `protocol.md` is the authority.
- The mode (`dev`, `nitro`, `off`) is a build feature, never a runtime switch,
  and never falls back.
