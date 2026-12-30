/**
 * Local conversation persistence for M1.
 *
 * Storage is deliberately small and explicit: a versioned JSON document per
 * authenticated account in `localStorage`, holding that account's
 * conversations and messages and nothing else. Attestation reports, hosts,
 * keys, and transport metadata are never written here; the code digest has its
 * own key in `attestation.ts`.
 *
 * A stored document is local plaintext. Reading reports whether hydration
 * succeeded instead of silently treating a broken document as an empty store,
 * so the caller can quarantine it and avoid overwriting it.
 */

import type { Conversation, Message, Role } from "./session";
import { parseMessageAttachments } from "./attachments";
import { parseThinkingParts } from "./messageThinking";

export const M1_CONVERSATION_STORAGE_PREFIX = "cottage.m1.conversations";
export const M1_CONVERSATION_SCHEMA_VERSION = 1;
export const M1_MAX_STORED_CONVERSATIONS = 50;
export const M1_MAX_STORED_MESSAGES = 500;

/**
 * Documents are scoped to the authenticated account. The unscoped
 * `cottage.m1.conversations` key from earlier builds is deliberately never
 * read: it cannot be assigned to an account safely.
 */
export function conversationStorageKey(userId: string): string {
  return `${M1_CONVERSATION_STORAGE_PREFIX}.v1.${encodeURIComponent(userId)}.document`;
}

export function conversationQuarantineKey(userId: string): string {
  return `${M1_CONVERSATION_STORAGE_PREFIX}.v1.${encodeURIComponent(userId)}.quarantine`;
}

export interface ConversationRecord extends Conversation {
  /**
   * When the user pinned the conversation, or null/absent when it is not
   * pinned. Only the Evolu history supplies this today; the legacy
   * localStorage document predates pins and is not written in production.
   */
  readonly pinnedAt?: string | null;
  /**
   * When the user archived the conversation, or null/absent when it is live.
   * Only the Evolu history supplies this today, for the same reason as
   * `pinnedAt`: the legacy localStorage document predates both columns.
   */
  readonly archivedAt?: string | null;
  /**
   * The project this conversation was filed into, or null/absent when it is
   * ungrouped. Only the Evolu history supplies this, for the same reason as
   * `pinnedAt`. The id is resolved against the live project list, so a row
   * whose project was deleted (or has not synced yet) renders ungrouped.
   */
  readonly projectId?: string | null;
  readonly messages: Message[];
}

/**
 * One user-named project: a folder for related conversations.
 *
 * `createdAt` is the Evolu row creation time, used only to keep the list in a
 * stable order. It is not a second `startedAt` column: a project has no
 * activity time of its own, and the system column already carries one.
 *
 * `instructions` is the project's own context, synced with the row. `null`
 * means the project has none: a project created before the column existed
 * reads null, and so does one whose text was cleared. The field is required
 * rather than optional so every mapper has to decide, and the project surface
 * never has to guess between "none" and "not loaded".
 */
export interface ProjectRecord {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly instructions: string | null;
}

export type ConversationStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type ConversationStoreStatus =
  | "ok"
  | "empty"
  | "unavailable"
  | "unreadable"
  | "unsupported"
  | "partial";

export interface ConversationStoreIssues {
  readonly invalidConversations: number;
  readonly invalidMessages: number;
  readonly truncatedConversations: boolean;
  readonly truncatedMessages: boolean;
}

export type ConversationStoreRead =
  | { readonly status: "ok"; readonly conversations: ConversationRecord[] }
  | { readonly status: "empty"; readonly conversations: [] }
  | { readonly status: "unavailable"; readonly conversations: [] }
  | {
      readonly status: "unreadable";
      readonly conversations: [];
      readonly reason: "storage" | "json";
      readonly raw?: string;
    }
  | {
      readonly status: "unsupported";
      readonly conversations: [];
      readonly raw: string;
      readonly version: unknown;
    }
  | {
      readonly status: "partial";
      readonly conversations: ConversationRecord[];
      readonly raw: string;
      readonly issues: ConversationStoreIssues;
    };

export interface ConversationWriteResult {
  readonly saved: boolean;
  /** True when some conversations or messages were left out of the write. */
  readonly truncated: boolean;
  readonly truncatedConversations: boolean;
  readonly truncatedMessages: boolean;
}

interface StoredConversationsV1 {
  readonly version: typeof M1_CONVERSATION_SCHEMA_VERSION;
  readonly updatedAt: string;
  readonly conversations: ConversationRecord[];
}

interface QuarantinedConversationsV1 {
  readonly version: typeof M1_CONVERSATION_SCHEMA_VERSION;
  readonly quarantinedAt: string;
  readonly reason: "unreadable" | "unsupported" | "partial";
  readonly data: string;
}

