import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  MnemonicFromString,
  OwnerSecret,
  createAppOwner,
  mnemonicToOwnerSecret
} from "@evolu/common";
import { sha256 } from "@noble/hashes/sha256";
import {
  admissionPassSignaturePayload,
  base64UrlDecode,
  base64UrlEncode,
  createTranscript,
  identityFrom,
  sha256Bytes
} from "./relayAuth";

interface RelayPassVectors {
  readonly mnemonic: string;
  readonly origin: string;
  readonly ownerId: string;
  readonly quotaId: string;
  readonly writeKey: string;
  readonly ownerAuthPub: string;
  readonly ownerAuthKeyHash: string;
  readonly writeKeyHash: string;
  readonly challenge: string;
  readonly pass: { readonly notAfter: number };
  readonly passBytes: string;
  readonly passSignaturePayload: string;
  readonly transcript: string;
  readonly ownerProofSignature: string;
}

const vectors = JSON.parse(
  readFileSync(new URL("./fixtures/relayPassVectors.json", import.meta.url), "utf8")
) as RelayPassVectors;

/**
 * The fixture predates the Account Secret model. Its mnemonic's 32-byte owner
 * secret is used as the Account Secret here, which keeps the same K8
 * derivation and therefore the same relay golden vectors.
 */
function secretsFrom(mnemonic: string): {
  appOwner: ReturnType<typeof createAppOwner>;
  accountSecret: Uint8Array;
} {
  const parsed = MnemonicFromString.fromUnknown(mnemonic);
  if (!parsed.ok) throw new Error("test mnemonic is invalid");
  const ownerSecret = mnemonicToOwnerSecret(parsed.value);
  // The 24-word fixture is exactly 32 bytes and keeps the relay golden
  // vectors. The 12-word case is expanded to the Account Secret's fixed
  // 32-byte width so it exercises the same K8 path.
  const accountSecret = ownerSecret.length === 32 ? ownerSecret : sha256(ownerSecret);
  return {
    appOwner: createAppOwner(OwnerSecret.orThrow(accountSecret)),
    accountSecret
  };
}

test("client derivation and transcript match the relay golden vectors", () => {
  const { appOwner, accountSecret } = secretsFrom(vectors.mnemonic);
  const identity = identityFrom(appOwner, accountSecret);

  expect(identity.ownerId).toBe(vectors.ownerId);
  expect(base64UrlEncode(identity.writeKey)).toBe(vectors.writeKey);
  expect(base64UrlEncode(identity.ownerAuthPub)).toBe(vectors.ownerAuthPub);
  expect(base64UrlEncode(identity.ownerAuthKeyHash)).toBe(vectors.ownerAuthKeyHash);
  expect(base64UrlEncode(identity.writeKeyHash)).toBe(vectors.writeKeyHash);

  const passBytes = base64UrlDecode(vectors.passBytes);
  expect(base64UrlEncode(admissionPassSignaturePayload(passBytes))).toBe(
    vectors.passSignaturePayload
  );

  const transcript = createTranscript({
    origin: vectors.origin,
    ownerId: vectors.ownerId,
    passHash: sha256Bytes(passBytes),
    ownerAuthPub: identity.ownerAuthPub,
    writeKeyHash: identity.writeKeyHash,
    challenge: base64UrlDecode(vectors.challenge, 32)
  });
  expect(base64UrlEncode(transcript)).toBe(vectors.transcript);
  expect(base64UrlEncode(identity.signOwnerProof(transcript))).toBe(vectors.ownerProofSignature);
});

test("the relay auth key is derived from the Account Secret, not the owner mnemonic", () => {
  const { appOwner, accountSecret } = secretsFrom(vectors.mnemonic);
  const identity = identityFrom(appOwner, accountSecret);
  const differentSecret = identityFrom(appOwner, new Uint8Array(32).fill(9));

  expect(base64UrlEncode(differentSecret.ownerAuthPub)).not.toBe(
    base64UrlEncode(identity.ownerAuthPub)
  );
});

test("12-word and 24-word fixture secrets both derive a stable identity", () => {
  const twelve = secretsFrom(
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
  );
  const twelveAgain = secretsFrom(
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
  );
  const twentyFour = secretsFrom(vectors.mnemonic);
  const twelveIdentity = identityFrom(twelve.appOwner, twelve.accountSecret);
  const twelveAgainIdentity = identityFrom(twelveAgain.appOwner, twelveAgain.accountSecret);
  const twentyFourIdentity = identityFrom(twentyFour.appOwner, twentyFour.accountSecret);

  expect(twelveIdentity.ownerId).toBe(twelveAgainIdentity.ownerId);
  expect(base64UrlEncode(twelveIdentity.ownerAuthPub)).toBe(
    base64UrlEncode(twelveAgainIdentity.ownerAuthPub)
  );
  expect(base64UrlEncode(twelveIdentity.writeKeyHash)).toBe(
    base64UrlEncode(twelveAgainIdentity.writeKeyHash)
  );
  expect(twelveIdentity.ownerId).not.toBe(twentyFourIdentity.ownerId);
  expect(base64UrlEncode(twelveIdentity.ownerAuthPub)).not.toBe(
    base64UrlEncode(twentyFourIdentity.ownerAuthPub)
  );
});
