import { expect, test } from "bun:test";
import type { DeviceRemoveResult, DevicesPort } from "@/ports/devices";
import type { M1EvoluRuntime } from "./evoluRuntime";
import {
  accountSecretKey,
  createMemoryAccountSecretKeyValueStore,
  newAccountSecretRecord
} from "./accountSecretStore";
import { base64UrlEncode } from "./device";
import { createDeviceCertStore } from "./deviceCert";
import { createM1Owner } from "./owner";
import {
  createDeviceRemovalPort,
  writeRemovalCache,
  type DeviceRemovalCacheInput
} from "./deviceRemoval";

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

/** A syntactically valid certificate; signatures are not checked here. */
function fakeCert(ownerId: string, deviceId: string, notAfter: number): string {
  const parts = [
    Uint8Array.of(1),
    field("cottage-auth"),
    field(ownerId),
    field(deviceId),
    new Uint8Array(32),
    u32(notAfter - 86_400),
    u32(notAfter)
  ];
  const payload = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    payload.set(part, offset);
    offset += part.length;
  }
  return `dc1.${base64UrlEncode(payload)}.${base64UrlEncode(new Uint8Array(64))}`;
}

function fakeRemovalRuntime(): M1EvoluRuntime {
  return {
    deps: {} as M1EvoluRuntime["deps"],
    evolu: {
      loadQuery: async () => [
        { id: "row", deviceId: "device-a", revokedAt: null, isDeleted: null }
      ],
      update: (_table: string, _value: unknown, options?: { readonly onSuccess?: () => void }) => {
        options?.onSuccess?.();
      }
    } as unknown as M1EvoluRuntime["evolu"],
    repository: {} as M1EvoluRuntime["repository"],
    memoryRepository: {} as M1EvoluRuntime["memoryRepository"],
    setRelayWsUrls: () => {},
    deleteLocalDatabase: async () => ({ ok: true }) as const,
    dispose: async () => {}
  };
}

function devices(overrides: Partial<DevicesPort> = {}): DevicesPort {
  return {
    list: async () => ({ kind: "ok", devices: [] }),
    remove: async () => ({ kind: "removed", revokedAt: null, complete: true, pending: [] }),
    status: async () => ({ kind: "ok", revoked: false, revokedAt: null }),
    ...overrides
  };
}

test("the server call comes first and only a success writes the cache", async () => {
  const order: string[] = [];
  const cached: DeviceRemovalCacheInput[] = [];
  const port = createDeviceRemovalPort({
    devices: devices({
      remove: async () => {
        order.push("api");
        return {
          kind: "removed",
          revokedAt: "2026-11-30T10:02:00.000Z",
          complete: true,
          pending: []
        };
      }
    }),
    cache: async (input) => {
      order.push("cache");
      cached.push(input);
    }
  });

  const result = await port.remove({ userId: "user-a", deviceId: "device-a" });
  expect(result).toEqual({
    kind: "removed",
    revokedAt: "2026-11-30T10:02:00.000Z",
    complete: true,
    pending: []
  });
  expect(order).toEqual(["api", "cache"]);
  expect(cached).toEqual([
    { userId: "user-a", deviceId: "device-a", revokedAt: "2026-11-30T10:02:00.000Z" }
  ]);
});

test("the removal cache reuses the stored certificate instead of minting one", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  await values.set(accountSecretKey(USER), newAccountSecretRecord(SECRET, "A".repeat(43), 1, USER));
  const owner = createM1Owner(SECRET);
  const notAfter = Math.floor(Date.now() / 1000) + 86_400;
  const cert = fakeCert(owner.id, "device-a", notAfter);
  await createDeviceCertStore(values, USER).save({
    cert,
    notAfter,
    kid: "cottage-auth",
    enforced: true
  });
  const seen: string[][] = [];

  await writeRemovalCache(
    { userId: USER, deviceId: "device-a", revokedAt: "2026-11-30T10:02:00.000Z" },
    {
      values,
      relayWsUrls: ["ws://relay.test/relay/"],
      acquireRuntime: async (_owner, relayUrls = []) => {
        seen.push([...relayUrls]);
        return { runtime: fakeRemovalRuntime(), release: () => {} };
      }
    }
  );

  expect(seen).toEqual([[`ws://relay.test/relay/${cert}`]]);
  expect(seen[0]).not.toContain("ws://relay.test/relay/");
});

