/**
 * Local registration store.
 *
 * Keeps the last acknowledged registration so repeated app starts do not
 * resubmit an unchanged token, and so sign-out can delete the row even after a
 * restart. The value lives in the webview's local storage; it is never logged.
 */

import type { PushRegistration, PushRegistrationStore } from "./types";
import { isValidDeviceId, isValidPushToken } from "./deepLink";

export const PUSH_STORAGE_KEY = "cottage.push.registration.v1";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function isPushPlatform(value: unknown): value is "ios" | "android" {
  return value === "ios" || value === "android";
}

function validRegistration(value: unknown): PushRegistration | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!isValidDeviceId(record.deviceId)) return null;
  if (!isPushPlatform(record.platform)) return null;
  if (!isValidPushToken(record.token)) return null;
  return { deviceId: record.deviceId, platform: record.platform, token: record.token };
}

export function createMemoryPushStore(
  initial: PushRegistration | null = null
): PushRegistrationStore {
  let current = initial;
  return {
    read: () => current,
    write: (registration) => {
      current = registration;
    },
    clear: () => {
      current = null;
    }
  };
}

function browserStorage(): StorageLike | undefined {
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis) {
      return (globalThis as unknown as { localStorage: StorageLike }).localStorage;
    }
  } catch {
    // Blocked storage falls back to memory-only for this session.
  }
  return undefined;
}

export function createLocalPushStore(
  storage: StorageLike | undefined = browserStorage(),
  key: string = PUSH_STORAGE_KEY
): PushRegistrationStore {
  if (storage === undefined) return createMemoryPushStore();
  return {
    read: () => {
      try {
        const raw = storage.getItem(key);
        if (raw === null) return null;
        return validRegistration(JSON.parse(raw));
      } catch {
        return null;
      }
    },
    write: (registration) => {
      try {
        storage.setItem(key, JSON.stringify(registration));
      } catch {
        // A full or blocked store must not break push registration in memory.
      }
    },
    clear: () => {
      try {
        storage.removeItem(key);
      } catch {
        // Ignore blocked storage.
      }
    }
  };
}
