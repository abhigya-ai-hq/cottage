import { useCallback, useEffect, useState } from "react";
import {
  SIDEBAR_MIN_WIDTH,
  clampSidebarWidth,
  clearSidebarWidth,
  defaultSidebarWidth,
  maxSidebarWidth,
  persistSidebarWidth,
  readRootFontSize,
  readSidebarWidth
} from "./sidebarWidth";

export type SidebarWidthControl = {
  /** The width in force at this viewport. */
  width: number;
  /** The rem default at the current root font-size, before the viewport clamp. */
  defaultWidth: number;
  minWidth: number;
  /** The effective upper bound; it falls with the viewport. */
  maxWidth: number;
  /**
   * True when no width has been chosen: the CSS token supplies the width and
   * it follows the text-size step. False once a pixel width is stored.
   */
  isDefault: boolean;
  /**
   * Adopts a new width. `commit` stores the preference: a drag reports every
   * pointer sample with `false` and the release with `true`, so the rail does
   * not write localStorage on every pixel.
   */
  setWidth: (width: number, commit: boolean) => void;
  /** Clears the stored width and returns to the rem default. */
  resetWidth: () => void;
};

/**
 * Test- and SSR-safe viewport width. The rail only exists from `md` up, but a
 * narrow window still has to lower its maximum, because the transcript's
 * measure is the reason the maximum exists.
 */
function useViewportWidth(): number | null {
  const [viewportWidth, setViewportWidth] = useState<number | null>(() =>
    typeof window === "undefined" ? null : window.innerWidth
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const update = () => setViewportWidth(window.innerWidth);

    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  return viewportWidth;
}

/**
 * The root font-size in force. The settings sheet writes it to the document
 * element directly, so a mutation on that element's `style` attribute is the
 * signal; rem defaults that are already correct do not need to be measured.
 */
function useRootFontSize(): number {
  const [rootFontSize, setRootFontSize] = useState(readRootFontSize);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;

    const root = document.documentElement;
    const update = () => setRootFontSize(readRootFontSize());
    const observer = new MutationObserver(update);

    update();
    observer.observe(root, { attributes: true, attributeFilter: ["style"] });
    return () => observer.disconnect();
  }, []);

  return rootFontSize;
}

/**
 * The rail's width: the stored preference and the width in force at this
 * viewport. The two are kept separately so that shrinking the window narrows
 * the rail without erasing the reader's wider choice; growing it again
 * restores that choice.
 *
 * With no stored preference the width is the rem default, so a reader on the
 * larger text step gets a wider rail (315px at an 18px root). The CSS token
 * is left to resolve that width; the component only writes an inline pixel
 * value when the viewport clamp needs to narrow it.
 *
 * `initialWidth` seeds the state for a story or a test. The product leaves it
 * undefined and restores the stored preference instead.
 */
export function useSidebarWidth(initialWidth?: number): SidebarWidthControl {
  const [preferredWidth, setPreferredWidth] = useState<number | null>(() =>
    initialWidth === undefined ? readSidebarWidth() : clampSidebarWidth(initialWidth)
  );
  const viewportWidth = useViewportWidth();
  const rootFontSize = useRootFontSize();
  const defaultWidth = defaultSidebarWidth(rootFontSize);
  const maxWidth = maxSidebarWidth(viewportWidth);

  const width =
    preferredWidth === null
      ? Math.min(Math.max(defaultWidth, SIDEBAR_MIN_WIDTH), maxWidth)
      : clampSidebarWidth(preferredWidth, viewportWidth);

  const setWidth = useCallback(
    (next: number, commit: boolean) => {
      // A chosen width is a whole pixel; the rem default is the only value
      // that may be fractional.
      const clamped = Math.round(clampSidebarWidth(next, viewportWidth));
      setPreferredWidth(clamped);
      if (commit) persistSidebarWidth(clamped);
    },
    [viewportWidth]
  );

  const resetWidth = useCallback(() => {
    clearSidebarWidth();
    setPreferredWidth(null);
  }, []);

  return {
    width,
    defaultWidth,
    minWidth: SIDEBAR_MIN_WIDTH,
    maxWidth,
    isDefault: preferredWidth === null,
    setWidth,
    resetWidth
  };
}
