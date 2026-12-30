import { expect, test } from "bun:test";
import {
  AccountSecretWrapError,
  WRAPPED_SECRET_BYTES,
  canWrapAccountSecret,
  openSealedAccountSecret,
  parseSealedAccountSecret,
  wrapAccountSecret
} from "./accountSecretWrap";
import { toBase64Url } from "./accountSecret";

const USER = "user-a";
const SECRET = new Uint8Array(32).fill(7);

/** The global WebCrypto scope with a fixed IV, so a wrap is reproducible. */
function fixedRandomScope(fill: number) {
  return {
    crypto: {
      subtle: globalThis.crypto.subtle,
      getRandomValues: (array: Uint8Array) => array.fill(fill)
    }
  };
}

function scopeWith(subtle: unknown) {
  return { crypto: { subtle } };
}

test("a sealed Account Secret opens to the same bytes and stores no plaintext", async () => {
  const sealed = await wrapAccountSecret({ userId: USER, accountSecret: SECRET });
  const opened = await openSealedAccountSecret({ userId: USER, sealed });

  expect(Array.from(opened)).toEqual(Array.from(SECRET));
  expect(sealed.wrappedSecret.v).toBe(1);
  expect(sealed.wrappedSecret.iv).toHaveLength(16);
  expect(sealed.wrappedSecret.ct).toHaveLength(64);
  expect(sealed.wrappedSecret.ct).not.toBe(toBase64Url(SECRET));

  const stored = JSON.stringify(sealed.wrappedSecret);
  expect(stored).not.toContain(toBase64Url(SECRET));
  expect(stored).not.toContain(Buffer.from(SECRET).toString("hex"));
});

test("the wrapping key is non-extractable and cannot be exported", async () => {
  const sealed = await wrapAccountSecret({ userId: USER, accountSecret: SECRET });

  expect(sealed.wrappingKey.extractable).toBe(false);
  expect(sealed.wrappingKey.type).toBe("secret");
  expect(sealed.wrappingKey.algorithm.name).toBe("AES-GCM");
  await expect(crypto.subtle.exportKey("raw", sealed.wrappingKey)).rejects.toThrow();
});

test("each write uses a fresh key and a fresh nonce", async () => {
  const first = await wrapAccountSecret({ userId: USER, accountSecret: SECRET });
  const second = await wrapAccountSecret({ userId: USER, accountSecret: SECRET });

  expect(second.wrappedSecret.iv).not.toBe(first.wrappedSecret.iv);
  expect(second.wrappedSecret.ct).not.toBe(first.wrappedSecret.ct);
  expect(Array.from(await openSealedAccountSecret({ userId: USER, sealed: second }))).toEqual(
    Array.from(SECRET)
  );
});

test("a fixed nonce still yields different ciphertext because the key changes", async () => {
  const first = await wrapAccountSecret({
    userId: USER,
    accountSecret: SECRET,
    scope: fixedRandomScope(5)
  });
  const second = await wrapAccountSecret({
    userId: USER,
    accountSecret: SECRET,
    scope: fixedRandomScope(5)
  });

  expect(first.wrappedSecret.iv).toBe(second.wrappedSecret.iv);
  expect(first.wrappedSecret.ct).not.toBe(second.wrappedSecret.ct);
});

test("a sealed secret cannot be opened under another account id", async () => {
  const sealed = await wrapAccountSecret({ userId: USER, accountSecret: SECRET });

  await expect(openSealedAccountSecret({ userId: "user-b", sealed })).rejects.toMatchObject({
    code: "invalid"
  });
});

test("a substituted wrapping key cannot open the ciphertext", async () => {
  const sealed = await wrapAccountSecret({ userId: USER, accountSecret: SECRET });
  const other = await wrapAccountSecret({
    userId: USER,
    accountSecret: new Uint8Array(32).fill(9)
  });

  await expect(
    openSealedAccountSecret({ userId: USER, sealed: { ...sealed, wrappingKey: other.wrappingKey } })
  ).rejects.toMatchObject({ code: "invalid" });
});

