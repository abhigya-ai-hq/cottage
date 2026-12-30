/**
 * The one listener for the Android system Back button.
 *
 * Tauri's Android host finishes the activity when no `back-button` listener is
 * registered and the WebView has no history. History is only the address mirror
 * here, so the app owns the decision instead: close the top surface from
 * `appBackStack`, and exit only when nothing is open.
 *
 * The listener is installed once, at the composition root, and only on the
 * platform that owns Back. Cleanup unregisters it; a webview without the event
 * keeps Tauri's default behaviour.
 */

import { appBackStack } from "../m1/backStack";
import { ownsSystemBackGesture } from "./backGesture";

export interface NativeBackOptions {
  /** Whether this shell owns Back. Defaults to the platform check. */
  readonly active?: () => boolean;
  /** Registers the native handler. Defaults to Tauri's `onBackButtonPress`. */
  readonly listen?: (handler: () => void) => Promise<{ unregister(): Promise<void> }>;
  /** Leaves the app. Defaults to Tauri's `exit(0)`. */
  readonly exit?: () => void | Promise<void>;
}

async function listenToBackButton(handler: () => void): Promise<{ unregister(): Promise<void> }> {
  const { onBackButtonPress } = await import("@tauri-apps/api/app");
  return onBackButtonPress(handler);
}

async function exitApp(): Promise<void> {
  const { exit } = await import("@tauri-apps/api/app");
  await exit(0);
}

export function installNativeBack(options: NativeBackOptions = {}): () => void {
  const active = options.active ?? ownsSystemBackGesture;
  if (!active()) return () => {};

  const listen = options.listen ?? listenToBackButton;
  const exit = options.exit ?? exitApp;
  let cleanup: (() => Promise<void>) | null = null;
  let disposed = false;

  const handler = (): void => {
    if (appBackStack.back()) return;
    // Exit is fire-and-forget: a rejected exit leaves nothing to report, and
    // an unhandled rejection would surface as a crash-looking console error.
    void Promise.resolve()
      .then(() => exit())
      .catch(() => {});
  };

  const unregister = (fn: () => Promise<void>): void => {
    try {
      void fn().catch(() => {});
    } catch {
      // A listener that already went away needs no second cleanup.
    }
  };

  void listen(handler)
    .then((listener) => {
      if (disposed) {
        unregister(() => listener.unregister());
        return;
      }
      cleanup = () => listener.unregister();
    })
    .catch(() => {
      // No listener means Back keeps Tauri's default behaviour.
    });

  return () => {
    disposed = true;
    if (cleanup === null) return;
    const fn = cleanup;
    cleanup = null;
    unregister(fn);
  };
}
