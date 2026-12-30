import { useEffect } from "react";

/** The shell reads this first, then falls back to the dynamic viewport unit. */
const APP_HEIGHT_VAR = "--m1-app-h";

/**
 * A keyboard is a viewport change the `dvh` unit does not see on iOS. WKWebView
 * keeps the layout viewport at full height when the keyboard opens, so a
 * bottom-pinned composer sits underneath it. `visualViewport` does report the
 * shrunken height; publish it as a variable the shell can use.
 *
 * The 64px threshold ignores browser-chrome collapse and one-pixel rounding.
 * A zoomed viewport is skipped too: `scale > 1` shrinks the visual viewport
 * without a keyboard, and trading layout height for zoom would crop the page.
 */
export function useAppViewportHeight(): void {
  useEffect(() => {
    if (typeof window === "undefined") return;
    const viewport = window.visualViewport;
    if (viewport === undefined || viewport === null) return;

    const root = document.documentElement;
    let frame = 0;

    const apply = () => {
      frame = 0;
      const covered = window.innerHeight - viewport.height;
      if (covered > 64 && viewport.scale <= 1.01) {
        root.style.setProperty(APP_HEIGHT_VAR, `${Math.round(viewport.height)}px`);
      } else {
        root.style.removeProperty(APP_HEIGHT_VAR);
      }
    };

    const schedule = () => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(apply);
    };

    apply();
    viewport.addEventListener("resize", schedule);
    viewport.addEventListener("scroll", schedule);
    window.addEventListener("orientationchange", schedule);

    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", schedule);
      viewport.removeEventListener("scroll", schedule);
      window.removeEventListener("orientationchange", schedule);
      root.style.removeProperty(APP_HEIGHT_VAR);
    };
  }, []);
}

/** Inline height for the app shell; the class `h-dvh` stays as the fallback. */
export const APP_HEIGHT_STYLE = { height: `var(${APP_HEIGHT_VAR}, 100dvh)` } as const;