/** The newest message time, or the creation time for an empty conversation. */
export function conversationActivityAt(conversation: ConversationRecord): number {
  let latest = Date.parse(conversation.createdAt);
  if (!Number.isFinite(latest)) latest = 0;

  for (const message of conversation.messages) {
    const parsed = Date.parse(message.createdAt);
    if (Number.isFinite(parsed)) latest = Math.max(latest, parsed);
  }

  return latest;
}

function byActivityDesc(a: ConversationRecord, b: ConversationRecord): number {
  return (
    conversationActivityAt(b) - conversationActivityAt(a) ||
    b.createdAt.localeCompare(a.createdAt) ||
    b.id.localeCompare(a.id)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function isRole(value: unknown): value is Role {
  return value === "user" || value === "assistant";
}

function parseMessage(value: unknown, conversationId: string): Message | null {
  if (!isRecord(value)) return null;
  if (!isNonEmptyString(value.id)) return null;
  if (value.conversationId !== conversationId) return null;
  if (!isRole(value.role)) return null;
  if (typeof value.text !== "string") return null;
  if (!isTimestamp(value.createdAt)) return null;
  if (!isNonEmptyString(value.deviceId)) return null;
  if (value.status !== "complete") return null;
  // A corrupt thinking detail is dropped, not a reason to lose the message.
  const thinking = parseThinkingParts(value.thinking) ?? [];
  // Attachments are validated with the same row contract as Evolu rows.
  const attachments = parseMessageAttachments(
    Array.isArray(value.attachments) ? JSON.stringify(value.attachments) : undefined
  );

  return {
    id: value.id,
    conversationId,
    role: value.role,
    text: value.text,
    createdAt: value.createdAt,
    deviceId: value.deviceId,
    status: "complete",
    // The two branch fields are carried when present and omitted when not, so
    // a document written before branches existed reads back with exactly the
    // message shape it was written with.
    ...(isNonEmptyString(value.parentId) ? { parentId: value.parentId } : {}),
    ...(isTimestamp(value.branchAt) ? { branchAt: value.branchAt } : {}),
    ...(thinking.length === 0 ? {} : { thinking }),
    ...(attachments.length === 0 ? {} : { attachments })
  };
}

interface ParsedConversation {
  readonly record: ConversationRecord;
  readonly invalidMessages: number;
}

function parseConversation(value: unknown): ParsedConversation | null {
  if (!isRecord(value)) return null;
  if (!isNonEmptyString(value.id)) return null;
  if (typeof value.title !== "string") return null;
  if (!isNonEmptyString(value.model)) return null;
  if (!isTimestamp(value.createdAt)) return null;
  if (!Array.isArray(value.messages)) return null;

  const messages: Message[] = [];
  let invalidMessages = 0;
  for (const candidate of value.messages) {
    const message = parseMessage(candidate, value.id);
    if (message === null) {
      invalidMessages += 1;
    } else {
      messages.push(message);
    }
  }

  const forkedFromConversationId = isNonEmptyString(value.forkedFromConversationId)
    ? value.forkedFromConversationId
    : null;
  const forkedFromMessageId = isNonEmptyString(value.forkedFromMessageId)
    ? value.forkedFromMessageId
    : null;

  return {
    record: {
      id: value.id,
      title: value.title,
      model: value.model,
      createdAt: value.createdAt,
      // Provenance is carried only when present, so a document written before
      // branches existed reads back with exactly the shape it was written with.
      ...(forkedFromConversationId === null ? {} : { forkedFromConversationId }),
      ...(forkedFromMessageId === null ? {} : { forkedFromMessageId }),
      messages
    },
    invalidMessages
  };
}

/**
 * Reads the local conversation store and reports what happened. A broken or
 * unknown document is never treated as an empty store: the caller gets its raw
 * contents so it can quarantine them before writing anything new.
 */
export function readConversationStore(
  storage: ConversationStorage | null | undefined,
  userId: string
): ConversationStoreRead {
  if (!storage || userId === "") return { status: "unavailable", conversations: [] };

  let raw: string | null;
  try {
    raw = storage.getItem(conversationStorageKey(userId));
  } catch {
    return { status: "unreadable", conversations: [], reason: "storage" };
  }

  if (raw === null || raw === "") return { status: "empty", conversations: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "unreadable", conversations: [], reason: "json", raw };
  }

  if (!isRecord(parsed)) {
    return { status: "unreadable", conversations: [], reason: "json", raw };
  }
  if (parsed.version !== M1_CONVERSATION_SCHEMA_VERSION) {
    return {
      status: "unsupported",
      conversations: [],
      raw,
      version: parsed.version
    };
  }
  if (!Array.isArray(parsed.conversations)) {
    return { status: "unreadable", conversations: [], reason: "json", raw };
  }

  const conversations: ConversationRecord[] = [];
  let invalidConversations = 0;
  let invalidMessages = 0;

  for (const candidate of parsed.conversations) {
    const conversation = parseConversation(candidate);
    if (conversation === null) {
      invalidConversations += 1;
      continue;
    }
    invalidMessages += conversation.invalidMessages;
    conversations.push(conversation.record);
  }

  const truncatedConversations = conversations.length > M1_MAX_STORED_CONVERSATIONS;
  const truncatedMessages = conversations.some(
    (conversation) => conversation.messages.length > M1_MAX_STORED_MESSAGES
  );
  const issues: ConversationStoreIssues = {
    invalidConversations,
    invalidMessages,
    truncatedConversations,
    truncatedMessages
  };
  const hasIssues =
    invalidConversations > 0 || invalidMessages > 0 || truncatedConversations || truncatedMessages;
  const ordered = conversations
    .sort(byActivityDesc)
    .slice(0, M1_MAX_STORED_CONVERSATIONS)
    .map((conversation) => ({
      ...conversation,
      messages: conversation.messages.slice(-M1_MAX_STORED_MESSAGES)
    }));

  if (hasIssues) {
    return {
      status: "partial",
      conversations: ordered,
      raw,
      issues
    };
  }

  return ordered.length === 0
    ? { status: "empty", conversations: [] }
    : { status: "ok", conversations: ordered };
}

/**
 * Copies an unreadable document to a quarantine key. The original is left in
 * place; the caller decides whether a later user action may replace it.
 */
export function quarantineConversationDocument(
  storage: ConversationStorage | null | undefined,
  userId: string,
  raw: string,
  reason: "unreadable" | "unsupported" | "partial"
): boolean {
  if (!storage || userId === "") return false;

  const document: QuarantinedConversationsV1 = {
    version: M1_CONVERSATION_SCHEMA_VERSION,
    quarantinedAt: new Date().toISOString(),
    reason,
    data: raw
  };

  try {
    storage.setItem(conversationQuarantineKey(userId), JSON.stringify(document));
    return true;
  } catch {
    return false;
  }
}

/** Whether this account has a quarantined document. */
export function hasQuarantinedConversations(
  storage: ConversationStorage | null | undefined,
  userId: string
): boolean {
  if (!storage || userId === "") return false;

  try {
    return storage.getItem(conversationQuarantineKey(userId)) !== null;
  } catch {
    return false;
  }
}

/** Removes this account's conversation document and quarantined copy. */
export function clearConversationStore(
  storage: ConversationStorage | null | undefined,
  userId: string
): boolean {
  if (!storage || userId === "") return false;

  let cleared = true;
  try {
    storage.removeItem(conversationStorageKey(userId));
  } catch {
    cleared = false;
  }
  try {
    storage.removeItem(conversationQuarantineKey(userId));
  } catch {
    cleared = false;
  }
  return cleared;
}

/**
 * Writes the versioned document. Truncation keeps the newest conversations
 * and the newest messages, dropping the oldest entries first. Returns whether
 * the write succeeded and whether anything was left out.
 */
export function writeConversations(
  storage: ConversationStorage | null | undefined,
  userId: string,
  conversations: readonly ConversationRecord[]
): ConversationWriteResult {
  const truncatedConversations = conversations.length > M1_MAX_STORED_CONVERSATIONS;
  const truncatedMessages = conversations.some(
    (conversation) => conversation.messages.length > M1_MAX_STORED_MESSAGES
  );
  const truncated = truncatedConversations || truncatedMessages;

  if (!storage || userId === "") {
    return { saved: false, truncated, truncatedConversations, truncatedMessages };
  }

  if (conversations.length === 0) {
    const saved = clearConversationStore(storage, userId);
    return { saved, truncated, truncatedConversations, truncatedMessages };
  }

  const ordered = [...conversations].sort(byActivityDesc);
  const document: StoredConversationsV1 = {
    version: M1_CONVERSATION_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    // Persist the most recently active conversations and newest messages.
    conversations: ordered.slice(0, M1_MAX_STORED_CONVERSATIONS).map((conversation) => ({
      ...conversation,
      messages: conversation.messages.slice(-M1_MAX_STORED_MESSAGES)
    }))
  };

  try {
    storage.setItem(conversationStorageKey(userId), JSON.stringify(document));
    return { saved: true, truncated, truncatedConversations, truncatedMessages };
  } catch {
    return { saved: false, truncated, truncatedConversations, truncatedMessages };
  }
}
