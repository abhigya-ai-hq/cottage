import { expect, test } from "bun:test";
import {
  MEMORY_ENABLED_STORAGE_KEY,
  getMemoryEnabledSnapshot,
  readMemoryEnabled,
  subscribeMemoryEnabled,
  writeMemoryEnabled,
  type MemoryEnabledStorage
} from "./memoryEnabled";

function fakeStorage(initial: Record<string, string> = {}): MemoryEnabledStorage & {
  readonly values: Map<string, string>;
  blockedRead: boolean;
  blockedWrite: boolean;
} {
  const values = new Map(Object.entries(initial));
  const storage = {
    values,
    blockedRead: false,
    blockedWrite: false,
    getItem(key: string) {
      if (storage.blockedRead) throw new Error("blocked");
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (storage.blockedWrite) throw new Error("blocked");
      values.set(key, value);
    }
  };
  return storage;
}

function storageEvent(
  key: string | null,
  storageArea?: MemoryEnabledStorage | null
): Event {
  const event = new Event("storage");
  Object.defineProperty(event, "key", { value: key });
  Object.defineProperty(event, "storageArea", { value: storageArea ?? null });
  return event;
}

test("missing storage reads as enabled by default", () => {
  expect(readMemoryEnabled(fakeStorage())).toBe(true);
  expect(readMemoryEnabled(null)).toBe(true);
  expect(getMemoryEnabledSnapshot(fakeStorage())).toBe(true);
});

test("writes and reads false and true with the expected stored shape", () => {
  const storage = fakeStorage();
  const target = new EventTarget();

  expect(writeMemoryEnabled(false, storage, target)).toBe(true);
  expect(storage.values.get(MEMORY_ENABLED_STORAGE_KEY)).toBe(
    '{"schema":1,"enabled":false}'
  );
  expect(readMemoryEnabled(storage)).toBe(false);
  expect(getMemoryEnabledSnapshot(storage)).toBe(false);

  expect(writeMemoryEnabled(true, storage, target)).toBe(true);
  expect(storage.values.get(MEMORY_ENABLED_STORAGE_KEY)).toBe(
    '{"schema":1,"enabled":true}'
  );
  expect(readMemoryEnabled(storage)).toBe(true);
});

test("every malformed stored shape reads as enabled", () => {
  const shapes = [
    "",
    "not json",
    "null",
    "[]",
    "{}",
    "false",
    "true",
    '"hello"',
    "0",
    '{"schema":1}',
    '{"enabled":false}',
    '{"schema":2,"enabled":false}',
    '{"schema":1,"enabled":"false"}',
    '{"schema":1,"enabled":0}',
    '{"schema":1,"enabled":null}'
  ];
  for (const raw of shapes) {
    const storage = fakeStorage({ [MEMORY_ENABLED_STORAGE_KEY]: raw });
    expect(readMemoryEnabled(storage)).toBe(true);
  }
});

test("blocked storage reads as enabled and writes report false", () => {
  const storage = fakeStorage({ [MEMORY_ENABLED_STORAGE_KEY]: '{"schema":1,"enabled":false}' });
  storage.blockedRead = true;
  expect(readMemoryEnabled(storage)).toBe(true);

  storage.blockedRead = false;
  storage.blockedWrite = true;
  expect(writeMemoryEnabled(true, storage, new EventTarget())).toBe(false);
  // The failed write left the previous value untouched.
  storage.blockedWrite = false;
  expect(readMemoryEnabled(storage)).toBe(false);

  expect(writeMemoryEnabled(false, null, new EventTarget())).toBe(false);
});

test("a successful write notifies subscribers and unsubscribe stops delivery", () => {
  const storage = fakeStorage();
  const target = new EventTarget();
  let calls = 0;
  const unsubscribe = subscribeMemoryEnabled(() => {
    calls += 1;
  }, storage, target);

  expect(writeMemoryEnabled(false, storage, target)).toBe(true);
  expect(calls).toBe(1);
  expect(writeMemoryEnabled(true, storage, target)).toBe(true);
  expect(calls).toBe(2);

  // A failed write does not notify.
  storage.blockedWrite = true;
  expect(writeMemoryEnabled(false, storage, target)).toBe(false);
  expect(calls).toBe(2);
  storage.blockedWrite = false;

  unsubscribe();
  writeMemoryEnabled(false, storage, target);
  expect(calls).toBe(2);
});

test("cross-tab storage events forward only the same key and storage", () => {
  const storage = fakeStorage();
  const otherStorage = fakeStorage();
  const target = new EventTarget();
  let calls = 0;
  const unsubscribe = subscribeMemoryEnabled(
    () => {
      calls += 1;
    },
    storage,
    target
  );

  target.dispatchEvent(storageEvent(MEMORY_ENABLED_STORAGE_KEY, storage));
  expect(calls).toBe(1);

  target.dispatchEvent(storageEvent("other-key", storage));
  target.dispatchEvent(storageEvent(null, storage));
  target.dispatchEvent(storageEvent(MEMORY_ENABLED_STORAGE_KEY, otherStorage));
  expect(calls).toBe(1);

  unsubscribe();
  target.dispatchEvent(storageEvent(MEMORY_ENABLED_STORAGE_KEY, storage));
  expect(calls).toBe(1);
});

test("the preference is local-only and never imports Evolu or sync", async () => {
  const storage = fakeStorage();
  writeMemoryEnabled(false, storage, new EventTarget());
  expect([...storage.values.keys()]).toEqual([MEMORY_ENABLED_STORAGE_KEY]);

  const source = await Bun.file(new URL("./memoryEnabled.ts", import.meta.url)).text();
  expect(source).not.toMatch(/from\s+["']@evolu/);
  expect(source).not.toContain("./evolu");
});
