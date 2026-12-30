import { expect, test } from "bun:test";
import type { DeviceStatusRequest, DevicesErrorKind } from "@/ports/devices";
import { createWebDevicesClient } from "./devices";

const DEVICE_ID = "Ivwpd5Lwtv_Av8_bftsMCqFOAlo2XsDjQuhuOCnLdLY";
const STATUS: DeviceStatusRequest = {
  ownerId: "AQEBAQEBAQEBAQEBAQEBAQ",
  deviceId: DEVICE_ID,
  timestamp: 1767225600,
  signature: "c2ln"
};

type Call = { readonly url: string; readonly init: RequestInit };

function stub(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const port = createWebDevicesClient({
    fetch: async (url, init = {}) => {
      calls.push({ url, init });
      return handler(url, init);
    }
  });
  return { port, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

test("lists devices with cookie credentials and allowlisted fields", async () => {
  const { port, calls } = stub(() =>
    json({
      devices: [
        {
          deviceId: DEVICE_ID,
          ownerId: "owner-1",
          createdAt: "2026-11-01T08:00:00.000Z",
          revokedAt: null,
          token: "must not survive"
        },
        { deviceId: "bad id with spaces", ownerId: "owner-1" },
        { ownerId: "missing-id" }
      ]
    })
  );

  expect(await port.list()).toEqual({
    kind: "ok",
    devices: [
      {
        deviceId: DEVICE_ID,
        ownerId: "owner-1",
        createdAt: "2026-11-01T08:00:00.000Z",
        revokedAt: null
      }
    ]
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe("/api/devices");
  expect(calls[0]?.init.method).toBe("GET");
  expect(calls[0]?.init.credentials).toBe("include");
  expect(calls[0]?.init.cache).toBe("no-store");
  expect(JSON.stringify(calls[0]?.init)).not.toContain("must not survive");
});

test("a removal sends a bodyless DELETE and reads the recorded time", async () => {
  const { port, calls } = stub(() =>
    json({
      revokedAt: "2026-11-28T10:02:00.000Z",
      complete: false,
      pending: ["relay-a"],
      relays: [
        { label: "relay-b", status: "pending" },
        { label: "relay-c", status: "ok" }
      ]
    })
  );

  expect(await port.remove(DEVICE_ID)).toEqual({
    kind: "removed",
    revokedAt: "2026-11-28T10:02:00.000Z",
    complete: false,
    pending: ["relay-a", "relay-b"]
  });
  expect(calls[0]?.url).toBe(`/api/devices/${DEVICE_ID}`);
  expect(calls[0]?.init.method).toBe("DELETE");
  expect(calls[0]?.init.body).toBeUndefined();
  expect(calls[0]?.init.credentials).toBe("include");
});

test("maps every device error the contract names and nothing else", async () => {
  const cases: ReadonlyArray<[number, unknown, DevicesErrorKind]> = [
    [403, { error: "device_revoked" }, "device-revoked"],
    [409, { error: "current_device" }, "current-device"],
    [409, { error: "device_owner_mismatch" }, "device-owner-mismatch"],
    [403, { error: "owner_not_registered" }, "owner-not-registered"],
    [401, {}, "unauthenticated"],
    [403, { error: "invalid_origin" }, "forbidden"],
    [429, {}, "rate-limited"],
    [500, { error: "device_revoked" }, "server"]
  ];

  for (const [status, body, kind] of cases) {
    const { port } = stub(() => json(body, status));
    expect(await port.remove(DEVICE_ID)).toEqual({ kind });
  }

  const offline = stub(() => {
    throw new TypeError("offline");
  });
  expect(await offline.port.list()).toEqual({ kind: "network" });
});

test("the status route is signed by the device key and sends no cookie", async () => {
  const { port, calls } = stub(() =>
    json({ revoked: true, revokedAt: "2026-11-28T10:02:00.000Z", serverTime: 1767225700 })
  );

  expect(await port.status(STATUS)).toEqual({
    kind: "ok",
    revoked: true,
    revokedAt: "2026-11-28T10:02:00.000Z",
    serverTime: 1767225700
  });
  expect(calls[0]?.url).toBe("/api/devices/status");
  expect(calls[0]?.init.method).toBe("POST");
  expect(calls[0]?.init.credentials).toBe("omit");
  expect(JSON.parse(String(calls[0]?.init.body))).toEqual(STATUS);
});

test("an unreadable or malformed removal response still reports the end state", async () => {
  const empty = stub(() => new Response(null, { status: 204 }));
  expect(await empty.port.remove(DEVICE_ID)).toEqual({
    kind: "removed",
    revokedAt: null,
    complete: true,
    pending: []
  });

  const malformed = stub(() => json({ revoked: "yes" }));
  expect(await malformed.port.status(STATUS)).toEqual({ kind: "unknown" });
});

test("a clock-skew status response carries the server time for one retry", async () => {
  const { port } = stub(() => json({ error: "clock_skew", serverTime: 1767225700 }, 400));
  expect(await port.status(STATUS)).toEqual({ kind: "clock-skew", serverTime: 1767225700 });
});
