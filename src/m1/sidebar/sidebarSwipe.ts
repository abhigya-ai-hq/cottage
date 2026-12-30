/**
 * Geometry and thresholds for the compact sidebar drawer's swipe gestures.
 *
 * The gestures are discrete: the drawer does not follow the finger. A rightward
 * swipe that starts inside the left open zone opens it, and a leftward swipe
 * anywhere on the open drawer surface closes it. Both commit on release after
 * crossing {@link SIDEBAR_SWIPE_COMMIT_PX}, then use the drawer's normal CSS
 * entrance and exit animations.
 */

/**
 * The opening swipe starts inside the left side of the screen, not at the very
 * edge: Android's gesture navigation reserves the outermost strip for system
 * Back, so a touch there never reaches the WebView. Starting 24–56 px in keeps
 * the swipe in the page while Back keeps the extreme edge.
 */
export const SIDEBAR_OPEN_ZONE_START_PX = 24;
export const SIDEBAR_OPEN_ZONE_END_PX = 56;

/** Movement below this is a press, not a direction. */
export const SIDEBAR_SWIPE_SLOP_PX = 8;

/** Horizontal travel needed on release before a swipe commits. */
export const SIDEBAR_SWIPE_COMMIT_PX = 24;

/** Exit hold, matching the stylesheet's drawer exit. */
export const SIDEBAR_CLOSE_MS = 180;

/** How long a trailing click stays suppressed after a swiped release. */
export const SIDEBAR_CLICK_SUPPRESS_RELEASE_MS = 80;

export type SidebarSwipeIntent = "open" | "close";
export type SidebarSwipeDecision = "pending" | "abandon" | "claim";

let edgeArmed = false;

/**
 * Arms the left-side quote arbitration while a compact drawer can be opened.
 * The quote pull consults this on its press: a press inside the open zone
 * belongs to the drawer, while presses outside it still quote normally.
 */
export function setSidebarEdgeArmed(active: boolean): void {
  edgeArmed = active;
}

export function isSidebarEdgeArmed(): boolean {
  return edgeArmed;
}

/** Touch and stylus may start a drawer gesture; a mouse may not. */
export function isSidebarEdgePointerType(pointerType: string | null | undefined): boolean {
  return pointerType === "touch" || pointerType === "pen";
}

/** Whether a press at this horizontal position begins in the open zone. */
export function isInSidebarOpenZone(clientX: number): boolean {
  return (
    Number.isFinite(clientX) &&
    clientX >= SIDEBAR_OPEN_ZONE_START_PX &&
    clientX <= SIDEBAR_OPEN_ZONE_END_PX
  );
}

/**
 * Whether this press belongs to the drawer rather than to a quote pull. Only an
 * armed compact drawer takes it, only for touch or pen, and only in the zone.
 */
export function sidebarEdgeOwnsPress(
  clientX: number,
  pointerType: string | null | undefined
): boolean {
  return edgeArmed && isSidebarEdgePointerType(pointerType) && isInSidebarOpenZone(clientX);
}

/**
 * Reads movement once it leaves the slop. A vertical winner abandons the
 * gesture; opening claims only rightward movement and closing only leftward.
 */
export function swipeAxis(
  dx: number,
  dy: number,
  intent: SidebarSwipeIntent
): SidebarSwipeDecision {
  const horizontal = Math.abs(dx);
  const vertical = Math.abs(dy);
  if (horizontal <= SIDEBAR_SWIPE_SLOP_PX && vertical <= SIDEBAR_SWIPE_SLOP_PX) return "pending";
  if (vertical >= horizontal) return "abandon";
  if (intent === "open") return dx > 0 ? "claim" : "abandon";
  return dx < 0 ? "claim" : "abandon";
}

/** Whether a released swipe has crossed the commit distance in its direction. */
export function swipeCommits(dx: number, dy: number, intent: SidebarSwipeIntent): boolean {
  return swipeAxis(dx, dy, intent) === "claim" && Math.abs(dx) >= SIDEBAR_SWIPE_COMMIT_PX;
}

/** The reader's reduced-motion preference, with a safe no-DOM fallback. */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}
