import { describe, expect, test } from "bun:test";
import { x25519 } from "@noble/curves/ed25519";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha256";
import {
  LINK_CIPHERTEXT_BYTES,
  LINK_KEY_CONFIRM_BYTES,
  LINK_MATCH_WORDS,
  LINK_MATCH_WORDS_V3,
  LINK_NONCE_BYTES,
  LINK_PAIR_TOKEN_BYTES,
  LINK_PRESENTER_CONFIRM_BYTES,
  LINK_QR_MAX_LENGTH,
  LINK_QR_SCHEME,
  LINK_QR_VERSION_V2,
  LINK_TTL_MS,
  LinkProtocolError,
  createLinkCode,
  createLinkKeyPair,
  createLinkToken,
  decodeLinkQr,
  decodeLinkQrV2,
  deriveLinkKey,
  deriveLinkKeyV2,
  encodeLinkQr,
  encodeLinkQrV2,
  formatLinkCode,
  isLegacyLinkQr,
  linkAad,
  linkJoinProof,
  linkKeyConfirm,
  linkMatchPhrase,
  linkMatchPhraseV3,
  linkPresenterConfirm,
  openAccountSecret,
  prepareLinkSecret,
  prepareLinkSecretV2,
  releaseLinkSecret,
  verifyLinkJoinProof,
  verifyLinkKeyConfirm,
  verifyLinkPresenterConfirm
} from "./protocol";
import { LINK_MATCH_WORDLIST } from "./wordlist";

const JOINER_SECRET_HEX = "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a";
const JOINER_PUBLIC_HEX = "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a";
const INITIATOR_SECRET_HEX = "5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb";
const INITIATOR_PUBLIC_HEX = "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f";

// RFC 7748, section 6.1.
const X25519_SHARED_HEX = "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742";

const SESSION_ID = "AAECAwQFBgcICQoLDA0ODw";
// Same 16 bytes with the low bit of the first byte flipped.
const SESSION_ID_FLIPPED = "AQECAwQFBgcICQoLDA0ODw";
const LINK_KEY_HEX = "1cca9b1b2ee5228befd3220bd68c976f123770e1fa93841e2b302bc6c0534fc7";
const LINK_KEY = hexToBytes(LINK_KEY_HEX);
const ACCOUNT_SECRET_HEX = "a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf";
const ACCOUNT_SECRET = hexToBytes(ACCOUNT_SECRET_HEX);

const TOKEN_HEX = "000102030405060708090a0b0c0d0e0f";
const TOKEN = hexToBytes(TOKEN_HEX);
const OTHER_TOKEN = flipFirstBit(TOKEN);

// Alice is the joiner (current device); Bob is the initiator (new device).
const JOINER_SECRET = hexToBytes(JOINER_SECRET_HEX);
const JOINER_PUBLIC = hexToBytes(JOINER_PUBLIC_HEX);
const INITIATOR_SECRET = hexToBytes(INITIATOR_SECRET_HEX);
const INITIATOR_PUBLIC = hexToBytes(INITIATOR_PUBLIC_HEX);

const LOW_ORDER_PUBLIC_KEYS = [
  "00".repeat(32),
  "01" + "00".repeat(31),
  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
  "ec" + "ff".repeat(30) + "7f",
  "ed" + "ff".repeat(30) + "7f",
  "ee" + "ff".repeat(30) + "7f"
];

/**
 * Fixed XChaCha20-Poly1305 vector, generated independently with libsodium
 * (PyNaCl 1.6.2, crypto_aead_xchacha20poly1305_ietf_encrypt), not by this
 * module. Key = derived link key, nonce = 0x40..0x57, AAD = linkAad(session,
 * initiatorPub, joinerPub), plaintext = 0xa0..0xbf.
 */
const XCHACHA_VECTOR_NONCE_HEX = "404142434445464748494a4b4c4d4e4f5051525354555657";
const XCHACHA_VECTOR_AAD_HEX =
  "0000001641414543417751464267634943516f4c4441304f4477" +
  `00000020${INITIATOR_PUBLIC_HEX}00000020${JOINER_PUBLIC_HEX}`;
const XCHACHA_VECTOR_CIPHERTEXT_HEX =
  "affeaf4bfa5cba719d1c5f24bda8abfb87c915730194c3b843e36e92f7d2c5d" +
  "2358c3ca9cfbd1d8dca78f358ac33607d";

