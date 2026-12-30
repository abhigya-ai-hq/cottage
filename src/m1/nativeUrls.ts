/**
 * Native (Tauri) service URL resolution.
 *
 * The deployed web client is same-origin with the M1 services, so production
 * builds configure `/envelope` and `/relay` as relative paths. The native
 * webview runs at `tauri://localhost` (macOS, iOS) or
 * `http://tauri.localhost` (Windows, Linux, Android), which is not the service
 * origin: a relative path would resolve against the webview scheme and fail.
 *
 * These helpers are pure so the callers can resolve at composition time.
 * Module-level constants stay relative because they are evaluated before
 * platform detection runs.
 */

import type { RelayTarget } from "./config";

const ABSOLUTE_URL_RE = /^[a-z][a-z0-9+.-]*:/i;

/** True for a URL with a scheme (`https:`, `wss:`, `ipc:`, ...). */
export function isAbsoluteServiceUrl(value: string): boolean {
  return ABSOLUTE_URL_RE.test(value.trim());
}

/**
 * Joins an origin and a path with exactly one slash. Protocol-relative paths
 * are not joined; callers must reject them before reaching this helper.
 */
export function joinOriginPath(origin: string, path: string): string {
  const base = origin.trim().replace(/\/+$/, "");
  const suffix = path.trim().replace(/^\/+/, "");
  if (suffix === "") return base;
  return `${base}/${suffix}`;
}

/**
 * Resolves one service URL. Absolute URLs and network-path references pass
 * through unchanged; a relative path is anchored at `appOrigin` only when
 * running natively. On the web the relative path is already correct.
 */
export function resolveServiceUrl(value: string, appOrigin: string, native: boolean): string {
  const trimmed = value.trim();
  if (trimmed === "" || !native) return trimmed;
  if (isAbsoluteServiceUrl(trimmed) || trimmed.startsWith("//")) return trimmed;
  return joinOriginPath(appOrigin, trimmed);
}

/** Resolves a configured list, preserving order and empty entries. */
export function resolveServiceUrls(
  values: readonly string[],
  appOrigin: string,
  native: boolean
): string[] {
  return values.map((value) => resolveServiceUrl(value, appOrigin, native));
}

/**
 * Resolves a relative WebSocket path against the app origin's WS scheme.
 * Absolute and network-path URLs pass through unchanged.
 */
export function resolveRelayWsUrl(value: string, appOrigin: string, native: boolean): string {
  const trimmed = value.trim();
  if (trimmed === "" || !native) return trimmed;
  if (isAbsoluteServiceUrl(trimmed) || trimmed.startsWith("//")) return trimmed;
  const wsOrigin = appOrigin
    .trim()
    .replace(/^https:/i, "wss:")
    .replace(/^http:/i, "ws:");
  return joinOriginPath(wsOrigin, trimmed);
}

/**
 * Resolves relay targets at composition time. WebSocket URLs are already
 * absolute in production; the HTTP sidecar path is the one that needs the app
 * origin natively. Labels are preserved and the input is never mutated.
 */
export function resolveRelayTargets(
  targets: readonly RelayTarget[],
  appOrigin: string,
  native: boolean
): RelayTarget[] {
  if (!native) return [...targets];
  return targets.map((target) => ({
    wsUrl: resolveRelayWsUrl(target.wsUrl, appOrigin, native),
    httpUrl: resolveServiceUrl(target.httpUrl, appOrigin, native),
    label: target.label
  }));
}

interface NativeWebviewScope {
  readonly isTauri?: unknown;
  readonly __TAURI_INTERNALS__?: unknown;
  readonly location?: {
    readonly protocol?: unknown;
    readonly hostname?: unknown;
  } | null;
}

/**
 * Crash-proof native detection that does not depend on `waitForPlatform`.
 *
 * `src/utils/platform.ts` throws before initialization, so it cannot be used by
 * module-level configuration. This checks the markers the Tauri runtime injects
 * into the page, plus the two webview origins (`tauri://localhost` and
 * `http://tauri.localhost`). It is meant to be called at composition time,
 * never at module evaluation.
 */
export function isNativeWebview(scope: unknown = globalThis): boolean {
  if (typeof scope !== "object" || scope === null) return false;
  const candidate = scope as NativeWebviewScope;
  if (candidate.isTauri === true) return true;
  if (candidate.__TAURI_INTERNALS__ !== undefined && candidate.__TAURI_INTERNALS__ !== null) {
    return true;
  }
  const location = candidate.location;
  if (location === undefined || location === null) return false;
  return location.protocol === "tauri:" || location.hostname === "tauri.localhost";
}
