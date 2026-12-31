/**
 * Deep-link delivery for the native Google callback.
 *
 * The shell accepts the app's custom-scheme link and the Android App Link,
 * forwards each one to the main webview as `deep-link-received`, and keeps the
 * link that launched the app. Rust already narrows the kept link to the
 * callback; this module checks again before the URL reaches the claim command,
 * so a link for another host or path can never be spent as a sign-in.
 */

const CALLBACK_SCHEME = "ai.cottage.app";
const CALLBACK_HOST = "auth";
const CALLBACK_PATH = "/callback";
/**
 * The Android App Link the service redirects to. It is a second accepted
 * shape, not a replacement: desktop and older builds keep the custom scheme.
 */
const APP_LINK_SCHEME = "https";
const APP_LINK_HOST = "app.cottage.abhigya.ai";
const APP_LINK_PATH = "/api/auth/native/callback";
/**
 * The loopback return a Windows or Linux flow registers. It is one listener on
 * this machine, so the port is required and the host is the literal IPv4 one.
 */
const LOOPBACK_SCHEME = "http";
const LOOPBACK_HOST = "127.0.0.1";
const LOOPBACK_PATH = "/auth/callback";
const LOOPBACK_MIN_PORT = 1024;
const LOOPBACK_MAX_PORT = 65535;
const DEEP_LINK_EVENT = "deep-link-received";

/** The last URL the shell was launched with, read once. */
export type NativeOAuthLaunch = () => Promise<string | null>;

export type NativeOAuthCallbackSource = {
  /** Arms live delivery; the returned function stops it. */
  listen(handler: (url: string) => void): Promise<() => void>;
  /** Reads the URL the app was launched with, if any. */
  launchCallback: NativeOAuthLaunch;
};

export interface NativeOAuthCallback {
  /** Arms delivery. Resolves once a listener is attached. */
  start(): Promise<void>;
  /** The first matching callback URL. */
  wait(): Promise<string>;
  /** Ends delivery and rejects `wait` if nothing was delivered. */
  stop(): void;
}

/** Raised by `stop`; a cancelled flow is not an error to display. */
export class NativeOAuthCallbackCancelled extends Error {
  constructor() {
    super("The Google callback is no longer being awaited.");
    this.name = "NativeOAuthCallbackCancelled";
  }
}

/** Whether `value` is exactly the callback this client can claim. */
export function isOAuthCallbackUrl(value: string): boolean {
  // Rust rejects any fragment, including an empty one (`…?grant=a#`). Check
  // the raw string because `URL.hash` is "" for both "no fragment" and "#".
  if (value.includes("#")) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const loopbackPort = Number(url.port);
  const isLoopback =
    url.protocol === `${LOOPBACK_SCHEME}:` &&
    url.hostname === LOOPBACK_HOST &&
    url.pathname === LOOPBACK_PATH &&
    Number.isInteger(loopbackPort) &&
    loopbackPort >= LOOPBACK_MIN_PORT &&
    loopbackPort <= LOOPBACK_MAX_PORT;
  if (
    !(
      (url.protocol === `${CALLBACK_SCHEME}:` &&
        url.hostname === CALLBACK_HOST &&
        url.pathname === CALLBACK_PATH &&
        url.port === "") ||
      (url.protocol === `${APP_LINK_SCHEME}:` &&
        url.hostname === APP_LINK_HOST &&
        url.pathname === APP_LINK_PATH &&
        url.port === "") ||
      isLoopback
    ) ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    return false;
  }
  // Only the two contract parameters are allowed; anything else is a link this
  // client did not issue.
  for (const key of url.searchParams.keys()) {
    if (key !== "grant" && key !== "error") return false;
  }
  const grant = url.searchParams.getAll("grant");
  const error = url.searchParams.getAll("error");
  return (
    (grant.length === 1 && grant[0] !== "" && error.length === 0) ||
    (error.length === 1 && error[0] !== "" && grant.length === 0)
  );
}

/**
 * One flow's callback wait. Live delivery is filtered, and the first matching
 * URL settles the wait; a superseded or cancelled flow is refused by `stop`
 * before it can hand a URL to a claim.
 */
export function watchOAuthCallback(source: NativeOAuthCallbackSource): NativeOAuthCallback {
  let settled = false;
  let unlisten: (() => void) | null = null;
  let resolve: (url: string) => void = () => {};
  let reject: (error: unknown) => void = () => {};

  const pending = new Promise<string>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  // A cancelled flow may replace this promise before it is awaited.
  pending.catch(() => {});

  function deliver(url: string): void {
    if (settled || !isOAuthCallbackUrl(url)) return;
    settled = true;
    unlisten?.();
    unlisten = null;
    resolve(url);
  }

  return {
    async start(): Promise<void> {
      const stopListening = await source.listen(deliver);
      // `stop` may have run while the listener was being attached.
      if (settled) {
        stopListening();
        return;
      }
      unlisten = stopListening;
    },

    wait(): Promise<string> {
      return pending;
    },

    stop(): void {
      if (settled) return;
      settled = true;
      unlisten?.();
      unlisten = null;
      reject(new NativeOAuthCallbackCancelled());
    }
  };
}

/** The Tauri-backed source: an event listener and the launch callback. */
export function tauriOAuthCallbackSource(): NativeOAuthCallbackSource {
  return {
    async listen(handler: (url: string) => void): Promise<() => void> {
      const { listen } = await import("@tauri-apps/api/event");
      return listen<string>(DEEP_LINK_EVENT, (event) => {
        if (typeof event.payload === "string") handler(event.payload);
      });
    },

    async launchCallback(): Promise<string | null> {
      const { invoke } = await import("@tauri-apps/api/core");
      const value = await invoke<unknown>("m1_oauth_launch_callback");
      return typeof value === "string" ? value : null;
    }
  };
}
