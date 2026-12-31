import { beforeEach, expect, test } from "bun:test";
import { indexedDB } from "fake-indexeddb";
import {
  ACCOUNT_SECRET_DATABASE,
  AccountSecretStoreError,
  accountSecretKey,
  accountSecretStagingKey,
  createAccountSecretStore,
  createIndexedDbAccountSecretKeyValueStore,
  createMemoryAccountSecretKeyValueStore,
  newAccountSecretRecord,
  newLinkedAccountSecretRecord,
  type AccountSecretKeyValueStore
} from "./accountSecretStore";
import { deriveLocator, toBase64Url } from "./accountSecret";
import { wrapAccountSecret, type SealedAccountSecret } from "./accountSecretWrap";

const USER = "user-a";
const SECRET = new Uint8Array(32).fill(7);
const RECOVERY = new Uint8Array(32).fill(9);
const LOCATOR = deriveLocator(RECOVERY);
const ENVELOPE = new Uint8Array(131).fill(5);

beforeEach(async () => {
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(ACCOUNT_SECRET_DATABASE);
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
});

test("in-memory store round-trips save, acknowledge, and clear", async () => {
  const store = createAccountSecretStore(createMemoryAccountSecretKeyValueStore(), USER);
  expect(await store.load()).toBeNull();

  const record = newAccountSecretRecord(SECRET, LOCATOR, 1, USER);
  expect(record.accountSecret).toBe(toBase64Url(SECRET));
  expect(record.acknowledgedAt).toBeNull();
  await store.save(record);

  expect(await store.load()).toEqual(record);
  const acknowledged = await store.acknowledge("2026-11-28T12:00:00.000Z");
  expect(acknowledged.acknowledgedAt).toBe("2026-11-28T12:00:00.000Z");
  expect((await store.load())?.acknowledgedAt).toBe("2026-11-28T12:00:00.000Z");

  await store.clear();
  expect(await store.load()).toBeNull();
});

test("IndexedDB adapter commits writes before closing and round-trips", async () => {
  const values = createIndexedDbAccountSecretKeyValueStore(indexedDB);
  const store = createAccountSecretStore(values, USER);
  const record = newAccountSecretRecord(SECRET, LOCATOR, 1, USER);

  await store.save(record);
  expect(await store.load()).toEqual(record);

  await store.acknowledge("2026-11-28T13:00:00.000Z");
  expect((await store.load())?.acknowledgedAt).toBe("2026-11-28T13:00:00.000Z");

  await store.clear();
  expect(await store.load()).toBeNull();
});

test("two accounts on one browser cannot read each other's Account Secret", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const accountA = createAccountSecretStore(values, "account-a");
  const accountB = createAccountSecretStore(values, "account-b");
  const secretA = new Uint8Array(32).fill(1);
  const secretB = new Uint8Array(32).fill(2);

  await accountA.save(newAccountSecretRecord(secretA, LOCATOR, 1, "account-a"));

  expect(await accountB.load()).toBeNull();
  expect((await accountA.load())?.accountSecret).toBe(toBase64Url(secretA));

  await accountB.save(newAccountSecretRecord(secretB, LOCATOR, 1, "account-b"));
  expect((await accountA.load())?.accountSecret).toBe(toBase64Url(secretA));
  expect((await accountB.load())?.accountSecret).toBe(toBase64Url(secretB));
});

test("a corrupt or foreign record fails closed instead of onboarding again", async () => {
  const values = createMemoryAccountSecretKeyValueStore({
    [accountSecretKey(USER)]: {
      userId: USER,
      accountSecret: "not-a-secret",
      locator: LOCATOR,
      envelopeVersion: 1,
      createdAt: "2026-11-28T12:00:00.000Z",
      acknowledgedAt: null
    }
  });
  const store = createAccountSecretStore(values, USER);
  try {
    await store.load();
    throw new Error("expected a corrupt record error");
  } catch (error) {
    expect(error).toBeInstanceOf(AccountSecretStoreError);
    expect((error as AccountSecretStoreError).code).toBe("corrupt");
  }
});

