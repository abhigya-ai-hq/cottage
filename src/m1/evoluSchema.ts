/**
 * Evolu schema and row mapping for M1 conversations.
 *
 * Evolu is the production source of truth. The UI still speaks the small
 * `ConversationRecord` / `Message` shapes it already used, so all persistence
 * changes stay behind this mapping layer.
 */

import {
  DateIso,
  Json,
  NonEmptyTrimmedString,
  NonEmptyTrimmedString100,
  NonNegativeInt,
  createIdFromString,
  createQueryBuilder,
  id,
  nullOr,
  union,
  type Evolu,
  type SqliteBoolean
} from "@evolu/common";
import {
  M1_ATTACHMENT_MAX_COUNT,
  M1_SYNCED_ATTACHMENT_MAX_BYTES,
  parseMessageAttachments,
  serialiseMessageAttachments,
  type MessageAttachment
} from "./attachments";
import type { ConversationRecord, ProjectRecord } from "./conversationStore";
import { MEMORY_TEXT_MAX, type MemoryRecord } from "./memory/types";
import { parseMessageThinking, serialiseMessageThinking } from "./messageThinking";
import { compareMessages, type Conversation, type Message, type Role } from "./session";

export const ConversationId = id("Conversation");
export const MessageId = id("Message");
export const DeviceRowId = id("Device");
export const ProjectId = id("Project");
export const ToolCallId = id("ToolCall");
export const MemoryId = id("Memory");
export const MessageAttachmentId = id("MessageAttachment");
export const MessageRole = union("user", "assistant");

/**
 * The states a tool card can be in. `running` is written by the starting event
 * and every later event for the same tool-call id replaces it, so a card is
 * never duplicated by an update. The list is the single source for both the
 * column and the TypeScript union, so a new state cannot reach one without the
 * other.
 */
const TOOL_CALL_STATUSES = ["running", "completed", "failed", "denied"] as const;
export type AgentToolStatus = (typeof TOOL_CALL_STATUSES)[number];
export const ToolCallStatus = union(...TOOL_CALL_STATUSES);

/**
 * `NonEmptyTrimmedString100` is the only check on `project.name`: it trims,
 * then accepts 1–100 characters. The rail's inline field caps input at the
 * same number so a user-authored name is stored exactly as it was typed
 * instead of being shortened on the way to the repository.
 */
export const PROJECT_NAME_MAX_LENGTH = 100;

/**
 * Hard cap on one project's instructions, counted in code points like
 * `M1_INSTRUCTIONS_MAX`, so a surrogate pair at the boundary is never split.
 * A write over the cap is refused rather than shortened: the project surface
 * can tell the reader to trim instead of silently dropping their words.
 */
export const PROJECT_INSTRUCTIONS_MAX_LENGTH = 8000;

/**
 * The one refusal an over-cap instruction write raises. It lives beside the
 * cap because the repository and the page must say the same thing: the page
 * refuses before writing, the repository refuses if anything else tries.
 */
export const PROJECT_INSTRUCTIONS_TOO_LONG = "The project instructions are too long.";

