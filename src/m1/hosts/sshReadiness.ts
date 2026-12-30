/**
 * Which SSH hosts have had the remote helper installed by a successful run.
 *
 * An SSH alias in `~/.ssh/config` says the host is reachable, not that the
 * Cottage helper is installed there. The helper is uploaded on the first
 * session connect, so only a successful connect can mark a host Ready. The
 * marker is local presentation state, never account data or a security grant.
 */

const STORAGE_KEY = "cottage.m1.ssh.ready.v1";
const EMPTY: ReadonlySet<string> = new Set();

type ReadinessStorage = Pick<Storage, "getItem" | "setItem">;

let cached: ReadonlySet<string> | null = null;
const listeners = new Set<() => void>();

function storageOrNull(): ReadinessStorage | null {
  try {
    if (typeof window === "undefined" || window.localStorage === undefined) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function read(storage: ReadinessStorage | null): ReadonlySet<string> {
  if (storage === null) return EMPTY;
  let raw: string | null;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch {
    return EMPTY;
  }
  if (raw === null) return EMPTY;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY;
    const keys = parsed.filter(
      (value): value is string => typeof value === "string" && value !== ""
    );
    return keys.length === 0 ? EMPTY : new Set(keys);
  } catch {
    return EMPTY;
  }
}

export function sshHostReadinessKey(desktopDeviceId: string, alias: string): string {
  return `ssh:${desktopDeviceId}:${alias}`;
}

export function getSshReadyKeys(): ReadonlySet<string> {
  cached ??= read(storageOrNull());
  return cached;
}

export function subscribeSshReadiness(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Records a successful connect to an SSH host as evidence its helper is installed. */
export function markSshHostReady(key: string): void {
  if (key.trim() === "") return;
  const current = getSshReadyKeys();
  if (current.has(key)) return;
  const next = new Set(current);
  next.add(key);
  cached = next;
  const storage = storageOrNull();
  if (storage !== null) {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify([...next]));
    } catch {
      // Keep the in-memory mark for this session; persistence is best effort.
    }
  }
  for (const listener of [...listeners]) listener();
}

/** Clears the in-memory cache; tests that swap localStorage call this first. */
export function resetSshReadinessCache(): void {
  cached = null;
}
