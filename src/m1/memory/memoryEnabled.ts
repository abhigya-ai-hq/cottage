/**
 * Local on/off preference for memory.
 *
 * Only the boolean enabled flag is stored here: one namespaced `localStorage`
 * value that never syncs. Memory text stays in Evolu. Missing, unreadable,
 * blocked, or malformed storage reads as enabled (the default), so a broken
 * preference never silently turns memory off or fails a chat send.
 */

export const MEMORY_ENABLED_STORAGE_KEY = "cottage.m1.memory.v1";

const MEMORY_ENABLED_EVENT = "cottage:memory-enabled";

/** The only storage operations this module needs. */
export type MemoryEnabledStorage = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): MemoryEnabledStorage | null {
  try {
    return (globalThis as { readonly localStorage?: MemoryEnabledStorage }).localStorage ?? null;
  } catch {
    // A blocked or disabled store can throw on access, not only on read.
    return null;
  }
}

function defaultTarget(): EventTarget | null {
  try {
    return (globalThis as { readonly window?: EventTarget }).window ?? null;
  } catch {
    return null;
  }
}

/** The stored preference; anything unreadable or unrecognised reads as on. */
export function readMemoryEnabled(
  storage: MemoryEnabledStorage | null = defaultStorage()
): boolean {
  if (storage === null) return true;

  let raw: string | null;
  try {
    raw = storage.getItem(MEMORY_ENABLED_STORAGE_KEY);
  } catch {
    return true;
  }
  if (raw === null) return true;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return true;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return true;

  const record = parsed as { readonly schema?: unknown; readonly enabled?: unknown };
  if (record.schema !== 1 || typeof record.enabled !== "boolean") return true;
  return record.enabled;
}

/**
 * Persists the preference and reports whether it reached the store. A failed
 * write leaves the previous value in place; the caller says it could not save.
 */
export function writeMemoryEnabled(
  enabled: boolean,
  storage: MemoryEnabledStorage | null = defaultStorage(),
  target: EventTarget | null = defaultTarget()
): boolean {
  if (storage === null) return false;

  try {
    storage.setItem(
      MEMORY_ENABLED_STORAGE_KEY,
      JSON.stringify({ schema: 1, enabled })
    );
  } catch {
    return false;
  }

  try {
    target?.dispatchEvent(new Event(MEMORY_ENABLED_EVENT));
  } catch {
    // The store is the source of truth; a notification failure must not undo it.
  }
  return true;
}

/**
 * Subscribes to preference changes in this window and from other tabs. A
 * `storage` event is forwarded when it names this key and either has no
 * storage area or names the same storage this subscription reads.
 */
export function subscribeMemoryEnabled(
  listener: () => void,
  storage: MemoryEnabledStorage | null = defaultStorage(),
  target: EventTarget | null = defaultTarget()
): () => void {
  if (target === null) return () => {};

  const onCustom = () => {
    listener();
  };
  const onStorage = (event: Event) => {
    const storageEvent = event as StorageEvent;
    if (storageEvent.key !== MEMORY_ENABLED_STORAGE_KEY) return;
    const source = storageEvent.storageArea as MemoryEnabledStorage | null | undefined;
    if (source !== undefined && source !== null && storage !== null && source !== storage) {
      return;
    }
    listener();
  };

  target.addEventListener(MEMORY_ENABLED_EVENT, onCustom);
  target.addEventListener("storage", onStorage);
  return () => {
    target.removeEventListener(MEMORY_ENABLED_EVENT, onCustom);
    target.removeEventListener("storage", onStorage);
  };
}

/** Reads the injected storage for useSyncExternalStore snapshots. */
export function getMemoryEnabledSnapshot(
  storage: MemoryEnabledStorage | null = defaultStorage()
): boolean {
  return readMemoryEnabled(storage);
}
