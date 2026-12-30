/**
 * Explicit "This device" choices for conversations whose project default is
 * somewhere else.
 *
 * `conversation.executionDeviceId` stores NULL both for "no override yet" and
 * for "this device". To let an explicit local choice win over a remote project
 * default, the local choice alone is mirrored here by conversation id. A null
 * column without this marker keeps following the project default.
 */

export const M1_CONVERSATION_LOCAL_TARGET_KEY = "cottage.m1.conversation.localtarget.v1";

export const M1_CONVERSATION_LOCAL_TARGET_VERSION = 1;

export type ConversationLocalTargetStorage = Pick<Storage, "getItem" | "setItem">;

interface LocalTargetDocument {
  readonly version: number;
  readonly conversations: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readIds(storage: ConversationLocalTargetStorage | null): Set<string> {
  const ids = new Set<string>();
  if (storage === null) return ids;
  let raw: string | null;
  try {
    raw = storage.getItem(M1_CONVERSATION_LOCAL_TARGET_KEY);
  } catch {
    return ids;
  }
  if (raw === null) return ids;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return ids;
  }
  if (!isRecord(parsed) || parsed.version !== M1_CONVERSATION_LOCAL_TARGET_VERSION) return ids;
  if (!Array.isArray(parsed.conversations)) return ids;
  for (const value of parsed.conversations) {
    if (typeof value !== "string") continue;
    const id = value.trim();
    if (id !== "") ids.add(id);
  }
  return ids;
}

function writeIds(storage: ConversationLocalTargetStorage, ids: ReadonlySet<string>): boolean {
  const document: LocalTargetDocument = {
    version: M1_CONVERSATION_LOCAL_TARGET_VERSION,
    conversations: [...ids].sort()
  };
  try {
    storage.setItem(M1_CONVERSATION_LOCAL_TARGET_KEY, JSON.stringify(document));
    return true;
  } catch {
    return false;
  }
}

/** True when this conversation explicitly chose this device. */
export function hasLocalTargetOverride(
  storage: ConversationLocalTargetStorage | null,
  conversationId: string
): boolean {
  const id = conversationId.trim();
  if (id === "") return false;
  return readIds(storage).has(id);
}

/**
 * Records or clears one conversation's explicit local choice. A null storage
 * keeps the choice in memory only (the caller has no persistence seam).
 */
export function setLocalTargetOverride(
  storage: ConversationLocalTargetStorage | null,
  conversationId: string,
  explicit: boolean
): boolean {
  const id = conversationId.trim();
  if (id === "") return false;
  if (storage === null) return true;
  const ids = readIds(storage);
  if (explicit === ids.has(id)) return true;
  if (explicit) ids.add(id);
  else ids.delete(id);
  return writeIds(storage, ids);
}
