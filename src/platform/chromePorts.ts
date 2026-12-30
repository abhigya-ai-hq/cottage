/**
 * Native window-chrome mechanisms, one per realm.
 *
 * The page paints itself on every realm. This port only decides whether the
 * shell around the page follows the same appearance. It is a mechanism, not a
 * capability: there is no matrix row for it, and a realm that cannot theme its
 * chrome still ships the whole product.
 */

import { defaultInvoke, type Invoke } from "./invoke";

export type ChromeTheme = "light" | "dark" | "system";

/** How a realm applies the chosen appearance to its window chrome. */
export interface ChromePort {
  setTheme(theme: ChromeTheme): void;
}

export interface DesktopChromeOptions {
  /** Test seam: stand in for the Tauri command. */
  readonly invoke?: Invoke;
}

/**
 * The desktop shell's native appearance. The command accepts the same
 * light/dark/system model as the page, and `system` follows the OS.
 *
 * A shell that refuses the appearance keeps the OS default; the page has
 * already applied its own resolved theme, so the only consequence is a frame
 * that disagrees. That is not worth surfacing as a settings failure.
 */
export function createDesktopChromePort(options: DesktopChromeOptions = {}): ChromePort {
  const invoke = options.invoke ?? defaultInvoke;

  return {
    setTheme(theme) {
      try {
        void invoke("m1_set_window_theme", { theme }).catch(() => {});
      } catch {
        // A synchronously refusing invoke is the same non-event as a rejection.
      }
    }
  };
}

/** Stateless adapters; one instance is enough per realm. */
export const desktopChromePort: ChromePort = createDesktopChromePort();

/** The browser has no window chrome beyond the page itself. */
export const webChromePort: ChromePort = Object.freeze({
  setTheme() {}
});

/**
 * iOS has no per-app appearance command: the status bar and the native chrome
 * still follow the OS. The page's own theme applies through CSS, so this is a
 * no-op. The status-bar gap is recorded in `docs/parity.md`; it is unverified
 * on a physical device.
 */
export const iosChromePort: ChromePort = Object.freeze({
  setTheme() {}
});

/**
 * Android has no per-app appearance command yet: the system bars follow the OS
 * `uiMode` while the page follows the stored theme. The page still paints
 * itself, so this is a no-op; the status-bar mismatch is a known gap recorded
 * in `docs/parity.md`.
 */
export const androidChromePort: ChromePort = Object.freeze({
  setTheme() {}
});

/** A realm this tree does not offer never claims it changed the chrome. */
export const nullChromePort: ChromePort = Object.freeze({
  setTheme() {}
});
