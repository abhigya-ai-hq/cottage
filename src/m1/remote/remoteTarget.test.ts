import { describe, expect, test } from "bun:test";
import {
  M1_PROJECT_REMOTE_STORAGE_KEY,
  clearRemoteTarget,
  getRemoteTarget,
  readRemoteTargets,
  setRemoteTarget,
  type RemoteTargetStorage
} from "./remoteTarget";

class MemoryStorage implements RemoteTargetStorage {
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
  const raw = storage.getItem(M1_PROJECT_REMOTE_STORAGE_KEY);
  return raw === null ? null : JSON.parse(raw);
}

describe("remote targets on this device", () => {
  test("an unread surface has no targets", () => {
    expect(readRemoteTargets(null)).toEqual({});
    expect(getRemoteTarget(null, "pilot")).toBeNull();
  });

  test("a chosen target round-trips under the versioned key", () => {
    const storage = new MemoryStorage();

    expect(setRemoteTarget(storage, "pilot", { alias: "studio", path: "/home/reader/pilot" })).toBe(
      true
    );

    expect(stored(storage)).toEqual({
      version: 1,
      targets: { pilot: { alias: "studio", path: "/home/reader/pilot" } }
    });
    expect(getRemoteTarget(storage, "pilot")).toEqual({
      alias: "studio",
      path: "/home/reader/pilot"
    });
  });

  test("two projects keep their own targets and changing one leaves the other", () => {
    const storage = new MemoryStorage();

    setRemoteTarget(storage, "pilot", { alias: "studio", path: "/home/reader/pilot" });
    setRemoteTarget(storage, "atlas", { alias: "box", path: "/srv/atlas" });
    setRemoteTarget(storage, "atlas", { alias: "box", path: "/srv/atlas-work" });

    expect(readRemoteTargets(storage)).toEqual({
      pilot: { alias: "studio", path: "/home/reader/pilot" },
      atlas: { alias: "box", path: "/srv/atlas-work" }
    });
  });

  test("clearing one project leaves the rest and reports what happened", () => {
    const storage = new MemoryStorage();
    setRemoteTarget(storage, "pilot", { alias: "studio", path: "/home/reader/pilot" });
    setRemoteTarget(storage, "atlas", { alias: "box", path: "/srv/atlas" });

    expect(clearRemoteTarget(storage, "pilot")).toBe(true);
    expect(readRemoteTargets(storage)).toEqual({
      atlas: { alias: "box", path: "/srv/atlas" }
    });
    expect(getRemoteTarget(storage, "pilot")).toBeNull();

    // Nothing left to forget: the surface says so instead of writing again.
    expect(clearRemoteTarget(storage, "pilot")).toBe(false);
    expect(clearRemoteTarget(storage, "missing")).toBe(false);
  });

  test("a target that names no host or no absolute path is refused", () => {
    const storage = new MemoryStorage();

    expect(setRemoteTarget(storage, "", { alias: "studio", path: "/home" })).toBe(false);
    expect(setRemoteTarget(storage, "pilot", { alias: " ", path: "/home" })).toBe(false);
    expect(setRemoteTarget(storage, "pilot", { alias: "studio", path: "relative/path" })).toBe(
      false
    );
    expect(setRemoteTarget(storage, "pilot", { alias: "studio", path: "   " })).toBe(false);
    expect(stored(storage)).toBeNull();
  });

  test("a refused write reports false and keeps the old value", () => {
    const storage = new MemoryStorage();
    setRemoteTarget(storage, "pilot", { alias: "studio", path: "/home/reader/pilot" });
    storage.failWrite = true;

    expect(setRemoteTarget(storage, "pilot", { alias: "box", path: "/srv/pilot" })).toBe(false);
    expect(clearRemoteTarget(storage, "pilot")).toBe(false);

    storage.failWrite = false;
    expect(getRemoteTarget(storage, "pilot")).toEqual({
      alias: "studio",
      path: "/home/reader/pilot"
    });
  });

  test("a corrupt document reads as no targets", () => {
    const storage = new MemoryStorage();
    storage.setItem(M1_PROJECT_REMOTE_STORAGE_KEY, "{not json");

    expect(readRemoteTargets(storage)).toEqual({});
  });

  test("another version reads as no targets", () => {
    const storage = new MemoryStorage();
    storage.setItem(
      M1_PROJECT_REMOTE_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        targets: { pilot: { alias: "studio", path: "/home/reader/pilot" } }
      })
    );

    expect(readRemoteTargets(storage)).toEqual({});
  });

  test("a damaged entry is dropped without losing the sound ones", () => {
    const storage = new MemoryStorage();
    storage.setItem(
      M1_PROJECT_REMOTE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        targets: {
          pilot: { alias: "studio", path: "/home/reader/pilot" },
          atlas: { alias: "", path: "/srv/atlas" },
          relay: { alias: "box", path: "srv/relay" },
          spare: "not a record"
        }
      })
    );

    expect(readRemoteTargets(storage)).toEqual({
      pilot: { alias: "studio", path: "/home/reader/pilot" }
    });
  });

  test("a document that is not a record reads as no targets", () => {
    const storage = new MemoryStorage();
    storage.setItem(M1_PROJECT_REMOTE_STORAGE_KEY, JSON.stringify([1, 2, 3]));

    expect(readRemoteTargets(storage)).toEqual({});
  });
});
