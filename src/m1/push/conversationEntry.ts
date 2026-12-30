/**
 * Conversation navigation seam for push taps.
 *
 * Mirrors the existing settings entry seam: the chat shell registers an opener
 * while mounted. A target requested before the opener mounts is queued in
 * memory and delivered once the chat registers, so a cold-start notification
 * tap is not lost.
 */

export type ConversationOpener = (conversationId: string) => void;

let opener: ConversationOpener | null = null;
let queued: string | null = null;

export function registerConversationOpener(next: ConversationOpener): () => void {
  opener = next;
  const target = queued;
  queued = null;
  if (target !== null) next(target);
  return () => {
    if (opener === next) opener = null;
  };
}

/**
 * Requests that the chat open `conversationId`. Returns true when an opener
 * was mounted and ran immediately; false when the target was queued until the
 * chat registers.
 */
export function requestConversationOpener(conversationId: string): boolean {
  if (opener !== null) {
    opener(conversationId);
    return true;
  }
  queued = conversationId;
  return false;
}

export function hasQueuedConversationOpener(): boolean {
  return queued !== null;
}

export function clearQueuedConversationOpener(): void {
  queued = null;
}
