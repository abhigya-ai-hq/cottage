/**
 * The canonical run target a project's new sessions start on.
 *
 * One project default, stored on this device beside the project roots: the
 * canonical execution target from `deviceModel.ts` (this device, a linked
 * host, or one SSH alias under a desktop) and the remote folder an SSH target
 * runs in. A conversation's own `executionDeviceId` still wins for that
 * conversation; this is only what its project falls back to.
 *
 * The document is one small record so a future version can migrate instead of
 * guessing: `{ version: 1, targets: { [projectId]: { deviceId, path } } }`,
 * where `deviceId` is exactly what `conversation.executionDeviceId` stores and
 * null is this device. Reading never throws: an entry this build cannot trust
 * is kept as `invalid` so a run blocks instead of silently happening here, and
 * a document that cannot be read at all is marked corrupt for the same reason.
 *
 * Pure and storage-injected: no React, no Tauri, no sync.
 */

import {
  INVALID_EXECUTION_TARGET_REASON,
  decodeExecutionTarget,
  encodeExecutionTarget,
  resolveCanonicalExecutionTarget,
  type CanonicalDeviceIdMap,
  type ExecutionTarget
} from "./deviceModel";

const EMPTY_CANONICAL_IDS: CanonicalDeviceIdMap = new Map();
import {
  writeRemoteTargets,
  readRemoteTargets,
  type NativeRemoteTarget,
  type RemoteTarget
} from "../remote/remoteTarget";

export const M1_PROJECT_RUN_TARGET_STORAGE_KEY = "cottage.m1.project.runtarget.v1";

export const M1_PROJECT_RUN_TARGET_VERSION = 1;

/**
 * Marker written after the legacy `remoteTargets` document has been migrated,
 * so an old entry never re-applies over a newer choice.
 */
export const M1_PROJECT_RUN_TARGET_MIGRATED_KEY = "cottage.m1.project.runtarget.v1.migrated";

export const CORRUPT_PROJECT_RUN_TARGET_DOCUMENT_REASON =
  "The saved project device selection is unreadable. Choose a device.";

/** The storage operations this module needs. */
export type ProjectRunTargetStorage = Pick<Storage, "getItem" | "setItem"> &
  Partial<Pick<Storage, "removeItem">>;

/** One project's default target, as stored. */
export type StoredProjectRunTarget =
  | {
      readonly kind: "target";
      /** Exactly what `conversation.executionDeviceId` stores; null is this device. */
      readonly deviceId: string | null;
      /** The absolute folder on an SSH host; null for this device or a host target. */
      readonly path: string | null;
    }
  | {
      readonly kind: "invalid";
      /** What could not be trusted, kept so the surface can say what is wrong. */
      readonly stored: string;
      readonly reason: string;
    };

export type ProjectRunTargets = Readonly<Record<string, StoredProjectRunTarget>>;

/**
 * The canonical document read. An unreadable or wrong-version document is
 * corrupt rather than empty, so no project silently falls back to this device.
 */
export type ProjectRunTargetRead =
  | { readonly ok: true; readonly targets: ProjectRunTargets }
  | { readonly ok: false; readonly stored: string; readonly reason: string };

/**
 * A resolved target. Pending is a legacy SSH alias kept readable while this
 * device's id is not yet known; it still runs remotely instead of turning local.
 */
export type ResolvedProjectRunTarget =
  | {
      readonly kind: "resolved";
      readonly target: ExecutionTarget;
      /** The remote folder for an SSH target, or null. */
      readonly path: string | null;
    }
  | {
      readonly kind: "pending";
      readonly sshAlias: string;
      readonly path: string;
    };

/** One project's canonical default, to write. */
export interface ProjectRunTargetInput {
  /** The encoded target (`null` is this device); see `deviceModel.ts`. */
  readonly deviceId: string | null;
  readonly path: string | null;
}

export type ProjectRunTargetMigrationStatus = "migrated" | "deferred" | "failed" | "nothing";

export interface ProjectRunTargetMigration {
  readonly status: ProjectRunTargetMigrationStatus;
  readonly read: ProjectRunTargetRead;
}

