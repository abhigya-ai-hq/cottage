/**
 * Theme bootstrap for the document shell.
 *
 * This runs from the bundled entry before the first React render, so the
 * stored appearance and the mobile browser chrome are settled without an
 * inline script. Production CSP therefore needs no `'unsafe-inline'` script
 * allowance. The light default in `index.html` is the canvas of the light
 * theme; this function swaps it only when the stored or system theme asks for
 * dark.
 */

export const THEME_STORAGE_KEY = "cottage-theme";

export interface ThemeBootstrapWindow {
  matchMedia(query: string): { matches: boolean };
}

export interface ThemeBootstrapDocument {
  documentElement: {
    classList: { add(token: string): void; contains(token: string): boolean };
    style: { colorScheme: string };
  };
  querySelector(selector: string): { setAttribute(name: string, value: string): void } | null;
}

export interface ThemeBootstrapObserver {
  observe(target: object, options: { attributeFilter: string[] }): void;
}

export interface ThemeBootstrapEnvironment {
  window: ThemeBootstrapWindow;
  document: ThemeBootstrapDocument;
  localStorage: { getItem(key: string): string | null };
  MutationObserver?: new (callback: () => void) => ThemeBootstrapObserver;
}

function defaultEnvironment(): ThemeBootstrapEnvironment {
  return {
    window,
    document,
    localStorage,
    MutationObserver: typeof MutationObserver === "function" ? MutationObserver : undefined
  };
}

export function bootstrapTheme(env: ThemeBootstrapEnvironment = defaultEnvironment()): void {
  const stored = env.localStorage.getItem(THEME_STORAGE_KEY);
  const isDark =
    stored === "dark" ||
    (stored !== "light" && env.window.matchMedia("(prefers-color-scheme: dark)").matches);

  const root = env.document.documentElement;

  if (isDark) {
    root.classList.add("dark");
    root.style.colorScheme = "dark";
  } else {
    root.style.colorScheme = "light";
  }

  // Mobile browser chrome is painted from this meta, and the canvas it sits
  // above is the M1 plane. Following `.dark` rather than the media query keeps
  // the two in step when the reader overrides the theme, and the observer
  // covers a toggle made after the first paint.
  const chrome = env.document.querySelector('meta[name="theme-color"]');

  function paintChrome(): void {
    if (chrome === null) return;
    chrome.setAttribute("content", root.classList.contains("dark") ? "#0F1514" : "#FBFBFA");
  }

  paintChrome();

  if (env.MutationObserver !== undefined) {
    new env.MutationObserver(paintChrome).observe(root, { attributeFilter: ["class"] });
  }
}