export const m1EvoluSchema = {
  conversation: {
    id: ConversationId,
    title: NonEmptyTrimmedString100,
    model: NonEmptyTrimmedString100,
    startedAt: DateIso,
    // Nullable and additive: `ensureSqliteSchema` adds the column to existing
    // databases with a NULL default, and a client that predates it quarantines
    // this column until it updates. Never rename, drop, or retype it.
    pinnedAt: nullOr(DateIso),
    // The same additive-nullable pattern as `pinnedAt`, verified against
    // Evolu 8.30.0: the upgrade is one `alter table ... add column`, no drops,
    // every existing row reads NULL (live), and a client that predates it
    // quarantines the column until it updates instead of losing the row.
    archivedAt: nullOr(DateIso),
    // The same additive-nullable pattern again, verified against Evolu 8.30.0
    // the same way: one `alter table ... add column "projectId" any`, no drops,
    // and every existing row reads NULL, which means ungrouped. Deliberately
    // not a foreign key, for the same reason as `message.conversationId`: a
    // conversation can arrive before its project from another device, and a
    // project that was deleted leaves the id behind. A `projectId` that names
    // no live project renders in the flat conversation list.
    projectId: nullOr(ProjectId),
    // Branch provenance, following the same additive-nullable pattern as
    // `pinnedAt` and `projectId`: one `alter table "conversation" add column`
    // each, no drops, and every existing row reads NULL, which means "not a
    // branch". A client that predates these two keeps the conversation: Evolu
    // applies the columns it knows and quarantines the rest, which its sync
    // still forwards and the upgraded client applies on next startup. The
    // origin's title is deliberately not stored, so a rename is followed and a
    // deleted origin can be reported as gone instead of served stale.
    forkedFromConversationId: nullOr(ConversationId),
    // The turn the copy ends at. It names a message in the origin conversation,
    // so it is not a foreign key here either: the branch and the message row
    // can arrive in any order on another device.
    forkedFromMessageId: nullOr(MessageId),
    // The same additive-nullable pattern as `pinnedAt`: one `alter table
    // "conversation" add column "executionDeviceId" any`, no drops, and every
    // existing row reads NULL, which means this device. It names the linked
    // device selected to run the conversation's next or current turns; the
    // transcript keeps syncing through Evolu while workspace, files, and shell
    // state stay on that device. Deliberately not a foreign key, for the same
    // reason as `projectId`: the device row can arrive in any order, and a
    // removed device leaves the id behind. A client that predates the column
    // quarantines it until it updates instead of losing the row. Never rename,
    // drop, or retype it.
    executionDeviceId: nullOr(NonEmptyTrimmedString100)
  },
  message: {
    id: MessageId,
    // Deliberately not a foreign-key constraint: a message can arrive before
    // its conversation from another device.
    conversationId: ConversationId,
    role: MessageRole,
    text: NonEmptyTrimmedString,
    deviceId: NonEmptyTrimmedString100,
    sentAt: DateIso,
    // The same additive-nullable pattern as `conversation.pinnedAt`, verified
    // against Evolu 8.30.0 the same way: one `alter table "message" add column
    // "attachments" any`, no drops, and every existing row reads NULL, which
    // means "no images". This legacy column holds a JSON array of
    // `MessageAttachment` from builds before synced photo rows existed; new
    // sends write each photo to its own `messageAttachment` row instead, so
    // photo bytes never consume this row's mutation budget. A client that
    // predates the column quarantines it until it updates instead of losing
    // the message. Document text travels in the message itself.
    attachments: nullOr(Json),
    // The same additive-nullable pattern as `attachments`, checked against the
    // installed Evolu 8.30.0 with `ensureSqliteSchema` on a database written by
    // the previous build: one `alter table "message" add column "parentId"
    // any`, no drops, every existing row reads NULL (its predecessor in the
    // transcript, see `chat/branches.ts`). A client that predates it keeps the
    // message: Evolu applies the columns it knows and parks this one in
    // `evolu_message_quarantine` with `QuarantineReason.Schema`, which
    // `readDbChange` still unions into what that client sends on, and which is
    // applied automatically once a schema update defines the column. Not a
    // foreign key, for the same reason as `conversationId`: a reply can arrive
    // before the turn it answers.
    parentId: nullOr(MessageId),
    // The same additive-nullable pattern again: one `alter table "message" add
    // column "branchAt" any`, no drops, every existing row reads NULL, which
    // means "the only continuation of its parent". This is the ordering key
    // among siblings: a fork records when it started, so the newest fork sorts
    // last and is the branch shown by default. Never rename, drop, or retype
    // either column.
    branchAt: nullOr(DateIso),
    // The same additive-nullable pattern again: one `alter table "message" add
    // column "thinking" any`, no drops, every existing row reads NULL, which
    // means "no reasoning kept". The column holds a JSON array of
    // `ThinkingPart` (`src/m1/messageThinking.ts`): one entry per separate reasoning
    // stretch, with its start and end, so an answer that thought before and
    // after a tool call keeps the two apart. It is display-only and never
    // enters the model context. A client that predates it quarantines the
    // column until it updates instead of losing the reply.
    thinking: nullOr(Json)
  },
  device: {
    id: DeviceRowId,
    deviceId: NonEmptyTrimmedString100,
    publicKey: NonEmptyTrimmedString100,
    credential: NonEmptyTrimmedString,
    // Evolu reserves `createdAt` for its system column. This is the timestamp
    // covered by the device credential's canonical payload.
    signedAt: DateIso,
    revokedAt: nullOr(DateIso),
    // The same additive-nullable pattern as `conversation.pinnedAt`: one
    // `alter table "device" add column "label" any`, no drops, and every row
    // written before it reads NULL. The label is not part of the signed
    // credential, so any peer can write one for any row. It is a display hint
    // ("Chrome on macOS") and never evidence that a device is what it claims.
    // A client that predates the column quarantines it until it updates
    // instead of losing the row.
    label: nullOr(NonEmptyTrimmedString100),
    // The same additive-nullable pattern as `label`: one `alter table "device"
    // add column "controlKey" any`, no drops, and every existing row reads
    // NULL, which means the device has not published a control key yet. It
    // holds the device's public X25519 key as base64url without padding (43
    // chars). It is not part of the signed credential: it is a display and
    // transport key for the phone remote-control relay, never evidence that a
    // device is what it claims. A client that predates the column quarantines
    // it until it updates instead of losing the row. Never rename, drop, or
    // retype it.
    controlKey: nullOr(NonEmptyTrimmedString100),
    // Additive nullable grouping hint: an account-scoped opaque id derived from
    // the local OS machine id. One `alter table "device" add column "machineId"
    // any`, no drops, and every row written before it reads NULL, which keeps
    // it an individual device. It is never security evidence and never the raw
    // hardware id. A client that predates the column quarantines it until it
    // updates instead of losing the row.
    machineId: nullOr(NonEmptyTrimmedString100),
    // Additive nullable native realm (`macos`, `windows`, `linux`, `android`,
    // `ios`) or NULL. One `alter table "device" add column "platform" any`, no
    // drops, and old rows read NULL. It lets other devices hide offline legacy
    // platform-label rows once an identified row exists for the same platform.
    platform: nullOr(NonEmptyTrimmedString100)
  },
  project: {
    id: ProjectId,
    // The row's own creation time is the system `createdAt` column, so the
    // list order needs no second timestamp. A project has no activity time of
    // its own; conversations carry that.
    name: NonEmptyTrimmedString100,
    // The project's own context, written by `setProjectInstructions`. Additive
    // and nullable, the same pattern as `conversation.pinnedAt`: one
    // `alter table "project" add column "instructions" any`, no rebuild, no
    // drops, and every row written before it reads NULL, which means "no
    // instructions". The column syncs with the rest of the project row, so
    // every linked device sees the same text. The cap is
    // `PROJECT_INSTRUCTIONS_MAX_LENGTH`; a write over it is refused rather than
    // shortened, and text that trims to nothing stores NULL. Never rename,
    // drop, or retype it.
    instructions: nullOr(NonEmptyTrimmedString)
  },
  // One row per sent photo, additive exactly like the `toolCall` and `memory`
  // tables: `ensureSqliteSchema` creates the table and no existing table is
  // rebuilt, dropped, or rewritten. Evolu caps one mutation at 640,000 encoded
  // bytes, while a normalized photo can be 384 KiB raw (~524,000 base64
  // characters); keeping each photo on its own row lets it sync without
  // sharing that budget with the message text or the other photos. The row id
  // is derived from the message id, position and attachment id, so every
  // device maps one photo to the same row and a rewrite updates it in place.
  messageAttachment: {
    id: MessageAttachmentId,
    // Deliberately not a foreign key, for the same reason as
    // `message.conversationId`: an attachment row can arrive before its
    // message from another device.
    messageId: MessageId,
    // Position in the message's attachment list, oldest first. Non-negative
    // and deterministic so every device joins the photos in the same order.
    position: NonNegativeInt,
    // One validated `MessageAttachment` as JSON, bounded by
    // `M1_SYNCED_ATTACHMENT_MAX_BYTES`. Nullable is not needed: a row exists
    // only when it carries a photo.
    attachment: Json
  },
  // One row per Pi tool call, additive exactly like the `project` table before
  // it: `ensureSqliteSchema` creates the table and no existing table is
  // rebuilt, dropped, or rewritten. A client that predates the table applies
  // the tables it knows and parks this table's columns in
  // `evolu_message_quarantine` as `QuarantineReason.Schema`, which it still
  // sends on and applies once it updates.
  //
  // The row id is derived from the conversation id and the Pi tool-call id
  // (`evoluAgent.ts`), so every device maps one call to the same row and a
  // replayed event updates the card instead of adding a duplicate.
  toolCall: {
    id: ToolCallId,
    // Not a foreign key, for the same reason as `message.conversationId`: a
    // card can arrive before its conversation from another device.
    conversationId: ConversationId,
    // The stored assistant row that carried the call, when the runtime names
    // one. Nullable so a card whose turn is not stored yet still renders, and
    // deliberately not a foreign key: the two rows can arrive in any order.
    messageId: nullOr(MessageId),
    name: NonEmptyTrimmedString100,
    status: ToolCallStatus,
    // The arguments the tool was called with, as JSON. Nullable because a card
    // can be written before its arguments are known.
    input: nullOr(Json),
    // The result, as JSON, truncated before the write. The full output stays in
    // the live session and is never stored: see `TOOL_OUTPUT_MAX_LENGTH` in
    // `evoluAgent.ts`.
    output: nullOr(Json),
    startedAt: DateIso
  },
  // One row per user memory, additive exactly like the `project` and `toolCall`
  // tables before it: `ensureSqliteSchema` creates the table and no existing
  // table is rebuilt, dropped, or rewritten. A client that predates the table
  // applies the tables it knows and parks this table's columns in
  // `evolu_message_quarantine` as `QuarantineReason.Schema`, which it still
  // sends on and applies once it updates.
  //
  // The row is stored as an Evolu ciphertext like every other row; there is no
  // per-memory key and no plaintext local copy. `lastUsedAt`,
  // `sourceConversationId`, and `sourceMessageId` are nullable and additive.
  // The two source ids are provenance, not foreign keys: the source row can
  // arrive later or be deleted.
  memory: {
    id: MemoryId,
    text: NonEmptyTrimmedString,
    lastUsedAt: nullOr(DateIso),
    sourceConversationId: nullOr(ConversationId),
    sourceMessageId: nullOr(MessageId)
  }
} as const;

