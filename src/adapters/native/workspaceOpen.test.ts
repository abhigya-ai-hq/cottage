import { describe, expect, test } from "bun:test";
import {
  createNativeWorkspaceOpen,
  OPEN_EXTERNAL_PATH_COMMAND,
  OPEN_PICKED_URI_COMMAND,
  PICK_DOCUMENT_URI_COMMAND,
  REVEAL_ITEM_COMMAND
} from "./workspaceOpen";

type Call = { command: string; args: Record<string, unknown> };

function invoker(
  responder?: (command: string, args: Record<string, unknown>) => Promise<unknown>
): { calls: Call[]; invoke: (command: string, args: Record<string, unknown>) => Promise<unknown> } {
  const calls: Call[] = [];
  return {
    calls,
    invoke: async (command, args) => {
      calls.push({ command, args });
      return responder?.(command, args);
    }
  };
}

describe("the native workspace opener", () => {
  test("desktop open and reveal call the host commands with the exact path", async () => {
    const { calls, invoke } = invoker(async () => null);
    const open = createNativeWorkspaceOpen(invoke, "desktop");
    const path = "/Users/reader/Projects/Pilot/O'Brien notes.md";

    await open.open(path);
    await open.reveal(path);

    expect(calls).toEqual([
      { command: OPEN_EXTERNAL_PATH_COMMAND, args: { path } },
      { command: REVEAL_ITEM_COMMAND, args: { path } }
    ]);
  });

  test("mobile open routes through the picker-URI command", async () => {
    const { calls, invoke } = invoker(async () => null);
    const open = createNativeWorkspaceOpen(invoke, "mobile");
    const uri = "content://com.android.providers.downloads.documents/document/42";

    await open.open(uri);

    expect(calls).toEqual([{ command: OPEN_PICKED_URI_COMMAND, args: { uri } }]);
    await expect(open.reveal(uri)).rejects.toThrow(
      "Showing in folder is not available on this device."
    );
    expect(calls).toHaveLength(1);
  });

  test("mobile pickDocument registers the selected URI with the host and handles cancel", async () => {
    const uri = "content://com.android.providers.downloads.documents/document/42";
    let granted: string | null = null;
    const { calls, invoke } = invoker(async (command, args) => {
      if (command === PICK_DOCUMENT_URI_COMMAND) {
        granted = uri;
        return uri;
      }
      if (command === OPEN_PICKED_URI_COMMAND) {
        if (granted === null || args.uri !== granted) throw new Error("agent-invalid-input");
        return null;
      }
      return null;
    });
    const mobile = createNativeWorkspaceOpen(invoke, "mobile");
    expect(typeof mobile.pickDocument).toBe("function");

    const selected = await mobile.pickDocument?.();
    expect(selected).toBe(uri);
    await mobile.open(selected ?? "");
    await mobile.open(uri);
    expect(calls).toEqual([
      { command: PICK_DOCUMENT_URI_COMMAND, args: {} },
      { command: OPEN_PICKED_URI_COMMAND, args: { uri } },
      { command: OPEN_PICKED_URI_COMMAND, args: { uri } }
    ]);

    const cancelled = createNativeWorkspaceOpen(async () => null, "mobile");
    expect(await cancelled.pickDocument?.()).toBeNull();

    const desktop = createNativeWorkspaceOpen(invoke, "desktop");
    expect(desktop.pickDocument).toBeUndefined();
  });

  test("a blank path is refused before any command", async () => {
    const { calls, invoke } = invoker(async () => null);
    const desktop = createNativeWorkspaceOpen(invoke, "desktop");
    const mobile = createNativeWorkspaceOpen(invoke, "mobile");

    await expect(desktop.open("   ")).rejects.toThrow("The workspace path is missing.");
    await expect(desktop.reveal("")).rejects.toThrow("The workspace path is missing.");
    await expect(mobile.open(" ")).rejects.toThrow("The workspace path is missing.");
    expect(calls).toEqual([]);
  });

  test("host rejection reaches the caller for open and reveal", async () => {
    const { invoke } = invoker(async () => {
      throw new Error("agent-workspace-approval-required");
    });
    const open = createNativeWorkspaceOpen(invoke, "desktop");

    await expect(open.open("/Projects/Pilot/report.md")).rejects.toThrow(
      "agent-workspace-approval-required"
    );
    await expect(open.reveal("/Projects/Pilot/report.md")).rejects.toThrow(
      "agent-workspace-approval-required"
    );
  });

  test("a host rejection of an outside or escaped path reaches the caller", async () => {
    const { calls, invoke } = invoker(async () => {
      throw new Error("agent-invalid-input");
    });
    const open = createNativeWorkspaceOpen(invoke, "desktop");

    await expect(open.open("/Projects/Pilot/../outside.md")).rejects.toThrow(
      "agent-invalid-input"
    );
    expect(calls).toEqual([
      {
        command: OPEN_EXTERNAL_PATH_COMMAND,
        args: { path: "/Projects/Pilot/../outside.md" }
      }
    ]);
  });

  test("re-picking approval works across repeated open calls and a restart refuses", async () => {
    const approved = new Set<string>(["/Projects/pilot-canonical"]);
    const { calls, invoke } = invoker(async (command, args) => {
      if (command === OPEN_EXTERNAL_PATH_COMMAND) {
        const path = String(args.path);
        if (![...approved].some((root) => path === root || path.startsWith(`${root}/`))) {
          throw new Error("agent-workspace-approval-required");
        }
      }
      return null;
    });
    const open = createNativeWorkspaceOpen(invoke, "desktop");
    const file = "/Projects/pilot-canonical/notes.md";

    await open.open(file);
    await open.open(file);
    approved.add("/Projects/repicked");
    await open.open("/Projects/repicked/notes.md");
    expect(calls).toHaveLength(3);

    // A fresh registry after restart has no approval until the picker runs again.
    approved.clear();
    await expect(open.open(file)).rejects.toThrow("agent-workspace-approval-required");
    approved.add("/Projects/pilot-canonical");
    await open.open(file);
    expect(calls).toHaveLength(5);
  });

  test("mobile rejects an arbitrary content URI until the picker grants it and after a re-pick", async () => {
    let granted: string | null = null;
    const { calls, invoke } = invoker(async (command, args) => {
      if (command === OPEN_PICKED_URI_COMMAND) {
        if (granted === null || args.uri !== granted) {
          throw new Error("agent-invalid-input");
        }
      }
      return null;
    });
    const open = createNativeWorkspaceOpen(invoke, "mobile");
    const first = "content://docs/first";
    const second = "content://docs/second";

    await expect(open.open(first)).rejects.toThrow("agent-invalid-input");
    granted = first;
    await open.open(first);
    granted = second;
    await expect(open.open(first)).rejects.toThrow("agent-invalid-input");
    await open.open(second);
    expect(calls).toHaveLength(4);
  });
});
