/**
 * The in-app route for the Plan page: `/plan`.
 *
 * Mirrors `settingsRoute`: the app has no router, so this reads the pathname
 * at startup and keeps the address bar in step with in-app navigation. History
 * is a stack; opening pushes one entry and leaving goes back to the chat entry
 * beneath it so Forward still reopens the page. A cold load at `/plan` seeds a
 * chat entry first, and Android replaces the address because the app owns Back.
 */

import { ownsSystemBackGesture } from "@/platform/backGesture";

export const PLAN_PATH = "/plan";

type RouteState = { m1?: "chat" | "plan" };

/** The subset this module uses, so tests can pass a fake. */
export type PlanHistory = Pick<
  History,
  "state" | "length" | "pushState" | "replaceState" | "back"
>;

/** The subset this module reads, so tests can pass a fake. */
export type PlanLocation = Pick<Location, "pathname">;

export type PlanEntry = {
  readonly open: boolean;
};

const CHAT_ENTRY: PlanEntry = { open: false };

function browserHistory(): PlanHistory | undefined {
  if (typeof window === "undefined" || window.history === undefined) return undefined;
  return window.history;
}

function browserLocation(): PlanLocation | undefined {
  if (typeof window === "undefined" || window.location === undefined) return undefined;
  return window.location;
}

function isPlanState(state: unknown): boolean {
  return typeof state === "object" && state !== null && (state as RouteState).m1 === "plan";
}

/** `/plan/` is the same route as `/plan`, as it is for `/settings`. */
function normalizedPath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
}

/** Pure so startup and tests can read a location without a DOM. */
export function parsePlanEntry(location: PlanLocation): PlanEntry {
  if (typeof location.pathname !== "string") return CHAT_ENTRY;
  return normalizedPath(location.pathname) === PLAN_PATH ? { open: true } : CHAT_ENTRY;
}

export function readPlanEntry(location = browserLocation()): PlanEntry {
  if (location === undefined) return CHAT_ENTRY;
  return parsePlanEntry(location);
}

export function pushPlanEntry(history = browserHistory()): void {
  if (history === undefined) return;
  try {
    if (isPlanState(history.state)) {
      history.replaceState({ m1: "plan" }, "", PLAN_PATH);
      return;
    }
    history.pushState({ m1: "plan" }, "", PLAN_PATH);
  } catch {
    // Keep the surface usable where history is unavailable.
  }
}

/**
 * Replaces the current entry with the plan route. Used when moving between
 * in-app pages (Settings to Plan): the route beneath stays the chat entry.
 */
export function replacePlanEntry(history = browserHistory()): void {
  if (history === undefined) return;
  try {
    history.replaceState({ m1: "plan" }, "", PLAN_PATH);
  } catch {
    // Same as `pushPlanEntry`.
  }
}

/**
 * A cold load at `/plan` needs a chat entry underneath before the page can be
 * left with Back. The loaded entry becomes the chat, and the plan route is
 * pushed back on top; the address bar does not change.
 */
export function ensurePlanEntry(location = browserLocation(), history = browserHistory()): void {
  if (location === undefined || history === undefined) return;

  const entry = parsePlanEntry(location);
  if (!entry.open || isPlanState(history.state)) return;

  try {
    history.replaceState({ m1: "chat" }, "", "/");
    history.pushState({ m1: "plan" }, "", PLAN_PATH);
  } catch {
    // Same as `pushPlanEntry`.
  }
}

/**
 * Leaves the page. On Android the app owns Back, so history is only the
 * address mirror. Elsewhere, with a plan entry on the stack, going back keeps
 * Forward working; without one, replace the address with the chat.
 */
export function leavePlanEntry(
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

  if (isPlanState(history.state) && history.length > 1) {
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

/** Browser Back and Forward. Returns a no-op outside a DOM. */
export function subscribeToPlanRoute(listener: () => void): () => void {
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
