import type { ConversationRecord, ProjectRecord } from "../conversationStore";

export interface ConversationPinPartition {
  /** Pinned rows, newest pin first. */
  readonly pinned: readonly ConversationRecord[];
  /** Unpinned rows in the order they arrived, ready for the project split. */
  readonly unpinned: readonly ConversationRecord[];
}

function pinTime(record: ConversationRecord): number {
  if (record.pinnedAt == null) return Number.NaN;
  return Date.parse(record.pinnedAt);
}

function byPinDesc(a: ConversationRecord, b: ConversationRecord): number {
  const aTime = pinTime(a);
  const bTime = pinTime(b);
  const aOrder = Number.isFinite(aTime) ? aTime : Number.NEGATIVE_INFINITY;
  const bOrder = Number.isFinite(bTime) ? bTime : Number.NEGATIVE_INFINITY;
  // A malformed pin time still belongs to the pinned section; it sorts last
  // instead of falling back into the main list the user did not choose.
  return bOrder - aOrder || a.id.localeCompare(b.id);
}

/**
 * Splits rows into the pinned section and the main list input. The order of
 * unpinned rows is preserved so the repository's activity ordering still
 * decides where they sit.
 */
export function partitionConversationsByPin(
  records: readonly ConversationRecord[]
): ConversationPinPartition {
  const pinned: ConversationRecord[] = [];
  const unpinned: ConversationRecord[] = [];

  for (const record of records) {
    if (record.pinnedAt == null) {
      unpinned.push(record);
    } else {
      pinned.push(record);
    }
  }

  return { pinned: pinned.sort(byPinDesc), unpinned };
}

export interface ConversationArchivePartition {
  /** Live rows in the order they arrived, ready for pinning and the main list. */
  readonly active: readonly ConversationRecord[];
  /** Archived rows, most recently archived first. */
  readonly archived: readonly ConversationRecord[];
}

function archiveTime(record: ConversationRecord): number {
  if (record.archivedAt == null) return Number.NaN;
  return Date.parse(record.archivedAt);
}

function byArchiveDesc(a: ConversationRecord, b: ConversationRecord): number {
  const aTime = archiveTime(a);
  const bTime = archiveTime(b);
  const aOrder = Number.isFinite(aTime) ? aTime : Number.NEGATIVE_INFINITY;
  const bOrder = Number.isFinite(bTime) ? bTime : Number.NEGATIVE_INFINITY;
  // A malformed archive time is still archived, so it stays in the section and
  // sorts last rather than reappearing among the live conversations.
  return bOrder - aOrder || a.id.localeCompare(b.id);
}

/**
 * Splits rows into the live list and the archived section. Archive wins over
 * pin: an archived conversation leaves both the pinned section and its date
 * group, and keeps its pin time so unarchiving restores the previous order.
 * The order of live rows is preserved for the existing pin and project split.
 */
export function partitionConversationsByArchive(
  records: readonly ConversationRecord[]
): ConversationArchivePartition {
  const active: ConversationRecord[] = [];
  const archived: ConversationRecord[] = [];

  for (const record of records) {
    if (record.archivedAt == null) {
      active.push(record);
    } else {
      archived.push(record);
    }
  }

  return { active, archived: archived.sort(byArchiveDesc) };
}

export interface ConversationProjectGroup {
  readonly project: ProjectRecord;
  /** Live, unpinned rows in this project, in the order they arrived. */
  readonly records: readonly ConversationRecord[];
}

export interface ConversationProjectPartition {
  /** Every live project in the order given, including ones with no rows. */
  readonly projects: readonly ConversationProjectGroup[];
  /** Rows with no project, ready for the flat conversation list. */
  readonly ungrouped: readonly ConversationRecord[];
}

/**
 * Files rows into their projects and returns everything else ungrouped.
 *
 * A `projectId` that names no live project is treated as no project: the
 * project may not have synced yet, or it may have been deleted, and either way
 * the conversation still belongs somewhere the reader can open it. Empty
 * projects are kept so the section can say they are empty rather than silently
 * dropping a place the reader created.
 *
 * The caller supplies the project order (the repository sorts newest first) and
 * the rows already filtered by the stronger sections: archive wins over pin,
 * pin wins over project, and project wins over the flat conversation list.
 */
export function partitionConversationsByProject(
  records: readonly ConversationRecord[],
  projects: readonly ProjectRecord[]
): ConversationProjectPartition {
  const buckets = new Map<string, ConversationRecord[]>();
  for (const project of projects) buckets.set(project.id, []);

  const ungrouped: ConversationRecord[] = [];
  for (const record of records) {
    const bucket = record.projectId == null ? undefined : buckets.get(record.projectId);
    if (bucket === undefined) {
      ungrouped.push(record);
    } else {
      bucket.push(record);
    }
  }

  return {
    projects: projects.map((project) => ({ project, records: buckets.get(project.id) ?? [] })),
    ungrouped
  };
}