test("the legacy mnemonic record is detected and cleared only for that account", async () => {
  const values = createMemoryAccountSecretKeyValueStore({
    "mnemonic:user-a": { userId: "user-a", mnemonic: "abandon abandon" },
    "mnemonic:user-b": { userId: "user-b", mnemonic: "abandon abandon" }
  });
  const storeA = createAccountSecretStore(values, "user-a");

  expect(await storeA.hasLegacyMnemonic()).toBe(true);
  await storeA.clearLegacyMnemonic();
  expect(await storeA.hasLegacyMnemonic()).toBe(false);
  expect(await values.get("mnemonic:user-b")).toBeDefined();
  expect(await values.get("accountSecret:user-a")).toBeUndefined();
});

test("envelope pins are persisted and isolated per account", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const accountA = createAccountSecretStore(values, "account-a");
  const accountB = createAccountSecretStore(values, "account-b");

  const recordA = {
    ...newAccountSecretRecord(new Uint8Array(32).fill(1), LOCATOR, 1, "account-a"),
    pinnedEnvelopeVersion: 5
  };
  const recordB = {
    ...newAccountSecretRecord(new Uint8Array(32).fill(2), LOCATOR, 1, "account-b"),
    pinnedEnvelopeVersion: 2
  };
  await accountA.save(recordA);
  await accountB.save(recordB);

  expect((await accountA.load())?.pinnedEnvelopeVersion).toBe(5);
  expect((await accountB.load())?.pinnedEnvelopeVersion).toBe(2);

  await accountA.acknowledge("2026-11-28T12:00:00.000Z");
  expect((await accountA.load())?.pinnedEnvelopeVersion).toBe(5);
  expect((await accountB.load())?.pinnedEnvelopeVersion).toBe(2);

  await accountA.clear();
  expect(await accountA.load()).toBeNull();
  expect((await accountB.load())?.pinnedEnvelopeVersion).toBe(2);
});

test("a record without a pin is pinned at its stored envelope version", async () => {
  const values = createMemoryAccountSecretKeyValueStore({
    [accountSecretKey(USER)]: {
      userId: USER,
      accountSecret: toBase64Url(SECRET),
      locator: LOCATOR,
      envelopeVersion: 3,
      createdAt: "2026-11-28T12:00:00.000Z",
      acknowledgedAt: "2026-11-28T12:00:00.000Z"
    }
  });
  const store = createAccountSecretStore(values, USER);
  expect((await store.load())?.pinnedEnvelopeVersion).toBe(3);
});

test("a pending retired locator round-trips and an absent one stays absent", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const store = createAccountSecretStore(values, USER);
  const record = newAccountSecretRecord(SECRET, LOCATOR, 1, USER);
  await store.save(record);
  expect((await store.load())?.retiredLocator).toBeUndefined();

  const retired = deriveLocator(new Uint8Array(32).fill(0x11));
  await store.save({ ...record, retiredLocator: retired });
  expect((await store.load())?.retiredLocator).toBe(retired);

  await store.save({ ...record, retiredLocator: null });
  expect((await store.load())?.retiredLocator).toBeUndefined();
});

test("a retired locator that names the current envelope is corrupt", async () => {
  const values = createMemoryAccountSecretKeyValueStore({
    [accountSecretKey(USER)]: {
      userId: USER,
      accountSecret: toBase64Url(SECRET),
      locator: LOCATOR,
      envelopeVersion: 1,
      pinnedEnvelopeVersion: 1,
      retiredLocator: LOCATOR,
      createdAt: "2026-11-28T12:00:00.000Z",
      acknowledgedAt: "2026-11-28T12:00:00.000Z"
    }
  });

  await expect(createAccountSecretStore(values, USER).load()).rejects.toMatchObject({
    code: "corrupt"
  });
});

test("a sealed record carries a pending retired locator", async () => {
  const retired = deriveLocator(new Uint8Array(32).fill(0x12));
  const sealed = await sealedStoredValue(USER, SECRET);
  const values = createMemoryAccountSecretKeyValueStore({
    [accountSecretKey(USER)]: { ...sealed, retiredLocator: retired }
  });

  const loaded = await createAccountSecretStore(values, USER).load();
  expect(loaded?.accountSecret).toBe(toBase64Url(SECRET));
  expect(loaded?.retiredLocator).toBe(retired);
});