interface ProjectRunTargetDocument {
  readonly version: number;
  readonly targets: ProjectRunTargets;
}

const EMPTY_TARGETS: ProjectRunTargets = Object.freeze({});
const EMPTY_LEGACY_TARGETS: Readonly<Record<string, RemoteTarget>> = Object.freeze({});
const EMPTY_READ: ProjectRunTargetRead = Object.freeze({ ok: true, targets: EMPTY_TARGETS });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmed(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const next = value.trim();
  return next === "" ? null : next;
}

/** A remote folder is absolute: the helper runs it on the host, never here. */
function absolutePath(value: unknown): string | null {
  const path = trimmed(value);
  return path !== null && path.startsWith("/") ? path : null;
}

/** The canonical encoding of a device id, or null when it is not one. */
function canonicalDeviceId(value: string): string | null {
  const id = trimmed(value);
  if (id === null) return null;
  const target = decodeExecutionTarget(id, "");
  if (target.kind === "invalid") return null;
  try {
    return encodeExecutionTarget(target);
  } catch {
    return null;
  }
}

function invalidStored(stored: string, reason: string): StoredProjectRunTarget {
  return { kind: "invalid", stored, reason };
}

function corruptRead(stored: string, reason: string): ProjectRunTargetRead {
  return { ok: false, stored, reason };
}

/**
 * Encodes one of this desktop's own SSH aliases as a canonical target under
 * its device id, or null when the id or alias cannot be stored.
 */
export function encodeLocalSshTarget(localDeviceId: string, sshAlias: string): string | null {
  const desktop = trimmed(localDeviceId);
  const alias = trimmed(sshAlias);
  if (desktop === null || alias === null) return null;
  try {
    return encodeExecutionTarget({ kind: "ssh", desktopDeviceId: desktop, sshAlias: alias });
  } catch {
    return null;
  }
}

function invalidTarget(entry: unknown): StoredProjectRunTarget {
  return invalidStored(JSON.stringify(entry) ?? String(entry), INVALID_EXECUTION_TARGET_REASON);
}

/** The stored defaults, or a corrupt marker when the document cannot be trusted. */
export function readProjectRunTargets(
  storage: ProjectRunTargetStorage | null
): ProjectRunTargetRead {
  if (storage === null) return EMPTY_READ;

  let raw: string | null;
  try {
    raw = storage.getItem(M1_PROJECT_RUN_TARGET_STORAGE_KEY);
  } catch {
    return corruptRead("", CORRUPT_PROJECT_RUN_TARGET_DOCUMENT_REASON);
  }
  if (raw === null) return EMPTY_READ;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return corruptRead(raw, CORRUPT_PROJECT_RUN_TARGET_DOCUMENT_REASON);
  }
  if (!isRecord(parsed)) {
    return corruptRead(raw, CORRUPT_PROJECT_RUN_TARGET_DOCUMENT_REASON);
  }
  if (parsed.version !== M1_PROJECT_RUN_TARGET_VERSION) {
    return corruptRead(raw, CORRUPT_PROJECT_RUN_TARGET_DOCUMENT_REASON);
  }
  if (!isRecord(parsed.targets)) {
    return corruptRead(raw, CORRUPT_PROJECT_RUN_TARGET_DOCUMENT_REASON);
  }

  const targets: Record<string, StoredProjectRunTarget> = {};
  for (const [projectId, entry] of Object.entries(parsed.targets)) {
    if (projectId.trim() === "") continue;
    if (!isRecord(entry)) {
      targets[projectId] = invalidTarget(entry);
      continue;
    }
    const deviceId = entry.deviceId;
    const path = entry.path;
    if (deviceId !== null && typeof deviceId !== "string") {
      targets[projectId] = invalidTarget(entry);
      continue;
    }
    if (path !== null && typeof path !== "string") {
      targets[projectId] = invalidTarget(entry);
      continue;
    }
    const normalized = deviceId === null ? null : canonicalDeviceId(deviceId);
    if (deviceId !== null && normalized === null) {
      targets[projectId] = invalidTarget(entry);
      continue;
    }
    const targetKind = decodeExecutionTarget(normalized, "").kind;
    let storedPath: string | null = null;
    if (targetKind === "ssh") {
      storedPath = absolutePath(path);
      if (storedPath === null) {
        targets[projectId] = invalidTarget(entry);
        continue;
      }
    } else if (path !== null) {
      targets[projectId] = invalidTarget(entry);
      continue;
    }
    targets[projectId] = { kind: "target", deviceId: normalized, path: storedPath };
  }
  return { ok: true, targets };
}

