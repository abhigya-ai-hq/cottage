import { expect, test } from "bun:test";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  ControlCryptoError,
  base64UrlDecode,
  base64UrlDecodeJson,
  base64UrlEncode,
  base64UrlEncodeJson,
  concatBytes,
  controlAad,
  controlHandshakeSalt,
  deriveControlSessionKeysFromDh,
  deriveInitiatorControlKeys,
  deriveResponderControlKeys,
  encodeControlPublicKey,
  openControlPayload,
  parseControlPrivateKey,
  parseControlPublicKey,
  sealControlPayload,
  utf8Encode,
  x25519GenerateKeyPair,
  x25519PublicKey,
  x25519SharedSecret
} from "./crypto.js";
import {
  ControlIdentityError,
  controlIdentityStorageKey,
  loadOrCreateWebControlIdentity,
  type ControlIdentityValueStore
} from "./identity.js";

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function memoryStore(): ControlIdentityValueStore & { readonly map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value);
    },
    delete: async (key) => {
      map.delete(key);
    }
  };
}

function deterministicRandom(seed = 1): (length: number) => Uint8Array {
  let counter = seed;
  return (length) => {
    const output = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) {
      output[index] = (counter * 31 + index) & 0xff;
    }
    counter += 1;
    return output;
  };
}

test("base64url helpers round-trip and reject malformed values", () => {
  expect(base64UrlEncode(utf8Encode("hello"))).toBe("aGVsbG8");
  expect(new TextDecoder().decode(base64UrlDecode("aGVsbG8"))).toBe("hello");
  expect(base64UrlDecode("", 0).byteLength).toBe(0);
  expect(base64UrlDecodeJson(base64UrlEncodeJson({ t: "hs1", v: 1 }))).toEqual({
    t: "hs1",
    v: 1
  });

  for (const bad of ["aGVsbG8=", "aGVsbG8+", "a", "AA A", "a+"]) {
    expect(() => base64UrlDecode(bad)).toThrow(ControlCryptoError);
  }
  expect(() => base64UrlDecode("aGVsbG8", 32)).toThrow(ControlCryptoError);
  // Non-canonical trailing bits must be rejected.
  expect(() => base64UrlDecode("AB")).toThrow(ControlCryptoError);
});

test("X25519 matches RFC 7748 section 6.1 vector", () => {
  const alicePrivate = hexToBytes(
    "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a"
  );
  const alicePublic = hexToBytes(
    "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a"
  );
  const bobPrivate = hexToBytes("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb");
  const bobPublic = hexToBytes("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f");
  const shared = hexToBytes("4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742");

  expect(x25519PublicKey(alicePrivate)).toEqual(alicePublic);
  expect(x25519PublicKey(bobPrivate)).toEqual(bobPublic);
  expect(x25519SharedSecret(alicePrivate, bobPublic)).toEqual(shared);
  expect(x25519SharedSecret(bobPrivate, alicePublic)).toEqual(shared);
});

test("X25519 rejects low-order points and malformed sizes", () => {
  const secret = new Uint8Array(32).fill(0x11);
  expect(() => x25519SharedSecret(secret, new Uint8Array(32))).toThrow(ControlCryptoError);
  const lowOrderOne = new Uint8Array(32);
  lowOrderOne[0] = 1;
  expect(() => x25519SharedSecret(secret, lowOrderOne)).toThrow(ControlCryptoError);
  expect(() => x25519PublicKey(new Uint8Array(31))).toThrow(ControlCryptoError);
  expect(() => x25519SharedSecret(secret, new Uint8Array(33))).toThrow(ControlCryptoError);
  expect(parseControlPublicKey("short")).toBeNull();
  expect(parseControlPublicKey(base64UrlEncode(new Uint8Array(32).fill(7)))).toHaveLength(32);
  expect(parseControlPrivateKey(base64UrlEncode(secret))).toEqual(secret);
  expect(parseControlPrivateKey(secret)).toEqual(secret);
});