test("a retired locator on a linked record is corrupt", async () => {
  const values = createMemoryAccountSecretKeyValueStore({
    [accountSecretKey(USER)]: {
      userId: USER,
      accountSecret: toBase64Url(SECRET),
      locator: null,
      envelopeVersion: null,
      pinnedEnvelopeVersion: 0,
      retiredLocator: deriveLocator(new Uint8Array(32).fill(0x13)),
      createdAt: "2026-11-28T12:00:00.000Z",
      acknowledgedAt: "2026-11-28T12:00:00.000Z"
    }
  });

  await expect(createAccountSecretStore(values, USER).load()).rejects.toMatchObject({
    code: "corrupt"
  });
});

test("an account-scoped store never sees another account's legacy record", async () => {
  const values = createMemoryAccountSecretKeyValueStore({
    "mnemonic:user-b": { userId: "user-b", mnemonic: "abandon abandon" }
  });
  const storeA = createAccountSecretStore(values, "user-a");
  expect(await storeA.hasLegacyMnemonic()).toBe(false);
});

test("a linked record has no envelope locator and round-trips acknowledged", async () => {
  const store = createAccountSecretStore(createMemoryAccountSecretKeyValueStore(), USER);
  const record = newLinkedAccountSecretRecord(
    SECRET,
    USER,
    () => new Date("2026-11-29T10:00:00.000Z")
  );

  expect(record.locator).toBeNull();
  expect(record.envelopeVersion).toBeNull();
  expect(record.pinnedEnvelopeVersion).toBe(0);
  expect(record.acknowledgedAt).toBe("2026-11-29T10:00:00.000Z");
  expect(record.accountSecret).toBe(toBase64Url(SECRET));

  await store.save(record);
  expect(await store.load()).toEqual(record);
});

test("a half-linked record with only one null envelope field is corrupt", async () => {
  const values = createMemoryAccountSecretKeyValueStore({
    [accountSecretKey(USER)]: {
      userId: USER,
      accountSecret: toBase64Url(SECRET),
      locator: LOCATOR,
      envelopeVersion: null,
      pinnedEnvelopeVersion: 0,
      createdAt: "2026-11-29T10:00:00.000Z",
      acknowledgedAt: "2026-11-29T10:00:00.000Z"
    }
  });
  try {
    await createAccountSecretStore(values, USER).load();
    throw new Error("expected a corrupt record error");
  } catch (error) {
    expect(error).toBeInstanceOf(AccountSecretStoreError);
    expect((error as AccountSecretStoreError).code).toBe("corrupt");
  }
});

test("create-if-absent keeps the first concurrent onboarding record", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const first = createAccountSecretStore(values, USER);
  const second = createAccountSecretStore(values, USER);
  const firstRecord = newAccountSecretRecord(SECRET, LOCATOR, 1, USER);
  const secondSecret = new Uint8Array(32).fill(8);
  const secondRecord = newAccountSecretRecord(secondSecret, LOCATOR, 1, USER);

  await first.create(firstRecord);
  await expect(second.create(secondRecord)).rejects.toMatchObject({ code: "exists" });

  expect(await first.load()).toEqual(firstRecord);
  expect((await second.load())?.accountSecret).toBe(toBase64Url(SECRET));
});

test("save refuses to replace a different Account Secret", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const store = createAccountSecretStore(values, USER);
  const first = newAccountSecretRecord(SECRET, LOCATOR, 1, USER);
  const other = newAccountSecretRecord(new Uint8Array(32).fill(9), LOCATOR, 1, USER);

  await store.create(first);
  await expect(store.save(other)).rejects.toMatchObject({ code: "exists" });
  await store.save({ ...first, pinnedEnvelopeVersion: 2 });

  const stored = await store.load();
  expect(stored?.accountSecret).toBe(toBase64Url(SECRET));
  expect(stored?.pinnedEnvelopeVersion).toBe(2);
});

test("the IndexedDB adapter checks create-if-absent in one transaction", async () => {
  const values = createIndexedDbAccountSecretKeyValueStore(indexedDB);
  const store = createAccountSecretStore(values, USER);
  const first = newAccountSecretRecord(SECRET, LOCATOR, 1, USER);
  const other = newAccountSecretRecord(new Uint8Array(32).fill(10), LOCATOR, 1, USER);

  await store.create(first);
  await expect(store.create(other)).rejects.toMatchObject({ code: "exists" });
  expect((await store.load())?.accountSecret).toBe(toBase64Url(SECRET));
});

