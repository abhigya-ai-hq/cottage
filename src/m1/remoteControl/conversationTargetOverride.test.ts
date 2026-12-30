import { describe, expect, test } from "bun:test";
import {
  M1_CONVERSATION_LOCAL_TARGET_KEY,
  hasLocalTargetOverride,
  setLocalTargetOverride
} from "./conversationTargetOverride";

class MemoryStorage {
  readonly values = new Map<string, string>();
  failWrite = false;

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failWrite) throw new Error("write failed");
    this.values.set(key, value);
  }
}

describe("explicit local conversation override", () => {
  test("records and clears one conversation without touching siblings", () => {
    const storage = new MemoryStorage();
    expect(hasLocalTargetOverride(storage, "conv-a")).toBe(false);
    expect(setLocalTargetOverride(storage, "conv-a", true)).toBe(true);
    expect(setLocalTargetOverride(storage, "conv-b", true)).toBe(true);
    expect(hasLocalTargetOverride(storage, "conv-a")).toBe(true);
    expect(hasLocalTargetOverride(storage, "conv-b")).toBe(true);

    expect(setLocalTargetOverride(storage, "conv-a", false)).toBe(true);
    expect(hasLocalTargetOverride(storage, "conv-a")).toBe(false);
    expect(hasLocalTargetOverride(storage, "conv-b")).toBe(true);
  });

  test("refuses blank ids and reports failed writes without changing the set", () => {
    const storage = new MemoryStorage();
    expect(setLocalTargetOverride(storage, " ", true)).toBe(false);
    expect(hasLocalTargetOverride(storage, " ")).toBe(false);
    expect(setLocalTargetOverride(storage, "conv-a", true)).toBe(true);
    const before = storage.getItem(M1_CONVERSATION_LOCAL_TARGET_KEY);
    storage.failWrite = true;
    expect(setLocalTargetOverride(storage, "conv-b", true)).toBe(false);
    expect(storage.getItem(M1_CONVERSATION_LOCAL_TARGET_KEY)).toBe(before);
    expect(hasLocalTargetOverride(storage, "conv-b")).toBe(false);
  });

  test("unreadable documents read as no explicit local choice", () => {
    const storage = new MemoryStorage();
    storage.setItem(M1_CONVERSATION_LOCAL_TARGET_KEY, "{not json");
    expect(hasLocalTargetOverride(storage, "conv-a")).toBe(false);
    storage.setItem(
      M1_CONVERSATION_LOCAL_TARGET_KEY,
      JSON.stringify({ version: 2, conversations: ["conv-a"] })
    );
    expect(hasLocalTargetOverride(storage, "conv-a")).toBe(false);
  });
});
