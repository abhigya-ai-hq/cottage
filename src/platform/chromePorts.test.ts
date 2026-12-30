import { describe, expect, test } from "bun:test";
import {
  androidChromePort,
  createDesktopChromePort,
  desktopChromePort,
  iosChromePort,
  nullChromePort,
  webChromePort
} from "./chromePorts";
import { createPlatform, type PlatformDetection } from "./platform";

describe("desktop chrome", () => {
  test("invokes the existing window theme command with the chosen mode", () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const port = createDesktopChromePort({
      invoke: async (command, args) => {
        calls.push({ command, args });
      }
    });

    port.setTheme("dark");
    port.setTheme("system");

    expect(calls).toEqual([
      { command: "m1_set_window_theme", args: { theme: "dark" } },
      { command: "m1_set_window_theme", args: { theme: "system" } }
    ]);
  });

  test("a refused or rejected command never reaches the page", async () => {
    const port = createDesktopChromePort({
      invoke: async () => {
        throw "theme-failed";
      }
    });

    expect(() => port.setTheme("light")).not.toThrow();
    // Let the rejection settle; an unhandled rejection fails the test run.
    await Promise.resolve();
  });
});

describe("no-op chrome", () => {
  test("the web port applies nothing and never touches the shell", () => {
    expect(() => webChromePort.setTheme("dark")).not.toThrow();
  });

  test("iOS leaves the status bar to the OS", () => {
    expect(() => iosChromePort.setTheme("light")).not.toThrow();
  });

  test("Android leaves the system bars to the OS", () => {
    expect(() => androidChromePort.setTheme("dark")).not.toThrow();
  });

  test("an unsupported realm claims nothing", () => {
    expect(() => nullChromePort.setTheme("system")).not.toThrow();
  });
});

describe("platform composition", () => {
  function detection(overrides: Partial<PlatformDetection>): PlatformDetection {
    return {
      isTauriMobile: () => false,
      isTauriDesktop: () => false,
      isIOS: () => false,
      isAndroid: () => false,
      isNativeWebview: () => false,
      ...overrides
    };
  }

  test("picks the chrome adapter with the realm", () => {
    expect(createPlatform(detection({ isTauriMobile: () => true, isIOS: () => true })).chrome).toBe(
      iosChromePort
    );
    expect(
      createPlatform(detection({ isTauriMobile: () => true, isAndroid: () => true })).chrome
    ).toBe(androidChromePort);
    expect(createPlatform(detection({ isTauriDesktop: () => true })).chrome).toBe(
      desktopChromePort
    );
    expect(createPlatform(detection({})).chrome).toBe(webChromePort);
  });

  test("an unresolved native webview gets the fail-closed chrome port", () => {
    const platform = createPlatform(
      detection({
        isTauriDesktop: () => {
          throw new Error("platform not initialized");
        },
        isNativeWebview: () => true
      })
    );

    expect(platform.realm).toBe("unsupported");
    expect(platform.chrome).toBe(nullChromePort);
  });
});