test("create keeps a plaintext record when this context cannot seal", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const store = createAccountSecretStore(values, USER, { scope: { crypto: {} } });
  const record = newAccountSecretRecord(SECRET, LOCATOR, 1, USER);

  await store.create(record);

  const raw = storedFields(await values.get(accountSecretKey(USER)));
  expect(raw.accountSecret).toBe(toBase64Url(SECRET));
  expect(raw.wrappedSecret).toBeUndefined();
  expect(await values.get(accountSecretStagingKey(USER))).toBeUndefined();
  expect(await store.load()).toEqual(record);
});

test("create retries in plaintext when the sealed value cannot be cloned", async () => {
  const base = createMemoryAccountSecretKeyValueStore();
  const values: AccountSecretKeyValueStore = {
    get: (name) => base.get(name),
    delete: (name) => base.delete(name),
    set: (name, value) => base.set(name, value),
    async createIfAbsent(name, value) {
      if (storedFields(value).wrappingKey !== undefined) {
        throw new DOMException("The object could not be cloned.", "DataCloneError");
      }
      return base.createIfAbsent!(name, value);
    }
  };
  const store = createAccountSecretStore(values, USER);
  const record = newAccountSecretRecord(SECRET, LOCATOR, 1, USER);

  await store.create(record);

  const raw = storedFields(await base.get(accountSecretKey(USER)));
  expect(raw.accountSecret).toBe(toBase64Url(SECRET));
  expect(raw.wrappedSecret).toBeUndefined();
  expect(await store.load()).toEqual(record);
});

test("create falls back to plaintext when the written handle will not open", async () => {
  const base = createMemoryAccountSecretKeyValueStore();
  const values: AccountSecretKeyValueStore = {
    get: (name) => base.get(name),
    delete: (name) => base.delete(name),
    set: (name, value) => base.set(name, value),
    async createIfAbsent(name, value) {
      const raw = storedFields(value);
      // The write is accepted, but the handle does not come back out usable;
      // this is what a store that accepts a CryptoKey and then drops it looks
      // like one read later.
      await base.set(name, raw.wrappingKey === undefined ? value : { ...raw, wrappingKey: null });
      return true;
    }
  };
  const store = createAccountSecretStore(values, USER);
  const record = newAccountSecretRecord(SECRET, LOCATOR, 1, USER);

  await store.create(record);

  const raw = storedFields(await base.get(accountSecretKey(USER)));
  expect(raw.accountSecret).toBe(toBase64Url(SECRET));
  expect(raw.wrappedSecret).toBeUndefined();
  expect(await store.load()).toEqual(record);
});

/** A record in the shape this client wrote before the seal existed. */
function plaintextStoredValue(userId: string, secret: Uint8Array = SECRET) {
  return {
    userId,
    accountSecret: toBase64Url(secret),
    locator: LOCATOR,
    envelopeVersion: 1,
    pinnedEnvelopeVersion: 1,
    createdAt: "2026-11-28T12:00:00.000Z",
    acknowledgedAt: "2026-11-28T12:00:00.000Z"
  };
}

/** A record in the sealed shape the store writes. */
async function sealedStoredValue(userId: string, secret: Uint8Array) {
  const sealed: SealedAccountSecret = await wrapAccountSecret({
    userId,
    accountSecret: secret
  });
  return {
    userId,
    wrappedSecret: sealed.wrappedSecret,
    wrappingKey: sealed.wrappingKey,
    locator: LOCATOR,
    envelopeVersion: 1,
    pinnedEnvelopeVersion: 1,
    createdAt: "2026-11-28T12:00:00.000Z",
    acknowledgedAt: "2026-11-28T12:00:00.000Z"
  };
}

function storedFields(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

test("a written record holds no readable Account Secret", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const store = createAccountSecretStore(values, USER);

  await store.save(newAccountSecretRecord(SECRET, LOCATOR, 1, USER));

  const raw = storedFields(await values.get(accountSecretKey(USER)));
  expect(raw.accountSecret).toBeUndefined();
  expect(raw.wrappedSecret).toBeDefined();
  expect(raw.wrappingKey).toBeInstanceOf(CryptoKey);
  expect((raw.wrappingKey as CryptoKey).extractable).toBe(false);

  const serialised = JSON.stringify(raw);
  expect(serialised).not.toContain(toBase64Url(SECRET));
  expect(serialised).not.toContain(Buffer.from(SECRET).toString("hex"));
  expect((await store.load())?.accountSecret).toBe(toBase64Url(SECRET));
});

