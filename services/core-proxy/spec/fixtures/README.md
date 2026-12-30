# Fixtures

## `nitro-attestation.b64`

The base64 of a real AWS Nitro attestation document (`COSE_Sign1`), captured
from a production enclave on 2024-10-28.

- Source: the archived upstream TypeScript SDK test fixture
  `nitroAttestationDocument2024.ts`, from the upstream client repository
  recorded in `UPSTREAM.md`. The unused TypeScript SDK was removed from this
  repository; the document bytes were copied here verbatim before removal and
  this directory adds nothing and changes nothing.
- Nonce: the UTF-8 bytes of `cc6b95ef-a0d7-477d-90f2-36cc088d2449`
  (see `nitro-attestation.json`, `nonce_utf8`).
- Signed timestamp: `1730141656206` ms (`2024-10-28T18:54:16.206Z`).
- Module id: the signed document bytes carry the original production enclave
  module id, which cannot be edited without invalidating the signature. Its
  value is intentionally not republished in this README or in the JSON
  metadata; tests check the parsed module id structurally (prefix, length,
  charset) instead of pinning the production identifier.
- Privacy: the document carries no prompt, user, or account data. It is a
  platform attestation and a public key, both of which are public by design.

The mention of the upstream project above is provenance, not an endorsement, and
the fixture is test material only. It contains no Cottage key and no production
trust anchor: it verifies against the AWS Nitro root that the `nitro_attest`
crate embeds.

### Why it can only be verified at its own timestamp

The certificate chain in the document expired hours after capture. A verifier
evaluates certificate validity at the time it is given, so this fixture is only
valid when the clock is set inside the chain's lifetime. The Rust tests pass the
document's own signed timestamp, which makes them deterministic:

- `nitro_fixture_verifies_at_its_timestamp` — chain, signature, nonce, public
  key, and PCRs are checked at the capture time;
- `nitro_fixture_rejects_a_tampered_document` — a flipped byte fails;
- `nitro_fixture_rejects_a_wrong_nonce_and_pcr` — binding failures are rejected
  against the PCRs and nonce pinned in `nitro-attestation.json`;
- `nitro_fixture_is_rejected_after_its_certificates_expire` — the same document
  fails a year later, which is the clock policy test.

`nitro-attestation.json` carries the nonce, timestamp, the pinned PCR0/1/2
values, the nonce bytes, and the document's public key as data, so the tests
pin their expectations from the file instead of deriving them from the document
under test. A verifier that derived its expectations from the document would
accept any document. The metadata omits the production module id; the immutable
base64 document bytes still contain it because they are a signed historical
capture.

## Regenerating

The fixture is a historical capture. It cannot be regenerated without a Nitro
enclave and should not be regenerated to make a test pass: a fresh document
would carry a different certificate lifetime and hide the clock policy.
