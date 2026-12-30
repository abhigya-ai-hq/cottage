import { describe, expect, test } from "bun:test";
import type { FilePayload } from "@/ports/file";
import {
  androidFilePort,
  createAndroidFilePort,
  createDesktopFilePort,
  createIosFilePort,
  createWebFilePort,
  downloadInBrowser,
  nullFilePort
} from "./filePorts";
import { createPlatform, type PlatformDetection } from "./platform";

const FILE: FilePayload = {
  fileName: "cottage-recovery-key.txt",
  mime: "text/plain;charset=utf-8",
  parts: ["Cottage recovery key\n", "ABCD EFGH IJKL MNOP\n"]
};

const TEXT = FILE.parts.join("");

describe("web adapter", () => {
  test("a dispatched download is reported as requested, never saved", async () => {
    let clicked = 0;
    const port = createWebFilePort({
      startDownload: () => {
        clicked += 1;
        return true;
      }
    });

    expect(await port.save(FILE)).toEqual({ status: "requested" });
    expect(clicked).toBe(1);
  });

  test("a blocked download is a failure with fixed copy", async () => {
    const port = createWebFilePort({ startDownload: () => false });
    expect(await port.save(FILE)).toEqual({
      status: "failed",
      reason: "The browser blocked the download."
    });
  });
});

describe("desktop adapter", () => {
  test("saved only when the command says the bytes are on disk", async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const port = createDesktopFilePort({
      invoke: async (command, args) => {
        calls.push({ command, args });
        return true;
      }
    });

    expect(await port.save(FILE)).toEqual({ status: "saved" });
    expect(calls[0]?.command).toBe("save_export");
    expect(calls[0]?.args.fileName).toBe(FILE.fileName);
    expect(calls[0]?.args.contents).toBe(TEXT);
  });

  test("a dismissed dialog is cancelled, not saved", async () => {
    const port = createDesktopFilePort({ invoke: async () => false });
    expect(await port.save(FILE)).toEqual({ status: "cancelled" });
  });

  test("a refused save reports the fixed code, never a path", async () => {
    const port = createDesktopFilePort({
      invoke: async () => {
        throw "write-failed";
      }
    });
    expect(await port.save(FILE)).toEqual({
      status: "failed",
      reason: "The file couldn't be written."
    });

    const unknown = createDesktopFilePort({
      invoke: async () => {
        throw { message: "/Users/someone/secret/path" };
      }
    });
    const outcome = await unknown.save(FILE);
    expect(outcome).toEqual({ status: "failed", reason: "The file couldn't be saved." });
    expect(JSON.stringify(outcome)).not.toContain("/Users/");
  });
});

describe("iOS adapter", () => {
  test("a completed activity is shared, not saved", async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const port = createIosFilePort({
      invoke: async (command, args) => {
        calls.push({ command, args });
        return true;
      }
    });

    expect(await port.save(FILE)).toEqual({ status: "shared" });
    expect(calls[0]?.command).toBe("share_export");
    expect(calls[0]?.args.fileName).toBe(FILE.fileName);
    expect(calls[0]?.args.contents).toBe(TEXT);
  });

  test("a dismissed sheet is cancelled", async () => {
    const port = createIosFilePort({ invoke: async () => false });
    expect(await port.save(FILE)).toEqual({ status: "cancelled" });
  });

  test("a refused share reports fixed copy", async () => {
    const port = createIosFilePort({
      invoke: async () => {
        throw "share-open";
      }
    });
    expect(await port.save(FILE)).toEqual({
      status: "failed",
      reason: "Another share sheet is already open."
    });
  });

  test("a missing window reports its fixed code", async () => {
    const port = createIosFilePort({
      invoke: async () => {
        throw "no-window";
      }
    });
    expect(await port.save(FILE)).toEqual({
      status: "failed",
      reason: "There was no window to share from."
    });
  });

  test("a share that fails after presentation points at the destination", async () => {
    const port = createIosFilePort({
      invoke: async () => {
        throw "share-failed";
      }
    });
    expect(await port.save(FILE)).toEqual({
      status: "failed",
      reason: "The share didn't finish. Check the destination."
    });
  });
});