export type M1EvoluSchema = typeof m1EvoluSchema;
export type M1Evolu = Evolu<M1EvoluSchema>;

const createQuery = createQueryBuilder(m1EvoluSchema);

export const allConversationsQuery = createQuery((db) => db.selectFrom("conversation").selectAll());
export const allMessagesQuery = createQuery((db) => db.selectFrom("message").selectAll());
export const allDevicesQuery = createQuery((db) => db.selectFrom("device").selectAll());
export const allProjectsQuery = createQuery((db) => db.selectFrom("project").selectAll());
export const allToolCallsQuery = createQuery((db) => db.selectFrom("toolCall").selectAll());
export const allMessageAttachmentsQuery = createQuery((db) =>
  db.selectFrom("messageAttachment").selectAll()
);
export const allMemoriesQuery = createQuery((db) => db.selectFrom("memory").selectAll());

export type ConversationRow = (typeof allConversationsQuery)["Row"];
export type MessageRow = (typeof allMessagesQuery)["Row"];
export type DeviceRow = (typeof allDevicesQuery)["Row"];
export type ProjectRow = (typeof allProjectsQuery)["Row"];
export type ToolCallRow = (typeof allToolCallsQuery)["Row"];
export type MessageAttachmentRow = (typeof allMessageAttachmentsQuery)["Row"];
export type MemoryRow = (typeof allMemoriesQuery)["Row"];

