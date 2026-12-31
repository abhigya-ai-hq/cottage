import { useEffect, useMemo, useRef, useState } from "react";
import type { PlatformRealm } from "@/platform/platform";
import type { PlatformType } from "@/utils/platform";
import type { DeviceRowIdentity } from "./device";
import type { NativePlatform } from "./deviceLabel";
import { setNativeDeviceModel } from "./deviceLabel";
import {
  NO_NATIVE_DEVICE_IDENTITY,
  deriveAccountMachineId,
  readNativeDeviceIdentity,
  type NativeDeviceIdentity,
  type ReadNativeDeviceIdentityOptions
} from "./deviceIdentity";

export type ReadDeviceNativeIdentity = (
  options?: ReadNativeDeviceIdentityOptions
) => Promise<NativeDeviceIdentity>;

/** Maps a shell realm (and desktop OS, when relevant) to a native platform label. */
export function nativeIdentityPlatformFor(
  realm: PlatformRealm,
  desktopType: PlatformType | null
): NativePlatform | null {
  if (realm === "ios") return "ios";
  if (realm === "android") return "android";
  if (realm !== "desktop") return null;
  return desktopType === "macos" || desktopType === "windows" || desktopType === "linux"
    ? desktopType
    : null;
}

export interface UseDeviceNativeIdentityInput {
  readonly realm: PlatformRealm;
  readonly desktopType: PlatformType | null;
  readonly accountSecret: Uint8Array | null;
  /** Injectable for tests; defaults to the native Tauri command wrapper. */
  readonly read?: ReadDeviceNativeIdentity;
}

export interface DeviceNativeIdentityState {
  readonly nativeIdentityPlatform: NativePlatform | null;
  /** Bumped when the native model label becomes available or changes. */
  readonly deviceLabelVersion: number;
  /** Opaque account-scoped identity for this install, never the raw OS id. */
  readonly deviceIdentity: DeviceRowIdentity | null;
}

/**
 * Reads the local native identity once on native shells, applies the model
 * label, and derives the account-scoped machine id for the device row.
 *
 * Web and unresolved shells never call the native command and return no
 * identity. The raw machine id never leaves this hook.
 */
export function useDeviceNativeIdentity(
  input: UseDeviceNativeIdentityInput
): DeviceNativeIdentityState {
  const { realm, desktopType, accountSecret } = input;
  const readRef = useRef<ReadDeviceNativeIdentity>(input.read ?? readNativeDeviceIdentity);
  readRef.current = input.read ?? readNativeDeviceIdentity;
  const nativeIdentityPlatform = useMemo(
    () => nativeIdentityPlatformFor(realm, desktopType),
    [realm, desktopType]
  );
  const [nativeIdentity, setNativeIdentity] =
    useState<NativeDeviceIdentity>(NO_NATIVE_DEVICE_IDENTITY);
  const [deviceLabelVersion, setDeviceLabelVersion] = useState(0);

  useEffect(() => {
    if (nativeIdentityPlatform === null) {
      setNativeIdentity(NO_NATIVE_DEVICE_IDENTITY);
      return;
    }
    let cancelled = false;
    void readRef
      .current({ isNative: true })
      .then((identity) => {
        if (cancelled) return;
        setNativeIdentity(identity);
        if (identity.model !== null) {
          setNativeDeviceModel(identity.model);
          setDeviceLabelVersion((version) => version + 1);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setNativeIdentity(NO_NATIVE_DEVICE_IDENTITY);
      });
    return () => {
      cancelled = true;
    };
  }, [nativeIdentityPlatform]);

  const accountMachineId = useMemo(
    () =>
      accountSecret === null
        ? null
        : deriveAccountMachineId(accountSecret, nativeIdentity.machineId),
    [accountSecret, nativeIdentity.machineId]
  );
  const deviceIdentity = useMemo<DeviceRowIdentity | null>(() => {
    if (realm === "web") return { machineId: null, platform: "web" };
    return nativeIdentityPlatform === null
      ? null
      : { machineId: accountMachineId, platform: nativeIdentityPlatform };
  }, [accountMachineId, nativeIdentityPlatform, realm]);

  return { nativeIdentityPlatform, deviceLabelVersion, deviceIdentity };
}