test("a tampered ciphertext or nonce is rejected", async () => {
  const sealed = await wrapAccountSecret({ userId: USER, accountSecret: SECRET });
  const ciphertext = Uint8Array.from(
    atob(sealed.wrappedSecret.ct.replace(/-/g, "+").replace(/_/g, "/")),
    (character) => character.charCodeAt(0)
  );
  ciphertext[0] = ciphertext[0]! ^ 0x01;

  await expect(
    openSealedAccountSecret({
      userId: USER,
      sealed: { ...sealed, wrappedSecret: { ...sealed.wrappedSecret, ct: toBase64Url(ciphertext) } }
    })
  ).rejects.toMatchObject({ code: "invalid" });

  await expect(
    openSealedAccountSecret({
      userId: USER,
      sealed: {
        ...sealed,
        wrappedSecret: { ...sealed.wrappedSecret, iv: toBase64Url(new Uint8Array(12).fill(4)) }
      }
    })
  ).rejects.toMatchObject({ code: "invalid" });
});

test("a stored field that is not a non-extractable AES-GCM key is rejected", async () => {
  const sealed = await wrapAccountSecret({ userId: USER, accountSecret: SECRET });
  const extractable = (await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt"
  ])) as CryptoKey;
  const shortKey = (await crypto.subtle.generateKey({ name: "AES-GCM", length: 128 }, false, [
    "encrypt",
    "decrypt"
  ])) as CryptoKey;

  expect(() => parseSealedAccountSecret({ ...sealed, wrappingKey: extractable })).toThrow(
    AccountSecretWrapError
  );
  expect(() => parseSealedAccountSecret({ ...sealed, wrappingKey: shortKey })).toThrow(
    AccountSecretWrapError
  );
  expect(() => parseSealedAccountSecret({ ...sealed, wrappingKey: SECRET })).toThrow(
    AccountSecretWrapError
  );
  expect(() =>
    parseSealedAccountSecret({ ...sealed, wrappedSecret: { ...sealed.wrappedSecret, v: 2 } })
  ).toThrow(AccountSecretWrapError);
  expect(() => parseSealedAccountSecret({ ...sealed, wrappedSecret: null })).toThrow(
    AccountSecretWrapError
  );
});

test("a non-canonical or wrong-length encoding is rejected before any decrypt", async () => {
  const sealed = await wrapAccountSecret({ userId: USER, accountSecret: SECRET });

  expect(() =>
    parseSealedAccountSecret({
      ...sealed,
      wrappedSecret: { ...sealed.wrappedSecret, iv: `${sealed.wrappedSecret.iv}AA` }
    })
  ).toThrow(AccountSecretWrapError);
  expect(() =>
    parseSealedAccountSecret({
      ...sealed,
      wrappedSecret: { ...sealed.wrappedSecret, ct: "not base64url!" }
    })
  ).toThrow(AccountSecretWrapError);

  // A well-formed but wrong ciphertext passes the structural check and fails
  // the AEAD instead.
  const zeroCiphertext = toBase64Url(new Uint8Array(WRAPPED_SECRET_BYTES));
  await expect(
    openSealedAccountSecret({
      userId: USER,
      sealed: { ...sealed, wrappedSecret: { ...sealed.wrappedSecret, ct: zeroCiphertext } }
    })
  ).rejects.toMatchObject({ code: "invalid" });
});

test("a context without WebCrypto reports that it cannot seal", async () => {
  expect(canWrapAccountSecret({ crypto: {} })).toBe(false);
  expect(canWrapAccountSecret({})).toBe(false);
  expect(canWrapAccountSecret(globalThis)).toBe(true);

  await expect(
    wrapAccountSecret({ userId: USER, accountSecret: SECRET, scope: scopeWith(undefined) })
  ).rejects.toMatchObject({ code: "unavailable" });
});

test("a Secret with the wrong length is never sealed", async () => {
  await expect(
    wrapAccountSecret({ userId: USER, accountSecret: new Uint8Array(31) })
  ).rejects.toMatchObject({ code: "invalid" });
});
