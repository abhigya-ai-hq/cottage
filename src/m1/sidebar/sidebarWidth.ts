/**
 * The desktop rail's width preference.
 *
 * The value belongs to the reader, so it lives in `localStorage` beside the
 * collapsed state; resizing the rail once should survive a reload. The CSS
 * token `--m1-sidebar-w` owns the default (`17.5rem`); this module owns the
 * range, the rem-to-pixel default, and the viewport clamp.
 *
 * The transcript keeps a floor. DESIGN.md asks for a 50-character measure at
 * the standard text size, which is about 408px of body text at 15px plus the
 * column's own gutter, so the rail yields once the main column reaches 476px.
 * That floor is why the maximum is a function of the viewport rather than one
 * constant: at 768px the rail can reach 292px, and from 896px up it can reach
 * the full 420px. The larger text steps scale the type without widening the
 * reading column, so the measure tightens to about 45 characters there; the
 * 50-character floor is a standard-text claim.
 */
export const SIDEBAR_WIDTH_KEY = "cottage.m1.sidebar-width";

/**
 * The authored default, in rem. This mirrors `--m1-sidebar-w` in `m1.css`;
 * `sidebarWidth.test.ts` reads the stylesheet and fails if the two drift.
 *
 * The default is a rem value, not a pixel value, so the rail follows the
 * reader's text-size step: 16/17/18px roots give 280/297.5/315px. A stored
 * preference is an absolute pixel width and does not move with the type.
 */
export const SIDEBAR_DEFAULT_REM = 17.5;

/** The root font-size a browser without a document resolves the default at. */
export const SIDEBAR_FALLBACK_FONT_SIZE = 16;

/** The no-DOM fallback, not the source of truth. */
export const SIDEBAR_DEFAULT_WIDTH = SIDEBAR_DEFAULT_REM * SIDEBAR_FALLBACK_FONT_SIZE;

export const SIDEBAR_MIN_WIDTH = 240;
export const SIDEBAR_MAX_WIDTH = 420;

/**
 * Main column kept at every desktop width; see the measure note above. At the
 * 768px maximum rail (292px) the prose is 417px, which is 51.1 characters —
 * 8.9px above the 50-character floor.
 */
export const SIDEBAR_MIN_MAIN_WIDTH = 476;

/** The root font-size in pixels, or the 16px fallback outside a browser. */
export function readRootFontSize(): number {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return SIDEBAR_FALLBACK_FONT_SIZE;
  }

  try {
    const size = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    return Number.isFinite(size) && size > 0 ? size : SIDEBAR_FALLBACK_FONT_SIZE;
  } catch {
    return SIDEBAR_FALLBACK_FONT_SIZE;
  }
}

/**
 * The default width at a root font-size. 16/17/18px give 280/297.5/315px.
 * The 0.5px is deliberate: the CSS token resolves to 297.5px, so rounding here
 * would make `aria-valuenow` disagree with the rendered rail.
 */
export function defaultSidebarWidth(rootFontSizePx: number = readRootFontSize()): number {
  const size = Number.isFinite(rootFontSizePx) && rootFontSizePx > 0 ? rootFontSizePx : 16;
  return SIDEBAR_DEFAULT_REM * size;
}

/**
 * The widest the rail may be at a viewport. Below the `md` breakpoint the rail
 * is a drawer rather than a column, so the minimum is the honest answer even
 * when the arithmetic would go lower.
 */
export function maxSidebarWidth(viewportWidth: number | null | undefined): number {
  if (viewportWidth === null || viewportWidth === undefined) return SIDEBAR_MAX_WIDTH;
  const available = viewportWidth - SIDEBAR_MIN_MAIN_WIDTH;
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, available));
}

/**
 * Clamps to the reader's range and the viewport. The result may be fractional:
 * the rem default at a 17px root is 297.5px. Callers that store a chosen width
 * round it; the default itself must not be rounded.
 */
export function clampSidebarWidth(value: number, viewportWidth?: number | null): number {
  if (!Number.isFinite(value)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.min(Math.max(value, SIDEBAR_MIN_WIDTH), maxSidebarWidth(viewportWidth));
}

/**
 * Reads a stored value. `null`, an empty string, and anything unreadable are
 * absent — the rem default then applies. `Number("")` is 0, so a plain
 * `Number(stored)` would turn a cleared key into a 240px preference.
 */
export function parseSidebarWidth(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;

  const value = raw.trim();
  if (value === "") return null;

  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;

  return clampSidebarWidth(parsed);
}

/** The storage operations the width preference needs. */
export type SidebarWidthStorage = {
  getItem(key: string): string | null;
  setItem?: (key: string, value: string) => void;
  removeItem?: (key: string) => void;
};

function defaultStorage(): SidebarWidthStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** The stored width, or null when the reader has not chosen one. */
export function readSidebarWidth(
  storage: SidebarWidthStorage | null = defaultStorage()
): number | null {
  if (storage === null) return null;

  try {
    return parseSidebarWidth(storage.getItem(SIDEBAR_WIDTH_KEY));
  } catch {
    return null;
  }
}

export function persistSidebarWidth(
  width: number,
  storage: SidebarWidthStorage | null = defaultStorage()
): void {
  if (storage === null || storage.setItem === undefined) return;

  try {
    storage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // A blocked localStorage must not break the shell.
  }
}

/** Removes the preference, so the rem default returns on the next render. */
export function clearSidebarWidth(storage: SidebarWidthStorage | null = defaultStorage()): void {
  if (storage === null || storage.removeItem === undefined) return;

  try {
    storage.removeItem(SIDEBAR_WIDTH_KEY);
  } catch {
    // A blocked localStorage must not break the shell.
  }
}