function hexToBytes(hex: string): Uint8Array {
  const output = new Uint8Array(hex.length / 2);
  for (let index = 0; index < output.length; index += 1) {
    output[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return output;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function expectProtocolError(
  run: () => unknown,
  code: LinkProtocolError["code"]
): LinkProtocolError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(LinkProtocolError);
    const protocolError = error as LinkProtocolError;
    expect(protocolError.code).toBe(code);
    return protocolError;
  }
  throw new Error(`expected LinkProtocolError(${code})`);
}

function flipFirstBit(bytes: Uint8Array): Uint8Array {
  const copy = Uint8Array.from(bytes);
  copy[0] = copy[0]! ^ 0x01;
  return copy;
}

function flipLastBit(bytes: Uint8Array): Uint8Array {
  const copy = Uint8Array.from(bytes);
  copy[copy.length - 1] = copy[copy.length - 1]! ^ 0x01;
  return copy;
}

function prepareFor(
  sessionId = SESSION_ID,
  initiatorPub = INITIATOR_PUBLIC,
  joinerPub = JOINER_PUBLIC
) {
  return prepareLinkSecret({
    joinerSecret: JOINER_SECRET,
    initiatorPub,
    joinerPub,
    sessionId,
    accountSecret: ACCOUNT_SECRET
  });
}

describe("link constants", () => {
  test("uses the cottage scheme, 120 second TTL, and bounded QR input", () => {
    expect(LINK_QR_SCHEME).toBe("cottage://link");
    expect(LINK_TTL_MS).toBe(120_000);
    expect(LINK_QR_MAX_LENGTH).toBe(1024);
  });
});

describe("X25519 and HKDF", () => {
  test("shared key matches the RFC 7748 vector and both sides derive the same link key", () => {
    const joiner = createLinkKeyPair(() => JOINER_SECRET);
    const initiator = createLinkKeyPair(() => INITIATOR_SECRET);

    expect(bytesToHex(joiner.public)).toBe(JOINER_PUBLIC_HEX);
    expect(bytesToHex(initiator.public)).toBe(INITIATOR_PUBLIC_HEX);
    expect(bytesToHex(x25519.getSharedSecret(joiner.secret, initiator.public))).toBe(
      X25519_SHARED_HEX
    );
    expect(bytesToHex(x25519.getSharedSecret(initiator.secret, joiner.public))).toBe(
      X25519_SHARED_HEX
    );

    const joinerKey = deriveLinkKey({
      secret: joiner.secret,
      peerPublic: initiator.public,
      sessionId: SESSION_ID
    });
    const initiatorKey = deriveLinkKey({
      secret: initiator.secret,
      peerPublic: joiner.public,
      sessionId: SESSION_ID
    });

    expect(joinerKey).toHaveLength(32);
    expect(bytesToHex(joinerKey)).toBe(LINK_KEY_HEX);
    expect(bytesToHex(initiatorKey)).toBe(LINK_KEY_HEX);
  });

  test("rejects malformed key material and session ids", () => {
    expectProtocolError(
      () =>
        deriveLinkKey({
          secret: JOINER_SECRET.slice(0, 31),
          peerPublic: INITIATOR_PUBLIC,
          sessionId: SESSION_ID
        }),
      "invalid-secret-key"
    );
    expectProtocolError(
      () =>
        deriveLinkKey({
          secret: JOINER_SECRET,
          peerPublic: INITIATOR_PUBLIC.slice(0, 31),
          sessionId: SESSION_ID
        }),
      "invalid-public-key"
    );
    expectProtocolError(
      () =>
        deriveLinkKey({
          secret: JOINER_SECRET,
          peerPublic: INITIATOR_PUBLIC,
          sessionId: base64Url(new Uint8Array(15))
        }),
      "invalid-session-id"
    );
    expectProtocolError(() => createLinkKeyPair(() => new Uint8Array(31)), "invalid-random");
  });

  test("rejects all-zero and low-order peer public keys before HKDF", () => {
    for (const peerKey of LOW_ORDER_PUBLIC_KEYS) {
      expectProtocolError(
        () =>
          deriveLinkKey({
            secret: JOINER_SECRET,
            peerPublic: hexToBytes(peerKey),
            sessionId: SESSION_ID
          }),
        "invalid-public-key"
      );
    }
    expectProtocolError(
      () => prepareFor(SESSION_ID, new Uint8Array(32), JOINER_PUBLIC),
      "invalid-public-key"
    );
  });
});

describe("joiner prepare and release", () => {
  test("prepare returns key, match phrase, and AAD but no ciphertext", () => {
    const prepared = prepareFor();

    expect(Object.keys(prepared).sort()).toEqual(["aad", "key", "matchCode"]);
    expect(Object.prototype.hasOwnProperty.call(prepared, "ciphertext")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(prepared, "nonce")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(prepared, "accountSecret")).toBe(false);
    expect(bytesToHex(prepared.key)).toBe(LINK_KEY_HEX);
    expect(prepared.matchCode).toBe(
      "neck immense wide spare wet divorce abstract cushion deposit since cup this"
    );
    expect(prepared.aad).toEqual(linkAad(SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC));
  });

  test("prepare requires a valid Account Secret before showing a match phrase", () => {
    expectProtocolError(
      () =>
        prepareLinkSecret({
          joinerSecret: JOINER_SECRET,
          initiatorPub: INITIATOR_PUBLIC,
          joinerPub: JOINER_PUBLIC,
          sessionId: SESSION_ID,
          accountSecret: ACCOUNT_SECRET.slice(0, 31)
        }),
      "invalid-account-secret"
    );
  });

  test("prepare match phrase binds sessionId, initiatorPub, and joinerPub", () => {
    const base = prepareFor().matchCode;

    expect(prepareFor(SESSION_ID_FLIPPED).matchCode).not.toBe(base);
    expect(
      prepareFor(SESSION_ID, flipFirstBit(INITIATOR_PUBLIC), JOINER_PUBLIC).matchCode
    ).not.toBe(base);
    expect(
      prepareFor(SESSION_ID, INITIATOR_PUBLIC, flipFirstBit(JOINER_PUBLIC)).matchCode
    ).not.toBe(base);
    expect(base).toBe(linkMatchPhrase(SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC));
  });

  test("both sides derive the same key and match phrase, and the initiator opens the secret", () => {
    const prepared = prepareFor();
    const initiatorKey = deriveLinkKey({
      secret: INITIATOR_SECRET,
      peerPublic: JOINER_PUBLIC,
      sessionId: SESSION_ID
    });

    expect(initiatorKey).toEqual(prepared.key);
    expect(linkMatchPhrase(SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC)).toBe(prepared.matchCode);

    const sealed = releaseLinkSecret(prepared, ACCOUNT_SECRET);
    const opened = openAccountSecret(
      initiatorKey,
      sealed.nonce,
      sealed.ciphertext,
      linkAad(SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC)
    );
    expect(opened).toEqual(ACCOUNT_SECRET);
  });

  test("release seals only a prepared secret and round-trips the Account Secret", () => {
    const prepared = prepareFor();
    const sealed = releaseLinkSecret(prepared, ACCOUNT_SECRET);

    expect(sealed.nonce).toHaveLength(LINK_NONCE_BYTES);
    expect(sealed.ciphertext).toHaveLength(LINK_CIPHERTEXT_BYTES);
    expect(Object.prototype.hasOwnProperty.call(prepared, "ciphertext")).toBe(false);
    expect(openAccountSecret(prepared.key, sealed.nonce, sealed.ciphertext, prepared.aad)).toEqual(
      ACCOUNT_SECRET
    );
  });

  test("release rejects reconstructed prepared objects", () => {
    const prepared = prepareFor();
    const reconstructed = {
      key: prepared.key,
      matchCode: prepared.matchCode,
      aad: prepared.aad
    };

    expectProtocolError(
      () => releaseLinkSecret(reconstructed, ACCOUNT_SECRET),
      "invalid-prepared-secret"
    );
    expectProtocolError(
      () => releaseLinkSecret({ ...prepared }, ACCOUNT_SECRET),
      "invalid-prepared-secret"
    );
    expectProtocolError(
      () => releaseLinkSecret(null as unknown as typeof prepared, ACCOUNT_SECRET),
      "invalid-prepared-secret"
    );
    expectProtocolError(
      () => releaseLinkSecret(prepared, ACCOUNT_SECRET.slice(0, 31)),
      "invalid-account-secret"
    );
  });
});

describe("account secret AEAD", () => {
  test("decrypts a committed libsodium XChaCha20-Poly1305 vector", () => {
    const aad = hexToBytes(XCHACHA_VECTOR_AAD_HEX);
    const plaintext = openAccountSecret(
      hexToBytes(LINK_KEY_HEX),
      hexToBytes(XCHACHA_VECTOR_NONCE_HEX),
      hexToBytes(XCHACHA_VECTOR_CIPHERTEXT_HEX),
      aad
    );

    expect(bytesToHex(aad)).toBe(bytesToHex(linkAad(SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC)));
    expect(bytesToHex(plaintext)).toBe(ACCOUNT_SECRET_HEX);
  });

  test("rejects a wrong key", () => {
    const prepared = prepareFor();
    const sealed = releaseLinkSecret(prepared, ACCOUNT_SECRET);

    expectProtocolError(
      () =>
        openAccountSecret(
          new Uint8Array(32).fill(0x5a),
          sealed.nonce,
          sealed.ciphertext,
          prepared.aad
        ),
      "decrypt-failed"
    );
  });

  test("rejects a one-bit change in each AAD field", () => {
    const prepared = prepareFor();
    const sealed = releaseLinkSecret(prepared, ACCOUNT_SECRET);
    const tampered = [
      linkAad(SESSION_ID_FLIPPED, INITIATOR_PUBLIC, JOINER_PUBLIC),
      linkAad(SESSION_ID, flipFirstBit(INITIATOR_PUBLIC), JOINER_PUBLIC),
      linkAad(SESSION_ID, INITIATOR_PUBLIC, flipFirstBit(JOINER_PUBLIC))
    ];

    for (const aad of tampered) {
      expectProtocolError(
        () => openAccountSecret(prepared.key, sealed.nonce, sealed.ciphertext, aad),
        "decrypt-failed"
      );
    }
  });

  test("rejects an initiator and joiner AAD swap", () => {
    const prepared = prepareFor();
    const sealed = releaseLinkSecret(prepared, ACCOUNT_SECRET);

    expectProtocolError(
      () =>
        openAccountSecret(
          prepared.key,
          sealed.nonce,
          sealed.ciphertext,
          linkAad(SESSION_ID, JOINER_PUBLIC, INITIATOR_PUBLIC)
        ),
      "decrypt-failed"
    );
  });

  test("rejects a wrong nonce length", () => {
    const prepared = prepareFor();
    const sealed = releaseLinkSecret(prepared, ACCOUNT_SECRET);

    expectProtocolError(
      () =>
        openAccountSecret(prepared.key, sealed.nonce.slice(0, 12), sealed.ciphertext, prepared.aad),
      "invalid-nonce"
    );
  });

  test("rejects a truncated ciphertext", () => {
    const prepared = prepareFor();
    const sealed = releaseLinkSecret(prepared, ACCOUNT_SECRET);

    expectProtocolError(
      () =>
        openAccountSecret(prepared.key, sealed.nonce, sealed.ciphertext.slice(0, 47), prepared.aad),
      "invalid-ciphertext"
    );
  });

  test("frames the AAD unambiguously", () => {
    const aad = linkAad(SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC);
    const expected = XCHACHA_VECTOR_AAD_HEX;

    expect(bytesToHex(aad)).toBe(expected);
    expect(linkAad(SESSION_ID, JOINER_PUBLIC, INITIATOR_PUBLIC)).not.toEqual(aad);
    expect(linkAad(SESSION_ID_FLIPPED, INITIATOR_PUBLIC, JOINER_PUBLIC)).not.toEqual(aad);
  });
});

describe("link QR", () => {
  test("round-trips the session id and initiator key", () => {
    const payload = encodeLinkQr(SESSION_ID, INITIATOR_PUBLIC);
    const decoded = decodeLinkQr(payload);

    expect(payload).toBe(`cottage://link?v=1&s=${SESSION_ID}&k=${base64Url(INITIATOR_PUBLIC)}`);
    expect(decoded).not.toBeNull();
    expect(decoded!.sessionId).toBe(SESSION_ID);
    expect(bytesToHex(decoded!.initiatorPub)).toBe(INITIATOR_PUBLIC_HEX);
  });

  test("rejects the wrong scheme or version", () => {
    const valid = encodeLinkQr(SESSION_ID, INITIATOR_PUBLIC);

    expect(decodeLinkQr(valid.replace("cottage://link", "https://example.com/link"))).toBeNull();
    expect(decodeLinkQr(valid.replace("cottage://link", "cottage://link2"))).toBeNull();
    expect(decodeLinkQr(valid.replace("?v=1", "?v=2"))).toBeNull();
    expect(decodeLinkQr(valid.replace("?v=1", "?v=01"))).toBeNull();
  });

  test("rejects missing, duplicate, and extra fields", () => {
    const valid = encodeLinkQr(SESSION_ID, INITIATOR_PUBLIC);
    const key = base64Url(INITIATOR_PUBLIC);

    expect(decodeLinkQr(valid.replace("?v=1&", "?"))).toBeNull();
    expect(decodeLinkQr(valid.replace(`&s=${SESSION_ID}`, ""))).toBeNull();
    expect(decodeLinkQr(valid.replace(`&k=${key}`, ""))).toBeNull();
    expect(decodeLinkQr(`${valid}&x=1`)).toBeNull();
    expect(decodeLinkQr(valid.replace("?v=1", "?v=1&v=1"))).toBeNull();
    expect(decodeLinkQr(`${valid}&s=${SESSION_ID}`)).toBeNull();
    expect(decodeLinkQr(`${valid}#fragment`)).toBeNull();
  });

  test("rejects a bad key length or non-canonical encoding", () => {
    expect(
      decodeLinkQr(
        `cottage://link?v=1&s=${SESSION_ID}&k=${base64Url(INITIATOR_PUBLIC.slice(0, 31))}`
      )
    ).toBeNull();
    expect(
      decodeLinkQr(`cottage://link?v=1&s=${SESSION_ID}&k=${base64Url(new Uint8Array(33))}`)
    ).toBeNull();
    expect(
      decodeLinkQr(`cottage://link?v=1&s=${SESSION_ID}&k=${base64Url(INITIATOR_PUBLIC)}=`)
    ).toBeNull();
    expect(
      decodeLinkQr(`cottage://link?v=1&s=${SESSION_ID}&k=${base64Url(INITIATOR_PUBLIC)}%3D`)
    ).toBeNull();
  });

  test("rejects a bad session id length or alphabet", () => {
    const key = base64Url(INITIATOR_PUBLIC);

    expect(
      decodeLinkQr(`cottage://link?v=1&s=${base64Url(new Uint8Array(15))}&k=${key}`)
    ).toBeNull();
    expect(
      decodeLinkQr(`cottage://link?v=1&s=${base64Url(new Uint8Array(33))}&k=${key}`)
    ).toBeNull();
    expect(decodeLinkQr(`cottage://link?v=1&s=not%2Fbase64url&k=${key}`)).toBeNull();
  });

  test("rejects payloads longer than 1024 characters", () => {
    const valid = encodeLinkQr(SESSION_ID, INITIATOR_PUBLIC);

    expect(valid.length).toBeLessThan(LINK_QR_MAX_LENGTH);
    expect(decodeLinkQr(`${valid}${"a".repeat(LINK_QR_MAX_LENGTH)}`)).toBeNull();
    expect(decodeLinkQr("a".repeat(LINK_QR_MAX_LENGTH + 1))).toBeNull();
  });

  test("returns null for garbage instead of throwing", () => {
    expect(decodeLinkQr("")).toBeNull();
    expect(decodeLinkQr("cottage://link")).toBeNull();
    expect(decodeLinkQr("cottage://link?")).toBeNull();
    expect(decodeLinkQr("cottage://link?v=1&&s=x&k=y")).toBeNull();
    expect(decodeLinkQr(null as unknown as string)).toBeNull();
    expect(decodeLinkQr(42 as unknown as string)).toBeNull();
  });
});

describe("match phrase", () => {
  test("is deterministic and twelve BIP39 words", () => {
    const phrase = linkMatchPhrase(SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC);
    const words = phrase.split(" ");

    expect(phrase).toBe(
      "neck immense wide spare wet divorce abstract cushion deposit since cup this"
    );
    expect(words).toHaveLength(LINK_MATCH_WORDS);
    for (const word of words) {
      expect(LINK_MATCH_WORDLIST).toContain(word);
    }
    expect(linkMatchPhrase(SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC)).toBe(phrase);
    expect(linkMatchPhrase(SESSION_ID, JOINER_PUBLIC, INITIATOR_PUBLIC)).not.toBe(phrase);
    expect(linkMatchPhrase(SESSION_ID_FLIPPED, INITIATOR_PUBLIC, JOINER_PUBLIC)).not.toBe(phrase);
  });

  test("uses the full BIP39 word list exactly once", () => {
    expect(LINK_MATCH_WORDLIST).toHaveLength(2048);
    expect(new Set(LINK_MATCH_WORDLIST).size).toBe(2048);
    expect(LINK_MATCH_WORDLIST[0]).toBe("abandon");
    expect(LINK_MATCH_WORDLIST[2047]).toBe("zoo");
  });

  test("formats a link code for display", () => {
    expect(formatLinkCode("482913")).toBe("482 913");
    expect(formatLinkCode("012345")).toBe("012 345");
    expectProtocolError(() => formatLinkCode("48291"), "invalid-code");
    expectProtocolError(() => formatLinkCode("482 913"), "invalid-code");
  });
});

describe("link code generation", () => {
  test("always yields six digits across 1000 samples", () => {
    for (let sample = 0; sample < 1000; sample += 1) {
      const code = createLinkCode();
      expect(code).toMatch(/^\d{6}$/);
      expect(Number(code)).toBeGreaterThanOrEqual(0);
      expect(Number(code)).toBeLessThan(1_000_000);
    }
  });

  test("preserves leading zeros from the injected random source", () => {
    expect(createLinkCode(() => Uint8Array.of(0x00, 0x00, 0x00))).toBe("000000");
    expect(createLinkCode(() => Uint8Array.of(0x00, 0x30, 0x39))).toBe("012345");
    expect(createLinkCode(() => Uint8Array.of(0x0f, 0x42, 0x3f))).toBe("999999");
  });

  test("rejects draws at or above one million and redraws", () => {
    const draws = [
      Uint8Array.of(0x0f, 0x42, 0x40), // 1_000_000, rejected
      Uint8Array.of(0xff, 0xff, 0xff), // 1_048_575, rejected
      Uint8Array.of(0x07, 0x5e, 0x61) // 482_913, accepted
    ];
    let index = 0;

    expect(createLinkCode(() => draws[index++]!)).toBe("482913");
    expect(index).toBe(3);
    expectProtocolError(
      () => createLinkCode(() => Uint8Array.of(0xff, 0xff, 0xff)),
      "code-generation-failed"
    );
  });
});

describe("link errors", () => {
  test("never include the account secret or key material", () => {
    const prepared = prepareFor();
    const sealed = releaseLinkSecret(prepared, ACCOUNT_SECRET);
    const errors = [
      expectProtocolError(
        () =>
          openAccountSecret(
            new Uint8Array(32).fill(7),
            sealed.nonce,
            sealed.ciphertext,
            prepared.aad
          ),
        "decrypt-failed"
      ),
      expectProtocolError(
        () =>
          openAccountSecret(
            prepared.key,
            sealed.nonce,
            sealed.ciphertext,
            flipLastBit(prepared.aad)
          ),
        "decrypt-failed"
      ),
      expectProtocolError(
        () =>
          openAccountSecret(
            prepared.key,
            sealed.nonce.slice(0, 12),
            sealed.ciphertext,
            prepared.aad
          ),
        "invalid-nonce"
      ),
      expectProtocolError(
        () =>
          openAccountSecret(
            prepared.key,
            sealed.nonce,
            sealed.ciphertext.slice(0, 47),
            prepared.aad
          ),
        "invalid-ciphertext"
      ),
      expectProtocolError(
        () =>
          openAccountSecret(
            prepared.key.slice(0, 31),
            sealed.nonce,
            sealed.ciphertext,
            prepared.aad
          ),
        "invalid-key"
      ),
      expectProtocolError(
        () =>
          releaseLinkSecret(
            { key: prepared.key, matchCode: prepared.matchCode, aad: prepared.aad },
            ACCOUNT_SECRET
          ),
        "invalid-prepared-secret"
      )
    ];
    const forbidden = [
      ACCOUNT_SECRET_HEX,
      base64Url(ACCOUNT_SECRET),
      bytesToHex(LINK_KEY),
      base64Url(LINK_KEY),
      JOINER_SECRET_HEX,
      base64Url(JOINER_SECRET),
      bytesToHex(sealed.ciphertext),
      base64Url(sealed.ciphertext)
    ];

    for (const error of errors) {
      expect(error).toBeInstanceOf(LinkProtocolError);
      for (const value of forbidden) {
        expect(error.message).not.toContain(value);
      }
    }
  });
});

describe("link QR v2", () => {
  test("round-trips the session id, presenter key, and token", () => {
    const payload = encodeLinkQrV2(SESSION_ID, INITIATOR_PUBLIC, TOKEN);
    const decoded = decodeLinkQrV2(payload);

    expect(payload).toBe(
      `cottage://link?v=2&s=${SESSION_ID}&k=${base64Url(INITIATOR_PUBLIC)}&t=${base64Url(TOKEN)}`
    );
    expect(decoded).not.toBeNull();
    expect(decoded!.sessionId).toBe(SESSION_ID);
    expect(bytesToHex(decoded!.presenterPub)).toBe(INITIATOR_PUBLIC_HEX);
    expect(bytesToHex(decoded!.token)).toBe(TOKEN_HEX);
    expect(isLegacyLinkQr(payload)).toBe(false);
  });

  test("enforces the 16-byte token on encode and decode", () => {
    expect(LINK_PAIR_TOKEN_BYTES).toBe(16);
    expectProtocolError(
      () => encodeLinkQrV2(SESSION_ID, INITIATOR_PUBLIC, TOKEN.slice(0, 15)),
      "invalid-token"
    );
    expectProtocolError(
      () => encodeLinkQrV2(SESSION_ID, INITIATOR_PUBLIC, new Uint8Array(17)),
      "invalid-token"
    );
    expect(
      decodeLinkQrV2(
        `cottage://link?v=2&s=${SESSION_ID}&k=${base64Url(INITIATOR_PUBLIC)}&t=${base64Url(
          TOKEN.slice(0, 15)
        )}`
      )
    ).toBeNull();
    expect(
      decodeLinkQrV2(
        `cottage://link?v=2&s=${SESSION_ID}&k=${base64Url(INITIATOR_PUBLIC)}&t=${base64Url(
          new Uint8Array(17)
        )}`
      )
    ).toBeNull();
  });

  test("rejects a v1 payload as v2 but reports it as legacy", () => {
    const legacy = encodeLinkQr(SESSION_ID, INITIATOR_PUBLIC);

    expect(decodeLinkQrV2(legacy)).toBeNull();
    expect(isLegacyLinkQr(legacy)).toBe(true);
    expect(decodeLinkQr(legacy)).not.toBeNull();
  });

  test("rejects missing, duplicate, extra, and malformed fields", () => {
    const valid = encodeLinkQrV2(SESSION_ID, INITIATOR_PUBLIC, TOKEN);
    const key = base64Url(INITIATOR_PUBLIC);
    const token = base64Url(TOKEN);

    expect(decodeLinkQrV2(valid.replace("?v=2&", "?"))).toBeNull();
    expect(decodeLinkQrV2(valid.replace(`&s=${SESSION_ID}`, ""))).toBeNull();
    expect(decodeLinkQrV2(valid.replace(`&k=${key}`, ""))).toBeNull();
    expect(decodeLinkQrV2(valid.replace(`&t=${token}`, ""))).toBeNull();
    expect(decodeLinkQrV2(`${valid}&x=1`)).toBeNull();
    expect(decodeLinkQrV2(valid.replace("?v=2", "?v=2&v=2"))).toBeNull();
    expect(decodeLinkQrV2(`${valid}&t=${token}`)).toBeNull();
    expect(decodeLinkQrV2(valid.replace("?v=2", "?v=1"))).toBeNull();
    expect(decodeLinkQrV2(valid.replace("?v=2", "?v=02"))).toBeNull();
    expect(decodeLinkQrV2(`${valid}#fragment`)).toBeNull();
    expect(decodeLinkQrV2(valid.replace("cottage://link", "https://example.com/link"))).toBeNull();
  });

  test("rejects payloads longer than 1024 characters and garbage", () => {
    const valid = encodeLinkQrV2(SESSION_ID, INITIATOR_PUBLIC, TOKEN);

    expect(valid.length).toBeLessThan(LINK_QR_MAX_LENGTH);
    expect(decodeLinkQrV2(`${valid}${"a".repeat(LINK_QR_MAX_LENGTH)}`)).toBeNull();
    expect(decodeLinkQrV2("a".repeat(LINK_QR_MAX_LENGTH + 1))).toBeNull();
    expect(decodeLinkQrV2("")).toBeNull();
    expect(decodeLinkQrV2("cottage://link")).toBeNull();
    expect(decodeLinkQrV2(null as unknown as string)).toBeNull();
    expect(isLegacyLinkQr("")).toBe(false);
    expect(isLegacyLinkQr("not a link")).toBe(false);
  });

  test("createLinkToken draws exactly sixteen bytes", () => {
    const token = createLinkToken(() => TOKEN);

    expect(token).toEqual(TOKEN);
    expect(token).toHaveLength(LINK_PAIR_TOKEN_BYTES);
    expectProtocolError(() => createLinkToken(() => TOKEN.slice(0, 15)), "invalid-random");
    expect(LINK_QR_VERSION_V2).toBe(2);
  });
});

describe("deriveLinkKeyV2", () => {
  test("qr with the same token agrees on both sides", () => {
    const presenterKey = deriveLinkKeyV2({
      secret: JOINER_SECRET,
      peerPublic: INITIATOR_PUBLIC,
      sessionId: SESSION_ID,
      mode: "qr",
      token: TOKEN
    });
    const scannerKey = deriveLinkKeyV2({
      secret: INITIATOR_SECRET,
      peerPublic: JOINER_PUBLIC,
      sessionId: SESSION_ID,
      mode: "qr",
      token: TOKEN
    });

    expect(presenterKey).toHaveLength(32);
    expect(presenterKey).toEqual(scannerKey);
  });

  test("code without a token agrees on both sides", () => {
    const presenterKey = deriveLinkKeyV2({
      secret: JOINER_SECRET,
      peerPublic: INITIATOR_PUBLIC,
      sessionId: SESSION_ID,
      mode: "code"
    });
    const scannerKey = deriveLinkKeyV2({
      secret: INITIATOR_SECRET,
      peerPublic: JOINER_PUBLIC,
      sessionId: SESSION_ID,
      mode: "code"
    });

    expect(presenterKey).toEqual(scannerKey);
  });

  test("mode and token separate the key space", () => {
    const qrKey = deriveLinkKeyV2({
      secret: JOINER_SECRET,
      peerPublic: INITIATOR_PUBLIC,
      sessionId: SESSION_ID,
      mode: "qr",
      token: TOKEN
    });
    const codeKey = deriveLinkKeyV2({
      secret: JOINER_SECRET,
      peerPublic: INITIATOR_PUBLIC,
      sessionId: SESSION_ID,
      mode: "code"
    });
    const otherTokenKey = deriveLinkKeyV2({
      secret: JOINER_SECRET,
      peerPublic: INITIATOR_PUBLIC,
      sessionId: SESSION_ID,
      mode: "qr",
      token: OTHER_TOKEN
    });

    expect(qrKey).not.toEqual(codeKey);
    expect(qrKey).not.toEqual(otherTokenKey);
  });

  test("rejects a missing, extra, or malformed token", () => {
    expectProtocolError(
      () =>
        deriveLinkKeyV2({
          secret: JOINER_SECRET,
          peerPublic: INITIATOR_PUBLIC,
          sessionId: SESSION_ID,
          mode: "qr"
        }),
      "invalid-token"
    );
    expectProtocolError(
      () =>
        deriveLinkKeyV2({
          secret: JOINER_SECRET,
          peerPublic: INITIATOR_PUBLIC,
          sessionId: SESSION_ID,
          mode: "code",
          token: TOKEN
        }),
      "invalid-token"
    );
    expectProtocolError(
      () =>
        deriveLinkKeyV2({
          secret: JOINER_SECRET,
          peerPublic: INITIATOR_PUBLIC,
          sessionId: SESSION_ID,
          mode: "qr",
          token: TOKEN.slice(0, 15)
        }),
      "invalid-token"
    );
    expectProtocolError(
      () =>
        deriveLinkKeyV2({
          secret: JOINER_SECRET,
          peerPublic: INITIATOR_PUBLIC,
          sessionId: SESSION_ID,
          mode: "nfc" as unknown as "qr"
        }),
      "invalid-mode"
    );
  });
});

describe("join proof v2", () => {
  test("is 32 bytes and verifies on both sides", () => {
    const proof = linkJoinProof(TOKEN, SESSION_ID, JOINER_PUBLIC);

    expect(proof).toHaveLength(32);
    expect(verifyLinkJoinProof(TOKEN, SESSION_ID, JOINER_PUBLIC, proof)).toBe(true);
    expect(verifyLinkJoinProof(TOKEN, SESSION_ID, JOINER_PUBLIC, Uint8Array.from(proof))).toBe(
      true
    );
  });

  test("a one-bit change fails", () => {
    const proof = linkJoinProof(TOKEN, SESSION_ID, JOINER_PUBLIC);

    expect(verifyLinkJoinProof(TOKEN, SESSION_ID, JOINER_PUBLIC, flipFirstBit(proof))).toBe(false);
    expect(verifyLinkJoinProof(TOKEN, SESSION_ID, JOINER_PUBLIC, flipLastBit(proof))).toBe(false);
    expect(verifyLinkJoinProof(TOKEN, SESSION_ID, JOINER_PUBLIC, proof.slice(0, 31))).toBe(false);
  });

  test("a different token, session, or scanner key fails", () => {
    const proof = linkJoinProof(TOKEN, SESSION_ID, JOINER_PUBLIC);

    expect(verifyLinkJoinProof(OTHER_TOKEN, SESSION_ID, JOINER_PUBLIC, proof)).toBe(false);
    expect(verifyLinkJoinProof(TOKEN, SESSION_ID_FLIPPED, JOINER_PUBLIC, proof)).toBe(false);
    expect(verifyLinkJoinProof(TOKEN, SESSION_ID, flipFirstBit(JOINER_PUBLIC), proof)).toBe(false);
    expect(verifyLinkJoinProof(TOKEN.slice(0, 15), SESSION_ID, JOINER_PUBLIC, proof)).toBe(false);
  });
});

describe("key confirmation v2", () => {
  function derivedKey(secret: Uint8Array, peerPublic: Uint8Array, mode: "qr" | "code") {
    return deriveLinkKeyV2({
      secret,
      peerPublic,
      sessionId: SESSION_ID,
      mode,
      ...(mode === "qr" ? { token: TOKEN } : {})
    });
  }

  test("is 32 bytes and both sides agree", () => {
    const presenterKey = derivedKey(JOINER_SECRET, INITIATOR_PUBLIC, "qr");
    const scannerKey = derivedKey(INITIATOR_SECRET, JOINER_PUBLIC, "qr");

    const presenterConfirm = linkKeyConfirm(
      presenterKey,
      SESSION_ID,
      INITIATOR_PUBLIC,
      JOINER_PUBLIC
    );
    const scannerConfirm = linkKeyConfirm(scannerKey, SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC);

    expect(LINK_KEY_CONFIRM_BYTES).toBe(32);
    expect(presenterConfirm).toHaveLength(LINK_KEY_CONFIRM_BYTES);
    expect(presenterConfirm).toEqual(scannerConfirm);
    expect(
      verifyLinkKeyConfirm(
        presenterKey,
        SESSION_ID,
        INITIATOR_PUBLIC,
        JOINER_PUBLIC,
        scannerConfirm
      )
    ).toBe(true);
    expect(
      verifyLinkKeyConfirm(
        scannerKey,
        SESSION_ID,
        INITIATOR_PUBLIC,
        JOINER_PUBLIC,
        Uint8Array.from(presenterConfirm)
      )
    ).toBe(true);
  });

  test("a one-bit change or a truncated value fails", () => {
    const key = derivedKey(JOINER_SECRET, INITIATOR_PUBLIC, "qr");
    const confirm = linkKeyConfirm(key, SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC);

    expect(
      verifyLinkKeyConfirm(key, SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC, flipFirstBit(confirm))
    ).toBe(false);
    expect(
      verifyLinkKeyConfirm(key, SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC, flipLastBit(confirm))
    ).toBe(false);
    expect(
      verifyLinkKeyConfirm(key, SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC, confirm.slice(0, 31))
    ).toBe(false);
  });

  test("a different derived key fails", () => {
    const qrKey = derivedKey(JOINER_SECRET, INITIATOR_PUBLIC, "qr");
    const codeKey = derivedKey(JOINER_SECRET, INITIATOR_PUBLIC, "code");
    const confirm = linkKeyConfirm(qrKey, SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC);

    expect(qrKey).not.toEqual(codeKey);
    expect(
      verifyLinkKeyConfirm(codeKey, SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC, confirm)
    ).toBe(false);
    expect(
      verifyLinkKeyConfirm(
        flipFirstBit(qrKey),
        SESSION_ID,
        INITIATOR_PUBLIC,
        JOINER_PUBLIC,
        confirm
      )
    ).toBe(false);
  });

  test("binds the link-confirm/v2 domain, session, and both keys", () => {
    const key = derivedKey(JOINER_SECRET, INITIATOR_PUBLIC, "qr");
    const expected = hmac(
      sha256,
      key,
      framedBytes([
        new TextEncoder().encode("link-confirm/v2"),
        new TextEncoder().encode(SESSION_ID),
        INITIATOR_PUBLIC,
        JOINER_PUBLIC
      ])
    );
    const confirm = linkKeyConfirm(key, SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC);

    expect(confirm).toEqual(expected);
    expect(linkKeyConfirm(key, SESSION_ID_FLIPPED, INITIATOR_PUBLIC, JOINER_PUBLIC)).not.toEqual(
      confirm
    );
    expect(
      linkKeyConfirm(key, SESSION_ID, flipFirstBit(INITIATOR_PUBLIC), JOINER_PUBLIC)
    ).not.toEqual(confirm);
    expect(linkKeyConfirm(key, SESSION_ID, JOINER_PUBLIC, INITIATOR_PUBLIC)).not.toEqual(confirm);
  });

  test("returns false for malformed input instead of throwing", () => {
    const key = derivedKey(JOINER_SECRET, INITIATOR_PUBLIC, "qr");
    const confirm = linkKeyConfirm(key, SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC);

    expect(
      verifyLinkKeyConfirm(key.slice(0, 31), SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC, confirm)
    ).toBe(false);
    expect(
      verifyLinkKeyConfirm(key, SESSION_ID, INITIATOR_PUBLIC.slice(0, 31), JOINER_PUBLIC, confirm)
    ).toBe(false);
    expect(
      verifyLinkKeyConfirm(
        key,
        SESSION_ID,
        INITIATOR_PUBLIC,
        JOINER_PUBLIC,
        null as unknown as Uint8Array
      )
    ).toBe(false);
    expect(
      verifyLinkKeyConfirm(key, "not a session id", INITIATOR_PUBLIC, JOINER_PUBLIC, confirm)
    ).toBe(false);
  });
});

describe("presenter confirmation v2", () => {
  function derive(mode: "qr" | "code", presenter: boolean) {
    return deriveLinkKeyV2({
      secret: presenter ? INITIATOR_SECRET : JOINER_SECRET,
      peerPublic: presenter ? JOINER_PUBLIC : INITIATOR_PUBLIC,
      sessionId: SESSION_ID,
      mode,
      ...(mode === "qr" ? { token: TOKEN } : {})
    });
  }

  function tag(
    key: Uint8Array,
    presenterPub = INITIATOR_PUBLIC,
    scannerPub = JOINER_PUBLIC
  ): Uint8Array {
    return linkPresenterConfirm(key, SESSION_ID, presenterPub, scannerPub);
  }

  function verify(
    key: Uint8Array,
    confirm: Uint8Array,
    presenterPub = INITIATOR_PUBLIC,
    scannerPub = JOINER_PUBLIC
  ): boolean {
    return verifyLinkPresenterConfirm(key, SESSION_ID, presenterPub, scannerPub, confirm);
  }

  test("is 32 bytes and both sides agree", () => {
    const fromPresenter = tag(derive("code", true));
    const fromScanner = tag(derive("code", false));

    expect(LINK_PRESENTER_CONFIRM_BYTES).toBe(32);
    expect(fromPresenter).toHaveLength(LINK_PRESENTER_CONFIRM_BYTES);
    expect(fromPresenter).toEqual(fromScanner);
    expect(verify(derive("code", false), fromPresenter)).toBe(true);
    expect(verify(derive("code", true), Uint8Array.from(fromScanner))).toBe(true);
  });

  test("a one-bit change or a truncated value fails", () => {
    const key = derive("code", true);
    const confirm = tag(key);

    expect(verify(key, flipFirstBit(confirm))).toBe(false);
    expect(verify(key, flipLastBit(confirm))).toBe(false);
    expect(verify(key, confirm.slice(0, 31))).toBe(false);
  });

  test("a different key or a different key order fails", () => {
    const qrKey = derive("qr", true);
    const codeKey = derive("code", true);
    const confirm = tag(qrKey);

    expect(qrKey).not.toEqual(codeKey);
    expect(verify(codeKey, confirm)).toBe(false);
    expect(verify(flipFirstBit(qrKey), confirm)).toBe(false);
    expect(tag(qrKey, JOINER_PUBLIC, INITIATOR_PUBLIC)).not.toEqual(confirm);
    expect(verify(qrKey, confirm, JOINER_PUBLIC, INITIATOR_PUBLIC)).toBe(false);
  });

  test("binds the link-presenter-confirm/v2 domain and differs from key confirmation", () => {
    const key = derive("qr", true);
    const expected = hmac(
      sha256,
      key,
      framedBytes([
        new TextEncoder().encode("link-presenter-confirm/v2"),
        new TextEncoder().encode(SESSION_ID),
        INITIATOR_PUBLIC,
        JOINER_PUBLIC
      ])
    );
    const confirm = tag(key);

    expect(confirm).toEqual(expected);
    expect(confirm).not.toEqual(linkKeyConfirm(key, SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC));
    expect(tag(key, JOINER_PUBLIC, INITIATOR_PUBLIC)).not.toEqual(confirm);
  });

  test("returns false for malformed input instead of throwing", () => {
    const key = derive("code", true);
    const confirm = tag(key);

    expect(verify(key.slice(0, 31), confirm)).toBe(false);
    expect(verify(key, confirm, INITIATOR_PUBLIC.slice(0, 31))).toBe(false);
    expect(verify(key, null as unknown as Uint8Array)).toBe(false);
    expect(
      verifyLinkPresenterConfirm(key, "not a session id", INITIATOR_PUBLIC, JOINER_PUBLIC, confirm)
    ).toBe(false);
  });

  test("leaves the v1 exports and the twelve-word phrase unchanged", () => {
    const phrase = linkMatchPhrase(SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC);

    expect(LINK_MATCH_WORDS).toBe(12);
    expect(phrase.split(" ")).toHaveLength(12);
    expect(decodeLinkQr(encodeLinkQr(SESSION_ID, INITIATOR_PUBLIC))).toEqual({
      sessionId: SESSION_ID,
      initiatorPub: INITIATOR_PUBLIC
    });
  });
});

describe("match phrase v3", () => {
  test("is five words and deterministic", () => {
    const phrase = linkMatchPhraseV3(INITIATOR_PUBLIC, JOINER_PUBLIC, SESSION_ID);

    expect(LINK_MATCH_WORDS_V3).toBe(5);
    expect(phrase.split(" ")).toHaveLength(LINK_MATCH_WORDS_V3);
    expect(linkMatchPhraseV3(INITIATOR_PUBLIC, JOINER_PUBLIC, SESSION_ID)).toBe(phrase);
    for (const word of phrase.split(" ")) {
      expect(LINK_MATCH_WORDLIST).toContain(word);
    }
  });

  test("both devices agree from their own key material", () => {
    const presenterSecret = JOINER_SECRET;
    const presenterPeer = INITIATOR_PUBLIC;
    const scannerSecret = INITIATOR_SECRET;
    const scannerPeer = JOINER_PUBLIC;
    const presenterKey = deriveLinkKeyV2({
      secret: presenterSecret,
      peerPublic: presenterPeer,
      sessionId: SESSION_ID,
      mode: "code"
    });
    const scannerKey = deriveLinkKeyV2({
      secret: scannerSecret,
      peerPublic: scannerPeer,
      sessionId: SESSION_ID,
      mode: "code"
    });

    const presenterPhrase = linkMatchPhraseV3(
      x25519.getPublicKey(presenterSecret),
      presenterPeer,
      SESSION_ID
    );
    const scannerPhrase = linkMatchPhraseV3(
      scannerPeer,
      x25519.getPublicKey(scannerSecret),
      SESSION_ID
    );

    expect(presenterKey).toEqual(scannerKey);
    expect(presenterPhrase).toBe(scannerPhrase);
    expect(linkMatchPhraseV3(INITIATOR_PUBLIC, JOINER_PUBLIC, SESSION_ID)).not.toBe(
      presenterPhrase
    );
    expect(linkMatchPhraseV3(INITIATOR_PUBLIC, JOINER_PUBLIC, SESSION_ID_FLIPPED)).not.toBe(
      presenterPhrase
    );
  });

  test("uses the v3 domain over the framed session and both keys", () => {
    const framed = framedBytes([
      new TextEncoder().encode(SESSION_ID),
      INITIATOR_PUBLIC,
      JOINER_PUBLIC
    ]);
    const digest = sha256(concatBytes(new TextEncoder().encode("link-match/v3"), framed));
    const expected = wordsFromDigest(digest, LINK_MATCH_WORDS_V3);

    expect(linkMatchPhraseV3(INITIATOR_PUBLIC, JOINER_PUBLIC, SESSION_ID)).toBe(expected);
    expect(linkMatchPhraseV3(INITIATOR_PUBLIC, JOINER_PUBLIC, SESSION_ID)).not.toBe(
      linkMatchPhrase(SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC)
    );
  });
});

describe("prepareLinkSecretV2", () => {
  function prepareV2(
    options: {
      mode?: "qr" | "code";
      token?: Uint8Array;
      localSecret?: Uint8Array;
      peerPublic?: Uint8Array;
      presenterPub?: Uint8Array;
      scannerPub?: Uint8Array;
    } = {}
  ) {
    return prepareLinkSecretV2({
      localSecret: options.localSecret ?? JOINER_SECRET,
      peerPublic: options.peerPublic ?? INITIATOR_PUBLIC,
      presenterPub: options.presenterPub ?? INITIATOR_PUBLIC,
      scannerPub: options.scannerPub ?? JOINER_PUBLIC,
      sessionId: SESSION_ID,
      accountSecret: ACCOUNT_SECRET,
      mode: options.mode ?? "code",
      ...(options.token === undefined ? {} : { token: options.token })
    });
  }

  test("host presents: derives the key, v3 phrase, and presenter-first AAD", () => {
    const prepared = prepareV2({ mode: "qr", token: TOKEN });
    const scannerKey = deriveLinkKeyV2({
      secret: INITIATOR_SECRET,
      peerPublic: JOINER_PUBLIC,
      sessionId: SESSION_ID,
      mode: "qr",
      token: TOKEN
    });

    expect(prepared.key).toEqual(scannerKey);
    expect(prepared.matchCode).toBe(linkMatchPhraseV3(INITIATOR_PUBLIC, JOINER_PUBLIC, SESSION_ID));
    expect(prepared.matchCode.split(" ")).toHaveLength(LINK_MATCH_WORDS_V3);
    expect(prepared.aad).toEqual(linkAad(SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC));

    const sealed = releaseLinkSecret(prepared, ACCOUNT_SECRET);
    expect(openAccountSecret(scannerKey, sealed.nonce, sealed.ciphertext, prepared.aad)).toEqual(
      ACCOUNT_SECRET
    );
  });

  test("guest presents: the presenter key still comes first in phrase and AAD", () => {
    const prepared = prepareV2({
      mode: "code",
      localSecret: INITIATOR_SECRET,
      peerPublic: JOINER_PUBLIC,
      presenterPub: INITIATOR_PUBLIC,
      scannerPub: JOINER_PUBLIC
    });
    const hostKey = deriveLinkKeyV2({
      secret: JOINER_SECRET,
      peerPublic: INITIATOR_PUBLIC,
      sessionId: SESSION_ID,
      mode: "code"
    });

    expect(prepared.key).toEqual(hostKey);
    expect(prepared.matchCode).toBe(linkMatchPhraseV3(INITIATOR_PUBLIC, JOINER_PUBLIC, SESSION_ID));
    expect(prepared.aad).toEqual(linkAad(SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC));
  });

  test("guest presents: both devices agree on key, five-word phrase, and AAD", () => {
    const guestPresented = prepareV2({
      mode: "code",
      localSecret: JOINER_SECRET,
      peerPublic: INITIATOR_PUBLIC,
      presenterPub: JOINER_PUBLIC,
      scannerPub: INITIATOR_PUBLIC
    });
    const hostKey = deriveLinkKeyV2({
      secret: INITIATOR_SECRET,
      peerPublic: JOINER_PUBLIC,
      sessionId: SESSION_ID,
      mode: "code"
    });

    expect(guestPresented.key).toEqual(hostKey);
    expect(guestPresented.matchCode).toBe(
      linkMatchPhraseV3(JOINER_PUBLIC, INITIATOR_PUBLIC, SESSION_ID)
    );
    expect(guestPresented.matchCode.split(" ")).toHaveLength(LINK_MATCH_WORDS_V3);
    expect(guestPresented.aad).toEqual(linkAad(SESSION_ID, JOINER_PUBLIC, INITIATOR_PUBLIC));

    const sealed = releaseLinkSecret(guestPresented, ACCOUNT_SECRET);
    expect(openAccountSecret(hostKey, sealed.nonce, sealed.ciphertext, guestPresented.aad)).toEqual(
      ACCOUNT_SECRET
    );
  });

  test("is the only branded seal path and validates its inputs", () => {
    const prepared = prepareV2();

    expectProtocolError(
      () => releaseLinkSecret({ ...prepared }, ACCOUNT_SECRET),
      "invalid-prepared-secret"
    );
    expectProtocolError(() => prepareV2({ mode: "qr" }), "invalid-token");
    expectProtocolError(() => prepareV2({ mode: "code", token: TOKEN }), "invalid-token");
    expectProtocolError(
      () => prepareV2({ localSecret: JOINER_SECRET.slice(0, 31) }),
      "invalid-secret-key"
    );
    expectProtocolError(
      () => prepareV2({ scannerPub: JOINER_PUBLIC.slice(0, 31) }),
      "invalid-public-key"
    );
  });
});

describe("v1 protocol regression", () => {
  test("keeps the twelve-word phrase and v1 QR unchanged", () => {
    expect(LINK_MATCH_WORDS).toBe(12);
    expect(linkMatchPhrase(SESSION_ID, INITIATOR_PUBLIC, JOINER_PUBLIC)).toBe(
      "neck immense wide spare wet divorce abstract cushion deposit since cup this"
    );
    expect(encodeLinkQr(SESSION_ID, INITIATOR_PUBLIC)).toBe(
      `cottage://link?v=1&s=${SESSION_ID}&k=${base64Url(INITIATOR_PUBLIC)}`
    );
    expect(decodeLinkQr(encodeLinkQr(SESSION_ID, INITIATOR_PUBLIC))).not.toBeNull();
  });
});

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function framedBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + 4 + part.length, 0);
  const output = new Uint8Array(total);
  const view = new DataView(output.buffer);
  let offset = 0;
  for (const part of parts) {
    view.setUint32(offset, part.length, false);
    offset += 4;
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function wordsFromDigest(digest: Uint8Array, count: number): string {
  const words: string[] = [];
  for (let index = 0; index < count; index += 1) {
    let wordIndex = 0;
    for (let bit = 0; bit < 11; bit += 1) {
      const absolute = index * 11 + bit;
      wordIndex = (wordIndex << 1) | ((digest[absolute >>> 3]! >>> (7 - (absolute & 7))) & 1);
    }
    words.push(LINK_MATCH_WORDLIST[wordIndex]!);
  }
  return words.join(" ");
}
