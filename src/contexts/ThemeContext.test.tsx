import { expect, test } from "bun:test";
import { act, create } from "react-test-renderer";
import { ThemeProvider, useOptionalTheme, useTheme } from "./ThemeContext";

function OptionalProbe() {
  const theme = useOptionalTheme();
  return <span data-testid="theme">{theme === null ? "null" : "present"}</span>;
}

function RequiredProbe() {
  useTheme();
  return <span />;
}

test("useOptionalTheme returns null outside a provider", () => {
  const renderer = create(<OptionalProbe />);

  expect(renderer.root.findByProps({ "data-testid": "theme" }).children).toEqual(["null"]);
});

test("useTheme still throws outside a provider", () => {
  const originalError = console.error;
  console.error = () => {};

  try {
    expect(() => create(<RequiredProbe />)).toThrow("useTheme must be used within a ThemeProvider");
  } finally {
    console.error = originalError;
  }
});

function ThemeSetter() {
  const { setTheme } = useTheme();
  return <button data-testid="choose-dark" onClick={() => setTheme("dark")} />;
}

/**
 * The provider already owns the root class and storage. This stand-in gives it
 * just enough of a browser to resolve a theme, and lets a test flip the OS
 * preference the way the webview would.
 */
function installThemeDom(initialDark: boolean) {
  const globals = globalThis as unknown as { window?: unknown; document?: unknown };
  const originalWindow = globals.window;
  const originalDocument = globals.document;
  const stored = new Map<string, string>();
  const classes = new Set<string>();
  const listeners = new Set<() => void>();
  let dark = initialDark;

  const media = {
    get matches() {
      return dark;
    },
    addEventListener: (_event: string, listener: () => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_event: string, listener: () => void) => {
      listeners.delete(listener);
    }
  };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => {
          stored.set(key, value);
        }
      },
      matchMedia: () => media
    }
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      documentElement: {
        classList: {
          add: (name: string) => classes.add(name),
          remove: (name: string) => classes.delete(name)
        },
        style: {} as { colorScheme?: string }
      }
    }
  });

  return {
    classes,
    flip(next: boolean) {
      dark = next;
      for (const listener of listeners) listener();
    },
    restore() {
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, "window", {
          configurable: true,
          value: originalWindow
        });
      }
      if (originalDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        Object.defineProperty(globalThis, "document", {
          configurable: true,
          value: originalDocument
        });
      }
    }
  };
}

test("the provider tells the chrome port about the chosen and resolved theme", () => {
  const dom = installThemeDom(false);
  const calls: string[] = [];
  const chrome = {
    setTheme: (next: "light" | "dark" | "system") => {
      calls.push(next);
    }
  };
  let renderer: ReturnType<typeof create> | undefined;

  try {
    act(() => {
      renderer = create(
        <ThemeProvider chrome={chrome}>
          <ThemeSetter />
        </ThemeProvider>
      );
    });

    // Mounting applies the stored mode to the shell, `system` included.
    expect(calls).toEqual(["system"]);

    // While the mode is `system`, the OS changes the native appearance itself;
    // the page follows through CSS and the port is not called again.
    act(() => dom.flip(true));
    expect(calls).toEqual(["system"]);
    expect(dom.classes.has("dark")).toBe(true);

    // One explicit change, one call: the old resolved theme is not sent first.
    act(() => renderer?.root.findByProps({ "data-testid": "choose-dark" }).props.onClick());
    expect(calls).toEqual(["system", "dark"]);

    // Re-choosing the active mode is not a change.
    act(() => renderer?.root.findByProps({ "data-testid": "choose-dark" }).props.onClick());
    expect(calls).toEqual(["system", "dark"]);
  } finally {
    renderer?.unmount();
    dom.restore();
  }
});