function isDeleted(isDeleted: SqliteBoolean | null): boolean {
  return isDeleted === 1 || (isDeleted as unknown) === true;
}

function nonEmpty(value: string | null): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** Maps one conversation row, or null when it is deleted or malformed. */
export function conversationRowToRecord(
  row: ConversationRow
): Omit<ConversationRecord, "messages"> | null {
  if (isDeleted(row.isDeleted)) return null;
  const title = nonEmpty(row.title);
  const model = nonEmpty(row.model);
  const startedAt = nonEmpty(row.startedAt);
  if (title === null || model === null || startedAt === null) return null;

  const forkedFromConversationId = nonEmpty(row.forkedFromConversationId);
  const forkedFromMessageId = nonEmpty(row.forkedFromMessageId);

  return {
    id: row.id,
    title,
    model,
    createdAt: startedAt,
    pinnedAt: nonEmpty(row.pinnedAt),
    archivedAt: nonEmpty(row.archivedAt),
    projectId: nonEmpty(row.projectId),
    // Omitted when empty so a conversation that is not a branch keeps exactly
    // the shape it had before the columns existed.
    ...(forkedFromConversationId === null ? {} : { forkedFromConversationId }),
    ...(forkedFromMessageId === null ? {} : { forkedFromMessageId })
  };
}