/**
 * One project's stored default. A corrupt document yields an invalid record
 * for every project, so the run blocks instead of silently staying local.
 */
export function projectRunTargetOf(
  read: ProjectRunTargetRead,
  projectId: string
): StoredProjectRunTarget | null {
  if (projectId.trim() === "") return null;
  if (!read.ok) return invalidStored(read.stored, read.reason);
  return read.targets[projectId] ?? null;
}

/** One project's stored default, or null when it runs on this device. */
export function getProjectRunTarget(
  storage: ProjectRunTargetStorage | null,
  projectId: string
): StoredProjectRunTarget | null {
  return projectRunTargetOf(readProjectRunTargets(storage), projectId);
}

function write(storage: ProjectRunTargetStorage | null, targets: ProjectRunTargets): boolean {
  if (storage === null) return false;
  const document: ProjectRunTargetDocument = {
    version: M1_PROJECT_RUN_TARGET_VERSION,
    targets
  };
  try {
    storage.setItem(M1_PROJECT_RUN_TARGET_STORAGE_KEY, JSON.stringify(document));
    return true;
  } catch {
    return false;
  }
}

/**
 * Records one project's default target. A blank project id, a target that the
 * canonical codec refuses, or an SSH target without an absolute folder is
 * refused, and so is a store that cannot take the write.
 */
export function setProjectRunTarget(
  storage: ProjectRunTargetStorage | null,
  projectId: string,
  target: ProjectRunTargetInput
): boolean {
  const id = projectId.trim();
  if (id === "" || storage === null) return false;

  let stored: StoredProjectRunTarget;
  if (target.deviceId === null) {
    stored = { kind: "target", deviceId: null, path: null };
  } else {
    const deviceId = canonicalDeviceId(target.deviceId);
    if (deviceId === null) return false;
    const kind = decodeExecutionTarget(deviceId, "").kind;
    if (kind === "ssh") {
      const path = absolutePath(target.path);
      if (path === null) return false;
      stored = { kind: "target", deviceId, path };
    } else if (kind === "host") {
      if (target.path !== null) return false;
      stored = { kind: "target", deviceId, path: null };
    } else {
      return false;
    }
  }

  const read = readProjectRunTargets(storage);
  // A corrupt document is replaced only by an explicit new choice.
  const targets = read.ok ? read.targets : EMPTY_TARGETS;
  return write(storage, { ...targets, [id]: stored });
}

/**
 * Forgets one project's default target, so its next session runs on this
 * device again. False when there was nothing to forget or the write failed.
 */
export function clearProjectRunTarget(
  storage: ProjectRunTargetStorage | null,
  projectId: string
): boolean {
  const id = projectId.trim();
  if (id === "" || storage === null) return false;
  const read = readProjectRunTargets(storage);
  if (!read.ok) {
    // An explicit clear recovers a corrupt document after the reader chooses
    // this device again; no other target is kept in a document we cannot read.
    return write(storage, EMPTY_TARGETS);
  }
  if (!(id in read.targets)) return false;
  const next: Record<string, StoredProjectRunTarget> = {};
  for (const [key, value] of Object.entries(read.targets)) {
    if (key !== id) next[key] = value;
  }
  return write(storage, next);
}

/**
 * Resolves one stored default against this device's id. A missing record is
 * this device; an untrusted record stays invalid and blocks the run.
 */
