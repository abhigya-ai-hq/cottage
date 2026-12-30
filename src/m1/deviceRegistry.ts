/**
 * The devices screen's read model.
 *
 * `GET /api/devices` is the authority for which devices exist and whether one
 * is removed. The synced Evolu rows are only a display cache: they can supply a
 * label, never existence and never a revocation. A server-only device (a
 * certificate was minted before its synced row arrived) therefore still
 * appears, and a stale cache row cannot hide a removal.
 *
 * The registry contract has no activity field. A cached row's `updatedAt` is
 * not shown as "last seen": it is null for insert-only rows, and when it is set
 * it only means some peer rewrote the row, which any device with the write key
 * can do. A security screen must not present that as activity.
 */

import type { DeviceListResult, DeviceSummary } from "@/ports/devices";
import type { DeviceTableEntry } from "./device";
import { DEVICE_LABEL_MAX_LENGTH } from "./deviceLabel";
/** One merged row: server truth plus optional local display metadata. */
export interface RegistryDeviceRow {
  readonly deviceId: string;
  readonly state: "active" | "revoked";
  /** Registry creation time, when the server reported a valid one. */
  readonly addedAt: string | null;
  /** Registry removal time; set only for a revoked row. */
  readonly revokedAt: string | null;
  /** Cached self-written label, never evidence that a device is what it says. */
  readonly label: string | null;
  /** Cached self-written platform; display metadata only. */
  readonly platform?: string | null;
  /** True for the install rendering the list. */
  readonly local: boolean;
}

/** The server list is the only method this screen needs. */
export interface DeviceRegistryPort {
  list(): Promise<DeviceListResult>;
}

function dedupeServer(server: readonly DeviceSummary[]): readonly DeviceSummary[] {
  const byId = new Map<string, DeviceSummary>();
  for (const device of server) {
    const existing = byId.get(device.deviceId);
    if (existing === undefined) {
      byId.set(device.deviceId, device);
      continue;
    }
    // A duplicate that carries a revocation wins: removal is monotonic in the
    // registry, and a later listing must not bring a removed device back.
    byId.set(device.deviceId, {
      ...existing,
      createdAt: existing.createdAt ?? device.createdAt,
      revokedAt: existing.revokedAt ?? device.revokedAt
    });
  }
  return [...byId.values()];
}

/**
 * Merges the registry with the local cache. Cache rows that the server does not
 * list are ignored: they may be stale, or written by a compromised device.
 * Cache rows that failed credential verification contribute nothing.
 *
 * Two session-scoped facts survive a lagging server:
 *   - `recentlyRemoved` keeps a device this browser just removed in the Removed
 *     group until the registry reports `revokedAt`. A successful DELETE must
 *     never flip back to Active on the follow-up read.
 *   - `currentDeviceIds` marks a device the server refused to remove because it
 *     is this install. The local key may be absent or corrupt, so the refusal is
 *     the only proof the client has.
 */
export function mergeRegistryDevices(input: {
  readonly server: readonly DeviceSummary[];
  readonly cache: readonly DeviceTableEntry[] | null;
  readonly localDeviceId: string | null;
  readonly recentlyRemoved?: ReadonlyMap<string, string>;
  readonly currentDeviceIds?: readonly string[];
}): readonly RegistryDeviceRow[] {
  const cacheById = new Map<string, DeviceTableEntry>();
  for (const entry of input.cache ?? []) {
    if (entry.state === "unverified") continue;
    if (entry.deviceId === "" || cacheById.has(entry.deviceId)) continue;
    cacheById.set(entry.deviceId, entry);
  }

  const currentDeviceIds = new Set(input.currentDeviceIds ?? []);
  const rows = dedupeServer(input.server).map((device): RegistryDeviceRow => {
    const cached = cacheById.get(device.deviceId);
    const label = cached?.label?.trim() ?? "";
    const platform = cached?.platform?.trim() ?? "";
    const removedHere = input.recentlyRemoved?.get(device.deviceId) ?? null;
    const revokedAt = device.revokedAt ?? removedHere;
    return {
      deviceId: device.deviceId,
      state: revokedAt === null ? "active" : "revoked",
      addedAt: device.createdAt,
      revokedAt,
      label: label === "" ? null : label.slice(0, DEVICE_LABEL_MAX_LENGTH),
      ...(platform === "" ? {} : { platform }),
      local: device.deviceId === input.localDeviceId || currentDeviceIds.has(device.deviceId)
    };
  });

  return rows.sort((left, right) => {
    const leftActive = left.state === "active";
    const rightActive = right.state === "active";
    if (leftActive !== rightActive) return leftActive ? -1 : 1;
    const leftAt = Date.parse(left.revokedAt ?? left.addedAt ?? "");
    const rightAt = Date.parse(right.revokedAt ?? right.addedAt ?? "");
    return (rightAt || 0) - (leftAt || 0) || left.deviceId.localeCompare(right.deviceId);
  });
}
