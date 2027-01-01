/**
 * Coarse device labels derived from a user agent.
 *
 * The raw UA is a parsing detail: the UI, and the device row an install writes
 * about itself, only ever receive a short label such as "Chrome on macOS". The
 * parser lives here so the sessions page and the device table share one copy.
 */

import { getPlatformType, hasTauriRuntime, type PlatformType } from "@/utils/platform";

/** Longest label the device schema accepts (`NonEmptyTrimmedString100`). */
export const DEVICE_LABEL_MAX_LENGTH = 100;

function detectBrowser(userAgent: string): string | null {
  if (/\bEdg(?:e|A|iOS)?\//.test(userAgent)) return "Edge";
  if (/\bOPR\/|\bOpera\//.test(userAgent)) return "Opera";
  if (/\bFirefox\/|\bFxiOS\//.test(userAgent)) return "Firefox";
  if (/\bChrome\/|\bCriOS\//.test(userAgent)) return "Chrome";
  if (/\bSafari\//.test(userAgent) && /\bVersion\//.test(userAgent)) return "Safari";
  return null;
}

function detectPlatform(userAgent: string): string | null {
  if (/\biPhone\b/.test(userAgent)) return "iPhone";
  if (/\biPad\b/.test(userAgent)) return "iPad";
  if (/\bAndroid\b/.test(userAgent)) return "Android";
  // iPadOS 13+ can report a desktop Macintosh UA; the mobile token still
  // identifies an iPad, so check it before the desktop pattern.
  if (/\bMacintosh\b/.test(userAgent) && /\bMobile\//.test(userAgent)) return "iPad";
  if (/\bWindows NT\b/.test(userAgent)) return "Windows";
  if (/\bCrOS\b/.test(userAgent)) return "ChromeOS";
  if (/\bMac OS X\b|\bMacintosh\b/.test(userAgent)) return "macOS";
  if (/\bLinux\b/.test(userAgent)) return "Linux";
  return null;
}

export type NativePlatform = Exclude<PlatformType, "web">;

function isNativePlatform(platform: PlatformType | null): platform is NativePlatform {
  return platform !== null && platform !== "web";
}

const NATIVE_PLATFORM_LABEL: Record<NativePlatform, string> = {
  android: "Android",
  ios: "iPhone",
  macos: "macOS",
  windows: "Windows",
  linux: "Linux"
};

function liveUserAgent(): string | null {
  return typeof navigator !== "undefined" && typeof navigator.userAgent === "string"
    ? navigator.userAgent
    : null;
}

/**
 * The Android device model a WebView reports in its User-Agent, e.g.
 * `moto rola edge 60 prod` from `... (Linux; Android 14; moto rola edge 60
 * prod Build/...) ...`. Reduced UAs carry only `K`, so those return null and
 * the caller falls back to the platform label.
 */
export function androidDeviceName(userAgent: string | null): string | null {
  if (userAgent === null) return null;
  const group = /\(([^()]*\bAndroid\b[^()]*)\)/i.exec(userAgent);
  if (group === null) return null;
  const parts = group[1]
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  const androidIndex = parts.findIndex((part) => /^Android\b/i.test(part));
  if (androidIndex === -1) return null;
  for (let index = androidIndex + 1; index < parts.length; index += 1) {
    let part = parts[index]!;
    if (/^(?:wv|U|K|Mobile|Tablet)$/i.test(part)) continue;
    const buildIndex = part.search(/\s+Build\//i);
    if (buildIndex >= 0) part = part.slice(0, buildIndex).trim();
    part = part.replace(/\s+Build$/i, "").trim();
    if (part === "" || /^(?:K|U|wv)$/i.test(part)) continue;
    // Locale tokens such as `en-us` are not model names.
    if (/^[a-z]{2}(?:[-_][A-Za-z]{2})?$/.test(part)) continue;
    return part.slice(0, 60);
  }
  return null;
}

/**
 * The one copy of the native app label. A native OS model name is the name a
 * person recognizes; without one, Android keeps its User-Agent model fallback
 * and every platform uses the app and platform, never the WebView's browser.
 */
let nativeModelOverride: string | null = null;

/** Control, format, and line-separator code points are never valid in a label. */
const UNSAFE_DEVICE_LABEL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function hasUnsafeDeviceLabelChars(value: string): boolean {
  return UNSAFE_DEVICE_LABEL_CHARS.test(value);
}

/** Any native platform's OS-reported model, when the shell has read it. */
export function setNativeDeviceModel(model: string | null): void {
  const trimmed = model?.trim() ?? "";
  nativeModelOverride =
    trimmed === "" || hasUnsafeDeviceLabelChars(trimmed)
      ? null
      : trimmed.slice(0, DEVICE_LABEL_MAX_LENGTH);
}

/** Back-compat name for the Android caller; the override is shared native state. */
export function setAndroidDeviceModel(model: string | null): void {
  setNativeDeviceModel(model);
}

export function nativeAppDeviceLabel(
  platform: NativePlatform,
  userAgent: string | null = liveUserAgent()
): string {
  if (nativeModelOverride !== null) return nativeModelOverride;
  if (platform === "android") {
    const model = androidDeviceName(userAgent);
    if (model !== null && !hasUnsafeDeviceLabelChars(model)) return model;
  }
  return `Cottage on ${NATIVE_PLATFORM_LABEL[platform]}`;
}

/**
 * Native User-Agents carry `<app>/<version>` ahead of browser tokens. The
 * historical `Confide/<version>` form is still accepted because an older
 * native build can present it; new labels always use `Cottage`.
 */
const COTTAGE_USER_AGENT_TOKEN = /\b(?:Confide|Cottage)\/[A-Za-z0-9._+-]+/;

function detectNativePlatform(userAgent: string): NativePlatform | null {
  if (/\biPhone\b|\biPad\b/.test(userAgent)) return "ios";
  if (/\bAndroid\b/.test(userAgent)) return "android";
  if (/\bWindows NT\b/.test(userAgent)) return "windows";
  if (/\bMacintosh\b/.test(userAgent) && /\bMobile\//.test(userAgent)) return "ios";
  if (/\bMac OS X\b|\bMacintosh\b/.test(userAgent)) return "macos";
  if (/\bLinux\b/.test(userAgent)) return "linux";
  return null;
}

function nativeLabelFromUserAgent(userAgent: string): string | null {
  const platform = detectNativePlatform(userAgent);
  return platform === null ? null : nativeAppDeviceLabel(platform, userAgent);
}

export function isBrowserDeviceLabel(label: string): boolean {
  return /^(?:Chrome|Safari|Firefox|Edge|Opera)(?: on (?:macOS|Windows|Linux|Android|iPhone|iPad|ChromeOS))?$/.test(
    label.trim()
  );
}

/**
 * True for the coarse labels this app generates from the user agent or the
 * native platform, including historical `Confide on macOS` labels persisted
 * in account rows and new `Cottage on macOS` labels. A label a person wrote or
 * a model name such as `MacBook Pro` is not generated, so a launch never
 * overwrites a model or chosen name with a generic platform fallback.
 */
export function isGeneratedDeviceLabel(label: string): boolean {
  const trimmed = label.trim();
  if (trimmed === "") return true;
  if (/^(?:Confide|Cottage)(?: on (?:Android|iPhone|iPad|macOS|Windows|Linux))?$/.test(trimmed)) {
    return true;
  }
  if (isBrowserDeviceLabel(trimmed)) {
    return true;
  }
  // iOS reports its model as `iPhone`/`iPad`; those are model names, while
  // the historical `Confide on iPhone` and current `Cottage on iPhone`
  // fallbacks above stay generated.
  return /^(?:Unknown device|Android|macOS|Windows|Linux|ChromeOS|Chrome|Safari|Firefox|Edge|Opera|Confide|Cottage)$/.test(
    trimmed
  );
}

/**
 * A short, readable device label for a stored user agent. The raw UA is never
 * rendered: it is frequently long, and in the worst case it contains more than
 * the user needs to recognize their own device.
 *
 * A `Cottage/<version>` or historical `Confide/<version>` token identifies
 * the native app before browser detection, so a native UA never reads as
 * "Chrome on Android".
 */
export function describeUserAgent(userAgent: string | null): string {
  if (userAgent === null) return "Unknown device";
  if (COTTAGE_USER_AGENT_TOKEN.test(userAgent)) {
    return nativeLabelFromUserAgent(userAgent) ?? "Cottage";
  }
  const browser = detectBrowser(userAgent);
  const platform = detectPlatform(userAgent);
  if (browser === null && platform === null) return "Unknown device";
  if (browser === null) return platform ?? "Unknown device";
  if (platform === null) return browser;
  return `${browser} on ${platform}`;
}

/**
 * The label this install can write about itself.
 *
 * In the native shell the app's own identity wins over the WebView User-Agent:
 * the Android WebView reports a Chrome UA, which is the browser engine, not the
 * app. A browser keeps the UA-derived label, and "This device" is the fallback
 * for a browser that identifies nothing or a runtime without `navigator`.
 */
export function currentDeviceLabel(platform: PlatformType | null = getPlatformType()): string {
  const userAgent = liveUserAgent();
  if (isNativePlatform(platform)) {
    return nativeAppDeviceLabel(platform, userAgent).slice(0, DEVICE_LABEL_MAX_LENGTH);
  }
  // Platform detection can still be pending when the shell first needs a
  // label. A live Tauri runtime is still the native app, so map the WebView UA
  // to the native platform instead of letting it read as Chrome.
  if (platform === null && hasTauriRuntime()) {
    const nativeLabel = userAgent === null ? null : nativeLabelFromUserAgent(userAgent);
    return (nativeLabel ?? "Cottage").slice(0, DEVICE_LABEL_MAX_LENGTH);
  }
  if (userAgent === null) {
    return "This device";
  }
  const label = describeUserAgent(userAgent);
  return label === "Unknown device" ? "This device" : label.slice(0, DEVICE_LABEL_MAX_LENGTH);
}

export interface SessionDeviceLabelInput {
  readonly current: boolean;
  readonly userAgent: string | null;
}

/**
 * The label for a sign-in session row. This install's own signed-in session
 * uses the native app label when running inside the native app; every other
 * session, and every browser session, keeps its User-Agent label.
 */
export function describeSessionDevice(
  session: SessionDeviceLabelInput,
  platform: PlatformType | null = getPlatformType()
): string {
  const nativeApp = isNativePlatform(platform) || (platform === null && hasTauriRuntime());
  if (session.current && nativeApp) {
    return currentDeviceLabel(platform);
  }
  return describeUserAgent(session.userAgent);
}