/** Maps one project row, or null when it is deleted or malformed. */
export function projectRowToRecord(row: ProjectRow): ProjectRecord | null {
  if (isDeleted(row.isDeleted)) return null;
  const name = nonEmpty(row.name);
  if (name === null) return null;

  // A row written before the column existed reads NULL, and `nonEmpty` turns
  // both NULL and an empty string into the same "no instructions".
  return {
    id: row.id,
    name,
    createdAt: row.createdAt,
    instructions: nonEmpty(row.instructions)
  };
}

function byCreatedDesc(a: ProjectRecord, b: ProjectRecord): number {
  // ISO 8601 UTC strings sort lexicographically. A row's `createdAt` never
  // moves later, so the order is stable across devices. The id makes it total
  // when two projects are created in the same millisecond.
  return b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
}

/**
 * Live projects, newest first. Newest first matches the rest of the rail
 * (pinned by pin time, the flat list by activity): the project the reader just
 * created lands at the top of the section instead of below a long shelf.
 */
export function buildProjects(rows: readonly ProjectRow[]): ProjectRecord[] {
  const projects: ProjectRecord[] = [];
  for (const row of rows) {
    const project = projectRowToRecord(row);
    if (project !== null) projects.push(project);
  }
  return projects.sort(byCreatedDesc);
}

/**
 * Normalises one memory line: trims, collapses every whitespace run to one
 * space, and refuses empty text or text over the code-point cap. The error
 * never carries the text itself.
 */
export function normaliseMemoryText(text: string): string {
  const normalised = text.trim().replace(/\s+/g, " ");
  if (normalised === "") throw new Error("Memory text cannot be empty.");
  if (Array.from(normalised).length > MEMORY_TEXT_MAX) {
    throw new Error("Memory text is too long.");
  }
  return normalised;
}

/** Maps one memory row, or null when it is deleted or malformed. */
export function memoryRowToRecord(row: MemoryRow): MemoryRecord | null {
  if (isDeleted(row.isDeleted)) return null;
  const id = nonEmpty(row.id);
  const createdAt = nonEmpty(row.createdAt);
  if (id === null || typeof row.text !== "string" || createdAt === null) return null;

  // Every written row is already normalised and capped. A synced or corrupt
  // row that fails normalisation (blank, over `MEMORY_TEXT_MAX` code points,
  // or stray whitespace) is dropped instead of reaching retrieval or the
  // extraction prompt.
  let text: string;
  try {
    text = normaliseMemoryText(row.text);
  } catch {
    return null;
  }
  if (text !== row.text) return null;

  return {
    id,
    text,
    createdAt,
    updatedAt: nonEmpty(row.updatedAt),
    lastUsedAt: nonEmpty(row.lastUsedAt),
    sourceConversationId: nonEmpty(row.sourceConversationId),
    sourceMessageId: nonEmpty(row.sourceMessageId)
  };
}

