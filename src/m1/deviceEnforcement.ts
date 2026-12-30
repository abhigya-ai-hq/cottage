/**
 * Resolves whether removal is enforced on this account's relays.
 *
 * The certificate response is the only authority for the copy: `optional` is
 * audit-only and must never be described as enforcement. A page that offers
 * removal therefore asks the certificate service for a fresh certificate and
 * reads its `enforced` flag, rather than inferring it from configuration.
 *
 * A refusal is not a failure: `device_revoked` means this install was removed,
 * and every other outcome keeps the pre-enforcement copy, which never claims
 * more than the client can prove.
 */

import { DeviceCertError, type DeviceCertPort } from "@/ports/deviceCert";
import { createWebDeviceCertClient } from "@/adapters/web/deviceCert";
import {
  createAccountSecretStore,
  createIndexedDbAccountSecretKeyValueStore,
  type AccountSecretKeyValueStore
} from "./accountSecretStore";
import { ensureDeviceCert } from "./deviceCert";
import { base64UrlDecode } from "./device";
import { createM1Owner } from "./owner";

export interface DeviceEnforcementRead {
  readonly enforced: boolean;
  /** True when the certificate service says this install was removed. */
  readonly revoked: boolean;
}

export interface DeviceEnforcementPort {
  read(input: { readonly userId: string }): Promise<DeviceEnforcementRead>;
}

const NOT_ENFORCED: DeviceEnforcementRead = { enforced: false, revoked: false };

/**
 * Reads the certificate policy with injectable storage and transport, so the
 * device screen can be tested without IndexedDB or a network.
 */
export async function readDeviceEnforcement(input: {
  readonly userId: string;
  readonly values: AccountSecretKeyValueStore;
  readonly certPort: DeviceCertPort;
}): Promise<DeviceEnforcementRead> {
  try {
    const store = createAccountSecretStore(input.values, input.userId);
    const record = await store.load();
    if (record === null) return NOT_ENFORCED;
    const accountSecret = base64UrlDecode(record.accountSecret, 32);
    const ownerId = createM1Owner(accountSecret).id;
    const cert = await ensureDeviceCert({
      userId: input.userId,
      ownerId,
      accountSecret,
      values: input.values,
      port: input.certPort,
      forceRefresh: true
    });
    return { enforced: cert.enforced === true, revoked: false };
  } catch (error) {
    return {
      enforced: false,
      revoked: error instanceof DeviceCertError && error.code === "device_revoked"
    };
  }
}

/** The web page's default: the account-scoped IndexedDB store and same-origin route. */
export const webDeviceEnforcement: DeviceEnforcementPort = {
  read: async ({ userId }) => {
    let values: AccountSecretKeyValueStore;
    try {
      values = createIndexedDbAccountSecretKeyValueStore();
    } catch {
      return NOT_ENFORCED;
    }
    return readDeviceEnforcement({ userId, values, certPort: createWebDeviceCertClient() });
  }
};
