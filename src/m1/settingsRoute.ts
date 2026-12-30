/**
 * The one in-app route: `/settings`.
 *
 * The app has no router. Entry selection reads the pathname before React
 * mounts (`/sessions`, `/device`), and this module does the same for the
 * settings page, then keeps the address bar in step with in-app navigation.
 * Nothing here reloads the document or mounts a routing library.
 *
 * History is a stack, not a toggle. Opening pushes one entry; leaving goes
 * *back* to the chat entry the app already owns, so repeated visits do not
 * leave duplicate `/` entries and Forward still reopens Settings. A cold load
 * at `/settings` has no chat entry beneath it, so startup seeds one first;
 * without that, the first Back would leave the app.
 *
 * The web server serves `index.html` for an unknown path and Tauri 2 falls back
 * to `index.html` as well, so a cold load or a webview reload at `/settings`
 * reaches this module with the pathname intact.
 *
 * On Android the app owns Back (`src/platform/nativeBack.ts`); history is only
 * the address mirror, so leaving Settings there replaces the address and never
 * traverses the stack.
 */

import { ownsSystemBackGesture } from "@/platform/backGesture";

export const SETTINGS_PATH = "/settings";

type RouteState = { m1?: "chat" | "settings" };

/** The subset this module uses, so tests can pass a fake. */
export type SettingsHistory = Pick<
  History,
  "state" | "length" | "pushState" | "replaceState" | "back"
>;

/** The subset this module reads, so tests can pass a fake. */
export type SettingsLocation = Pick<Location, "pathname" | "hash">;

export type SettingsEntry = {
  readonly open: boolean;
  /** A section id from the hash (`#data`), without the leading `#`. */
  readonly anchor: string | null;
};

const CHAT_ENTRY: SettingsEntry = { open: false, anchor: null };

function browserHistory(): SettingsHistory | undefined {
  if (typeof window === "undefined" || window.history === undefined) return undefined;
  return window.history;
}

function browserLocation(): SettingsLocation | undefined {
  if (typeof window === "undefined" || window.location === undefined) return undefined;
  return window.location;
}

function isSettingsState(state: unknown): boolean {
  return typeof state === "object" && state !== null && (state as RouteState).m1 === "settings";
}

/** `/settings/` is the same route as `/settings`, as it is for `/sessions`. */
function normalizedPath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
}

/** Pure so startup and tests can read a location without a DOM. */
export function parseSettingsEntry(location: SettingsLocation): SettingsEntry {
  if (typeof location.pathname !== "string") return CHAT_ENTRY;
  if (normalizedPath(location.pathname) !== SETTINGS_PATH) return CHAT_ENTRY;

  const anchor = (location.hash ?? "").replace(/^#/, "");
  return { open: true, anchor: anchor === "" ? null : anchor };
}

export function readSettingsEntry(location = browserLocation()): SettingsEntry {
  if (location === undefined) return CHAT_ENTRY;
  return parseSettingsEntry(location);
}

export function settingsUrl(anchor: string | null): string {
  return anchor === null || anchor === "" ? SETTINGS_PATH : `${SETTINGS_PATH}#${anchor}`;
}

/**
 * Pushes the settings route. A sandboxed webview may refuse a history write,
 * and the page still opens; the address bar is a convenience, never the state
 * the surface reads after mount.
 *
 * The entry is written to mirror the address only. Choosing a tab replaces it
 * so a tab is a place in the page, not another step back.
 */
export function pushSettingsEntry(anchor: string | null = null, history = browserHistory()): void {
  if (history === undefined) return;
  try {
    if (isSettingsState(history.state)) {
      history.replaceState({ m1: "settings" }, "", settingsUrl(anchor));
      return;
    }
    history.pushState({ m1: "settings" }, "", settingsUrl(anchor));
  } catch {
    // Keep the surface usable where history is unavailable.
  }
}

/**
 * Replaces the current entry with the settings route. Used when moving between
 * in-app pages (Plan to Settings): the route beneath stays the chat entry.
 */
export function replaceSettingsEntry(
  anchor: string | null = null,
  history = browserHistory()
): void {
  if (history === undefined) return;
  try {
    history.replaceState({ m1: "settings" }, "", settingsUrl(anchor));
  } catch {
    // Same as `pushSettingsEntry`.
  }
}

/**
 * A cold load at `/settings` needs a chat entry underneath before the page can
 * be left with Back. The entry that was loaded is replaced with the chat, and
 * the settings route is pushed back on top; the address bar does not change.
 */
export function ensureSettingsEntry(
  location = browserLocation(),
  history = browserHistory()
): void {
  if (location === undefined || history === undefined) return;

  const entry = parseSettingsEntry(location);
  if (!entry.open || isSettingsState(history.state)) return;

  try {
    history.replaceState({ m1: "chat" }, "", "/");
    history.pushState({ m1: "settings" }, "", settingsUrl(entry.anchor));
  } catch {
    // Same as `pushSettingsEntry`.
  }
}

/**
 * Leaves the page. On Android the app owns Back, so history is only the
 * address mirror: the current entry becomes the chat and nothing is traversed.
 * Elsewhere, with a settings entry on the stack, going back keeps Forward
 * working and leaves exactly one chat entry. A cold-loaded page without that
 * entry falls back to replacing the address with the chat.
 */
export function leaveSettingsEntry(
  history = browserHistory(),
  android = ownsSystemBackGesture()
): "back" | "replace" | "none" {
  if (history === undefined) return "none";

  if (android) {
    try {
      history.replaceState({ m1: "chat" }, "", "/");
      return "replace";
    } catch {
      return "none";
    }
  }

  if (isSettingsState(history.state) && history.length > 1) {
    try {
      history.back();
      return "back";
    } catch {
      // Fall through to the address replacement.
    }
  }

  try {
    history.replaceState({ m1: "chat" }, "", "/");
    return "replace";
  } catch {
    return "none";
  }
}

/** Browser Back, Forward, and hash changes. Returns a no-op outside a DOM. */
export function subscribeToSettingsRoute(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => {};
  }

  window.addEventListener("popstate", listener);
  window.addEventListener("hashchange", listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener("hashchange", listener);
  };
}

/**
 * Entry helper for the one in-app route.
 *
 * The page itself is owned by `M1Chat`; the composition root (`M1App`) owns
 * states that need a way into it — an account refusal is fixed by signing in
 * again, which lives on this page. This is the seam between the two, mirroring
 * `addDeviceEntry`: the chat registers an opener while it is mounted, and a
 * caller without one gets `false` instead of a dead control.
 *
 * React-free so startup can import it without pulling the page into the
 * initial bundle.
 */
export type SettingsOpener = (anchor: string | null) => void;

let opener: SettingsOpener | null = null;

export function registerSettingsOpener(next: SettingsOpener): () => void {
  opener = next;
  return () => {
    if (opener === next) opener = null;
  };
}

/** Opens `/settings`, optionally at a section anchor. False when nothing can. */
export function requestSettings(anchor: string | null = null): boolean {
  if (opener === null) return false;
  opener(anchor);
  return true;
}