function byMemoryNewest(a: MemoryRecord, b: MemoryRecord): number {
  // ISO 8601 UTC strings sort lexicographically; the id makes the order total
  // when two memories are created in the same millisecond.
  return b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
}

/** Live memories, newest first, filtering deleted and malformed rows. */
export function buildMemories(rows: readonly MemoryRow[]): MemoryRecord[] {
  const memories: MemoryRecord[] = [];
  for (const row of rows) {
    const memory = memoryRowToRecord(row);
    if (memory !== null) memories.push(memory);
  }
  return memories.sort(byMemoryNewest);
}

/** Values accepted by the memory table, derived from the repository shape. */
export function memoryRowValues(
  record: Pick<
    MemoryRecord,
    "id" | "text" | "lastUsedAt" | "sourceConversationId" | "sourceMessageId"
  >
) {
  const lastUsedAt = record.lastUsedAt ?? null;
  const sourceConversationId = record.sourceConversationId ?? null;
  const sourceMessageId = record.sourceMessageId ?? null;
  return {
    id: MemoryId.orThrow(record.id),
    text: NonEmptyTrimmedString.orThrow(normaliseMemoryText(record.text)),
    lastUsedAt: lastUsedAt === null ? null : DateIso.orThrow(lastUsedAt),
    sourceConversationId:
      sourceConversationId === null ? null : ConversationId.orThrow(sourceConversationId),
    sourceMessageId: sourceMessageId === null ? null : MessageId.orThrow(sourceMessageId)
  };
}

/** Maps one message row, or null when it is deleted or malformed. */
export function messageRowToMessage(
  row: MessageRow,
  syncedAttachments: readonly MessageAttachment[] = []
): Message | null {
  if (isDeleted(row.isDeleted)) return null;
  const conversationId = nonEmpty(row.conversationId);
  const text = nonEmpty(row.text);
  const deviceId = nonEmpty(row.deviceId);
  const sentAt = nonEmpty(row.sentAt);
  if (conversationId === null || text === null || deviceId === null || sentAt === null) return null;
  if (row.role !== "user" && row.role !== "assistant") return null;

  // Synced attachment rows win over the legacy message column when present;
  // rows from builds before the table still read their inline JSON column.
  const attachments =
    syncedAttachments.length > 0 ? syncedAttachments : parseMessageAttachments(row.attachments);
  const thinking = parseMessageThinking(row.thinking);
  const parentId = nonEmpty(row.parentId);
  const branchAt = nonEmpty(row.branchAt);

  return {
    id: row.id,
    conversationId,
    role: row.role,
    text,
    createdAt: sentAt,
    deviceId,
    status: "complete",
    // Omitted when empty so a message written before the column existed has
    // exactly the shape it always had.
    ...(attachments.length > 0 ? { attachments } : {}),
    // Same rule: a linear row gains no key, so only a forked turn carries the
    // two fields that describe the fork.
    ...(parentId === null ? {} : { parentId }),
    ...(branchAt === null ? {} : { branchAt }),
    // Absent when the row kept none, so an older reply keeps the shape it had.
    ...(thinking.length === 0 ? {} : { thinking })
  };
}

