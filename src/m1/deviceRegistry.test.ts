import { describe, expect, test } from "bun:test";
import { mergeRegistryDevices } from "./deviceRegistry";
import type { DeviceSummary } from "@/ports/devices";
import type { DeviceTableEntry } from "./device";

const OWNER = "AQEBAQEBAQEBAQEBAQEBAQ";

function server(
  deviceId: string,
  overrides: Partial<Pick<DeviceSummary, "createdAt" | "revokedAt">> = {}
): DeviceSummary {
  return {
    deviceId,
    ownerId: OWNER,
    createdAt: "2026-11-20T08:00:00.000Z",
    revokedAt: null,
    ...overrides
  };
}

function cached(deviceId: string, overrides: Partial<DeviceTableEntry> = {}): DeviceTableEntry {
  return {
    deviceId,
    state: "active",
    signedAt: "2026-11-20T08:00:00.000Z",
    revokedAt: null,
    local: false,
    ...overrides
  };
}

describe("mergeRegistryDevices", () => {
  test("the registry decides existence and removal; the cache only labels", () => {
    const rows = mergeRegistryDevices({
      server: [server("a"), server("b"), server("c", { revokedAt: "2026-11-28T10:02:00.000Z" })],
      cache: [
        cached("a", {
          label: "Chrome on macOS"
        }),
        // Stale: says active, but the registry removed it.
        cached("c", { state: "active", revokedAt: null }),
        // Not on the registry at all.
        cached("forged")
      ],
      localDeviceId: "a"
    });

    expect(rows.map((row) => row.deviceId)).toEqual(["a", "b", "c"]);
    expect(rows[0]).toMatchObject({
      state: "active",
      label: "Chrome on macOS",
      local: true
    });
    expect(rows[1]).toMatchObject({ label: null, local: false });
    expect(rows[2]).toMatchObject({
      state: "revoked",
      revokedAt: "2026-11-28T10:02:00.000Z",
      label: null
    });
  });

  test("a session-confirmed removal outranks a lagging registry row", () => {
    const [row] = mergeRegistryDevices({
      server: [server("a", { revokedAt: null })],
      cache: null,
      localDeviceId: null,
      recentlyRemoved: new Map([["a", "2026-11-30T10:02:00.000Z"]])
    });

    expect(row).toMatchObject({
      state: "revoked",
      revokedAt: "2026-11-30T10:02:00.000Z"
    });
  });

  test("a server current-device refusal marks the row for this session", () => {
    const [row] = mergeRegistryDevices({
      server: [server("a")],
      cache: null,
      // The stored key is missing or corrupt, so there is no local id.
      localDeviceId: null,
      currentDeviceIds: ["a"]
    });

    expect(row?.local).toBe(true);
  });

  test("an unverified cache row contributes no label", () => {
    const [row] = mergeRegistryDevices({
      server: [server("a")],
      cache: [cached("a", { state: "unverified", label: "forged label", signedAt: null })],
      localDeviceId: null
    });

    expect(row?.label).toBeNull();
  });

  test("a verified cache row contributes its platform", () => {
    const [row] = mergeRegistryDevices({
      server: [server("a")],
      cache: [cached("a", { label: "Galaxy Tab", platform: "android" })],
      localDeviceId: null
    });
    expect(row).toMatchObject({ label: "Galaxy Tab", platform: "android" });
  });

  test("an unverified cache row contributes no platform", () => {
    const [row] = mergeRegistryDevices({
      server: [server("a")],
      cache: [
        cached("a", {
          state: "unverified",
          label: "forged",
          platform: "android",
          signedAt: null
        })
      ],
      localDeviceId: null
    });
    expect(row?.platform).toBeUndefined();
  });

  test("a duplicate server row keeps the revocation", () => {
    const [row] = mergeRegistryDevices({
      server: [
        server("a"),
        server("a", {
          createdAt: "2026-11-21T08:00:00.000Z",
          revokedAt: "2026-11-28T10:02:00.000Z"
        })
      ],
      cache: null,
      localDeviceId: null
    });

    expect(row).toMatchObject({
      state: "revoked",
      addedAt: "2026-11-20T08:00:00.000Z",
      revokedAt: "2026-11-28T10:02:00.000Z"
    });
  });

  test("no cache read still lists every server device", () => {
    const rows = mergeRegistryDevices({
      server: [server("a"), server("b", { revokedAt: "2026-11-28T10:02:00.000Z" })],
      cache: null,
      localDeviceId: null
    });

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.deviceId)).toEqual(["a", "b"]);
  });
});