test("a plaintext record is upgraded on read, staging first and only then the record", async () => {
  const base = createMemoryAccountSecretKeyValueStore({
    [accountSecretKey(USER)]: plaintextStoredValue(USER)
  });
  const writes: string[] = [];
  const values: AccountSecretKeyValueStore = {
    get: (name) => base.get(name),
    delete: (name) => base.delete(name),
    createIfAbsent: (name, value) => base.createIfAbsent!(name, value),
    async set(name, value) {
      writes.push(name);
      return base.set(name, value);
    }
  };
  const store = createAccountSecretStore(values, USER);

  const loaded = await store.load();
  expect(loaded?.accountSecret).toBe(toBase64Url(SECRET));
  expect(loaded?.locator).toBe(LOCATOR);
  expect(loaded?.pinnedEnvelopeVersion).toBe(1);
  expect(loaded?.acknowledgedAt).toBe("2026-11-28T12:00:00.000Z");

  // The sealed copy is written to the staging key, read back, and only then
  // does it replace the plaintext record.
  expect(writes).toEqual([accountSecretStagingKey(USER), accountSecretKey(USER)]);

  const raw = storedFields(await base.get(accountSecretKey(USER)));
  expect(raw.accountSecret).toBeUndefined();
  expect(raw.wrappedSecret).toBeDefined();
  expect(await base.get(accountSecretStagingKey(USER))).toBeUndefined();

  // A fresh store instance over the same entries still opens the same record.
  expect(await createAccountSecretStore(base, USER).load()).toEqual(loaded);
});

test("an upgrade that cannot stage the sealed copy leaves the plaintext record intact", async () => {
  const base = createMemoryAccountSecretKeyValueStore({
    [accountSecretKey(USER)]: plaintextStoredValue(USER)
  });
  const values: AccountSecretKeyValueStore = {
    get: (name) => base.get(name),
    delete: (name) => base.delete(name),
    createIfAbsent: (name, value) => base.createIfAbsent!(name, value),
    async set(name, value) {
      if (name === accountSecretStagingKey(USER)) throw new Error("QuotaExceededError");
      return base.set(name, value);
    }
  };
  const store = createAccountSecretStore(values, USER);

  // Losing the workspace is worse than keeping the record the browser already
  // had, so the read still succeeds.
  const loaded = await store.load();
  expect(loaded?.accountSecret).toBe(toBase64Url(SECRET));
  const raw = storedFields(await base.get(accountSecretKey(USER)));
  expect(raw.accountSecret).toBe(toBase64Url(SECRET));
  expect(raw.wrappedSecret).toBeUndefined();
});

test("a sealed record that will not open is recovered from the staging copy", async () => {
  const right = await sealedStoredValue(USER, SECRET);
  const wrong = await sealedStoredValue(USER, new Uint8Array(32).fill(9));
  const values = createMemoryAccountSecretKeyValueStore({
    // The primary record carries a key that does not match its ciphertext (a
    // substituted or lost handle), plus a readable staging copy.
    [accountSecretKey(USER)]: { ...right, wrappingKey: wrong.wrappingKey },
    [accountSecretStagingKey(USER)]: right
  });
  const store = createAccountSecretStore(values, USER);

  expect((await store.load())?.accountSecret).toBe(toBase64Url(SECRET));

  const raw = storedFields(await values.get(accountSecretKey(USER)));
  expect(raw.accountSecret).toBeUndefined();
  expect(raw.wrappedSecret).toBeDefined();
  expect(await values.get(accountSecretStagingKey(USER))).toBeUndefined();

  // With no staging copy left, the same failure is a corrupt record.
  const withoutRecovery = createMemoryAccountSecretKeyValueStore({
    [accountSecretKey(USER)]: { ...right, wrappingKey: wrong.wrappingKey }
  });
  await expect(createAccountSecretStore(withoutRecovery, USER).load()).rejects.toMatchObject({
    code: "corrupt"
  });
});

