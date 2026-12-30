/**
 * Chat-side memory wiring.
 *
 * `memoryBlockForQuery` is the single retrieval helper every browser send path
 * goes through: it selects the bounded set of live memories, formats the headed
 * block, and returns the selected ids for `markUsed`. `scheduleMemoryExtraction` starts a
 * best-effort extraction after a saved assistant reply without ever blocking or
 * failing the chat path. It reads the enabled flag synchronously when called so
 * turning memory off before a reply can never race a later read.
 */

import type { TokenProvider } from "@/ports/auth";
import type { DigestAssertion } from "../coreProxy";
import type { MemoryRepository } from "../evoluMemory";
import type { AttestedClient, sendM1Chat } from "../inference";
import { extractMemories } from "./extraction";
import { memoryPromptBlock } from "./prompt";
import { selectMemories } from "./retrieval";
import type { MemoryRecord } from "./types";

export interface MemoryBlockResult {
  readonly block: string;
  readonly ids: readonly string[];
}

/**
 * Selects memories for `query`, formats them as the headed prompt block, and
 * returns the selected ids. Empty memories return `{ block: "", ids: [] }`.
 */
export function memoryBlockForQuery(
  query: string,
  memories: readonly MemoryRecord[]
): MemoryBlockResult {
  const selected = selectMemories(query, memories);
  return {
    block: memoryPromptBlock(selected),
    ids: selected.map((memory) => memory.id)
  };
}

export interface MemoryExtractionTrigger {
  readonly enabled: boolean;
  readonly repository: MemoryRepository | null;
  readonly client: AttestedClient | null;
  readonly model: string;
  readonly getToken?: TokenProvider;
  readonly cacheSecret?: string;
  readonly digestGuard?: DigestAssertion;
  readonly send?: typeof sendM1Chat;
  readonly messages: readonly { readonly role: "user" | "assistant"; readonly text: string }[];
}

/**
 * Schedules one best-effort extraction and returns synchronously. Disabled,
 * missing repository or client, or empty messages return immediately without
 * touching extraction. The promise is never awaited and its rejection is
 * swallowed so no failure can surface on the chat path.
 */
export function scheduleMemoryExtraction(deps: MemoryExtractionTrigger): void {
  if (!deps.enabled || deps.repository === null || deps.client === null) return;
  if (deps.messages.length === 0) return;
  void extractMemories(deps).catch(() => {});
}