test("handshake key schedule matches an independent Node crypto vector byte-for-byte", () => {
  // Fixed secrets: initiator static 0x11, initiator ephemeral 0x12,
  // responder static 0x21, responder ephemeral 0x22.
  const initiatorStaticSecret = new Uint8Array(32).fill(0x11);
  const initiatorEphemeralSecret = new Uint8Array(32).fill(0x12);
  const responderStaticSecret = new Uint8Array(32).fill(0x21);
  const responderEphemeralSecret = new Uint8Array(32).fill(0x22);

  const initiatorStaticPublic = x25519PublicKey(initiatorStaticSecret);
  const initiatorEphemeralPublic = x25519PublicKey(initiatorEphemeralSecret);
  const responderStaticPublic = x25519PublicKey(responderStaticSecret);
  const responderEphemeralPublic = x25519PublicKey(responderEphemeralSecret);

  expect(base64UrlEncode(initiatorStaticPublic)).toBe(
    "e06Qm75__kTEZaIgA31gjuNYl9Me-XLwf3SJLLD3PxM"
  );
  expect(base64UrlEncode(initiatorEphemeralPublic)).toBe(
    "BSpQdzrI2Rdz8tyWYuEvDe_pFeQVuKHI4gpaPWqyuEM"
  );
  expect(base64UrlEncode(responderStaticPublic)).toBe(
    "fTSkgV-muYJTXmCvO9m0lVaBYIDxZB_4HSt8iugmikQ"
  );
  expect(base64UrlEncode(responderEphemeralPublic)).toBe(
    "D6poTtKIZ7l_Smot7l34zpdOdrcBjj8iocTPJnhXDyA"
  );

  const initiatorKeys = deriveInitiatorControlKeys({
    initiatorStaticSecret,
    initiatorEphemeralSecret,
    responderStaticPublic,
    responderEphemeralPublic,
    initiatorDeviceId: "controller-device",
    responderDeviceId: "host-device"
  });
  const responderKeys = deriveResponderControlKeys({
    responderStaticSecret,
    responderEphemeralSecret,
    initiatorStaticPublic,
    initiatorEphemeralPublic,
    initiatorDeviceId: "controller-device",
    responderDeviceId: "host-device"
  });

  // Expected values computed with Node's independent crypto implementation.
  expect(base64UrlEncode(initiatorKeys.keyI2R)).toBe("MgxfazxuPiO7dckaDAwGWJJIn9-yi5_BJFcFXrKHiUc");
  expect(base64UrlEncode(initiatorKeys.keyR2I)).toBe("WaItmWKrgdeNY68gxtKiH74kkNc57AVKGl2ltytzjxs");
  expect(responderKeys.keyI2R).toEqual(initiatorKeys.keyI2R);
  expect(responderKeys.keyR2I).toEqual(initiatorKeys.keyR2I);
  expect(initiatorKeys.keyI2R).not.toEqual(initiatorKeys.keyR2I);

  // Same formula checked directly from the four DH outputs in contract order.
  const es = x25519SharedSecret(initiatorEphemeralSecret, responderStaticPublic);
  const ss = x25519SharedSecret(initiatorStaticSecret, responderStaticPublic);
  const ee = x25519SharedSecret(initiatorEphemeralSecret, responderEphemeralPublic);
  const se = x25519SharedSecret(initiatorStaticSecret, responderEphemeralPublic);
  const salt = sha256(utf8ToBytes("confide-control-v1|controller-device|host-device"));
  expect(controlHandshakeSalt("controller-device", "host-device")).toEqual(salt);
  const okm = hkdf(
    sha256,
    concatBytes(es, ss, ee, se),
    salt,
    utf8ToBytes("confide-control/session/v1"),
    64
  );
  const fromDh = deriveControlSessionKeysFromDh({
    es,
    ss,
    ee,
    se,
    initiatorDeviceId: "controller-device",
    responderDeviceId: "host-device"
  });
  expect(fromDh.keyI2R).toEqual(okm.subarray(0, 32));
  expect(fromDh.keyR2I).toEqual(okm.subarray(32, 64));

  // Device-id order is bound into the salt.
  const reversed = deriveControlSessionKeysFromDh({
    es,
    ss,
    ee,
    se,
    initiatorDeviceId: "host-device",
    responderDeviceId: "controller-device"
  });
  expect(reversed.keyI2R).not.toEqual(okm.subarray(0, 32));
});

