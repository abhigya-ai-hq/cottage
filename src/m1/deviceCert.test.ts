import { expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519";
import { DeviceCertError } from "@/ports/deviceCert";
import { base64UrlDecode, base64UrlEncode, relayAuthKey } from "./relayAuth";
import { deviceKeyStorageKey, signDeviceCredential, type DeviceKeyRecord } from "./device";
import {
  buildDeviceCertRequest,
  buildDeviceStatusRequest,
  createDeviceCertStore,
  ensureDeviceCert,
  parseDeviceCertClaims,
  type DeviceCertValueStore
} from "./deviceCert";

const UTF8 = new TextEncoder();
const USER = "user-a";
const GOLDEN = {
  kid: "cottage-auth",
  ownerId: "AQEBAQEBAQEBAQEBAQEBAQ",
  deviceId: "Ivwpd5Lwtv_Av8_bftsMCqFOAlo2XsDjQuhuOCnLdLY",
  hash: "fbf608a359dac072e26842521206330a88de281a841b0086cd867c6138b4c7be",
  payloadHex:
    "010000000c636f74746167652d6175746800000016415145424151454241514542415145424151454241510000002b4976777064354c7774765f4176385f626674734d4371464f416c6f325873446a517568754f436e4c644c59fbf608a359dac072e26842521206330a88de281a841b0086cd867c6138b4c7be6955b90069570a80",
  signatureHex:
    "756e70e537fde6ade3d8813ad76e767d782b532fb1d38eff73e7057be9148edf9d6bf60de7ae7c1f1a90cb8b46b444a3b0ca89e22c72fcc14887da9014e5f80b",
  cert: "dc1.AQAAAAxjb3R0YWdlLWF1dGgAAAAWQVFFQkFRRUJBUUVCQVFFQkFRRUJBUQAAACtJdndwZDVMd3R2X0F2OF9iZnRzTUNxRk9BbG8yWHNEalF1aHVPQ25MZExZ-_YIo1nawHLiaEJSEgYzCojeKBqEGwCGzYZ8YTi0x75pVbkAaVcKgA.dW5w5Tf95q3j2IE61252fXgrUy-x047_c-cFe-kUjt-da_YN5658HxqQy4tGtESjsMqJ4ixy_MFIh9qQFOX4Cw"
} as const;
const SECRET = new Uint8Array(32).fill(7);
const SEED = new Uint8Array(32).fill(0x43);
const DEVICE = base64UrlEncode(ed25519.getPublicKey(SEED));

const concat = (...parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};
const u32 = (value: number): Uint8Array => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
};
const lp = (bytes: Uint8Array): Uint8Array => concat(u32(bytes.length), bytes);
const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const fromHex = (value: string): Uint8Array =>
  Uint8Array.from(value.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));

function memoryValues(): DeviceCertValueStore & { readonly values: Map<string, unknown> } {
  const values = new Map<string, unknown>();
  return {
    values,
    async get(key) {
      return values.get(key);
    },
    async set(key, value) {
      values.set(key, value);
    }
  };
}
function deviceKey(at: Date): DeviceKeyRecord {
  const createdAt = at.toISOString();
  return {
    userId: USER,
    privateKey: base64UrlEncode(SEED),
    deviceId: DEVICE,
    publicKey: DEVICE,
    credential: signDeviceCredential(
      { authUserId: USER, deviceId: DEVICE, publicKey: DEVICE, createdAt },
      SECRET
    ),
    createdAt,
    label: "",
    revokedAt: null
  };
}

test("v2 golden vector encodes and parses to the frozen values", () => {
  const payload = concat(
    Uint8Array.of(1),
    lp(UTF8.encode(GOLDEN.kid)),
    lp(UTF8.encode(GOLDEN.ownerId)),
    lp(UTF8.encode(GOLDEN.deviceId)),
    fromHex(GOLDEN.hash),
    u32(1767225600),
    u32(1767312000)
  );
  expect(hex(payload)).toBe(GOLDEN.payloadHex);
  expect(`dc1.${base64UrlEncode(payload)}.${base64UrlEncode(fromHex(GOLDEN.signatureHex))}`).toBe(
    GOLDEN.cert
  );
  expect(parseDeviceCertClaims(GOLDEN.cert)).toMatchObject({
    version: 1,
    kid: GOLDEN.kid,
    ownerId: GOLDEN.ownerId,
    deviceId: GOLDEN.deviceId,
    issuedAt: 1767225600,
    notAfter: 1767312000
  });
});