describe("Android adapter", () => {
  test("saved only after the document picker confirms the write", async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const port = createAndroidFilePort({
      invoke: async (command, args) => {
        calls.push({ command, args });
        return true;
      }
    });

    expect(await port.save(FILE)).toEqual({ status: "saved" });
    expect(calls[0]?.command).toBe("save_export");
    expect(calls[0]?.args.fileName).toBe(FILE.fileName);
    expect(calls[0]?.args.contents).toBe(TEXT);
  });

  test("a dismissed picker is cancelled, not saved", async () => {
    const port = createAndroidFilePort({ invoke: async () => false });
    expect(await port.save(FILE)).toEqual({ status: "cancelled" });
  });

  test("a timed-out save is reported as unconfirmed", async () => {
    const port = createAndroidFilePort({
      invoke: async () => {
        throw "save-unknown";
      }
    });
    expect(await port.save(FILE)).toEqual({
      status: "failed",
      reason: "The save may still finish. Check the destination."
    });
  });

  test("a refused write reports fixed copy, never the destination", async () => {
    const port = createAndroidFilePort({
      invoke: async () => {
        throw "write-failed";
      }
    });
    const outcome = await port.save(FILE);
    expect(outcome).toEqual({
      status: "failed",
      reason: "The file couldn't be written."
    });
    expect(JSON.stringify(outcome)).not.toContain("content://");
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

  test("picks the realm adapter", () => {
    expect(createPlatform(detection({ isTauriMobile: () => true, isIOS: () => true })).realm).toBe(
      "ios"
    );
    expect(
      createPlatform(detection({ isTauriMobile: () => true, isAndroid: () => true })).realm
    ).toBe("android");
    expect(createPlatform(detection({ isTauriDesktop: () => true })).realm).toBe("desktop");
    expect(createPlatform(detection({})).realm).toBe("web");
  });

  test("an unresolved native webview is fail-closed, never the browser", async () => {
    const platform = createPlatform(
      detection({
        isTauriDesktop: () => {
          throw new Error("platform not initialized");
        },
        isNativeWebview: () => true
      })
    );

    expect(platform.realm).toBe("unsupported");
    expect(await platform.file.save(FILE)).toEqual({
      status: "failed",
      reason: "Saving isn't available on this device."
    });
  });

  test("a confirmed browser still gets the browser mechanism", () => {
    expect(
      createPlatform(
        detection({
          isTauriDesktop: () => {
            throw new Error("platform not initialized");
          },
          isNativeWebview: () => false
        })
      ).realm
    ).toBe("web");
  });

  test("Android gets the document picker and the native session port", () => {
    const platform = createPlatform(
      detection({ isTauriMobile: () => true, isIOS: () => false, isAndroid: () => true })
    );

    expect(platform.realm).toBe("android");
    // The Android adapter is the shared native save port, not the fail-closed one.
    expect(platform.file).toBe(androidFilePort);
    expect(platform.file).not.toBe(nullFilePort);
  });
});

describe("browser download", () => {
  test("dispatches an anchor with the file name", () => {
    const created: Array<{ download: string; href: string; removed: boolean }> = [];

    const globals = globalThis as unknown as {
      document?: unknown;
      URL: typeof URL;
    };
    const originalDocument = globals.document;
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;

    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: {
          createElement: () => {
            const anchor = {
              download: "",
              href: "",
              rel: "",
              click: () => {},
              remove: () => {
                anchor.removed = true;
              },
              removed: false
            };
            created.push(anchor as never);
            return anchor;
          },
          body: { append: () => {} }
        }
      });
      URL.createObjectURL = () => "blob:cottage-export";
      URL.revokeObjectURL = () => {};

      expect(downloadInBrowser(FILE)).toBe(true);
      expect(created).toHaveLength(1);
      expect(created[0]?.download).toBe(FILE.fileName);
      expect(created[0]?.href).toBe("blob:cottage-export");
      expect(created[0]?.removed).toBe(true);
    } finally {
      if (originalDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        Object.defineProperty(globalThis, "document", {
          configurable: true,
          value: originalDocument
        });
      }
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });

  test("reports a refused dispatch instead of claiming a download", () => {
    expect(typeof document).toBe("undefined");
    expect(downloadInBrowser(FILE)).toBe(false);
  });

  test("a click that throws still removes the anchor", () => {
    const globals = globalThis as unknown as { document?: unknown };
    const originalDocument = globals.document;
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    let removed = false;

    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: {
          createElement: () => ({
            download: "",
            href: "",
            rel: "",
            click: () => {
              throw new Error("the webview has no download handler");
            },
            remove: () => {
              removed = true;
            }
          }),
          body: { append: () => {} }
        }
      });
      URL.createObjectURL = () => "blob:cottage-export";
      URL.revokeObjectURL = () => {};

      expect(downloadInBrowser(FILE)).toBe(false);
      // The refused node does not stay in the document.
      expect(removed).toBe(true);
    } finally {
      if (originalDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        Object.defineProperty(globalThis, "document", {
          configurable: true,
          value: originalDocument
        });
      }
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });
});
