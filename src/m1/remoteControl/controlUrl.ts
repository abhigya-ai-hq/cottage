/**
 * Relay URL resolution for phone control.
 *
 * The relay lives at `/control/v1` on the app origin over WSS (WS for loopback
 * development). The path is fixed; overrides may choose another host or scheme
 * but never a path, credentials, query, or fragment.
 */

export const CONTROL_RELAY_PATH = "/control/v1";

export interface ResolveControlRelayUrlOptions {
  /** APP_ORIGIN read at composition time. */
  readonly appOrigin: string;
  /** True in the Tauri shell; kept for callers choosing web vs native ports. */
  readonly native?: boolean;
  /** `VITE_CONTROL_URL` override, when set. */
  readonly override?: string | null;
  /** `window.location.origin` when running on the web. */
  readonly locationOrigin?: string | null;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function trimOrigin(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

function toWsOrigin(origin: string, allowInsecureHttp: boolean): string | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (url.origin !== trimOrigin(origin)) return null;
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
    return null;

  let scheme: string;
  if (url.protocol === "https:") {
    scheme = "wss:";
  } else if (url.protocol === "http:") {
    if (!allowInsecureHttp && !LOOPBACK_HOSTS.has(url.hostname)) return null;
    scheme = "ws:";
  } else {
    return null;
  }
  return `${scheme}//${url.host}${CONTROL_RELAY_PATH}`;
}

function resolveOverride(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
    return null;

  let scheme: string;
  if (url.protocol === "wss:" || url.protocol === "https:") {
    scheme = "wss:";
  } else if (url.protocol === "ws:" || url.protocol === "http:") {
    if (!LOOPBACK_HOSTS.has(url.hostname)) return null;
    scheme = "ws:";
  } else {
    return null;
  }

  const path = url.pathname === "" || url.pathname === "/" ? CONTROL_RELAY_PATH : url.pathname;
  if (path !== CONTROL_RELAY_PATH) return null;
  return `${scheme}//${url.host}${CONTROL_RELAY_PATH}`;
}

/**
 * Resolves the control relay URL. Returns null for unusable input so callers
 * can leave control disabled instead of weakening the transport.
 */
export function resolveControlRelayUrl(options: ResolveControlRelayUrlOptions): string | null {
  if (typeof options.override === "string" && options.override.trim() !== "") {
    return resolveOverride(options.override);
  }

  const origin = typeof options.appOrigin === "string" ? options.appOrigin : "";
  const fromApp = toWsOrigin(origin, false);
  if (fromApp !== null) return fromApp;

  // On the web, a same-origin deployment may still recover from a bad build
  // origin using the browser origin. Native has no trustworthy browser origin.
  if (options.native !== true && typeof options.locationOrigin === "string") {
    return toWsOrigin(options.locationOrigin, false);
  }
  return null;
}