test("a sealed record bound to another account cannot be opened here", async () => {
  const foreign = await sealedStoredValue("user-b", SECRET);
  const values = createMemoryAccountSecretKeyValueStore({
    [accountSecretKey(USER)]: { ...foreign, userId: USER }
  });

  await expect(createAccountSecretStore(values, USER).load()).rejects.toMatchObject({
    code: "corrupt"
  });
});

test("a record carrying both a sealed and a plaintext secret is rejected", async () => {
  const sealed = await sealedStoredValue(USER, SECRET);
  const values = createMemoryAccountSecretKeyValueStore({
    [accountSecretKey(USER)]: { ...sealed, accountSecret: toBase64Url(SECRET) }
  });

  await expect(createAccountSecretStore(values, USER).load()).rejects.toMatchObject({
    code: "corrupt"
  });
});

test("acknowledging and saving keep an already sealed record sealed", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const store = createAccountSecretStore(values, USER);
  const record = newAccountSecretRecord(SECRET, LOCATOR, 1, USER);
  await store.create(record);

  const before = storedFields(await values.get(accountSecretKey(USER)));
  const acknowledged = await store.acknowledge("2026-12-01T00:00:00.000Z");
  await store.save({ ...acknowledged, pinnedEnvelopeVersion: 3 });

  const after = storedFields(await values.get(accountSecretKey(USER)));
  expect(after.accountSecret).toBeUndefined();
  // The key and ciphertext are reused, not regenerated: a write can never
  // downgrade the record, and there is no key churn to lose.
  expect(after.wrappedSecret).toEqual(before.wrappedSecret);
  expect(after.wrappingKey).toBe(before.wrappingKey);
  expect((await store.load())?.pinnedEnvelopeVersion).toBe(3);
});

test("clear removes the sealed record and any staging copy", async () => {
  const values = createMemoryAccountSecretKeyValueStore({
    [accountSecretKey(USER)]: plaintextStoredValue(USER),
    [accountSecretStagingKey(USER)]: await sealedStoredValue(USER, SECRET)
  });
  const store = createAccountSecretStore(values, USER);

  await store.clear();

  expect(await values.get(accountSecretKey(USER))).toBeUndefined();
  expect(await values.get(accountSecretStagingKey(USER))).toBeUndefined();
  expect(await store.load()).toBeNull();
});

test("a failed primary delete after clear leaves the record openable", async () => {
  const base = createMemoryAccountSecretKeyValueStore({
    [accountSecretKey(USER)]: await sealedStoredValue(USER, SECRET),
    [accountSecretStagingKey(USER)]: await sealedStoredValue(USER, SECRET)
  });
  const deleted: string[] = [];
  const values: AccountSecretKeyValueStore = {
    get: (name) => base.get(name),
    set: (name, value) => base.set(name, value),
    async delete(name) {
      deleted.push(name);
      if (name === accountSecretKey(USER)) throw new Error("delete failed");
      await base.delete(name);
    }
  };
  const store = createAccountSecretStore(values, USER);

  await expect(store.clear()).rejects.toMatchObject({ code: "unwritable" });

  // Staging was removed first. The primary survives, so the app does not show
  // onboarding over a record that is still on disk and still opens.
  expect(deleted).toEqual([accountSecretStagingKey(USER), accountSecretKey(USER)]);
  expect(await base.get(accountSecretStagingKey(USER))).toBeUndefined();
  expect((await store.load())?.accountSecret).toBe(toBase64Url(SECRET));
});

test("a failed staging delete stops clear before the primary is touched", async () => {
  const base = createMemoryAccountSecretKeyValueStore({
    [accountSecretKey(USER)]: await sealedStoredValue(USER, SECRET),
    [accountSecretStagingKey(USER)]: await sealedStoredValue(USER, SECRET)
  });
  const deleted: string[] = [];
  const values: AccountSecretKeyValueStore = {
    get: (name) => base.get(name),
    set: (name, value) => base.set(name, value),
    async delete(name) {
      deleted.push(name);
      if (name === accountSecretStagingKey(USER)) throw new Error("delete failed");
      await base.delete(name);
    }
  };
  const store = createAccountSecretStore(values, USER);

  await expect(store.clear()).rejects.toMatchObject({ code: "unwritable" });

  expect(deleted).toEqual([accountSecretStagingKey(USER)]);
  expect(await base.get(accountSecretStagingKey(USER))).toBeDefined();
  expect(await base.get(accountSecretKey(USER))).toBeDefined();
});

