/**
 * Device removal, in the order the contract requires.
 *
 * The server registry is the authority, so `DELETE /api/devices/:deviceId`
 * happens first. Only a success writes the synced Evolu `revokedAt` row, and
 * that write is a display cache: a failure to write it does not turn a real
 * removal into a failed one, and a failed removal never marks the row.
 *
 * The cache write never mints a certificate. It reuses the one already stored
 * for this account, so the relay URL (and therefore the runtime's transport
 * key) is the one the shell is using and the row is written through the shell
 * runtime. With no usable certificate it writes through a transport-less
 * runtime: local-only, never against the bare configured URLs.
 */

import { createWebDevicesClient } from "@/adapters/web/devices";
import type { DeviceRemoveResult, DevicesPort } from "@/ports/devices";
import { M1_RELAY_CONFIG_ERROR, M1_RELAY_TARGETS, M1_RELAY_WS_URLS, m1RelaysReady } from "./config";
import {
  createAccountSecretStore,
  createIndexedDbAccountSecretKeyValueStore,
  type AccountSecretKeyValueStore
} from "./accountSecretStore";
import { createDeviceCertStore, parseDeviceCertClaims } from "./deviceCert";
import { buildRelayUrl } from "./deviceCertUrl";
import { base64UrlDecode, revokeDeviceRow } from "./device";
import { acquireM1EvoluRuntime } from "./evoluRuntime";
import { createM1Owner } from "./owner";

export interface DeviceRemovalInput {
  readonly userId: string;
  readonly deviceId: string;
}

export interface DeviceRemovalPort {
  /** Removes the device from the account's registry; throws only on a bug. */
  remove(input: DeviceRemovalInput): Promise<DeviceRemoveResult>;
}

export interface DeviceRemovalCacheInput extends DeviceRemovalInput {
  readonly revokedAt: string | null;
}

/** Injection points for the cache write, so its transport is testable. */
export interface DeviceRemovalCacheDeps {
  readonly values?: AccountSecretKeyValueStore;
  readonly acquireRuntime?: typeof acquireM1EvoluRuntime;
  /** Relay bases; omitted uses the configured ones when this build has them. */
  readonly relayWsUrls?: readonly string[];
}

/**
 * Builds one certified URL per relay base from the certificate already on
 * disk. It never asks the auth service for a new one: a mint would rotate the
 * certificate, change the runtime's transport key, and can open a second
 * runtime while the shell's still has users. Anything unusable (no cache, a
 * failed read, another owner's certificate, or an expired one) degrades to an
 * empty list, which is local-only and never a bare URL.
 */
async function cachedRelayUrls(input: {
  readonly userId: string;
  readonly ownerId: string;
  readonly values: AccountSecretKeyValueStore;
  readonly bases: readonly string[];
}): Promise<string[]> {
  if (input.bases.length === 0) return [];
  try {
    const record = await createDeviceCertStore(input.values, input.userId).load();
    if (record === null) return [];
    const claims = parseDeviceCertClaims(record.cert);
    if (claims === null || claims.ownerId !== input.ownerId) return [];
    // The signed payload, not the stored mirror, decides whether it is live.
    if (claims.notAfter <= Math.floor(Date.now() / 1000)) return [];
    return input.bases.flatMap((base) => {
      try {
        return [buildRelayUrl(base, record.cert)];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

/** Writes the synced row for a removal the server already confirmed. */
export async function writeRemovalCache(
  input: DeviceRemovalCacheInput,
  deps: DeviceRemovalCacheDeps = {}
): Promise<void> {
  const values = deps.values ?? createIndexedDbAccountSecretKeyValueStore();
  const record = await createAccountSecretStore(values, input.userId).load();
  if (record === null) return;

  const accountSecret = base64UrlDecode(record.accountSecret, 32);
  const appOwner = createM1Owner(accountSecret);
  const bases =
    deps.relayWsUrls ??
    (M1_RELAY_CONFIG_ERROR === null && m1RelaysReady(M1_RELAY_TARGETS) ? M1_RELAY_WS_URLS : []);
  const relayUrls = await cachedRelayUrls({
    userId: input.userId,
    ownerId: appOwner.id,
    values,
    bases
  });
  // Reusing the cached certificate keeps the transport key equal to the
  // shell's, which is what makes this share the shell runtime. With no cached
  // certificate the key is empty instead, so this opens a distinct local-only
  // runtime and can leave the shell's runtime running alongside it while it
  // still has users.
  const acquireRuntime = deps.acquireRuntime ?? acquireM1EvoluRuntime;
  const acquired = await acquireRuntime(appOwner, relayUrls);
  try {
    await revokeDeviceRow({
      evolu: acquired.runtime.evolu,
      deviceId: input.deviceId,
      ...(input.revokedAt === null ? {} : { revokedAt: new Date(input.revokedAt) })
    });
  } finally {
    acquired.release();
  }
}

/**
 * The page's default. `list()` fills in the recorded time when the removal
 * response omits it; a failure there leaves the row's own timestamp to be
 * written by `revokeDeviceRow`.
 */
export function createDeviceRemovalPort(
  input: {
    readonly devices?: DevicesPort;
    readonly cache?: (input: DeviceRemovalCacheInput) => Promise<void>;
  } = {}
): DeviceRemovalPort {
  const devices = input.devices ?? createWebDevicesClient();
  const cache = input.cache ?? writeRemovalCache;

  return {
    async remove({ userId, deviceId }): Promise<DeviceRemoveResult> {
      const result = await devices.remove(deviceId);
      if (result.kind !== "removed") return result;

      let revokedAt = result.revokedAt;
      if (revokedAt === null) {
        const list = await devices.list();
        if (list.kind === "ok") {
          revokedAt =
            list.devices.find((device) => device.deviceId === deviceId)?.revokedAt ?? null;
        }
      }

      try {
        await cache({ userId, deviceId, revokedAt });
      } catch {
        // The registry already recorded the removal. A cache write that fails
        // is repaired by the next sync and must not be reported as a failure.
      }
      return { ...result, revokedAt };
    }
  };
}
