import { expect, test } from "bun:test";
import { DeviceCertError, type DeviceCertRequest } from "@/ports/deviceCert";
import {
  accountSecretKey,
  createMemoryAccountSecretKeyValueStore,
  newAccountSecretRecord
} from "./accountSecretStore";
import { base64UrlEncode } from "./device";
import { readDeviceEnforcement } from "./deviceEnforcement";

const USER = "user-a";
const SECRET = new Uint8Array(32).fill(7);

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

function field(value: string): Uint8Array {
  const bytes = new TextEncoder().encode(value);
  const out = new Uint8Array(4 + bytes.length);
  out.set(u32(bytes.length));
  out.set(bytes, 4);
  return out;
}

/** A syntactically valid certificate; the payload is never signature-checked here. */
function fakeCert(ownerId: string, deviceId: string): string {
  const now = Math.floor(Date.now() / 1000);
  const parts = [
    Uint8Array.of(1),
    field("cottage-auth"),
    field(ownerId),
    field(deviceId),
    new Uint8Array(32),
    u32(now),
    u32(now + 86_400)
  ];
  const payload = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    payload.set(part, offset);
    offset += part.length;
  }
  return `dc1.${base64UrlEncode(payload)}.${base64UrlEncode(new Uint8Array(64))}`;
}

async function valuesWithSecret() {
  const values = createMemoryAccountSecretKeyValueStore();
  await values.set(accountSecretKey(USER), newAccountSecretRecord(SECRET, "A".repeat(43), 1, USER));
  return values;
}

test("reads enforcement from a fresh certificate response", async () => {
  const values = await valuesWithSecret();
  const result = await readDeviceEnforcement({
    userId: USER,
    values,
    certPort: {
      async mint(request: DeviceCertRequest) {
        return {
          cert: fakeCert(request.ownerId, request.deviceId),
          notAfter: Math.floor(Date.now() / 1000) + 86_400,
          enforced: true
        };
      }
    }
  });
  expect(result).toEqual({ enforced: true, revoked: false });
});

test("an optional relay response never reads as enforcement", async () => {
  const result = await readDeviceEnforcement({
    userId: USER,
    values: await valuesWithSecret(),
    certPort: {
      async mint(request) {
        return {
          cert: fakeCert(request.ownerId, request.deviceId),
          notAfter: Math.floor(Date.now() / 1000) + 86_400,
          enforced: false
        };
      }
    }
  });
  expect(result).toEqual({ enforced: false, revoked: false });
});

test("a revoked device and a network failure both keep the pre-enforcement copy", async () => {
  for (const error of [
    new DeviceCertError("device_revoked", 403),
    new DeviceCertError("network")
  ]) {
    const result = await readDeviceEnforcement({
      userId: USER,
      values: await valuesWithSecret(),
      certPort: {
        async mint() {
          throw error;
        }
      }
    });
    expect(result).toEqual({
      enforced: false,
      revoked: error.code === "device_revoked"
    });
  }

  const missing = await readDeviceEnforcement({
    userId: USER,
    values: createMemoryAccountSecretKeyValueStore(),
    certPort: {
      async mint() {
        throw new Error("must not mint without a secret");
      }
    }
  });
  expect(missing).toEqual({ enforced: false, revoked: false });
});