export function resolveProjectRunTarget(
  stored: StoredProjectRunTarget | null,
  localDeviceId: string,
  canonicalIds: CanonicalDeviceIdMap = EMPTY_CANONICAL_IDS
): ResolvedProjectRunTarget {
  if (stored === null) {
    return { kind: "resolved", target: { kind: "local" }, path: null };
  }
  if (stored.kind === "invalid") {
    return {
      kind: "resolved",
      target: { kind: "invalid", stored: stored.stored, reason: stored.reason },
      path: null
    };
  }
  // Saved defaults may name an old copy of a collapsed device. Resolve it to
  // the representative id before deciding whether it is local or SSH.
  const target = decodeExecutionTarget(stored.deviceId, localDeviceId, canonicalIds);
  return {
    kind: "resolved",
    target,
    path: target.kind === "ssh" ? stored.path : null
  };
}

/**
 * The legacy per-project targets still awaiting migration. Once the migrated
 * marker exists the legacy document is history, so a cleared canonical choice
 * can never be resurrected from it.
 */
export function readPendingLegacyProjectTargets(
  storage: ProjectRunTargetStorage | null
): Readonly<Record<string, RemoteTarget>> {
  if (storage === null) return EMPTY_LEGACY_TARGETS;
  if (legacyMigrated(storage)) return EMPTY_LEGACY_TARGETS;
  return readRemoteTargets(storage);
}

/**
 * The folder to run an SSH conversation override in, when a project default
 * names the same desktop and alias. A conversation row stores only the target
 * id, so the project's saved path is still what its sessions use.
 */
function matchingProjectSshPath(
  target: Extract<ExecutionTarget, { kind: "ssh" }>,
  projectTarget: StoredProjectRunTarget | null,
  localDeviceId: string,
  pendingLegacy: RemoteTarget | null,
  canonicalIds: CanonicalDeviceIdMap
): string | null {
  if (projectTarget !== null) {
    const resolved = resolveProjectRunTarget(projectTarget, localDeviceId, canonicalIds);
    if (
      resolved.kind === "resolved" &&
      resolved.target.kind === "ssh" &&
      resolved.target.desktopDeviceId === target.desktopDeviceId &&
      resolved.target.sshAlias === target.sshAlias
    ) {
      return resolved.path;
    }
  }
  const desktop = trimmed(localDeviceId);
  if (
    pendingLegacy !== null &&
    desktop !== null &&
    target.desktopDeviceId === desktop &&
    target.sshAlias === pendingLegacy.alias
  ) {
    return pendingLegacy.path;
  }
  return null;
}

/**
 * The target a view runs on: the conversation's own stored choice when it has
 * one, otherwise the project's default, otherwise this device. A legacy
 * `{alias, path}` default is pending while the desktop id is unknown, and once
 * the id is known resolves in memory under it until the migration persists.
 */
export function effectiveRunTarget(
  conversationTarget: ExecutionTarget | null,
  projectTarget: StoredProjectRunTarget | null,
  localDeviceId: string,
  pendingLegacy: RemoteTarget | null = null,
  canonicalIds: CanonicalDeviceIdMap = EMPTY_CANONICAL_IDS
): ResolvedProjectRunTarget {
  if (conversationTarget !== null) {
    const target = resolveCanonicalExecutionTarget(conversationTarget, localDeviceId, canonicalIds);
    return {
      kind: "resolved",
      target,
      path:
        target.kind === "ssh"
          ? matchingProjectSshPath(
              target,
              projectTarget,
              localDeviceId,
              pendingLegacy,
              canonicalIds
            )
          : null
    };
  }
  if (projectTarget !== null) {
    return resolveProjectRunTarget(projectTarget, localDeviceId, canonicalIds);
  }
  if (pendingLegacy !== null) {
    const desktop = trimmed(localDeviceId);
    if (desktop === null) {
      return { kind: "pending", sshAlias: pendingLegacy.alias, path: pendingLegacy.path };
    }
    const encoded = encodeLocalSshTarget(desktop, pendingLegacy.alias);
    const target =
      encoded === null
        ? ({
            kind: "invalid",
            stored: pendingLegacy.alias,
            reason: INVALID_EXECUTION_TARGET_REASON
          } as const)
        : ({
            kind: "ssh",
            desktopDeviceId: desktop,
            sshAlias: pendingLegacy.alias
          } as const);
    return { kind: "resolved", target, path: target.kind === "ssh" ? pendingLegacy.path : null };
  }
  return { kind: "resolved", target: { kind: "local" }, path: null };
}

