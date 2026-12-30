import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { x25519 } from "@noble/curves/ed25519.js";
import {
  base64Decode,
  base64Encode,
  base64urlDecode,
  base64urlEncode,
  hexDecode,
  hexEncode,
  readU32be
} from "./bytes";
import { gcm } from "@noble/ciphers/aes.js";
import { buildRequestEnvelope } from "./client";
import {
  deriveSessionKeys,
  hpkeExport,
  EXPORT_LABEL,
  openResponseFrame,
  requestAad,
  responseAad,
  sealRequest,
  sessionSecretFromExporter,
  setupBaseRDeterministic,
  setupBaseSDeterministic
} from "./hpke";

const vectors = JSON.parse(
  readFileSync(
    new URL("../../../services/core-proxy/spec/vectors/session.json", import.meta.url),
    "utf8"
  )
) as {
  shared_secret: string;
  session_id: string;
  c2s_key: string;
  s2c_key: string;
  request: { plaintext: string; aad: string; ciphertext: string };
  response: { plaintext: string; nonce: string; aad: string; ciphertext: string; frame: string };
};

test("published session vector derives the exact c2s and s2c keys", () => {
  const sharedSecret = base64urlDecode(vectors.shared_secret)!;
  const sessionId = base64urlDecode(vectors.session_id)!;
  const keys = deriveSessionKeys(sharedSecret, sessionId);
  expect(base64urlEncode(keys.c2sKey)).toBe(vectors.c2s_key);
  expect(base64urlEncode(keys.s2cKey)).toBe(vectors.s2c_key);
  expect(base64Encode(requestAad(sessionId))).toBe(vectors.request.aad);
  expect(base64Encode(responseAad(sessionId, 0))).toBe(vectors.response.aad);
});

test("request envelope bytes and ciphertext match the published vector", () => {
  const body = new TextEncoder().encode("{}");
  const plaintext = buildRequestEnvelope({
    requestId: "00000000-0000-4000-8000-000000000000",
    issuedAt: 1700000000,
    token: "vector.token",
    route: "chat",
    body
  });
  expect(plaintext).toEqual(base64Decode(vectors.request.plaintext)!);
  expect(plaintext).toEqual(
    new TextEncoder().encode(
      '{"version":1,"request_id":"00000000-0000-4000-8000-000000000000","issued_at":1700000000,"token":"vector.token","route":"chat","body":{}}'
    )
  );

  const sessionId = base64urlDecode(vectors.session_id)!;
  const keys = deriveSessionKeys(base64urlDecode(vectors.shared_secret)!, sessionId);
  const sealed = sealRequest(keys.c2sKey, sessionId, plaintext);
  expect(sealed).toEqual(base64Decode(vectors.request.ciphertext)!);
});

test("published response frame decrypts with s2c key and sequential AAD", () => {
  const sessionId = base64urlDecode(vectors.session_id)!;
  const keys = deriveSessionKeys(base64urlDecode(vectors.shared_secret)!, sessionId);
  const frame = base64Decode(vectors.response.frame)!;
  const length = readU32be(frame, 0);
  expect(length).toBe(frame.byteLength - 4);
  const body = frame.subarray(4);
  const nonce = body.subarray(0, 12);
  const ciphertext = body.subarray(12);
  expect(nonce).toEqual(base64Decode(vectors.response.nonce)!);
  expect(ciphertext).toEqual(base64Decode(vectors.response.ciphertext)!);
  expect(base64Encode(responseAad(sessionId, 0))).toBe(vectors.response.aad);

  const plaintext = openResponseFrame(keys.s2cKey, sessionId, 0, nonce, ciphertext);
  expect(plaintext).toEqual(base64Decode(vectors.response.plaintext)!);
  expect(() => openResponseFrame(keys.s2cKey, sessionId, 1, nonce, ciphertext)).toThrow();
});