test("request proofs are length-prefixed, not raw concatenation", () => {
  const issuedAt = 1767225600;
  const request = buildDeviceCertRequest({
    ownerId: GOLDEN.ownerId,
    deviceId: DEVICE,
    devicePrivateKey: SEED,
    accountSecret: SECRET,
    issuedAt
  });
  const ownerAuthPub = ed25519.getPublicKey(relayAuthKey(SECRET));
  const domain = UTF8.encode("device-cert-request/v1");
  const owner = lp(UTF8.encode(GOLDEN.ownerId));
  const device = lp(UTF8.encode(DEVICE));
  const ownerPayload = concat(
    domain,
    Uint8Array.of(0),
    owner,
    device,
    lp(ownerAuthPub),
    u32(issuedAt)
  );
  const devicePayload = concat(domain, Uint8Array.of(0), owner, device, u32(issuedAt));
  expect(request.ownerAuthPub).toBe(base64UrlEncode(ownerAuthPub));
  expect(ed25519.verify(base64UrlDecode(request.ownerProof, 64), ownerPayload, ownerAuthPub)).toBe(
    true
  );
  expect(
    ed25519.verify(
      base64UrlDecode(request.deviceProof, 64),
      devicePayload,
      ed25519.getPublicKey(SEED)
    )
  ).toBe(true);
});

test("a cached cert is reused, refreshed inside ten minutes, and refusals stay typed", async () => {
  const values = memoryValues();
  const at = new Date(1767225600 * 1000);
  await values.set(deviceKeyStorageKey(USER), deviceKey(at));
  let calls = 0;
  const port = {
    async mint() {
      calls += 1;
      return { cert: GOLDEN.cert, notAfter: 1767312000, enforced: true };
    }
  };
  const input = {
    userId: USER,
    ownerId: GOLDEN.ownerId,
    accountSecret: SECRET,
    values,
    port,
    now: () => at
  };
  expect((await ensureDeviceCert(input)).kid).toBe(GOLDEN.kid);
  expect((await createDeviceCertStore(values, USER).load())?.kid).toBe(GOLDEN.kid);
  await ensureDeviceCert(input);
  expect(calls).toBe(1);
  await ensureDeviceCert({ ...input, now: () => new Date((1767312000 - 60) * 1000) });
  expect(calls).toBe(2);
  await values.set("deviceCert:user-a", { cert: "dc1.not..a.segment" });
  expect(await createDeviceCertStore(values, USER).load()).toBeNull();

  for (const code of ["device_revoked", "device-owner-mismatch"] as const) {
    try {
      await ensureDeviceCert({
        ...input,
        values: memoryValues(),
        port: {
          async mint() {
            throw new DeviceCertError(code, code === "device_revoked" ? 403 : 409);
          }
        }
      });
      throw new Error("expected a refusal");
    } catch (error) {
      expect((error as DeviceCertError).code).toBe(code);
    }
  }
});

test("a forced refresh observes and stores enforcement", async () => {
  const values = memoryValues();
  const at = new Date(1767225600 * 1000);
  await values.set(deviceKeyStorageKey(USER), deviceKey(at));
  let calls = 0;
  const input = {
    userId: USER,
    ownerId: GOLDEN.ownerId,
    accountSecret: SECRET,
    values,
    port: {
      async mint() {
        calls += 1;
        return { cert: GOLDEN.cert, notAfter: 1767312000, enforced: true };
      }
    },
    now: () => at
  };

  const first = await ensureDeviceCert(input);
  expect(first.enforced).toBe(true);
  const cached = await ensureDeviceCert(input);
  // `enforced` is persisted with the certificate, so a later open still knows
  // that the relays were required even before a fresh mint.
  expect(cached.enforced).toBe(true);
  const forced = await ensureDeviceCert({ ...input, forceRefresh: true });
  expect(calls).toBe(2);
  expect(forced.enforced).toBe(true);
  expect(await createDeviceCertStore(values, USER).load()).toEqual({
    cert: GOLDEN.cert,
    notAfter: 1767312000,
    kid: GOLDEN.kid,
    enforced: true
  });
});

test("the status proof signs the frozen device-status transcript", () => {
  const timestamp = 1767225600;
  const request = buildDeviceStatusRequest({
    ownerId: GOLDEN.ownerId,
    deviceId: DEVICE,
    devicePrivateKey: SEED,
    timestamp
  });
  const domain = UTF8.encode("device-status/v1");
  const transcript = concat(
    domain,
    Uint8Array.of(0),
    lp(UTF8.encode(GOLDEN.ownerId)),
    lp(UTF8.encode(DEVICE)),
    u32(timestamp)
  );
  expect(request).toMatchObject({
    ownerId: GOLDEN.ownerId,
    deviceId: DEVICE,
    timestamp
  });
  expect(
    ed25519.verify(base64UrlDecode(request.signature, 64), transcript, ed25519.getPublicKey(SEED))
  ).toBe(true);
  // A mismatched device id is refused instead of signing someone else's key.
  expect(() =>
    buildDeviceStatusRequest({
      ownerId: GOLDEN.ownerId,
      deviceId: "not-the-device-key",
      devicePrivateKey: SEED,
      timestamp
    })
  ).toThrow(DeviceCertError);
});