test("AES-256-GCM seal/open matches independent vector and AAD formatting", () => {
  const key = base64UrlDecode("MgxfazxuPiO7dckaDAwGWJJIn9-yi5_BJFcFXrKHiUc", 32);
  const nonce = hexToBytes("000102030405060708090a0b");
  const plaintext = utf8Encode('{"v":1,"seq":1,"kind":"ready"}');
  const aad = controlAad("controller-device", "host-device", 1);
  expect(new TextDecoder().decode(aad)).toBe("confide-control-v1|controller-device|host-device|1");

  const ciphertext = sealControlPayload({
    key,
    nonce,
    senderDeviceId: "controller-device",
    receiverDeviceId: "host-device",
    seq: 1,
    plaintext
  });
  // Expected ciphertext+tag computed with Node's crypto AES-256-GCM.
  expect(base64UrlEncode(ciphertext)).toBe(
    "0kJ7tBqiMjLHU-kn47tXTebTegjZXZLCS75gc_Ad-HrH369cwdeuHPJm8eZRgw"
  );
  expect(
    new TextDecoder().decode(
      openControlPayload({
        key,
        nonce,
        senderDeviceId: "controller-device",
        receiverDeviceId: "host-device",
        seq: 1,
        ciphertext
      })
    )
  ).toBe('{"v":1,"seq":1,"kind":"ready"}');

  // Tampered ciphertext/tag fails.
  const tampered = Uint8Array.from(ciphertext);
  tampered[tampered.length - 1] ^= 1;
  expect(() =>
    openControlPayload({
      key,
      nonce,
      senderDeviceId: "controller-device",
      receiverDeviceId: "host-device",
      seq: 1,
      ciphertext: tampered
    })
  ).toThrow(ControlCryptoError);

  // Truncated tag fails.
  expect(() =>
    openControlPayload({
      key,
      nonce,
      senderDeviceId: "controller-device",
      receiverDeviceId: "host-device",
      seq: 1,
      ciphertext: ciphertext.subarray(0, 15)
    })
  ).toThrow(ControlCryptoError);

  // Wrong AAD components fail: sender, receiver, or sequence.
  const wrongAads = [
    { sender: "other-device", receiver: "host-device", seq: 1 },
    { sender: "controller-device", receiver: "other-device", seq: 1 },
    { sender: "controller-device", receiver: "host-device", seq: 2 }
  ];
  for (const wrong of wrongAads) {
    expect(() =>
      openControlPayload({
        key,
        nonce,
        senderDeviceId: wrong.sender,
        receiverDeviceId: wrong.receiver,
        seq: wrong.seq,
        ciphertext
      })
    ).toThrow(ControlCryptoError);
  }

  // Wrong direction key fails.
  const otherKey = new Uint8Array(32).fill(9);
  expect(() =>
    openControlPayload({
      key: otherKey,
      nonce,
      senderDeviceId: "controller-device",
      receiverDeviceId: "host-device",
      seq: 1,
      ciphertext
    })
  ).toThrow(ControlCryptoError);

  // Nonce length validation.
  expect(() =>
    sealControlPayload({
      key,
      nonce: nonce.subarray(0, 11),
      senderDeviceId: "controller-device",
      receiverDeviceId: "host-device",
      seq: 1,
      plaintext
    })
  ).toThrow(ControlCryptoError);
  expect(() => controlAad("a", "b", 0)).toThrow(ControlCryptoError);
});

