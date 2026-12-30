/**
 * Pre-router entry helpers for `/team-invite#token=...`.
 *
 * The invite token is read only from the URL fragment: fragments never reach a
 * server or access log, and this module never writes the token to storage or
 * console output. The fragment is cleared from the address bar as soon as the
 * page captures it.
 */

export const TEAM_INVITE_PATH = "/team-invite";
export const TEAM_INVITE_TOKEN_MIN = 32;
export const TEAM_INVITE_TOKEN_MAX = 128;

/** 32 random bytes in unpadded base64url, or another bounded base64url token. */
const TEAM_INVITE_TOKEN = new RegExp(
  `^[A-Za-z0-9_-]{${TEAM_INVITE_TOKEN_MIN},${TEAM_INVITE_TOKEN_MAX}}$`
);

/** True for `/team-invite` and `/team-invite/`. */
export function isTeamInviteEntry(location: Pick<Location, "pathname">): boolean {
  return location.pathname === TEAM_INVITE_PATH || location.pathname === `${TEAM_INVITE_PATH}/`;
}

/** Strict fragment parser: only an exact `#token=<base64url>` is accepted. */
export function readTeamInviteTokenFromHash(hash: string): string | null {
  if (typeof hash !== "string" || !hash.startsWith("#token=")) return null;
  const raw = hash.slice("#token=".length);
  return TEAM_INVITE_TOKEN.test(raw) ? raw : null;
}

/**
 * Removes the fragment from the address bar after the page has captured the
 * token. The path and query are preserved; no token ever enters history again.
 */
export function stripTeamInviteFragment(
  location: Pick<Location, "href">,
  history: Pick<History, "state" | "replaceState">
): void {
  let url: URL;
  try {
    url = new URL(location.href);
  } catch {
    return;
  }
  if (url.hash === "") return;
  try {
    history.replaceState(history.state, "", `${url.pathname}${url.search}`);
  } catch {
    // A sandboxed or history-less context; the invite still works from state.
  }
}
