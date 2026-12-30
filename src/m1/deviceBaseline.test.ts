import { expect, test } from "bun:test";
import type { DeviceTableEntry } from "./device";
import {
  DEVICE_BASELINE_GRACE_MS,
  DEVICE_BASELINE_VERSION,
  deviceBaselineStorageKey,
  loadDeviceBaseline,
  parseDeviceBaseline,
  reviewDeviceBaseline,
  saveDeviceBaseline,
  type DeviceBaseline
} from "./deviceBaseline";

const USER = "account-a";
const NOW = new Date("2026-11-28T12:00:00.000Z");

function entry(deviceId: string, overrides: Partial<DeviceTableEntry> = {}): DeviceTableEntry {
  return {
    deviceId,
    state: "active",
    label: null,
    signedAt: "2026-11-20T09:00:00.000Z",
    revokedAt: null,
    local: false,
    ...overrides
  };
}

function baseline(overrides: Partial<DeviceBaseline> = {}): DeviceBaseline {
  return {
    version: DEVICE_BASELINE_VERSION,
    userId: USER,
    initializedAt: NOW.toISOString(),
    deviceIds: ["local"],
    ...overrides
  };
}

function memoryValues(initial: Record<string, unknown> = {}) {
  const values = new Map<string, unknown>(Object.entries(initial));
  return {
    values,
    async get(key: string) {
      return values.get(key);
    },
    async set(key: string, value: unknown) {
      values.set(key, value);
    }
  };
}

test("a malformed or foreign ledger reads as absent", () => {
  expect(parseDeviceBaseline(undefined, USER)).toBeNull();
  expect(parseDeviceBaseline("nope", USER)).toBeNull();
  expect(parseDeviceBaseline({ ...baseline(), userId: "account-b" }, USER)).toBeNull();
  expect(parseDeviceBaseline({ ...baseline(), version: 2 }, USER)).toBeNull();
  expect(parseDeviceBaseline({ ...baseline(), initializedAt: "not-a-date" }, USER)).toBeNull();
  expect(parseDeviceBaseline({ ...baseline(), deviceIds: [1] }, USER)).toBeNull();
});

test("the first review establishes the ledger and raises nothing", () => {
  const review = reviewDeviceBaseline({
    baseline: null,
    userId: USER,
    entries: [
      entry("local"),
      entry("old-device", { signedAt: "2026-11-01T09:00:00.000Z" }),
      entry("also-old", { signedAt: "2026-11-25T09:00:00.000Z" })
    ],
    localDeviceId: "local",
    now: NOW
  });

  expect(review.newDevices).toEqual([]);
  expect(review.baseline.initializedAt).toBe(NOW.toISOString());
  expect(review.baseline.deviceIds).toEqual(["also-old", "local", "old-device"]);
  expect(review.changed).toBe(true);
});

test("a verified device that appears after the ledger raises one notice", () => {
  const linked = entry("new-device", {
    label: "Chrome on macOS",
    signedAt: "2026-11-29T09:00:00.000Z"
  });
  const review = reviewDeviceBaseline({
    baseline: baseline(),
    userId: USER,
    entries: [entry("local"), linked],
    localDeviceId: "local",
    now: NOW
  });

  expect(review.newDevices).toEqual([
    {
      deviceId: "new-device",
      label: "Chrome on macOS",
      signedAt: "2026-11-29T09:00:00.000Z"
    }
  ]);
  expect(review.baseline.deviceIds).toContain("new-device");

  // The next review sees the same snapshot and no longer reports it.
  const next = reviewDeviceBaseline({
    baseline: review.baseline,
    userId: USER,
    entries: [entry("local"), linked],
    localDeviceId: "local",
    now: NOW
  });
  expect(next.newDevices).toEqual([]);
  expect(next.changed).toBe(false);
});

test("a row signed before the ledger is adopted silently on a slow first sync", () => {
  const review = reviewDeviceBaseline({
    baseline: baseline(),
    userId: USER,
    entries: [entry("local"), entry("pre-existing", { signedAt: "2026-11-27T18:00:00.000Z" })],
    localDeviceId: "local",
    now: NOW
  });

  expect(review.newDevices).toEqual([]);
  expect(review.baseline.deviceIds).toContain("pre-existing");
});

