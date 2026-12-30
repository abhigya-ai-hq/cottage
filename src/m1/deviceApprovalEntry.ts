/**
 * Entry helpers for the device sign-in approval page.
 *
 * The page is a pre-router branch in `main.tsx`: the M1 build does not mount
 * the TanStack router, so `/device` is handled before entry selection. The
 * helpers stay free of React and network code so startup can import them
 * without pulling the page into the initial bundle.
 */

export const DEVICE_APPROVAL_PATH = "/device";
export const DEVICE_CODE_LENGTH = 8;

const CODE_CHARACTERS = /[^A-Z0-9]/g;

/** True for `/device` and `/device/`. */
export function isDeviceApprovalEntry(location: Pick<Location, "pathname">): boolean {
  return (
    location.pathname === DEVICE_APPROVAL_PATH || location.pathname === `${DEVICE_APPROVAL_PATH}/`
  );
}

/**
 * Canonical form of the code typed by the user: uppercase A-Z and digits only,
 * cut to the code length. Separators (`-`, spaces) are display sugar.
 */
export function normalizeDeviceCode(raw: string): string {
  return raw.toUpperCase().replace(CODE_CHARACTERS, "").slice(0, DEVICE_CODE_LENGTH);
}

/**
 * Removes the whole query string from the address bar. The page never reads a
 * code from the URL: a crafted link must not prefill or approve anything.
 */
export function stripDeviceApprovalQuery(
  location: Pick<Location, "href" | "pathname" | "hash">,
  history: Pick<History, "state" | "replaceState">
): void {
  let url: URL;
  try {
    url = new URL(location.href);
  } catch {
    return;
  }

  if (url.search === "") return;
  try {
    history.replaceState(history.state, "", `${url.pathname}${url.hash}`);
  } catch {
    // A sandboxed or history-less context; the approval form still works.
  }
}
