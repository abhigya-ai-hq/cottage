/**
 * The last identity that was verified on this device, cached only so a cold
 * start with no network can open the workspace that already exists locally.
 *
 * This is not a credential. It stores an opaque account id and nothing else:
 * no session cookie, no entitlement token, no entitlement, and no recovery material. A cached
 * identity is accepted only when the same account still has an acknowledged
 * Account Secret record in the local store, so it can never open a workspace
 * this device does not already own. A live session replaces it as soon as the
 * auth service answers, and an explicit sign-out, an invalidated session, or a
 * workspace reset deletes it.
 *
 * The record lives in the same IndexedDB database and object store as the
 * Account Secret, under one key, so "is this identity backed by a workspace?"
 * is answered by the record next to it.
 */

import {
  createAccountSecretStore,
  createIndexedDbAccountSecretKeyValueStore,
  type AccountSecretKeyValueStore
} from "./accountSecretStore";

export const OFFLINE_SESSION_KEY = "offlineSession";
export const OFFLINE_SESSION_VERSION = 1 as const;

export interface OfflineSessionRecord {
  readonly version: typeof OFFLINE_SESSION_VERSION;
  readonly userId: string;
  readonly savedAt: string;
}

export interface OfflineSessionStore {
  /** The cached identity, only when its acknowledged workspace still exists. */
  read(): Promise<OfflineSessionRecord | null>;
  /** Records the identity after a live session opened its acknowledged workspace. */
  write(record: OfflineSessionRecord): Promise<void>;
  /** Forgets the identity. Called on sign-out and session invalidation. */
  clear(): Promise<void>;
}

function parseRecord(value: unknown): OfflineSessionRecord | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as { readonly [key: string]: unknown };
  if (record.version !== OFFLINE_SESSION_VERSION) return null;
  if (typeof record.userId !== "string" || record.userId === "") return null;
  if (typeof record.savedAt !== "string" || record.savedAt === "") return null;
  return {
    version: OFFLINE_SESSION_VERSION,
    userId: record.userId,
    savedAt: record.savedAt
  };
}

/**
 * Creates the cache over a key-value store. Everything fails closed: an
 * unreadable record, a missing account record, an unacknowledged workspace, or
 * a storage error all read as "no cached identity", which leaves the normal
 * offline/retry gate in place.
 */
export function createOfflineSessionStore(values: AccountSecretKeyValueStore): OfflineSessionStore {
  return {
    async read() {
      try {
        const record = parseRecord(await values.get(OFFLINE_SESSION_KEY));
        if (record === null) return null;
        // Validation is the account record itself, not a second copy of it.
        const workspace = createAccountSecretStore(values, record.userId);
        const stored = await workspace.load();
        if (stored === null || stored.acknowledgedAt === null) return null;
        if (stored.userId !== record.userId) return null;
        return record;
      } catch {
        return null;
      }
    },

    async write(record) {
      try {
        await values.set(OFFLINE_SESSION_KEY, {
          version: OFFLINE_SESSION_VERSION,
          userId: record.userId,
          savedAt: record.savedAt
        });
      } catch {
        // A browser that refuses the write still signs in; it only loses the
        // offline shortcut on the next cold start.
      }
    },

    async clear() {
      try {
        await values.delete(OFFLINE_SESSION_KEY);
      } catch {
        // The next write replaces it; a failed delete must not block sign-out.
      }
    }
  };
}

let defaultStore: OfflineSessionStore | null = null;

/** The production cache, over the same IndexedDB store as the Account Secret. */
export function defaultOfflineSessionStore(): OfflineSessionStore {
  if (defaultStore !== null) return defaultStore;
  let values: AccountSecretKeyValueStore | null = null;
  const lazyValues = (): AccountSecretKeyValueStore => {
    values ??= createIndexedDbAccountSecretKeyValueStore();
    return values;
  };
  defaultStore = createOfflineSessionStore({
    async get(key) {
      return lazyValues().get(key);
    },
    async set(key, value) {
      return lazyValues().set(key, value);
    },
    async delete(key) {
      return lazyValues().delete(key);
    }
  });
  return defaultStore;
}

/** The record written when a live session opens an acknowledged workspace. */
export function offlineSessionFor(userId: string, now: Date = new Date()): OfflineSessionRecord {
  return {
    version: OFFLINE_SESSION_VERSION,
    userId,
    savedAt: now.toISOString()
  };
}
