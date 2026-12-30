/**
 * Devices and sessions opens the web sessions page in a new tab.
 *
 * This is the one path that leaves the document: the page needs the web
 * cookie session, which the native device grant does not carry. In-app
 * surfaces change the address with `history.pushState` instead (`/settings`,
 * see `settingsRoute.ts`) and never reload.
 */
export function openSessions(): void {
  if (typeof window === "undefined") return;
  window.open("/sessions", "_blank", "noopener,noreferrer");
}
