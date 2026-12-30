/**
 * Entry helper for the devices and sessions page.
 *
 * The page is a pre-router branch in `main.tsx`, like `/device`: the M1 build
 * does not mount the TanStack router, so `/sessions` is handled before entry
 * selection. The helper stays free of React and network code so startup can
 * import it without pulling the page into the initial bundle.
 */

export const SESSIONS_PATH = "/sessions";

/** True for `/sessions` and `/sessions/`. */
export function isSessionsEntry(location: Pick<Location, "pathname">): boolean {
  return location.pathname === SESSIONS_PATH || location.pathname === `${SESSIONS_PATH}/`;
}