/** Values accepted by the messageAttachment table, derived from the UI shape. */
export function messageAttachmentRowValues(
  messageId: string,
  position: number,
  attachment: MessageAttachment
) {
  const safePosition = NonNegativeInt.orThrow(position);
  if (attachment.size > M1_SYNCED_ATTACHMENT_MAX_BYTES) {
    throw new Error("The image attachment is too large to sync.");
  }
  const serialised = serialiseMessageAttachments([attachment]);
  const stored = parseMessageAttachments(serialised)[0];
  if (stored === undefined) throw new Error("The image attachment is not valid.");
  return {
    id: MessageAttachmentId.orThrow(
      createIdFromString<"MessageAttachment">(
        `cottage.messageAttachment:${messageId}:${safePosition}:${stored.id}`
      )
    ),
    messageId: MessageId.orThrow(messageId),
    position: safePosition,
    attachment: Json.orThrow(serialised)
  };
}

/** Maps one synced attachment row, or null when it is deleted or malformed. */
export function messageAttachmentRowToAttachment(
  row: MessageAttachmentRow
): { messageId: string; position: number; attachment: MessageAttachment } | null {
  if (isDeleted(row.isDeleted)) return null;
  const messageId = nonEmpty(row.messageId);
  if (messageId === null) return null;
  const position = row.position;
  if (typeof position !== "number" || !Number.isInteger(position) || position < 0) return null;
  const attachments = parseMessageAttachments(row.attachment);
  if (attachments.length !== 1) return null;
  return { messageId, position, attachment: attachments[0]! };
}

function activityAt(record: ConversationRecord): number {
  let latest = Date.parse(record.createdAt);
  if (!Number.isFinite(latest)) latest = 0;
  for (const message of record.messages) {
    const parsed = Date.parse(message.createdAt);
    if (Number.isFinite(parsed)) latest = Math.max(latest, parsed);
  }
  return latest;
}

function byActivityDesc(a: ConversationRecord, b: ConversationRecord): number {
  return (
    activityAt(b) - activityAt(a) ||
    b.createdAt.localeCompare(a.createdAt) ||
    b.id.localeCompare(a.id)
  );
}

/**
 * Builds the UI transcript from raw table rows. Deleted rows are filtered in
 * JS because `selectAll` includes them; messages are ordered by `sentAt` with
 * the existing deterministic tie-breakers.
 */
export function buildConversationRecords(
  conversationRows: readonly ConversationRow[],
  messageRows: readonly MessageRow[],
  attachmentRows: readonly MessageAttachmentRow[] = []
): ConversationRecord[] {
  const byId = new Map<string, ConversationRecord>();
  const attachmentsByMessage = new Map<
    string,
    Array<{ position: number; attachment: MessageAttachment }>
  >();

  for (const row of conversationRows) {
    const record = conversationRowToRecord(row);
    if (record !== null) byId.set(record.id, { ...record, messages: [] });
  }

  for (const row of attachmentRows) {
    const entry = messageAttachmentRowToAttachment(row);
    if (entry === null) continue;
    const list = attachmentsByMessage.get(entry.messageId);
    if (list === undefined) attachmentsByMessage.set(entry.messageId, [entry]);
    else list.push(entry);
  }

  for (const row of messageRows) {
    const entries = attachmentsByMessage.get(row.id);
    let syncedAttachments: readonly MessageAttachment[] = [];
    if (entries !== undefined && entries.length > 0) {
      entries.sort(
        (a, b) => a.position - b.position || a.attachment.id.localeCompare(b.attachment.id)
      );
      const values = entries.slice(0, M1_ATTACHMENT_MAX_COUNT).map((entry) => entry.attachment);
      try {
        // Enforce the same total-size bound on read that the write boundary
        // enforces, so malformed rows cannot smuggle an oversized list in.
        serialiseMessageAttachments(values);
        syncedAttachments = values;
      } catch {
        syncedAttachments = [];
      }
    }
    const message = messageRowToMessage(row, syncedAttachments);
    if (message === null) continue;
    const record = byId.get(message.conversationId);
    if (!record) continue;
    record.messages.push(message);
  }

  return [...byId.values()]
    .filter((record) => record.messages.length > 0)
    .map((record) => ({ ...record, messages: [...record.messages].sort(compareMessages) }))
    .sort(byActivityDesc);
}

