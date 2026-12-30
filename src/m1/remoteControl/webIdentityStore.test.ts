import { expect, test } from "bun:test";
import {
  ControlIdentityError,
  loadOrCreateWebControlIdentity
} from "../control/identity";
import {
  WEB_CONTROL_IDENTITY_STORAGE_PREFIX,
  createWebControlIdentityStore,
  type WebControlStorage
} from "./webIdentityStore";

class MemoryStorage implements WebControlStorage {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

const fixedRandom = (fill: number) => (length: number) => {
  const bytes = new Uint8Array(length);
  bytes.fill(fill);
  return bytes;
};

test("web identity store persists each user under a namespaced localStorage key", async () => {
  const storage = new MemoryStorage();
  const store = createWebControlIdentityStore(storage);

  const first = await loadOrCreateWebControlIdentity("user-a", store, fixedRandom(1));
  const second = await loadOrCreateWebControlIdentity("user-a", store, fixedRandom(2));
  expect(second.publicKey).toBe(first.publicKey);
  expect(Array.from(second.privateKey)).toEqual(Array.from(first.privateKey));

  const other = await loadOrCreateWebControlIdentity("user-b", store, fixedRandom(3));
  expect(other.publicKey).not.toBe(first.publicKey);

  const keys = [...storage.values.keys()].sort();
  expect(keys).toEqual(
    [
      `${WEB_CONTROL_IDENTITY_STORAGE_PREFIX}controlIdentity:user-a`,
      `${WEB_CONTROL_IDENTITY_STORAGE_PREFIX}controlIdentity:user-b`
    ].sort()
  );
  for (const key of keys) expect(key.startsWith("cottage:control:identity:")).toBe(true);
  const stored = JSON.parse(
    storage.values.get(`${WEB_CONTROL_IDENTITY_STORAGE_PREFIX}controlIdentity:user-a`) ?? "null"
  );
  expect(stored.userId).toBe("user-a");
  expect(stored.v).toBe(1);

  await store.delete?.("controlIdentity:user-a");
  expect(storage.values.has(`${WEB_CONTROL_IDENTITY_STORAGE_PREFIX}controlIdentity:user-a`)).toBe(
    false
  );
  expect(storage.values.has(`${WEB_CONTROL_IDENTITY_STORAGE_PREFIX}controlIdentity:user-b`)).toBe(
    true
  );
});

test("web identity store rejects malformed records instead of replacing them", async () => {
  const storage = new MemoryStorage();
  const key = `${WEB_CONTROL_IDENTITY_STORAGE_PREFIX}controlIdentity:user-a`;
  storage.values.set(key, "{not json");
  const store = createWebControlIdentityStore(storage);

  await expect(loadOrCreateWebControlIdentity("user-a", store)).rejects.toMatchObject({
    name: "ControlIdentityError",
    code: "invalid_record"
  });
  expect(storage.values.get(key)).toBe("{not json");
});

test("unavailable storage rejects with a fixed error and maps to unavailable identity", async () => {
  const throwing: WebControlStorage = {
    getItem() {
      throw new Error("storage disabled");
    },
    setItem() {
      throw new Error("storage disabled");
    },
    removeItem() {
      throw new Error("storage disabled");
    }
  };
  const store = createWebControlIdentityStore(throwing);
  let direct: unknown;
  try {
    await store.get("controlIdentity:user-a");
  } catch (error) {
    direct = error;
  }
  expect(direct).toBeInstanceOf(Error);
  expect((direct as Error).message).not.toContain("storage disabled");

  let failure: unknown;
  try {
    await loadOrCreateWebControlIdentity("user-a", store);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(ControlIdentityError);
  expect((failure as ControlIdentityError).code).toBe("unavailable");
  await expect(store.set("controlIdentity:user-a", { v: 1 })).rejects.toBeInstanceOf(Error);
  await expect(store.delete?.("controlIdentity:user-a")).rejects.toBeInstanceOf(Error);

  const noopStorage: WebControlStorage = {
    getItem: () => null,
    setItem: () => {
      throw new Error("quota");
    },
    removeItem: () => {}
  };
  await expect(
    loadOrCreateWebControlIdentity("user-a", createWebControlIdentityStore(noopStorage))
  ).rejects.toMatchObject({ code: "unavailable" });
});