test("X25519 key pair generation uses the injected random source", () => {
  const random = deterministicRandom(3);
  const pair = x25519GenerateKeyPair(random);
  expect(pair.privateKey).toHaveLength(32);
  expect(pair.publicKey).toEqual(x25519.getPublicKey(pair.privateKey));
  expect(encodeControlPublicKey(pair.publicKey)).toHaveLength(43);
  const second = x25519GenerateKeyPair(random);
  expect(second.privateKey).not.toEqual(pair.privateKey);
});

test("loadOrCreateWebControlIdentity creates once, persists, and scopes per user", async () => {
  const store = memoryStore();
  const seed = new Uint8Array(32).fill(0x42);
  const created = await loadOrCreateWebControlIdentity("user-a", store, () => seed);
  expect(created.publicKey).toHaveLength(43);
  expect(created.publicKey).toBe(base64UrlEncode(x25519.getPublicKey(seed)));
  expect(created.privateKey).toEqual(seed);
  expect(controlIdentityStorageKey("user-a")).toBe("controlIdentity:user-a");

  const stored = store.map.get("controlIdentity:user-a") as Record<string, unknown>;
  expect(stored.v).toBe(1);
  expect(stored.userId).toBe("user-a");
  expect(stored.privateKey).toBe(base64UrlEncode(seed));
  expect(Object.keys(stored).sort()).toEqual(["privateKey", "userId", "v"]);

  // Reload returns the same key without calling the random source.
  const loaded = await loadOrCreateWebControlIdentity("user-a", store, () => {
    throw new Error("must not generate");
  });
  expect(loaded.publicKey).toBe(created.publicKey);
  expect(loaded.privateKey).toEqual(seed);

  // A second account gets its own storage key and key pair.
  const other = await loadOrCreateWebControlIdentity("user-b", store, () => {
    const bytes = new Uint8Array(32).fill(0x99);
    return bytes;
  });
  expect(other.publicKey).not.toBe(created.publicKey);
  expect(store.map.has("controlIdentity:user-b")).toBe(true);
});

test("loadOrCreateWebControlIdentity rejects malformed stored records and storage failure", async () => {
  const store = memoryStore();
  store.map.set("controlIdentity:user-a", { v: 1, userId: "user-a", privateKey: "bad" });
  await expect(
    loadOrCreateWebControlIdentity("user-a", store, () => new Uint8Array(32))
  ).rejects.toBeInstanceOf(ControlIdentityError);
  expect(store.map.get("controlIdentity:user-a")).toEqual({
    v: 1,
    userId: "user-a",
    privateKey: "bad"
  });

  const failing: ControlIdentityValueStore = {
    get: async () => {
      throw new Error("offline");
    },
    set: async () => {}
  };
  await expect(
    loadOrCreateWebControlIdentity("user-a", failing, () => new Uint8Array(32))
  ).rejects.toMatchObject({ code: "unavailable" });

  const readOnly: ControlIdentityValueStore = {
    get: async () => undefined,
    set: async () => {
      throw new Error("quota");
    }
  };
  await expect(
    loadOrCreateWebControlIdentity("user-a", readOnly, () => new Uint8Array(32))
  ).rejects.toMatchObject({ code: "unavailable" });

  await expect(
    loadOrCreateWebControlIdentity("", memoryStore(), () => new Uint8Array(32))
  ).rejects.toMatchObject({ code: "invalid_user" });
});

test("identity private key never appears in public key output", async () => {
  const seed = hexToBytes("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
  const identity = await loadOrCreateWebControlIdentity("u", memoryStore(), () => seed);
  expect(identity.publicKey).toBe("hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo");
  expect(bytesToHex(identity.privateKey)).toBe(bytesToHex(seed));
});
