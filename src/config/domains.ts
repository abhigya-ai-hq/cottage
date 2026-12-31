const trimTrailingSlash = (value: string) => value.replace(/\/+$/, "");

/** The web build's origin. Native shells replace it at boot with Rust's origin. */
const BUILD_APP_ORIGIN = trimTrailingSlash(
  import.meta.env.VITE_APP_ORIGIN || "https://app.cottage.abhigya.ai"
);

/**
 * Live origin binding. Web builds keep the build-time value; a native shell
 * adopts the origin its Rust auth client reports, so the webview services and
 * the auth client cannot point at different deployments.
 *
 * Read it at call time. A module that copies it into a module-level constant
 * before `adoptAppOrigin` runs would keep the build-time fallback.
 */
export let APP_ORIGIN = BUILD_APP_ORIGIN;

export const MARKETING_ORIGIN = trimTrailingSlash(
  import.meta.env.VITE_MARKETING_ORIGIN || "https://cottage.ai"
);

/** True when the build sets its own origin instead of using the fallback. */
const HAS_BUILD_APP_ORIGIN = Boolean(import.meta.env.VITE_APP_ORIGIN);

/**
 * Accepts an https origin, or a loopback http origin in a dev build. Returns the
 * normalized origin (no trailing slash, no path) or null for unusable input.
 */
export function normalizeAppOrigin(
  value: unknown,
  { dev = import.meta.env.DEV === true }: { dev?: boolean } = {}
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  // An origin has no path, query, or fragment. `new URL("https://x/y").origin`
  // is `https://x`, so comparing against the normalized input rejects the rest.
  // It also rejects spellings the URL parser normalizes, such as userinfo, an
  // explicit `:443`, or an upper-case host. That is deliberate: fail closed.
  if (url.origin !== trimTrailingSlash(trimmed)) return null;

  if (url.protocol === "https:") return url.origin;
  if (
    dev &&
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
  ) {
    return url.origin;
  }
  return null;
}

let warnedBuildOriginMismatch = false;

/**
 * Adopts the origin the native shell reports. Returns false only when the value
 * is unusable; the caller must then fail closed. A build-time origin that
 * differs from the shell's is tolerated (the shell is authoritative) and warned
 * about once in a dev build.
 */
export function adoptAppOrigin(
  origin: unknown,
  { dev = import.meta.env.DEV === true }: { dev?: boolean } = {}
): boolean {
  const adopted = normalizeAppOrigin(origin, { dev });
  if (adopted === null) return false;

  if (dev && HAS_BUILD_APP_ORIGIN && adopted !== BUILD_APP_ORIGIN && !warnedBuildOriginMismatch) {
    warnedBuildOriginMismatch = true;
    console.warn(
      `[Cottage] VITE_APP_ORIGIN=${BUILD_APP_ORIGIN} differs from the native shell origin ` +
        `${adopted}; using the shell origin.`
    );
  }

  APP_ORIGIN = adopted;
  return true;
}

export function appUrl(path = "/") {
  return new URL(path, `${APP_ORIGIN}/`).toString();
}

export function marketingUrl(path = "/") {
  return new URL(path, `${MARKETING_ORIGIN}/`).toString();
}

export const MARKETING_DOWNLOADS_URL = MARKETING_ORIGIN;
