/**
 * Utility for opening external URLs
 *
 * This module provides a unified way to open external URLs that works
 * correctly in both web browsers and Tauri environments.
 *
 * In Tauri apps, regular <a> tags with target="_blank" don't work properly.
 * We need to use the Tauri opener plugin to open URLs in the system browser.
 */

import { isTauri } from "@/utils/platform";

// State management for confirmation dialog
let urlConfirmationCallback: ((url: string) => void) | null = null;

export function setUrlConfirmationCallback(callback: ((url: string) => void) | null) {
  urlConfirmationCallback = callback;
}

/** The schemes this app hands to the operating system or a browser. */
const OPENABLE_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);

/**
 * Whether `url` is an address this app is willing to open.
 *
 * react-markdown's sanitizer already drops `javascript:` and `data:` when it
 * writes the anchor, but a browser is not the only caller: the confirmation
 * opens whatever string it was handed. Refusing anything outside these four
 * schemes removes the whole class instead of relying on the upstream filter
 * staying in place.
 */
export function isOpenableUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return OPENABLE_PROTOCOLS.has(parsed.protocol.toLowerCase());
}

/**
 * Opens an external URL in the appropriate way for the current environment
 *
 * - In web browsers: uses window.open()
 * - In Tauri apps: uses the opener plugin to open in system browser
 *
 * Resolves to whether the address was handed off. A blocked popup or an
 * unsupported scheme resolves to false rather than throwing, so a caller can
 * keep the address on screen and say what happened.
 *
 * @param url - The URL to open
 *
 * @example
 * ```typescript
 * // In a component
 * import { openExternalUrl } from '@/utils/openUrl';
 *
 * <a
 *   href={url}
 *   onClick={(e) => {
 *     e.preventDefault();
 *     openExternalUrl(url);
 *   }}
 * >
 *   Click me
 * </a>
 * ```
 */
export async function openExternalUrl(url: string): Promise<boolean> {
  if (!isOpenableUrl(url)) {
    console.warn("Refusing to open a URL with an unsupported scheme:", url);
    return false;
  }

  try {
    if (isTauri()) {
      // In Tauri, use the opener plugin
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(url);
      return true;
    }

    // In web browsers, use window.open
    const popup = window.open(url, "_blank", "noopener,noreferrer");
    if (!popup) {
      console.error("Failed to open URL - popup may be blocked:", url);
      return false;
    }
    return true;
  } catch (error) {
    console.error("Failed to open URL:", url, error);
    return false;
  }
}

/**
 * Offers an external URL to the mounted confirmation.
 *
 * A confirmation surface registers the callback for its lifetime. With none
 * registered this does nothing: a link that nothing confirmed must not open,
 * and a fallback that opens directly is exactly the fail-open default this
 * control exists to prevent.
 *
 * A tree that owns its own dialog uses `ExternalLinkContext` instead; this is
 * the module-level seam left for a caller that still registers a callback.
 *
 * @param url - The URL to offer for confirmation
 *
 * @example
 * ```typescript
 * // In a component
 * import { openExternalUrlWithConfirmation } from '@/utils/openUrl';
 *
 * <a
 *   href={url}
 *   onClick={(e) => {
 *     e.preventDefault();
 *     openExternalUrlWithConfirmation(url);
 *   }}
 * >
 *   Click me
 * </a>
 * ```
 */
export function openExternalUrlWithConfirmation(url: string): void {
  if (urlConfirmationCallback !== null) urlConfirmationCallback(url);
}