test("load deletes a stale staging copy beside an openable sealed record", async () => {
  const values = createMemoryAccountSecretKeyValueStore({
    [accountSecretKey(USER)]: await sealedStoredValue(USER, SECRET),
    // A different secret: were it used to recover the primary, the owner would
    // change. It must be discarded, not preferred.
    [accountSecretStagingKey(USER)]: await sealedStoredValue(USER, new Uint8Array(32).fill(9))
  });
  const store = createAccountSecretStore(values, USER);

  expect((await store.load())?.accountSecret).toBe(toBase64Url(SECRET));
  expect(await values.get(accountSecretStagingKey(USER))).toBeUndefined();
});

test("a staging read failure is reported instead of looking like no staging", async () => {
  const right = await sealedStoredValue(USER, SECRET);
  const wrong = await sealedStoredValue(USER, new Uint8Array(32).fill(9));
  const values: AccountSecretKeyValueStore = {
    async get(name) {
      if (name === accountSecretStagingKey(USER)) throw new Error("transient read failure");
      return { ...right, wrappingKey: wrong.wrappingKey };
    },
    async set() {},
    async delete() {}
  };
  const store = createAccountSecretStore(values, USER);

  await expect(store.load()).rejects.toMatchObject({ code: "unreadable" });
});

test("an IndexedDB sealed record's key handle round-trips through structured clone", async () => {
  const values = createIndexedDbAccountSecretKeyValueStore(indexedDB);
  await createAccountSecretStore(values, USER).create(
    newAccountSecretRecord(SECRET, LOCATOR, 1, USER)
  );

  const raw = storedFields(await values.get(accountSecretKey(USER)));
  expect(raw.accountSecret).toBeUndefined();
  expect(JSON.stringify(raw)).not.toContain(toBase64Url(SECRET));

  // `fake-indexeddb` is a JS map, not a browser restart: this proves the
  // handle and ciphertext survive a clone into a second store instance. It
  // does not prove a real profile keeps the key across a restart or a move.
  const reopened = await createAccountSecretStore(
    createIndexedDbAccountSecretKeyValueStore(indexedDB),
    USER
  ).load();
  expect(reopened?.accountSecret).toBe(toBase64Url(SECRET));
});

test("an IndexedDB plaintext record is upgraded on read", async () => {
  const values = createIndexedDbAccountSecretKeyValueStore(indexedDB);
  await values.set(accountSecretKey(USER), plaintextStoredValue(USER));

  const loaded = await createAccountSecretStore(values, USER).load();
  expect(loaded?.accountSecret).toBe(toBase64Url(SECRET));

  const raw = storedFields(await values.get(accountSecretKey(USER)));
  expect(raw.accountSecret).toBeUndefined();
  expect(raw.wrappedSecret).toBeDefined();
  expect(await values.get(accountSecretStagingKey(USER))).toBeUndefined();

  const reopened = await createAccountSecretStore(
    createIndexedDbAccountSecretKeyValueStore(indexedDB),
    USER
  ).load();
  expect(reopened?.accountSecret).toBe(toBase64Url(SECRET));
});

test("one-workspace fields circle-trip through save and load", async () => {
  const store = createAccountSecretStore(createMemoryAccountSecretKeyValueStore(), USER);
  const record = {
    ...newAccountSecretRecord(SECRET, LOCATOR, 1, USER),
    envelopeScope: "scope-abc",
    setupPending: true as const
  };
  await store.create(record);

  const loaded = await store.load();
  expect(loaded?.envelopeScope).toBe("scope-abc");
  expect(loaded?.setupPending).toBe(true);
});

