/**
 * Deterministic local retrieval over the user's memories.
 *
 * No embeddings, no network, no randomness. Every live memory is eligible:
 * query-term overlap orders relevant memories first, and the remaining
 * memories follow in recency order so the bounded context block always carries
 * the user's stored facts. Words are matched after NFKC normalisation and
 * lowercasing, and the order is a total order so the same query and memory list
 * always select the same records.
 */

import type { MemoryRecord } from "./types";

export const MEMORY_RETRIEVAL_MAX_COUNT = 24;
export const MEMORY_RETRIEVAL_MAX_CODE_POINTS = 4000;
const MEMORY_QUERY_MAX_TERMS = 64;

const TOKEN_PATTERN = /[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu;

/** Splits text into normalised, lowercased terms. */
export function tokenizeMemoryText(text: string): readonly string[] {
  return text.normalize("NFKC").toLowerCase().match(TOKEN_PATTERN) ?? [];
}

function queryTerms(query: string): readonly string[] {
  const distinct = new Set<string>();
  for (const term of tokenizeMemoryText(query)) {
    if (distinct.size >= MEMORY_QUERY_MAX_TERMS) break;
    distinct.add(term);
  }
  return [...distinct];
}

function compareRecency(a: MemoryRecord, b: MemoryRecord): number {
  const left = a.lastUsedAt;
  const right = b.lastUsedAt;
  if (left !== right) {
    if (left === null) return 1;
    if (right === null) return -1;
    const used = right.localeCompare(left);
    if (used !== 0) return used;
  }
  const created = b.createdAt.localeCompare(a.createdAt);
  if (created !== 0) return created;
  return a.id.localeCompare(b.id);
}

function selectWithinCaps(sorted: readonly MemoryRecord[]): readonly MemoryRecord[] {
  const selected: MemoryRecord[] = [];
  let codePoints = 0;
  for (const memory of sorted) {
    if (selected.length >= MEMORY_RETRIEVAL_MAX_COUNT) break;
    const length = Array.from(memory.text).length;
    if (codePoints + length > MEMORY_RETRIEVAL_MAX_CODE_POINTS) break;
    selected.push(memory);
    codePoints += length;
  }
  return selected;
}

/**
 * Selects up to `MEMORY_RETRIEVAL_MAX_COUNT` memories, under
 * `MEMORY_RETRIEVAL_MAX_CODE_POINTS` total memory text code points. Every live
 * memory is eligible: higher query-term overlap comes first, ties and
 * zero-overlap memories follow in deterministic recency order. Selection stops
 * before an entry that would exceed the cap.
 */
export function selectMemories(
  query: string,
  memories: readonly MemoryRecord[]
): readonly MemoryRecord[] {
  if (memories.length === 0) return [];

  const terms = queryTerms(query);
  const scored: { readonly score: number; readonly memory: MemoryRecord }[] = [];
  for (const memory of memories) {
    const memoryTerms = new Set(tokenizeMemoryText(memory.text));
    let score = 0;
    for (const term of terms) {
      if (memoryTerms.has(term)) score += 1;
    }
    scored.push({ score, memory });
  }

  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    return compareRecency(a.memory, b.memory);
  });

  return selectWithinCaps(scored.map(({ memory }) => memory));
}