test("HPKE Base setup and export agree between sender and receiver", () => {
  const recipientSecret = x25519.utils.randomSecretKey();
  const recipientPublic = x25519.getPublicKey(recipientSecret);
  const ephemeralSecret = x25519.utils.randomSecretKey();
  const sender = setupBaseSDeterministic(recipientPublic, ephemeralSecret);
  const receiver = setupBaseRDeterministic(recipientSecret, sender.enc);
  expect(receiver.sharedSecret).toEqual(sender.sharedSecret);
  expect(receiver.exporterSecret).toEqual(sender.exporterSecret);
  expect(sessionSecretFromExporter(sender.exporterSecret)).toEqual(
    sessionSecretFromExporter(receiver.exporterSecret)
  );
  expect(hpkeExport(sender.exporterSecret, EXPORT_LABEL, 32).byteLength).toBe(32);

  const sessionId = base64urlDecode(vectors.session_id)!;
  const senderKeys = deriveSessionKeys(sessionSecretFromExporter(sender.exporterSecret), sessionId);
  const receiverKeys = deriveSessionKeys(
    sessionSecretFromExporter(receiver.exporterSecret),
    sessionId
  );
  expect(senderKeys.c2sKey).toEqual(receiverKeys.c2sKey);
  expect(senderKeys.s2cKey).toEqual(receiverKeys.s2cKey);
  const plaintext = new TextEncoder().encode("sealed");
  const sealed = sealRequest(senderKeys.c2sKey, sessionId, plaintext);
  const opened = gcm(receiverKeys.c2sKey, new Uint8Array(12), requestAad(sessionId)).decrypt(
    sealed
  );
  expect(opened).toEqual(plaintext);
});

test("HPKE Base matches an independent RFC 9180 known-answer vector", () => {
  // Generated from an independent Python implementation of RFC 9180
  // DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 / AES-256-GCM mode Base.
  const recipientSecret = hexDecode(
    "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
  )!;
  const recipientPublic = hexDecode(
    "8f40c5adb68f25624ae5b214ea767a6ec94d829d3d7b5e1ad1ba6f3e2138285f"
  )!;
  const ephemeralSecret = hexDecode(
    "404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f"
  )!;
  expect(x25519.getPublicKey(recipientSecret)).toEqual(recipientPublic);

  const sender = setupBaseSDeterministic(recipientPublic, ephemeralSecret);
  expect(hexEncode(sender.enc)).toBe(
    "79a631eede1bf9c98f12032cdeadd0e7a079398fc786b88cc846ec89af85a51a"
  );
  expect(hexEncode(sender.sharedSecret)).toBe(
    "27f908e013011ccfd4380908e133db179b93d3cd458e4d80f7ff77e2948cdbfd"
  );
  expect(hexEncode(sender.exporterSecret)).toBe(
    "3447853452cda861e7b1751222d4fa3883cf8356627bb1d2b4db4ff139c0c537"
  );

  const exporter = hpkeExport(sender.exporterSecret, EXPORT_LABEL, 32);
  expect(hexEncode(exporter)).toBe(
    "5e05b8ea2a4de0816296d1878d89dc52cea2f89cafeb6d499908022db979be84"
  );
  const sessionId = hexDecode("00112233445566778899aabbccddeeff")!;
  const keys = deriveSessionKeys(exporter, sessionId);
  expect(hexEncode(keys.c2sKey)).toBe(
    "0624ba79070d9ae05e665244477f2d5b63f4d9d1e12e671fcf4d92321802c4a0"
  );
  expect(hexEncode(keys.s2cKey)).toBe(
    "b1871a6e142e72fcc4a31b5317fb4f762e6a3e11eb98116a6f40637d34146a68"
  );
  expect(hexEncode(sealRequest(keys.c2sKey, sessionId, new TextEncoder().encode("sealed")))).toBe(
    "23c75c587f6cf2016611caf86cedcfe091b73eaa2b54"
  );
  const frameNonce = hexDecode("101112131415161718191a1b")!;
  const frameCiphertext = gcm(keys.s2cKey, frameNonce, responseAad(sessionId, 0)).encrypt(
    new TextEncoder().encode('{"version":1}')
  );
  expect(hexEncode(frameCiphertext)).toBe(
    "1652060bfe71a8e017de6c86687eff92325b849be1900caac830b72034"
  );
  expect(
    openResponseFrame(
      keys.s2cKey,
      sessionId,
      0,
      frameNonce,
      hexDecode("1652060bfe71a8e017de6c86687eff92325b849be1900caac830b72034")!
    )
  ).toEqual(new TextEncoder().encode('{"version":1}'));

  const receiver = setupBaseRDeterministic(recipientSecret, sender.enc);
  expect(receiver.sharedSecret).toEqual(sender.sharedSecret);
  expect(receiver.exporterSecret).toEqual(sender.exporterSecret);
});