test("a cached certificate near expiry is reused without a mint holding the spinner", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  await values.set(accountSecretKey(USER), newAccountSecretRecord(SECRET, "A".repeat(43), 1, USER));
  const owner = createM1Owner(SECRET);
  // One minute of life left: inside the refresh skew a mint would take over,
  // and the display-cache write must not wait on that mint.
  const notAfter = Math.floor(Date.now() / 1000) + 60;
  const cert = fakeCert(owner.id, "device-a", notAfter);
  await createDeviceCertStore(values, USER).save({
    cert,
    notAfter,
    kid: "cottage-auth",
    enforced: true
  });
  const seen: string[][] = [];

  await writeRemovalCache(
    { userId: USER, deviceId: "device-a", revokedAt: null },
    {
      values,
      relayWsUrls: ["ws://relay.test/relay/"],
      acquireRuntime: async (_owner, relayUrls = []) => {
        seen.push([...relayUrls]);
        return { runtime: fakeRemovalRuntime(), release: () => {} };
      }
    }
  );

  expect(seen).toEqual([[`ws://relay.test/relay/${cert}`]]);
});

test("no cached certificate leaves the removal runtime local-only instead of dialing uncertified", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  await values.set(accountSecretKey(USER), newAccountSecretRecord(SECRET, "A".repeat(43), 1, USER));
  const seen: string[][] = [];

  await writeRemovalCache(
    { userId: USER, deviceId: "device-a", revokedAt: null },
    {
      values,
      relayWsUrls: ["ws://relay.test/relay/"],
      acquireRuntime: async (_owner, relayUrls = []) => {
        seen.push([...relayUrls]);
        return { runtime: fakeRemovalRuntime(), release: () => {} };
      }
    }
  );

  expect(seen).toEqual([[]]);
});

test("another owner's cached certificate is never presented", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  await values.set(accountSecretKey(USER), newAccountSecretRecord(SECRET, "A".repeat(43), 1, USER));
  const notAfter = Math.floor(Date.now() / 1000) + 86_400;
  await createDeviceCertStore(values, USER).save({
    cert: fakeCert("owner-other", "device-a", notAfter),
    notAfter,
    kid: "cottage-auth",
    enforced: true
  });
  const seen: string[][] = [];

  await writeRemovalCache(
    { userId: USER, deviceId: "device-a", revokedAt: null },
    {
      values,
      relayWsUrls: ["ws://relay.test/relay/"],
      acquireRuntime: async (_owner, relayUrls = []) => {
        seen.push([...relayUrls]);
        return { runtime: fakeRemovalRuntime(), release: () => {} };
      }
    }
  );

  expect(seen).toEqual([[]]);
});

test("an expired cached certificate is not dialed", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  await values.set(accountSecretKey(USER), newAccountSecretRecord(SECRET, "A".repeat(43), 1, USER));
  const owner = createM1Owner(SECRET);
  const notAfter = Math.floor(Date.now() / 1000) - 60;
  await createDeviceCertStore(values, USER).save({
    cert: fakeCert(owner.id, "device-a", notAfter),
    notAfter,
    kid: "cottage-auth",
    enforced: true
  });
  const seen: string[][] = [];

  await writeRemovalCache(
    { userId: USER, deviceId: "device-a", revokedAt: null },
    {
      values,
      relayWsUrls: ["ws://relay.test/relay/"],
      acquireRuntime: async (_owner, relayUrls = []) => {
        seen.push([...relayUrls]);
        return { runtime: fakeRemovalRuntime(), release: () => {} };
      }
    }
  );

  expect(seen).toEqual([[]]);
});

test("a failed removal never marks the display cache", async () => {
  const failures: DeviceRemoveResult[] = [
    { kind: "rate-limited" },
    { kind: "current-device" },
    { kind: "network" }
  ];

  for (const failure of failures) {
    let cacheWrites = 0;
    const port = createDeviceRemovalPort({
      devices: devices({ remove: async () => failure }),
      cache: async () => {
        cacheWrites += 1;
      }
    });
    expect(await port.remove({ userId: "user-a", deviceId: "device-a" })).toEqual(failure);
    expect(cacheWrites).toBe(0);
  }
});

test("a missing timestamp is filled from the authoritative list", async () => {
  const cached: DeviceRemovalCacheInput[] = [];
  const port = createDeviceRemovalPort({
    devices: devices({
      remove: async () => ({ kind: "removed", revokedAt: null, complete: true, pending: [] }),
      list: async () => ({
        kind: "ok",
        devices: [
          {
            deviceId: "device-a",
            ownerId: "owner",
            createdAt: "2026-11-01T08:00:00.000Z",
            revokedAt: "2026-11-30T10:02:00.000Z"
          }
        ]
      })
    }),
    cache: async (input) => {
      cached.push(input);
    }
  });

  await port.remove({ userId: "user-a", deviceId: "device-a" });
  expect(cached[0]?.revokedAt).toBe("2026-11-30T10:02:00.000Z");
});

test("a cache write failure does not turn a real removal into a failure", async () => {
  const port = createDeviceRemovalPort({
    devices: devices(),
    cache: async () => {
      throw new Error("IndexedDB unavailable");
    }
  });

  expect(await port.remove({ userId: "user-a", deviceId: "device-a" })).toEqual({
    kind: "removed",
    revokedAt: null,
    complete: true,
    pending: []
  });
});
