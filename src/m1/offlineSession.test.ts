import { describe, expect, test } from "bun:test";
import { deriveLocator, toBase64Url } from "./accountSecret";
import {
  accountSecretKey,
  createAccountSecretStore,
  createMemoryAccountSecretKeyValueStore,
  type AccountSecretRecord
} from "./accountSecretStore";
import {
  OFFLINE_SESSION_KEY,
  OFFLINE_SESSION_VERSION,
  createOfflineSessionStore,
  offlineSessionFor
} from "./offlineSession";

function record(userId: string, acknowledged = true): AccountSecretRecord {
  return {
    userId,
    accountSecret: toBase64Url(new Uint8Array(32).fill(7)),
    locator: deriveLocator(new Uint8Array(32).fill(2)),
    envelopeVersion: 1,
    pinnedEnvelopeVersion: 1,
    createdAt: "2026-12-01T12:00:00.000Z",
    acknowledgedAt: acknowledged ? "2026-12-01T12:00:00.000Z" : null
  };
}

async function withWorkspace(userId: string, options: { readonly acknowledged?: boolean } = {}) {
  const values = createMemoryAccountSecretKeyValueStore();
  await createAccountSecretStore(values, userId).save(record(userId, options.acknowledged ?? true));
  return values;
}

describe("offlineSession", () => {
  test("a cached identity is returned only when its acknowledged workspace exists", async () => {
    const values = await withWorkspace("user-a");
    const store = createOfflineSessionStore(values);

    await store.write(offlineSessionFor("user-a", new Date("2026-12-02T12:00:00.000Z")));
    expect(await store.read()).toEqual({
      version: OFFLINE_SESSION_VERSION,
      userId: "user-a",
      savedAt: "2026-12-02T12:00:00.000Z"
    });

    // No Account Secret for that id is not a workspace this device owns.
    await store.write(offlineSessionFor("user-b"));
    expect(await store.read()).toBeNull();
  });

  test("an unacknowledged workspace is never opened from cache", async () => {
    const values = await withWorkspace("user-a", { acknowledged: false });
    const store = createOfflineSessionStore(values);
    await store.write(offlineSessionFor("user-a"));
    expect(await store.read()).toBeNull();
  });

  test("a corrupt or stale record fails closed", async () => {
    const values = await withWorkspace("user-a");
    const store = createOfflineSessionStore(values);

    await values.set(OFFLINE_SESSION_KEY, { version: 99, userId: "user-a" });
    expect(await store.read()).toBeNull();

    await values.set(OFFLINE_SESSION_KEY, { version: OFFLINE_SESSION_VERSION, userId: "" });
    expect(await store.read()).toBeNull();
  });

  test("clear forgets the identity and leaves the workspace record alone", async () => {
    const values = await withWorkspace("user-a");
    const store = createOfflineSessionStore(values);
    await store.write(offlineSessionFor("user-a"));
    await store.clear();
    expect(await store.read()).toBeNull();
    expect(await values.get(accountSecretKey("user-a"))).toBeDefined();
  });

  test("a storage error reads as no cached identity", async () => {
    const store = createOfflineSessionStore({
      async get() {
        throw new Error("indexeddb unavailable");
      },
      async set() {},
      async delete() {}
    });
    expect(await store.read()).toBeNull();
  });
});
