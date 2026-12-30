/**
 * Native (Tauri) Evolu bootstrap.
 *
 * Evolu's web deps use a `SharedWorker` to share one SQLite connection between
 * browser tabs. The Tauri webview origin (`tauri://localhost` on macOS/iOS,
 * `http://tauri.localhost` on Windows/Linux/Android) cannot register a
 * SharedWorker, so Evolu's multi-tab transport never starts there.
 *
 * Evolu chooses between `SharedWorker` and its single-tab dedicated-worker
 * polyfill at `createEvoluDeps()` time by checking `typeof SharedWorker`. This
 * module clears that global before the call so the polyfill is selected. The
 * spike verified insert, read and page-reload persistence in the macOS
 * WKWebView with this override.
 *
 * Scoped to the native webview: a browser keeps the multi-tab SharedWorker
 * path. Call `applyEvoluNativeBootstrap()` immediately before
 * `createEvoluDeps()`; changing the global after deps creation is too late.
 */

import { isNativeWebview } from "./nativeUrls";

interface SharedWorkerScope {
  SharedWorker?: unknown;
}

/**
 * Clears `SharedWorker` only when `native` is true (default: Tauri detection).
 * Returns true when the override is in effect after the call.
 */
export function applyEvoluNativeBootstrap(
  scope: unknown = globalThis,
  native: boolean = isNativeWebview(scope)
): boolean {
  if (!native || typeof scope !== "object" || scope === null) return false;
  try {
    (scope as SharedWorkerScope).SharedWorker = undefined;
  } catch {
    return false;
  }
  return (scope as SharedWorkerScope).SharedWorker === undefined;
}
