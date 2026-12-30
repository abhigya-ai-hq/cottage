import { afterEach, expect, test } from "bun:test";
import {
  clearReplaceIntent,
  readReplaceIntent,
  replaceIntentApplies,
  writeReplaceIntent,
  type ReplaceIntent
} from "./replaceIntent";

const KEY = "m1:replace-intent:user-a";

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key: string) => items.get(key) ?? null,
    key: (index: number) => Array.from(items.keys())[index] ?? null,
    removeItem: (key: string) => {
      items.delete(key);
    },
    setItem: (key: string, value: string) => {
      items.set(key, value);
    }
  } as Storage;
}

const original = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");

function installStorage(value: unknown): void {
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    get: () => value
  });
}

afterEach(() => {
  if (original === undefined) {
    Reflect.deleteProperty(globalThis, "sessionStorage");
  } else {
    Object.defineProperty(globalThis, "sessionStorage", original);
  }
});

const intent: ReplaceIntent = { userId: "user-a", previousOwnerId: "owner-old" };

test("a written intent round-trips and clears", () => {
  const store = memoryStorage();
  installStorage(store);
  writeReplaceIntent(intent);
  expect(readReplaceIntent("user-a")).toEqual(intent);
  clearReplaceIntent("user-a");
  expect(readReplaceIntent("user-a")).toBeNull();
  expect(store.getItem(KEY)).toBeNull();
});

test("storage access that throws degrades to no intent and a silent write", () => {
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    get() {
      throw new Error("storage blocked");
    }
  });
  expect(readReplaceIntent("user-a")).toBeNull();
  expect(() => writeReplaceIntent(intent)).not.toThrow();
  expect(() => clearReplaceIntent("user-a")).not.toThrow();
});

test("a setItem failure still leaves start over working", () => {
  const store = memoryStorage();
  store.setItem = () => {
    throw new Error("quota");
  };
  installStorage(store);
  expect(() => writeReplaceIntent(intent)).not.toThrow();
  expect(readReplaceIntent("user-a")).toBeNull();
});

test("corrupt JSON and a different stored user id are ignored", () => {
  const store = memoryStorage();
  installStorage(store);
  store.setItem(KEY, "{not json");
  expect(readReplaceIntent("user-a")).toBeNull();
  store.setItem(KEY, JSON.stringify({ userId: "user-b", previousOwnerId: null }));
  expect(readReplaceIntent("user-a")).toBeNull();
});

test("previousOwnerId must be a string or null", () => {
  const store = memoryStorage();
  installStorage(store);
  for (const bad of [42, {}, [], true]) {
    store.setItem(KEY, JSON.stringify({ userId: "user-a", previousOwnerId: bad }));
    expect(readReplaceIntent("user-a")).toBeNull();
  }
  store.setItem(KEY, JSON.stringify({ userId: "user-a" }));
  expect(readReplaceIntent("user-a")).toBeNull();
  store.setItem(KEY, JSON.stringify({ userId: "user-a", previousOwnerId: null }));
  expect(readReplaceIntent("user-a")).toEqual({ userId: "user-a", previousOwnerId: null });
});

test("an intent applies to a new owner but not to the owner it replaced", () => {
  expect(replaceIntentApplies(intent, "owner-new")).toBe(true);
  expect(replaceIntentApplies(intent, "owner-old")).toBe(false);
  expect(replaceIntentApplies({ userId: "user-a", previousOwnerId: null }, "owner-old")).toBe(true);
});
