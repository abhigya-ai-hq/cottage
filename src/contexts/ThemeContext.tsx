import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { ChromePort, ChromeTheme } from "@/platform/chromePorts";
import { createPlatform } from "@/platform/platform";
import { THEME_STORAGE_KEY } from "@/themeBootstrap";

/** The page and the native frame share one appearance model. */
export type Theme = ChromeTheme;
export type ResolvedTheme = "light" | "dark";

export interface ThemeContextValue {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  resolvedTheme: ResolvedTheme;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

function getSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined") {
    return "light";
  }

  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function getStoredTheme(): Theme {
  if (typeof window === "undefined") {
    return "system";
  }

  const storedTheme = window.localStorage.getItem(THEME_STORAGE_KEY);
  if (storedTheme === "light" || storedTheme === "dark" || storedTheme === "system") {
    return storedTheme;
  }

  return "system";
}

function applyRootTheme(nextResolvedTheme: ResolvedTheme) {
  const root = document.documentElement;
  if (nextResolvedTheme === "dark") {
    root.classList.add("dark");
    root.style.colorScheme = "dark";
    return;
  }

  root.classList.remove("dark");
  root.style.colorScheme = "light";
}

export function ThemeProvider({
  children,
  // The realm's chrome mechanism. Resolved after `waitForPlatform` on the
  // first render, and injectable so a test can describe a realm without a
  // webview. The page never asks which platform it is on.
  chrome = createPlatform().chrome
}: {
  children: ReactNode;
  chrome?: ChromePort;
}) {
  const [theme, setThemeState] = useState<Theme>(getStoredTheme);
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() => {
    const storedTheme = getStoredTheme();
    return storedTheme === "system" ? getSystemTheme() : storedTheme;
  });

  useEffect(() => {
    const nextResolvedTheme = theme === "system" ? getSystemTheme() : theme;
    setResolvedTheme(nextResolvedTheme);
    applyRootTheme(nextResolvedTheme);
  }, [theme]);

  // The shell follows the chosen appearance, `system` included. Only a chosen
  // mode is sent: while the mode is `system`, the OS changes the native
  // appearance on its own, and the page follows through CSS.
  useEffect(() => {
    chrome.setTheme(theme);
  }, [chrome, theme]);

  useEffect(() => {
    if (theme !== "system") {
      return;
    }

    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = () => {
      const nextResolvedTheme = mediaQuery.matches ? "dark" : "light";
      setResolvedTheme(nextResolvedTheme);
      applyRootTheme(nextResolvedTheme);
    };

    mediaQuery.addEventListener("change", handleChange);
    return () => mediaQuery.removeEventListener("change", handleChange);
  }, [theme]);

  const value = useMemo(
    () => ({
      theme,
      resolvedTheme,
      setTheme: (nextTheme: Theme) => {
        setThemeState(nextTheme);
        window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
      }
    }),
    [resolvedTheme, theme]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

/**
 * Theme for components that must also render without a provider (for example
 * the M1 settings sheet in a bare test renderer). Returns `null` instead of
 * throwing; it never reads storage or applies classes.
 */
export function useOptionalTheme(): ThemeContextValue | null {
  return useContext(ThemeContext) ?? null;
}

export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error("useTheme must be used within a ThemeProvider");
  }

  return context;
}
