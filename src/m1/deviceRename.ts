/**
 * Device naming: validation and the synced `device.label` write.
 *
 * `device.label` already syncs with the device row. A rename validates the
 * label, finds the live row by device id, and updates only the `label` column
 * so a concurrent change to another column is not clobbered. The local stored
 * device key keeps its original self-written label: display reads the Evolu
 * row, so no key rewrite is needed.
 */

import { NonEmptyTrimmedString100 } from "@evolu/common";
import {
  createAccountSecretStore,
  createIndexedDbAccountSecretKeyValueStore,
  type AccountSecretKeyValueStore
} from "./accountSecretStore";
import { M1_RELAY_CONFIG_ERROR, M1_RELAY_TARGETS, M1_RELAY_WS_URLS, m1RelaysReady } from "./config";
import { base64UrlDecode, DeviceCredentialError } from "./device";
import { createDeviceCertStore, parseDeviceCertClaims } from "./deviceCert";
import { buildRelayUrl } from "./deviceCertUrl";
import { acquireM1EvoluRuntime } from "./evoluRuntime";
import { allDevicesQuery, type DeviceRow, type M1Evolu } from "./evoluSchema";
import { createM1Owner } from "./owner";

/** Longest device label the rename flow accepts, counted in code points. */
export const DEVICE_RENAME_MAX_LENGTH = 100;

export type DeviceLabelValidation =
  | { readonly ok: true; readonly label: string }
  | { readonly ok: false; readonly reason: "empty" | "too_long" };

/**
 * Trims and checks a user-authored device label. Length is counted in Unicode
 * code points, so a surrogate pair at the boundary is never split.
 */
export function validateDeviceLabel(input: string): DeviceLabelValidation {
  const label = input.trim();
  if (label === "") return { ok: false, reason: "empty" };
  if (Array.from(label).length > DEVICE_RENAME_MAX_LENGTH) {
    return { ok: false, reason: "too_long" };
  }
  return { ok: true, label };
}

function isDeleted(value: boolean | number | null): boolean {
  return value === 1 || value === true;
}

/**
 * Updates the live device row's synced `label` column.
 *
 * Refuses an invalid label before touching Evolu. A missing row, an invalid
 * schema value, or a failed write rejects with
 * `DeviceCredentialError("unavailable")`.
 */
export async function renameDevice(
  evolu: Pick<M1Evolu, "loadQuery" | "update">,
  deviceId: string,
  label: string
): Promise<void> {
  const validation = validateDeviceLabel(label);
  if (!validation.ok) {
    throw new Error(
      validation.reason === "empty"
        ? "A device name cannot be empty."
        : `A device name cannot be longer than ${DEVICE_RENAME_MAX_LENGTH} characters.`
    );
  }

  let rows: readonly DeviceRow[];
  try {
    rows = await evolu.loadQuery(allDevicesQuery);
  } catch {
    throw new DeviceCredentialError("unavailable", "The device table is unavailable.");
  }

  const row = rows.find(
    (candidate) => !isDeleted(candidate.isDeleted) && candidate.deviceId === deviceId
  );
  if (row === undefined) {
    throw new DeviceCredentialError("unavailable", "That device is not in the device table.");
  }

  let value: NonNullable<DeviceRow["label"]>;
  try {
    value = NonEmptyTrimmedString100.orThrow(validation.label);
  } catch {
    throw new DeviceCredentialError("unavailable", "The device name is not valid for storage.");
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (): void => {
      if (settled) return;
      settled = true;
      reject(new DeviceCredentialError("unavailable", "The device name could not be saved."));
    };
    try {
      evolu.update(
        "device",
        { id: row.id, label: value },
        {
          onSuccess: () => {
            if (settled) return;
            settled = true;
            resolve();
          },
          onError: fail
        }
      );
    } catch {
      fail();
    }
  });
}

export interface LocalDeviceRenameInput {
  readonly userId: string;
  readonly deviceId: string;
  readonly label: string;
}

/** Injection points for the local rename write, so its transport is testable. */
export interface LocalDeviceRenameDeps {
  readonly values?: AccountSecretKeyValueStore;
  readonly acquireRuntime?: typeof acquireM1EvoluRuntime;
  readonly relayWsUrls?: readonly string[];
}

/**
 * Builds one certified URL per relay base from the certificate already on
 * disk, never minting a new one. Anything unusable degrades to local-only.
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

/**
 * The UI's default rename path. Opens the account's Evolu runtime through the
 * same cached certificate the shell uses, writes the label, and releases the
 * runtime. Throws `DeviceCredentialError("unavailable")` when the account key
 * is missing or the write fails.
 */
export async function renameLocalDevice(
  input: LocalDeviceRenameInput,
  deps: LocalDeviceRenameDeps = {}
): Promise<void> {
  const values = deps.values ?? createIndexedDbAccountSecretKeyValueStore();
  const record = await createAccountSecretStore(values, input.userId).load();
  if (record === null) {
    throw new DeviceCredentialError("unavailable", "The account key is not available.");
  }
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
  const acquireRuntime = deps.acquireRuntime ?? acquireM1EvoluRuntime;
  const acquired = await acquireRuntime(appOwner, relayUrls);
  try {
    await renameDevice(acquired.runtime.evolu, input.deviceId, input.label);
  } finally {
    acquired.release();
  }
}
