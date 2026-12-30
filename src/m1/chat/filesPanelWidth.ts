export const FILES_PANEL_MIN = 360;
export const FILES_PANEL_MAX = 720;
export const FILES_PANEL_DEFAULT = 480;

const FILES_PANEL_WIDTH_KEY = "cottage.m1.files.panel-width.v1";

/** Keep a stored or dragged width inside the panel's usable range. */
export function clampFilesPanelWidth(value: number): number {
  if (!Number.isFinite(value)) return FILES_PANEL_DEFAULT;
  return Math.min(FILES_PANEL_MAX, Math.max(FILES_PANEL_MIN, Math.round(value)));
}

export function readFilesPanelWidth(): number {
  if (typeof window === "undefined") return FILES_PANEL_DEFAULT;
  try {
    const raw = window.localStorage.getItem(FILES_PANEL_WIDTH_KEY);
    if (raw === null) return FILES_PANEL_DEFAULT;
    const value = Number(raw);
    return Number.isFinite(value) ? clampFilesPanelWidth(value) : FILES_PANEL_DEFAULT;
  } catch {
    return FILES_PANEL_DEFAULT;
  }
}

export function writeFilesPanelWidth(width: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(FILES_PANEL_WIDTH_KEY, String(clampFilesPanelWidth(width)));
  } catch {
    // A browser that refuses storage still keeps the width for this session.
  }
}