/**
 * The native remote helper's view of a resolved target: the SSH alias, and the
 * saved folder or null for the app-managed workspace. Null for anything that
 * is not an SSH target.
 */
export function remoteTargetOf(resolved: ResolvedProjectRunTarget): NativeRemoteTarget | null {
  if (resolved.kind === "pending") {
    return { alias: resolved.sshAlias, path: resolved.path };
  }
  if (resolved.target.kind !== "ssh") return null;
  return { alias: resolved.target.sshAlias, path: resolved.path };
}

function legacyMigrated(storage: ProjectRunTargetStorage): boolean {
  try {
    return storage.getItem(M1_PROJECT_RUN_TARGET_MIGRATED_KEY) !== null;
  } catch {
    return true;
  }
}

function markLegacyMigrated(storage: ProjectRunTargetStorage): boolean {
  try {
    storage.setItem(M1_PROJECT_RUN_TARGET_MIGRATED_KEY, "1");
    return true;
  } catch {
    return false;
  }
}

/**
 * Moves the legacy per-project `{alias, path}` targets into the canonical
 * default, once. Legacy aliases belong to this desktop, so each becomes
 * `ssh:<localDeviceId>:<alias>` with its folder. Until this device's id is
 * known the migration defers and the legacy record stays intact; a refused
 * write leaves it intact too. Existing canonical choices are never replaced.
 */
export function migrateLegacyProjectRunTargets(
  storage: ProjectRunTargetStorage | null,
  localDeviceId: string
): ProjectRunTargetMigration {
  const current = readProjectRunTargets(storage);
  if (storage === null) return { status: "nothing", read: current };
  // A corrupt canonical document stays untouched and keeps blocking runs.
  if (!current.ok) return { status: "failed", read: current };
  if (legacyMigrated(storage)) return { status: "nothing", read: current };

  const legacy = readRemoteTargets(storage);
  const entries = Object.entries(legacy);
  if (entries.length === 0) {
    return markLegacyMigrated(storage)
      ? { status: "nothing", read: current }
      : { status: "failed", read: current };
  }

  const desktop = trimmed(localDeviceId);
  if (desktop === null) return { status: "deferred", read: current };

  const next: Record<string, StoredProjectRunTarget> = { ...current.targets };
  const remaining: Record<string, RemoteTarget> = {};
  let migrated = 0;
  for (const [projectId, target] of entries) {
    const deviceId = encodeLocalSshTarget(desktop, target.alias);
    if (deviceId === null) {
      // No canonical SSH id can name this legacy alias; leave it pending
      // instead of dropping it or claiming the whole document migrated.
      remaining[projectId] = target;
      continue;
    }
    if (projectId in current.targets) continue;
    next[projectId] = { kind: "target", deviceId, path: target.path };
    migrated += 1;
  }

  let migratedRead: ProjectRunTargetRead = current;
  if (migrated > 0) {
    if (!write(storage, next)) return { status: "failed", read: current };
    migratedRead = { ok: true, targets: next };
  }

  const handledAny = migrated > 0 || Object.keys(remaining).length !== entries.length;
  if (handledAny && !writeRemoteTargets(storage, remaining)) {
    // The canonical choices are safe (or unchanged), but the legacy document
    // still lists handled entries. A retry treats them as superseded and
    // cleans them up without overwriting the canonical choices.
    return { status: "failed", read: migratedRead };
  }

  if (Object.keys(remaining).length > 0) {
    // Unrepresentable aliases stay pending, readable and blocking, without a
    // marker that would hide them.
    return { status: "deferred", read: migratedRead };
  }

  if (!markLegacyMigrated(storage)) {
    // The legacy document has already been emptied, so a later clear cannot
    // resurrect it; retry only has to write the marker.
    return { status: "failed", read: migratedRead };
  }
  return migrated > 0
    ? { status: "migrated", read: migratedRead }
    : { status: "nothing", read: migratedRead };
}
