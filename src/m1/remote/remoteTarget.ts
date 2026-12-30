/**
 * The host a project's new agent sessions run on, when it is not this device.
 *
 * A remote target is a pair: the SSH alias the helper connects to, and the
 * folder on that host. Both are facts about this device's setup, not about the
 * project row, so they live in the same browser-profile storage the project
 * folders and trust pins use, under their own versioned key, and never sync
 * with the project.
 *
 * The document is one small record so a future version can migrate instead of
 * guessing: `{ version: 1, targets: { [projectId]: { alias, path } } }`.
 * Anything unreadable — corrupt JSON, another version, a value that is not a
 * record — reads as no targets at all. A refused write reports false rather
 * than throwing, so the surface can say the target was not saved instead of
 * pretending it was.
 */

export const M1_PROJECT_REMOTE_STORAGE_KEY = "cottage.m1.project.remote.v1";

export const M1_PROJECT_REMOTE_VERSION = 1;

/** The two storage operations this module needs. */
export type RemoteTargetStorage = Pick<Storage, "getItem" | "setItem">;

/** One remote host and folder, as this device saved it. */
export interface RemoteTarget {
  readonly alias: string;
  readonly path: string;
}

/**
 * One remote host a live view can run on through the native helper. A null
 * path runs in the helper's app-managed workspace instead of a project folder.
 */
export interface NativeRemoteTarget {
  readonly alias: string;
  readonly path: string | null;
}

/** One project id to the remote target this device chose for it. */
export type RemoteTargets = Readonly<Record<string, RemoteTarget>>;

interface RemoteTargetDocument {
  readonly version: number;
  readonly targets: RemoteTargets;
}

const EMPTY_TARGETS: RemoteTargets = Object.freeze({});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A trimmed, non-blank string, or null. */
function name(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * A remote folder is absolute: the helper runs it on the host, where a relative
 * path would resolve against whatever directory the shell happened to start in.
 */
function absolutePath(value: unknown): string | null {
  const path = name(value);
  return path !== null && path.startsWith("/") ? path : null;
}

/** The stored targets, or none when the document is absent or unreadable. */
export function readRemoteTargets(storage: RemoteTargetStorage | null): RemoteTargets {
  if (storage === null) return EMPTY_TARGETS;

  let raw: string | null;
  try {
    raw = storage.getItem(M1_PROJECT_REMOTE_STORAGE_KEY);
  } catch {
    return EMPTY_TARGETS;
  }
  if (raw === null) return EMPTY_TARGETS;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY_TARGETS;
  }
  if (!isRecord(parsed)) return EMPTY_TARGETS;
  if (parsed.version !== M1_PROJECT_REMOTE_VERSION) return EMPTY_TARGETS;
  if (!isRecord(parsed.targets)) return EMPTY_TARGETS;

  const targets: Record<string, RemoteTarget> = {};
  for (const [projectId, target] of Object.entries(parsed.targets)) {
    if (projectId.trim() === "") continue;
    if (!isRecord(target)) continue;
    const alias = name(target.alias);
    const path = absolutePath(target.path);
    if (alias === null || path === null) continue;
    targets[projectId] = { alias, path };
  }
  return targets;
}

/** One project's target, or null when this device runs it locally. */
export function getRemoteTarget(
  storage: RemoteTargetStorage | null,
  projectId: string
): RemoteTarget | null {
  if (projectId.trim() === "") return null;
  return readRemoteTargets(storage)[projectId] ?? null;
}

function write(storage: RemoteTargetStorage | null, targets: RemoteTargets): boolean {
  if (storage === null) return false;
  const document: RemoteTargetDocument = {
    version: M1_PROJECT_REMOTE_VERSION,
    targets
  };
  try {
    storage.setItem(M1_PROJECT_REMOTE_STORAGE_KEY, JSON.stringify(document));
    return true;
  } catch {
    return false;
  }
}

/**
 * Rewrites the whole legacy map. Used by migration to drop entries that have
 * become canonical before it marks the migration done, so a later marker
 * failure cannot leave a cleared choice waiting to be resurrected.
 */
export function writeRemoteTargets(
  storage: RemoteTargetStorage | null,
  targets: RemoteTargets
): boolean {
  return write(storage, targets);
}

/**
 * Records one project's remote target for this device. A blank project id, a
 * blank alias, or a path that is not absolute is refused, and so is a store
 * that cannot take the write; the caller decides what to say.
 */
export function setRemoteTarget(
  storage: RemoteTargetStorage | null,
  projectId: string,
  target: RemoteTarget
): boolean {
  const id = projectId.trim();
  const alias = target.alias.trim();
  const path = target.path.trim();
  if (id === "" || alias === "" || !path.startsWith("/")) return false;

  const targets = readRemoteTargets(storage);
  return write(storage, { ...targets, [id]: { alias, path } });
}

/**
 * Forgets one project's remote target, so its next session runs on this device
 * again. Returns false when there was nothing to forget, or when the store
 * cannot take the write.
 */
export function clearRemoteTarget(
  storage: RemoteTargetStorage | null,
  projectId: string
): boolean {
  const id = projectId.trim();
  if (id === "") return false;

  const targets = readRemoteTargets(storage);
  if (!(id in targets)) return false;
  const next: Record<string, RemoteTarget> = {};
  for (const [key, value] of Object.entries(targets)) {
    if (key !== id) next[key] = value;
  }
  return write(storage, next);
}