/**
 * Values accepted by the conversation table, derived from the UI shape.
 *
 * `projectId` is written only by the row's first save, when the conversation
 * was started inside a project. Absent leaves the column at its NULL default,
 * which the rail reads as ungrouped.
 *
 * Branch provenance travels on the record itself, so a branch's single write
 * carries its origin, and an ordinary conversation writes neither column — it
 * keeps exactly the row shape it had before the columns existed.
 */
export function conversationRowValues(conversation: Conversation, projectId?: string | null) {
  const forkedFromConversationId = conversation.forkedFromConversationId ?? null;
  const forkedFromMessageId = conversation.forkedFromMessageId ?? null;
  return {
    id: ConversationId.orThrow(conversation.id),
    title: NonEmptyTrimmedString100.orThrow(conversation.title.trim() || "Untitled"),
    model: NonEmptyTrimmedString100.orThrow(conversation.model.trim() || "unknown"),
    startedAt: DateIso.orThrow(conversation.createdAt),
    ...(projectId == null ? {} : { projectId: ProjectId.orThrow(projectId) }),
    // The pair is written together by `branchConversation`; absent means this
    // conversation was never branched, which is every row from an older build.
    ...(forkedFromConversationId === null
      ? {}
      : { forkedFromConversationId: ConversationId.orThrow(forkedFromConversationId) }),
    ...(forkedFromMessageId === null
      ? {}
      : { forkedFromMessageId: MessageId.orThrow(forkedFromMessageId) })
  };
}

/**
 * Values accepted by the project table, derived from the UI shape.
 *
 * `instructions` is written as NULL at creation: a project is born without
 * context of its own, and the first `setProjectInstructions` writes the column
 * on its own so the create never has to be rewritten.
 */
export function projectRowValues(project: Pick<ProjectRecord, "id" | "name">) {
  return {
    id: ProjectId.orThrow(project.id),
    name: NonEmptyTrimmedString100.orThrow(project.name),
    instructions: null
  };
}

/** Values accepted by the message table, derived from the UI shape. */
export function messageRowValues(message: Message) {
  const text = message.text.trim();
  // A transcript message always has text: a document is sent with a typed
  // prompt, and its extracted text is inside that message rather than a second
  // column. `messageRowToMessage` still reads a row with no text as no message.
  // The schema is not the obstacle — Evolu declares every column `any`, so
  // `nullOr(NonEmptyTrimmedString)` emits no ALTER and costs no migration.
  if (text === "") throw new Error("An empty message cannot be stored.");
  const attachments = message.attachments ?? [];
  // Validate the list before it is split into one row per photo, so a bad or
  // oversized set fails before any mutation is sent.
  if (attachments.length > 0) serialiseMessageAttachments(attachments);
  const thinking = message.thinking ?? [];
  const parentId = message.parentId ?? null;
  const branchAt = message.branchAt ?? null;
  return {
    id: MessageId.orThrow(message.id),
    conversationId: ConversationId.orThrow(message.conversationId),
    role: message.role satisfies Role,
    text: NonEmptyTrimmedString.orThrow(text),
    deviceId: NonEmptyTrimmedString100.orThrow(message.deviceId),
    sentAt: DateIso.orThrow(message.createdAt),
    // New photos live in `messageAttachment` rows, one photo each, so this
    // message mutation stays small regardless of photo size. The legacy
    // column remains nullable and is read for rows written before that table.
    attachments: null,
    // `null` is "no branch": a linear turn continues whatever precedes it in
    // the transcript, which is how every row from an older build reads.
    parentId: parentId === null ? null : MessageId.orThrow(parentId),
    branchAt: branchAt === null ? null : DateIso.orThrow(branchAt),
    // `null` is "no reasoning kept": a row from an older build and a reply
    // that never reasoned read the same way. The column is display-only and
    // never contributes to the text sent to the model.
    thinking: thinking.length === 0 ? null : Json.orThrow(serialiseMessageThinking(thinking))
  };
}
