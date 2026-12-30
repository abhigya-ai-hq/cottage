import { describe, expect, test } from "bun:test";
import {
  M1_PROJECT_WORKSPACE_STORAGE_KEY,
  clearProjectRoot,
  getProjectRoot,
  readProjectRoots,
  setProjectRoot,
  type ProjectWorkspaceStorage
} from "./projectWorkspace";

class MemoryStorage implements ProjectWorkspaceStorage {
  readonly values = new Map<string, string>();
  failWrite = false;

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failWrite) throw new Error("storage write failed");
    this.values.set(key, value);
  }
}

function stored(storage: MemoryStorage): unknown {
  const raw = storage.getItem(M1_PROJECT_WORKSPACE_STORAGE_KEY);
  return raw === null ? null : JSON.parse(raw);
}

describe("project roots on this device", () => {
  test("an unread surface has no roots", () => {
    expect(readProjectRoots(null)).toEqual({});
    expect(getProjectRoot(null, "pilot")).toBeNull();
  });

  test("a chosen root round-trips under the versioned key", () => {
    const storage = new MemoryStorage();

    expect(setProjectRoot(storage, "pilot", "/Users/reader/Projects/Pilot")).toBe(true);

    expect(stored(storage)).toEqual({
      version: 1,
      roots: { pilot: "/Users/reader/Projects/Pilot" }
    });
    expect(getProjectRoot(storage, "pilot")).toBe("/Users/reader/Projects/Pilot");
  });

  test("two projects keep their own folders", () => {
    const storage = new MemoryStorage();

    setProjectRoot(storage, "pilot", "/Projects/Pilot");
    setProjectRoot(storage, "atlas", "/Projects/Atlas");

    expect(readProjectRoots(storage)).toEqual({
      pilot: "/Projects/Pilot",
      atlas: "/Projects/Atlas"
    });
  });

  test("changing one root leaves the others alone", () => {
    const storage = new MemoryStorage();
    setProjectRoot(storage, "pilot", "/Projects/Pilot");
    setProjectRoot(storage, "atlas", "/Projects/Atlas");

    setProjectRoot(storage, "pilot", "/Volumes/Work/Pilot");

    expect(readProjectRoots(storage)).toEqual({
      pilot: "/Volumes/Work/Pilot",
      atlas: "/Projects/Atlas"
    });
  });

  test("re-approving a canonical root replaces only that project", () => {
    const storage = new MemoryStorage();
    setProjectRoot(storage, "pilot", "/Projects/pilot-link");
    setProjectRoot(storage, "atlas", "/Projects/Atlas");

    expect(setProjectRoot(storage, "pilot", "/Users/reader/Projects/Pilot")).toBe(true);

    expect(readProjectRoots(storage)).toEqual({
      pilot: "/Users/reader/Projects/Pilot",
      atlas: "/Projects/Atlas"
    });
  });

  test("a root is trimmed and a blank one is refused", () => {
    const storage = new MemoryStorage();

    expect(setProjectRoot(storage, "pilot", "  /Projects/Pilot  ")).toBe(true);
    expect(getProjectRoot(storage, "pilot")).toBe("/Projects/Pilot");
    expect(setProjectRoot(storage, "pilot", "   ")).toBe(false);
    expect(setProjectRoot(storage, "  ", "/Projects/Pilot")).toBe(false);
    expect(getProjectRoot(storage, "pilot")).toBe("/Projects/Pilot");
  });

  test("clearing a root forgets only that project", () => {
    const storage = new MemoryStorage();
    setProjectRoot(storage, "pilot", "/Projects/Pilot");
    setProjectRoot(storage, "atlas", "/Projects/Atlas");

    expect(clearProjectRoot(storage, "pilot")).toBe(true);

    expect(getProjectRoot(storage, "pilot")).toBeNull();
    expect(getProjectRoot(storage, "atlas")).toBe("/Projects/Atlas");
  });

  test("clearing a project that has no root changes nothing", () => {
    const storage = new MemoryStorage();
    setProjectRoot(storage, "pilot", "/Projects/Pilot");

    expect(clearProjectRoot(storage, "atlas")).toBe(true);

    expect(readProjectRoots(storage)).toEqual({ pilot: "/Projects/Pilot" });
  });

  test("corrupt JSON reads as no roots and is replaced by the next write", () => {
    const storage = new MemoryStorage();
    storage.setItem(M1_PROJECT_WORKSPACE_STORAGE_KEY, "{not json");

    expect(readProjectRoots(storage)).toEqual({});
    expect(setProjectRoot(storage, "pilot", "/Projects/Pilot")).toBe(true);
    expect(getProjectRoot(storage, "pilot")).toBe("/Projects/Pilot");
  });

  test("another version, a missing record, or bad entries read as no roots", () => {
    const storage = new MemoryStorage();
    const cases: unknown[] = [
      null,
      [],
      "roots",
      { version: 2, roots: { pilot: "/Projects/Pilot" } },
      { version: 1 },
      { version: 1, roots: [] },
      { version: 1, roots: { pilot: 7 } },
      { version: 1, roots: { " ": "/Projects/Pilot" } },
      { version: 1, roots: { pilot: "   " } }
    ];

    for (const value of cases) {
      storage.setItem(M1_PROJECT_WORKSPACE_STORAGE_KEY, JSON.stringify(value));
      expect(readProjectRoots(storage)).toEqual({});
    }
  });

  test("a store that refuses the write reports it", () => {
    const storage = new MemoryStorage();
    storage.failWrite = true;

    expect(setProjectRoot(storage, "pilot", "/Projects/Pilot")).toBe(false);
    expect(readProjectRoots(storage)).toEqual({});
  });
});
