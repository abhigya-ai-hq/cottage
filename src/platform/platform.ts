/**
 * The composition root's platform, narrowly defined.
 *
 * This is not a second capability matrix: `capabilities.ts` stays the contract
 * and the source of truth for what a realm ships. This module only picks the
 * realm's adapter at startup, where platform detection is guaranteed to have
 * run (`waitForPlatform` in `main.tsx`).
 */

import type { DeviceActionsPort } from "@/ports/deviceActions";
import type { FilePort } from "@/ports/file";
import type { DeviceSessionsPort } from "@/ports/sessions";
import { isNativeWebview } from "@/m1/nativeUrls";
import { isAndroid, isIOS, isTauriDesktop, isTauriMobile } from "@/utils/platform";
import { capabilityFor, type Feature, type Realm } from "./capabilities";
import { nativeDeviceActionsPort, unavailableDeviceActionsPort } from "./devicePorts";
import {
  androidChromePort,
  desktopChromePort,
  iosChromePort,
  nullChromePort,
  webChromePort,
  type ChromePort
} from "./chromePorts";
import {
  androidFilePort,
  desktopFilePort,
  iosFilePort,
  nullFilePort,
  webFilePort
} from "./filePorts";
import { createNativeSessionPort, createNullSessionPort } from "./sessionPorts";

/** The four realms the M1 surface ships on, plus a fail-closed non-realm. */
export type PlatformRealm = "web" | "desktop" | "ios" | "android" | "unsupported";

/**
 * The ports a surface receives. `file` and `chrome` are mechanisms the
 * composition root resolves once; a feature never picks one itself.
 */
export interface Platform {
  readonly realm: PlatformRealm;
  readonly file: FilePort;
  readonly chrome: ChromePort;
  readonly sessions: DeviceSessionsPort;
  readonly deviceActions: DeviceActionsPort;
}

/**
 * The contract's realm for a running platform. A shell this tree does not offer
 * has no contract realm: every capability is unreachable, and callers must not
 * infer one from another realm's cells.
 */
export function contractRealm(realm: PlatformRealm): Realm | null {
  return realm === "unsupported" ? null : realm;
}

/** Whether this running platform offers the settings devices row. */
export function canManageDevicesFor(realm: PlatformRealm): boolean {
  const contract = contractRealm(realm);
  return contract !== null && capabilityFor("canManageDevices", contract).state === "baseline";
}

/** Whether the native session list is available on this running platform. */
export function canManageSessionsFor(realm: PlatformRealm): boolean {
  const contract = contractRealm(realm);
  return contract !== null && capabilityFor("sessions.manage", contract).state === "baseline";
}

/**
 * Every capability row a device action belongs to. A realm ships the actions
 * when at least one row is not `absent`; the entry control is drawn from this
 * answer, so a browser never shows a control for a phone it can't reach.
 */
const DEVICE_ACTION_FEATURES: readonly Feature[] = [
  "device.remind",
  "device.reach",
  "device.agenda",
  "device.navigate",
  "device.share",
  "device.control",
  "device.status",
  "device.pay"
];

/** Whether this running platform offers any device action at all. */
export function hasDeviceActionsFor(realm: PlatformRealm): boolean {
  const contract = contractRealm(realm);
  if (contract === null) return false;
  return DEVICE_ACTION_FEATURES.some(
    (feature) => capabilityFor(feature, contract).state !== "absent"
  );
}

/** The detectors, injectable so a test can describe a realm without a webview. */
export interface PlatformDetection {
  isTauriMobile(): boolean;
  isTauriDesktop(): boolean;
  isIOS(): boolean;
  isAndroid(): boolean;
  isNativeWebview(): boolean;
}

const detectedPlatform: PlatformDetection = {
  isTauriMobile,
  isTauriDesktop,
  isIOS,
  isAndroid,
  isNativeWebview
};

const nullSessions = createNullSessionPort();

const PLATFORMS: Readonly<Record<PlatformRealm, Platform>> = Object.freeze({
  web: Object.freeze({
    realm: "web" as const,
    file: webFilePort,
    chrome: webChromePort,
    sessions: nullSessions,
    deviceActions: unavailableDeviceActionsPort
  }),
  desktop: Object.freeze({
    realm: "desktop" as const,
    file: desktopFilePort,
    chrome: desktopChromePort,
    sessions: createNativeSessionPort(),
    deviceActions: unavailableDeviceActionsPort
  }),
  ios: Object.freeze({
    realm: "ios" as const,
    file: iosFilePort,
    chrome: iosChromePort,
    sessions: createNativeSessionPort(),
    deviceActions: nativeDeviceActionsPort
  }),
  android: Object.freeze({
    realm: "android" as const,
    file: androidFilePort,
    chrome: androidChromePort,
    sessions: createNativeSessionPort(),
    deviceActions: nativeDeviceActionsPort
  }),
  unsupported: Object.freeze({
    realm: "unsupported" as const,
    file: nullFilePort,
    chrome: nullChromePort,
    sessions: nullSessions,
    deviceActions: unavailableDeviceActionsPort
  })
});

/**
 * The platform this process is running on.
 *
 * Detection throws before its one-time initialization (Storybook, tests, a
 * module evaluated early). A native webview whose realm is unresolved gets the
 * fail-closed port, never the browser mechanism: reporting a download on a
 * realm the matrix calls absent would be a lie. Only a confirmed browser gets
 * the web adapter.
 */
export function createPlatform(detection: PlatformDetection = detectedPlatform): Platform {
  try {
    if (detection.isTauriMobile() && detection.isIOS()) return PLATFORMS.ios;
    if (detection.isTauriMobile() && detection.isAndroid()) return PLATFORMS.android;
    if (detection.isTauriDesktop()) return PLATFORMS.desktop;
    // A mobile shell this tree does not ship (or a mobile detector that only
    // knows its platform name) stays fail-closed.
    if (detection.isTauriMobile() || detection.isAndroid()) return PLATFORMS.unsupported;
  } catch {
    // Detection has not run in this process.
  }

  try {
    if (detection.isNativeWebview()) return PLATFORMS.unsupported;
  } catch {
    // The marker check failed; fall through to the browser.
  }

  return PLATFORMS.web;
}
