import { expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519";
import { DeviceCertError, type DeviceCertErrorCode } from "@/ports/deviceCert";
import { createNativeDeviceCertClient } from "@/adapters/native/m1DeviceCert";
import { base64UrlDecode, base64UrlEncode } from "./relayAuth";
import { deviceKeyStorageKey, signDeviceCredential, type DeviceKeyRecord } from "./device";
import {
  buildDeviceCertRequest,
  createDeviceCertStore,
  ensureDeviceCert,
  type DeviceCertValueStore
} from "./deviceCert";
import { buildRelayUrl } from "./deviceCertUrl";
import { deviceCertTransportDecision } from "./useDeviceCert";

const USER = "user-a";
const SECRET = new Uint8Array(32).fill(7);
const SEED = new Uint8Array(32).fill(0x43);
const OWNER = "AQEBAQEBAQEBAQEBAQEBAQ";
const DEVICE = base64UrlEncode(ed25519.getPublicKey(SEED));
const AT = new Date(1767225600 * 1000);
const GOLDEN = {
  kid: "cottage-auth",
  cert: "dc1.AQAAAAxjb25maWRlLWF1dGgAAAAWQVFFQkFRRUJBUUVCQVFFQkFRRUJBUQAAACtJdndwZDVMd3R2X0F2OF9iZnRzTUNxRk9BbG8yWHNEalF1aHVPQ25MZExZ-_YIo1nawHLiaEJSEgYzCojeKBqEGwCGzYZ8YTi0x75pVbkAaVcKgA.dW5w5Tf95q3j2IE61252fXgrUy-x047_c-cFe-kUjt-da_YN5658HxqQy4tGtESjsMqJ4ixy_MFIh9qQFOX4Cw"
};

function values(): DeviceCertValueStore & { readonly map: Map<string, unknown> } {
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

function seededKey(seed: Uint8Array = SEED): DeviceKeyRecord {
  const publicKey = base64UrlEncode(ed25519.getPublicKey(seed));
  const createdAt = AT.toISOString();
  return {
    userId: USER,
    privateKey: base64UrlEncode(seed),
    deviceId: publicKey,
    publicKey,
    credential: signDeviceCredential(
      { authUserId: USER, deviceId: publicKey, publicKey, createdAt },
      SECRET
    ),
    createdAt,
    label: "",
    revokedAt: null
  };
}
const wire = ["ws://127.0.0.1:4400/"];

test("only transient failures may fall back, and never when enforced", () => {
  const terminal: DeviceCertErrorCode[] = [
    "device_revoked",
    "device-owner-mismatch",
    "device-limit",
    "owner-not-registered",
    "clock-skew",
    "invalid-credential",
    "unauthorized",
    "invalid",
    "unavailable"
  ];
  for (const code of terminal) {
    const decision = deviceCertTransportDecision({
      error: new DeviceCertError(code),
      relayWsUrls: wire,
      enforced: false
    });
    expect(decision.withheld).toBe(true);
    expect(decision.relayUrls).toEqual([]);
  }
  for (const code of ["network", "rate-limited", "server-error", "timeout"] as const) {
    expect(
      deviceCertTransportDecision({
        error: new DeviceCertError(code),
        relayWsUrls: wire,
        enforced: false
      }).relayUrls
    ).toEqual(wire);
    const enforced = deviceCertTransportDecision({
      error: new DeviceCertError(code),
      relayWsUrls: wire,
      enforced: true
    });
    expect(enforced.withheld).toBe(true);
    expect(enforced.reason).toBe("enforced");
  }
});

test("a double slash or query in the relay base is rejected", () => {
  expect(() => buildRelayUrl("ws://127.0.0.1:4400//relay", GOLDEN.cert)).toThrow(DeviceCertError);
  expect(() => buildRelayUrl("ws://127.0.0.1:4400/?x=1", GOLDEN.cert)).toThrow(DeviceCertError);
});

test("a cached cert for another owner or device is not reused", async () => {
  const store = values();
  await store.set(deviceKeyStorageKey(USER), seededKey());
  await store.set(`deviceCert:${USER}`, {
    cert: GOLDEN.cert,
    notAfter: 1767312000,
    kid: GOLDEN.kid,
    enforced: true
  });
  let calls = 0;
  try {
    await ensureDeviceCert({
      userId: USER,
      ownerId: "other-owner",
      accountSecret: SECRET,
      values: store,
      now: () => AT,
      port: {
        async mint() {
          calls += 1;
          throw new DeviceCertError("invalid");
        }
      }
    });
  } catch (error) {
    expect((error as DeviceCertError).code).toBe("invalid");
  }
  expect(calls).toBe(1);

  const otherDevice = values();
  await otherDevice.set(deviceKeyStorageKey(USER), seededKey(new Uint8Array(32).fill(0x44)));
  await otherDevice.set(`deviceCert:${USER}`, {
    cert: GOLDEN.cert,
    notAfter: 1767312000,
    kid: GOLDEN.kid,
    enforced: true
  });
  let deviceCalls = 0;
  try {
    await ensureDeviceCert({
      userId: USER,
      ownerId: OWNER,
      accountSecret: SECRET,
      values: otherDevice,
      now: () => AT,
      port: {
        async mint() {
          deviceCalls += 1;
          throw new DeviceCertError("invalid");
        }
      }
    });
  } catch {
    // The mint attempt is the assertion.
  }
  expect(deviceCalls).toBe(1);
});

test("a minted cert naming another owner or device is rejected", async () => {
  try {
    await ensureDeviceCert({
      userId: USER,
      ownerId: "other-owner",
      accountSecret: SECRET,
      values: values(),
      now: () => AT,
      port: {
        async mint() {
          return { cert: GOLDEN.cert, notAfter: 1767312000, enforced: true };
        }
      }
    });
    throw new Error("expected invalid");
  } catch (error) {
    expect((error as DeviceCertError).code).toBe("invalid");
  }
});

test("enforced is persisted and honored on a transient failure", async () => {
  const store = values();
  await store.set(deviceKeyStorageKey(USER), seededKey());
  const record = await ensureDeviceCert({
    userId: USER,
    ownerId: OWNER,
    accountSecret: SECRET,
    values: store,
    now: () => AT,
    port: {
      async mint() {
        return { cert: GOLDEN.cert, notAfter: 1767312000, enforced: true };
      }
    }
  });
  expect(record.enforced).toBe(true);
  expect((await createDeviceCertStore(store, USER).load())?.enforced).toBe(true);
  expect(
    deviceCertTransportDecision({
      error: new DeviceCertError("network"),
      relayWsUrls: wire,
      enforced: record.enforced
    }).withheld
  ).toBe(true);
});

test("an invalid stored device key survives as a typed terminal error", async () => {
  const store = values();
  await store.set(deviceKeyStorageKey(USER), { userId: USER, privateKey: "AAAA" });
  try {
    await ensureDeviceCert({
      userId: USER,
      ownerId: OWNER,
      accountSecret: SECRET,
      values: store,
      now: () => AT,
      port: {
        async mint() {
          throw new Error("must not mint");
        }
      }
    });
    throw new Error("expected invalid-credential");
  } catch (error) {
    expect((error as DeviceCertError).code).toBe("invalid-credential");
  }
});

test("native without the command withholds transport", async () => {
  const port = createNativeDeviceCertClient(async () => {
    throw "unavailable";
  });
  let code = "none";
  try {
    await port.mint({} as never);
  } catch (error) {
    code = (error as DeviceCertError).code;
  }
  expect(code).toBe("unavailable");
  expect(
    deviceCertTransportDecision({
      error: new DeviceCertError("unavailable"),
      relayWsUrls: wire,
      enforced: false
    }).withheld
  ).toBe(true);
});

test("a raw-concatenation proof does not verify", () => {
  const issuedAt = 1767225600;
  const request = buildDeviceCertRequest({
    ownerId: OWNER,
    deviceId: DEVICE,
    devicePrivateKey: SEED,
    accountSecret: SECRET,
    issuedAt
  });
  const utf8 = new TextEncoder();
  const raw = new Uint8Array([
    ...utf8.encode("device-cert-request/v1"),
    0,
    ...utf8.encode(OWNER),
    ...utf8.encode(DEVICE),
    ...new Uint8Array([0, 0, 0, 0])
  ]);
  const u32 = (value: number) => {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, false);
    return bytes;
  };
  expect(
    ed25519.verify(
      base64UrlDecode(request.deviceProof, 64),
      new Uint8Array([...raw.subarray(0, raw.length - 4), ...u32(issuedAt)]),
      ed25519.getPublicKey(SEED)
    )
  ).toBe(false);
});
