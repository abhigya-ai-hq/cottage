/**
 * The reset link the auth service mails is `<web origin>/?reset-password=<token>`.
 * The service builds it on its own web origin rather than under `/api/auth`,
 * which keeps the token out of the auth service's request path and its access
 * log. It is still a query parameter on the initial page load, so it can appear
 * in browser history and in a same-origin Referer; M1 mounts without the router,
 * so the gate reads it from the query string instead of opening a route.
 *
 * The read is pure so it is safe to call during render. Taking the token and
 * stripping it are separate steps: the reset flow keeps the token until it ends
 * so a reload after a transient failure can still retry.
 */
export const PASSWORD_RESET_PARAM = "reset-password";

/** Reads the token from a query string. Returns null when absent or empty. */
export function readPasswordResetToken(search: string): string | null {
  const token = new URLSearchParams(search).get(PASSWORD_RESET_PARAM);
  return token === null || token === "" ? null : token;
}

/** The token on the current page, if any. Safe when there is no window. */
export function currentPasswordResetToken(): string | null {
  if (typeof window === "undefined") return null;
  return readPasswordResetToken(window.location.search);
}

/**
 * Removes the token from the address bar without adding a history entry.
 *
 * A sandboxed frame can refuse the rewrite. That is not fatal: the caller keeps
 * the token in memory, and the worst case is a token left in the address bar.
 */
export function stripPasswordResetToken(): void {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(PASSWORD_RESET_PARAM)) return;
    url.searchParams.delete(PASSWORD_RESET_PARAM);
    window.history.replaceState(
      window.history.state,
      "",
      `${url.pathname}${url.search}${url.hash}`
    );
  } catch {
    // The address bar is read-only here; the caller still holds the token.
  }
}

/**
 * Reads and removes the token in one step. The signed-in app never mounts the
 * gate, so a component that always mounts must call this to keep a reset link
 * opened from an active session out of the address bar. The gate reads during
 * render, which runs before any effect that could take the token, so this is
 * safe to call from a parent.
 */
export function takeResetToken(): string | null {
  const token = currentPasswordResetToken();
  if (token !== null) stripPasswordResetToken();
  return token;
}
