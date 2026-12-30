/**
 * Shared memory shapes and limits.
 *
 * Kept free of Evolu imports so the pure memory modules (preference, retrieval,
 * prompt, extraction) stay independent of the database layer.
 */

export const MEMORY_TEXT_MAX = 1200;
export const MEMORY_COUNT_MAX = 500;

export interface MemoryRecord {
  readonly id: string;
  readonly text: string;
  readonly createdAt: string;
  readonly updatedAt: string | null;
  readonly lastUsedAt: string | null;
  readonly sourceConversationId: string | null;
  readonly sourceMessageId: string | null;
}

/** Optional provenance for a memory; either id may be absent. */
export interface MemorySource {
  readonly conversationId?: string | null;
  readonly messageId?: string | null;
}