test("a pending record round-trips the recovery key and envelope under the seal", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const store = createAccountSecretStore(values, USER);
  const record = {
    ...newAccountSecretRecord(SECRET, LOCATOR, 1, USER),
    envelopeScope: "scope-abc",
    setupPending: true as const,
    pendingRecoveryKey: toBase64Url(RECOVERY),
    pendingEnvelope: toBase64Url(ENVELOPE)
  };
  await store.create(record);

  // The stored form seals both the Account Secret and the recovery key, and
  // never holds either as readable text.
  const raw = storedFields(await values.get(accountSecretKey(USER)));
  expect(raw.accountSecret).toBeUndefined();
  expect(raw.pendingRecoveryKey).toBeUndefined();
  expect(raw.wrappedSecret).toBeDefined();
  expect(raw.wrappedRecoverySecret).toBeDefined();
  expect(raw.wrappingRecoveryKey).toBeInstanceOf(CryptoKey);
  expect(raw.pendingEnvelope).toBe(toBase64Url(ENVELOPE));

  const loaded = await store.load();
  expect(loaded?.accountSecret).toBe(toBase64Url(SECRET));
  expect(loaded?.pendingRecoveryKey).toBe(toBase64Url(RECOVERY));
  expect(loaded?.pendingEnvelope).toBe(toBase64Url(ENVELOPE));
  expect(loaded?.envelopeScope).toBe("scope-abc");
  expect(loaded?.setupPending).toBe(true);
});

test("saving the cleared record drops the recovery key and the pending fields", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const store = createAccountSecretStore(values, USER);
  await store.create({
    ...newAccountSecretRecord(SECRET, LOCATOR, 1, USER),
    envelopeScope: "scope-abc",
    setupPending: true as const,
    pendingRecoveryKey: toBase64Url(RECOVERY),
    pendingEnvelope: toBase64Url(ENVELOPE)
  });

  await store.save({
    ...newAccountSecretRecord(SECRET, LOCATOR, 1, USER),
    envelopeScope: "scope-abc"
  });

  const raw = storedFields(await values.get(accountSecretKey(USER)));
  expect(raw.wrappedSecret).toBeDefined();
  expect(raw.wrappedRecoverySecret).toBeUndefined();
  expect(raw.wrappingRecoveryKey).toBeUndefined();
  expect(raw.pendingEnvelope).toBeUndefined();
  expect(raw.setupPending).toBeUndefined();

  const loaded = await store.load();
  expect(loaded?.pendingRecoveryKey).toBeUndefined();
  expect(loaded?.pendingEnvelope).toBeUndefined();
  expect(loaded?.setupPending).toBeUndefined();
  expect(loaded?.envelopeScope).toBe("scope-abc");
});

test("a pending record without a wrapping key keeps the recovery key plaintext", async () => {
  const values = createMemoryAccountSecretKeyValueStore();
  const store = createAccountSecretStore(values, USER, { scope: { crypto: {} } });
  const record = {
    ...newAccountSecretRecord(SECRET, LOCATOR, 1, USER),
    envelopeScope: "scope-abc",
    setupPending: true as const,
    pendingRecoveryKey: toBase64Url(RECOVERY),
    pendingEnvelope: toBase64Url(ENVELOPE)
  };
  await store.create(record);

  const raw = storedFields(await values.get(accountSecretKey(USER)));
  expect(raw.accountSecret).toBe(toBase64Url(SECRET));
  expect(raw.pendingRecoveryKey).toBe(toBase64Url(RECOVERY));
  expect(raw.wrappedSecret).toBeUndefined();
  expect(raw.wrappedRecoverySecret).toBeUndefined();

  const loaded = await store.load();
  expect(loaded?.pendingRecoveryKey).toBe(toBase64Url(RECOVERY));
  expect(loaded?.pendingEnvelope).toBe(toBase64Url(ENVELOPE));
});

test("an explicit null envelopeScope circle-trips as null", async () => {
  const store = createAccountSecretStore(createMemoryAccountSecretKeyValueStore(), USER);
  await store.create({
    ...newAccountSecretRecord(SECRET, LOCATOR, 1, USER),
    envelopeScope: null
  });
  expect((await store.load())?.envelopeScope).toBeNull();
});

test("a record without one-workspace fields stays backward compatible", async () => {
  const store = createAccountSecretStore(createMemoryAccountSecretKeyValueStore(), USER);
  await store.create(newAccountSecretRecord(SECRET, LOCATOR, 1, USER));

  const loaded = await store.load();
  expect(loaded?.accountSecret).toBe(toBase64Url(SECRET));
  expect(loaded?.envelopeScope).toBeUndefined();
  expect(loaded?.setupPending).toBeUndefined();
});