test("a backdated row is silent inside the window and announced after it", () => {
  const entries = [
    entry("local"),
    entry("backdated", { label: "Chrome on macOS", signedAt: "2026-11-01T09:00:00.000Z" })
  ];
  const inside = reviewDeviceBaseline({
    baseline: baseline(),
    userId: USER,
    entries,
    localDeviceId: "local",
    now: new Date(NOW.getTime() + DEVICE_BASELINE_GRACE_MS - 1)
  });
  expect(inside.newDevices).toEqual([]);

  const after = reviewDeviceBaseline({
    baseline: baseline(),
    userId: USER,
    entries,
    localDeviceId: "local",
    now: new Date(NOW.getTime() + DEVICE_BASELINE_GRACE_MS + 1)
  });
  expect(after.newDevices.map((device) => device.deviceId)).toEqual(["backdated"]);
  expect(after.baseline.deviceIds).toContain("backdated");
});

test("the local device and removed devices are never announced", () => {
  const review = reviewDeviceBaseline({
    baseline: baseline(),
    userId: USER,
    entries: [
      entry("local", { local: true, signedAt: "2026-11-29T09:00:00.000Z" }),
      entry("removed", {
        state: "revoked",
        signedAt: "2026-11-29T10:00:00.000Z",
        revokedAt: "2026-11-29T11:00:00.000Z"
      })
    ],
    localDeviceId: "local",
    now: NOW
  });

  expect(review.newDevices).toEqual([]);
  expect(review.baseline.deviceIds).toEqual(["local", "removed"]);
});

test("several new devices are returned newest first", () => {
  const review = reviewDeviceBaseline({
    baseline: baseline(),
    userId: USER,
    entries: [
      entry("older", { label: "Firefox on Windows", signedAt: "2026-11-29T08:00:00.000Z" }),
      entry("newer", { label: "Safari on iPhone", signedAt: "2026-11-30T08:00:00.000Z" })
    ],
    localDeviceId: "local",
    now: NOW
  });

  expect(review.newDevices.map((device) => device.deviceId)).toEqual(["newer", "older"]);
});

test("an unverified row is reported and never added to the ledger", () => {
  const review = reviewDeviceBaseline({
    baseline: baseline(),
    userId: USER,
    entries: [
      entry("local"),
      entry("tampered", {
        state: "unverified",
        signedAt: null,
        revokedAt: "2026-11-29T10:00:00.000Z"
      }),
      entry("", { state: "unverified", signedAt: null }),
      entry("", { state: "unverified", signedAt: null })
    ],
    localDeviceId: "local",
    now: NOW
  });

  expect(review.unverifiedDeviceIds).toEqual(["tampered", "unknown-device"]);
  expect(review.unverifiedCount).toBe(3);
  expect(review.newDevices).toEqual([]);
  expect(review.baseline.deviceIds).not.toContain("tampered");
});

test("stored ledgers are account-scoped and merged across tabs", async () => {
  const values = memoryValues();
  await saveDeviceBaseline(values, baseline({ deviceIds: ["local", "one"] }));

  const loaded = await loadDeviceBaseline(values, USER);
  expect(loaded?.deviceIds).toEqual(["local", "one"]);
  expect(await loadDeviceBaseline(values, "account-b")).toBeNull();

  // A second tab that has not seen "one" must not erase it.
  await saveDeviceBaseline(
    values,
    baseline({
      deviceIds: ["local", "two"],
      initializedAt: "2026-11-29T12:00:00.000Z"
    })
  );
  const merged = await loadDeviceBaseline(values, USER);
  expect(merged?.deviceIds).toEqual(["local", "one", "two"]);
  // The later threshold wins: the narrower silent window for a backdated row.
  expect(merged?.initializedAt).toBe("2026-11-29T12:00:00.000Z");
  expect(values.values.has(deviceBaselineStorageKey(USER))).toBe(true);
});
