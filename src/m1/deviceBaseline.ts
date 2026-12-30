/**
 * Per-install baseline of verified device ids.
 *
 * The synced device table is the only place another device can announce
 * itself. Nothing pushes that event: a device that was linked while this one
 * was closed is discovered by the next query read. This module keeps the set
 * of ids this install has already accounted for, so the first read that sees a
 * new verified id can raise one notice instead of every reload raising it
 * again.
 *
 * The baseline lives beside the Account Secret in the same IndexedDB store,
 * under its own account-scoped key. It is a local detection ledger, not a
 * credential: it never leaves the device and grants nothing.
 */

import type { DeviceKeyValueStore, DeviceTableEntry } from "./device";

export const DEVICE_BASELINE_VERSION = 1;
export const DEVICE_BASELINE_KEY_PREFIX = "deviceBaseline:";
/**
 * How long after the ledger is created a row signed before it may still be
 * adopted without a notice. This covers the initial sync of a fresh install,
 * which can deliver pre-existing rows after the first local read. It is
 * deliberately short: once it has passed, an unseen row is announced even when
 * its self-reported `signedAt` is backdated, so a peer cannot hide a new
 * device by choosing an old timestamp.
 */
export const DEVICE_BASELINE_GRACE_MS = 10 * 60 * 1000;

export interface DeviceBaseline {
  readonly version: typeof DEVICE_BASELINE_VERSION;
  /** Account this ledger belongs to. A foreign record is ignored. */
  readonly userId: string;
  /**
   * When this install first started accounting for the device table. For a
   * short window after this instant, a row signed at or before it is adopted
   * silently, so a fresh install or a slow first sync cannot present every
   * existing device as newly linked. After that window, an unseen row is
   * announced even if its `signedAt` claims to be older.
   */
  readonly initializedAt: string;
  /** Verified device ids already accounted for, including removed ones. */
  readonly deviceIds: readonly string[];
}

export interface LinkedDevice {
  readonly deviceId: string;
  readonly label: string | null;
  readonly signedAt: string | null;
}

export interface DeviceBaselineReview {
  readonly baseline: DeviceBaseline;
  /** Verified devices that appeared after the ledger was established. */
  readonly newDevices: readonly LinkedDevice[];
  /** Ids whose credential did not verify. Never added to the ledger. */
  readonly unverifiedDeviceIds: readonly string[];
  /** Raw count of unverified rows, before ids are deduped for the signature. */
  readonly unverifiedCount: number;
  /** True when the caller should persist the returned baseline. */
  readonly changed: boolean;
}

