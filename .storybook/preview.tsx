import { useEffect, type ReactNode } from "react";
import type { Preview } from "@storybook/react-vite";
import "../src/index.css";
import "../src/chat.css";
import "../src/m1/m1.css";
import "../src/m1/hljs.css";
import { ThemeProvider } from "../src/contexts/ThemeContext";
import { TooltipProvider } from "../src/components/ui/tooltip";

type M1ThemeMode = "light" | "dark" | "system";

function resolveTheme(mode: M1ThemeMode): "light" | "dark" {
  if (mode !== "system") {
    return mode;
  }

  if (typeof window === "undefined") {
    return "light";
  }

  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/**
 * Applies the toolbar theme to `<html>` for M1 stories only. The app's
 * ThemeProvider is a child, so its mount effect runs first and this effect
 * (the parent) wins. Portalled overlays need `.dark` on the root, not on a
 * story wrapper.
 */
function M1ThemeScope({ mode, children }: { mode: M1ThemeMode; children: ReactNode }) {
  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }

    const root = document.documentElement;
    const previousDark = root.classList.contains("dark");
    const previousScheme = root.style.colorScheme;
    const media =
      mode === "system" && typeof window !== "undefined"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;

    const apply = () => {
      const resolved = resolveTheme(mode);
      root.classList.toggle("dark", resolved === "dark");
      root.style.colorScheme = resolved;
    };

    apply();
    media?.addEventListener("change", apply);

    return () => {
      media?.removeEventListener("change", apply);
      root.classList.toggle("dark", previousDark);
      root.style.colorScheme = previousScheme;
    };
  }, [mode]);

  return <>{children}</>;
}

const preview: Preview = {
  parameters: {
    layout: "centered"
  },
  globalTypes: {
    m1Theme: {
      description: "Theme applied to <html> for M1 stories",
      defaultValue: "light",
      toolbar: {
        title: "M1 theme",
        icon: "mirror",
        items: [
          { value: "light", title: "Light" },
          { value: "dark", title: "Dark" },
          { value: "system", title: "System" }
        ],
        dynamicTitle: true
      }
    }
  },
  decorators: [
    (Story, context) => {
      const story = <Story />;
      const isM1 = Boolean(context.title?.startsWith("M1/"));
      // `contents` keeps the token scope without adding a layout box, so
      // full-height M1 screens keep resolving against the Storybook root.
      const scopedStory = isM1 ? (
        <div data-m1-app className="contents">
          {story}
        </div>
      ) : (
        story
      );

      const content = (
        <ThemeProvider>
          <TooltipProvider>
            {context.parameters.layout === "fullscreen" ? (
              scopedStory
            ) : (
              <div className="min-h-[200px] bg-background p-6 text-foreground">{scopedStory}</div>
            )}
          </TooltipProvider>
        </ThemeProvider>
      );

      if (!isM1) {
        return content;
      }

      const mode = (context.globals.m1Theme as M1ThemeMode | undefined) ?? "light";
      return <M1ThemeScope mode={mode}>{content}</M1ThemeScope>;
    }
  ]
};

export default preview;
