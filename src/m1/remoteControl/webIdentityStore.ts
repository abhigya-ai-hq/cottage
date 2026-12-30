/**
 * Web control identity storage backed by localStorage.
 *
 * Values are JSON encoded under a namespaced prefix. Storage failures are
 * reported as rejections so the control identity layer can surface an
 * offline state instead of silently regenerating a different key each time.
 */

import type { ControlIdentityValueStore } from "../control/identity";

export const WEB_CONTROL_IDENTITY_STORAGE_PREFIX = "cottage:control:identity:";

export interface WebControlStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const UNAVAILABLE_MESSAGE = "Control identity storage is unavailable.";

function resolveStorage(): WebControlStorage {
  try {
    const storage = globalThis.localStorage;
    if (
      storage !== undefined &&
      storage !== null &&
      typeof storage.getItem === "function" &&
      typeof storage.setItem === "function" &&
      typeof storage.removeItem === "function"
    ) {
      return storage;
    }
  } catch {
    // Access to localStorage can throw (privacy mode, restricted webview).
  }
  throw new Error(UNAVAILABLE_MESSAGE);
}

/**
 * Creates the async value store over `storage`. When omitted, localStorage is
 * resolved lazily on every call so module import never touches browser state.
 */
export function createWebControlIdentityStore(
  storage?: WebControlStorage
): ControlIdentityValueStore {
  function backend(): WebControlStorage {
    return storage ?? resolveStorage();
  }

  function storageKey(key: string): string {
    return `${WEB_CONTROL_IDENTITY_STORAGE_PREFIX}${key}`;
  }

  return {
    async get(key: string): Promise<unknown> {
      let raw: string | null;
      try {
        raw = backend().getItem(storageKey(key));
      } catch (error) {
        if (error instanceof Error && error.message === UNAVAILABLE_MESSAGE) throw error;
        throw new Error(UNAVAILABLE_MESSAGE);
      }
      if (raw === null) return null;
      try {
        return JSON.parse(raw);
      } catch {
        // Keep malformed data visible so the identity layer rejects it rather
        // than overwriting a stored key that may still belong to a user.
        return raw;
      }
    },

    async set(key: string, value: unknown): Promise<void> {
      let serialized: string | undefined;
      try {
        serialized = JSON.stringify(value);
      } catch {
        throw new Error(UNAVAILABLE_MESSAGE);
      }
      if (typeof serialized !== "string") throw new Error(UNAVAILABLE_MESSAGE);
      try {
        backend().setItem(storageKey(key), serialized);
      } catch {
        throw new Error(UNAVAILABLE_MESSAGE);
      }
    },

    async delete(key: string): Promise<void> {
      try {
        backend().removeItem(storageKey(key));
      } catch {
        throw new Error(UNAVAILABLE_MESSAGE);
      }
    }
  };
}