export function deviceBaselineStorageKey(userId: string): string {
  return `${DEVICE_BASELINE_KEY_PREFIX}${userId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

/**
 * Parses a stored ledger. Anything malformed is treated as absent, which makes
 * the next review a silent first run rather than a burst of false notices.
 * The account id inside the record is checked as well as the key, so a record
 * moved between accounts is ignored.
 */
export function parseDeviceBaseline(value: unknown, userId: string): DeviceBaseline | null {
  if (!isRecord(value)) return null;
  if (value.version !== DEVICE_BASELINE_VERSION) return null;
  if (value.userId !== userId) return null;
  if (!isIsoTimestamp(value.initializedAt)) return null;
  if (!Array.isArray(value.deviceIds)) return null;
  const deviceIds = new Set<string>();
  for (const id of value.deviceIds) {
    if (typeof id !== "string" || id === "" || id.length > 256) return null;
    deviceIds.add(id);
  }
  return {
    version: DEVICE_BASELINE_VERSION,
    userId,
    initializedAt: value.initializedAt,
    deviceIds: [...deviceIds].sort()
  };
}

export async function loadDeviceBaseline(
  store: DeviceKeyValueStore,
  userId: string
): Promise<DeviceBaseline | null> {
  try {
    return parseDeviceBaseline(await store.get(deviceBaselineStorageKey(userId)), userId);
  } catch {
    return null;
  }
}

/**
 * Writes the ledger, first merging any ids another tab already recorded.
 *
 * Two tabs of one install share this key. Without the merge, a slower tab could
 * overwrite a newer tab's set and make the same device announce itself again.
 * The earliest initialization time wins, because it is the more conservative
 * threshold for adopting rows that predate the ledger.
 */
export async function saveDeviceBaseline(
  store: DeviceKeyValueStore,
  baseline: DeviceBaseline
): Promise<void> {
  let next = baseline;
  try {
    const current = parseDeviceBaseline(
      await store.get(deviceBaselineStorageKey(baseline.userId)),
      baseline.userId
    );
    if (current !== null) {
      const ids = new Set(current.deviceIds);
      for (const id of baseline.deviceIds) ids.add(id);
      next = {
        ...baseline,
        // The later creation time is the narrower grace window. Two tabs that
        // initialize at different moments must not extend the window in which
        // a backdated row can hide.
        initializedAt:
          current.initializedAt > baseline.initializedAt
            ? current.initializedAt
            : baseline.initializedAt,
        deviceIds: [...ids].sort()
      };
    }
  } catch {
    // A failed read still lets the caller write what it knows.
  }
  await store.set(deviceBaselineStorageKey(next.userId), next);
}

function byNewest(left: LinkedDevice, right: LinkedDevice): number {
  const leftAt = left.signedAt === null ? 0 : Date.parse(left.signedAt);
  const rightAt = right.signedAt === null ? 0 : Date.parse(right.signedAt);
  return (rightAt || 0) - (leftAt || 0) || left.deviceId.localeCompare(right.deviceId);
}

/**
 * Compares one verified snapshot with the ledger.
 *
 * The first snapshot establishes the ledger and raises nothing: a device that
 * upgrades into this feature already had rows, and a fresh install syncs the
 * older ones after its first read. For `DEVICE_BASELINE_GRACE_MS` after that
 * snapshot, an unseen row signed at or before `initializedAt` is adopted
 * silently so the initial sync settles. After the window, an unseen id is
 * announced regardless of `signedAt`: the timestamp is chosen by the device
 * that signed the credential, and a peer with the Account Secret could
 * otherwise backdate a new device out of the notice.
 *
 * Clock skew can still make a genuinely old row look new. That is the safe
 * direction for a security notice: the device is listed on the Devices page
 * either way.
 */
export function reviewDeviceBaseline(input: {
  readonly baseline: DeviceBaseline | null;
  readonly userId: string;
  readonly entries: readonly DeviceTableEntry[];
  readonly localDeviceId: string | null;
  readonly now: Date;
}): DeviceBaselineReview {
  const firstRun = input.baseline === null;
  const initializedAt = input.baseline?.initializedAt ?? input.now.toISOString();
  const initializedAtMs = Date.parse(initializedAt);
  const withinInitialSync =
    Number.isFinite(initializedAtMs) &&
    input.now.getTime() <= initializedAtMs + DEVICE_BASELINE_GRACE_MS;
  const known = new Set(input.baseline?.deviceIds ?? []);
  let changed = firstRun;
  const newDevices: LinkedDevice[] = [];
  const unverifiedDeviceIds = new Set<string>();
  let unverifiedCount = 0;

  const adopt = (deviceId: string): boolean => {
    if (deviceId === "" || known.has(deviceId)) return false;
    known.add(deviceId);
    changed = true;
    return true;
  };

  if (input.localDeviceId !== null) adopt(input.localDeviceId);

  for (const entry of input.entries) {
    if (entry.state === "unverified") {
      unverifiedCount += 1;
      unverifiedDeviceIds.add(entry.deviceId === "" ? "unknown-device" : entry.deviceId);
      continue;
    }
    const deviceId = entry.deviceId;
    if (deviceId === "") continue;
    const unseen = !known.has(deviceId);
    if (!unseen) continue;

    // A pre-existing row is adopted silently only while the initial-sync
    // window is open. Afterwards an old `signedAt` buys no silence: it is
    // self-reported by the device that signed the credential.
    const olderThanLedger =
      withinInitialSync &&
      entry.signedAt !== null &&
      Number.isFinite(Date.parse(entry.signedAt)) &&
      Date.parse(entry.signedAt) <= Date.parse(initializedAt);
    if (
      !firstRun &&
      entry.state === "active" &&
      deviceId !== input.localDeviceId &&
      !olderThanLedger
    ) {
      newDevices.push({ deviceId, label: entry.label ?? null, signedAt: entry.signedAt });
    }
    adopt(deviceId);
  }

  return {
    baseline: {
      version: DEVICE_BASELINE_VERSION,
      userId: input.userId,
      initializedAt,
      deviceIds: [...known].sort()
    },
    newDevices: newDevices.sort(byNewest),
    unverifiedDeviceIds: [...unverifiedDeviceIds].sort(),
    unverifiedCount,
    changed
  };
}

/**
 * The short date a notice names, matching the Devices page ("12 Nov"). A
 * missing or unreadable timestamp is reported as unknown instead of today.
 */
const LINKED_DATE_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "short"
});

export function formatLinkedDate(value: string | null): string | null {
  if (value === null) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return LINKED_DATE_FORMATTER.format(date);
  } catch {
    return null;
  }
}
