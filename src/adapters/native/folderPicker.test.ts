import { describe, expect, test } from "bun:test";
import type { Invoke } from "@/platform/invoke";
import {
  NATIVE_FOLDER_PICKER_COMMAND,
  createNativeFolderPicker,
  parseFolderChoice
} from "./folderPicker";

type Call = { command: string; args: Record<string, unknown> };

function recorder(answer: () => unknown): { calls: Call[]; invoke: Invoke } {
  const calls: Call[] = [];
  const invoke: Invoke = async (command, args) => {
    calls.push({ command, args });
    return answer();
  };
  return { calls, invoke };
}

describe("the native folder picker", () => {
  test("asks the dialog plugin for one directory", async () => {
    const { calls, invoke } = recorder(() => "/Users/reader/Projects/Pilot");

    const picked = await createNativeFolderPicker(invoke).pick();

    expect(picked).toBe("/Users/reader/Projects/Pilot");
    expect(calls).toEqual([
      {
        command: NATIVE_FOLDER_PICKER_COMMAND,
        args: { options: { directory: true, multiple: false } }
      }
    ]);
  });

  test("a cancelled chooser resolves to no choice", async () => {
    const { invoke } = recorder(() => null);

    expect(await createNativeFolderPicker(invoke).pick()).toBeNull();
  });

  test("a reply that is not one path reads as no choice", () => {
    for (const value of [null, undefined, "", "   ", true, 7, ["/a", "/b"], { path: "/a" }]) {
      expect(parseFolderChoice(value)).toBeNull();
    }
    expect(parseFolderChoice("/Users/reader/Projects/Pilot")).toBe("/Users/reader/Projects/Pilot");
  });

  test("a chooser that cannot open rejects", async () => {
    const invoke: Invoke = async () => {
      throw new Error("dialog not allowed");
    };

    await expect(createNativeFolderPicker(invoke).pick()).rejects.toThrow("dialog not allowed");
  });
});
