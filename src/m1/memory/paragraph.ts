/**
 * The editable memory paragraph: one prose view of the stored memory profile.
 *
 * The profile is one natural paragraph. Formatting joins the live rows with
 * single spaces without rewriting wording or adding punctuation; editing
 * normalises whitespace only and leaves the wording and punctuation to the
 * reader and the model.
 */

import { MEMORY_TEXT_MAX, type MemoryRecord } from "./types";

function codePointCount(value: string): number {
  return Array.from(value).length;
}

/** Collapses whitespace runs, including newlines, to single spaces and trims. */
export function normaliseMemoryParagraph(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export type MemoryParagraphValidation =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "blank" | "too-long" };

/** Validates an edited paragraph, returning its normalised one-line prose. */
export function validateMemoryParagraph(text: string): MemoryParagraphValidation {
  const normalised = normaliseMemoryParagraph(text);
  if (normalised === "") return { ok: false, reason: "blank" };
  if (codePointCount(normalised) > MEMORY_TEXT_MAX) return { ok: false, reason: "too-long" };
  return { ok: true, text: normalised };
}

/**
 * Renders the live memories as one plain paragraph. A single profile row is
 * returned as its normalised text; legacy multiple rows are joined with single
 * spaces in snapshot order, without added periods or bullets.
 */
export function formatMemoryParagraph(memories: readonly MemoryRecord[]): string {
  return memories
    .map((memory) => normaliseMemoryParagraph(memory.text))
    .filter((text) => text !== "")
    .join(" ");
}

/**
 * True when the candidate already equals the formatted paragraph and there is
 * at most one live row, so writing it would change nothing.
 */
export function isSameMemoryParagraph(
  memories: readonly MemoryRecord[],
  candidate: string
): boolean {
  return (
    memories.length <= 1 && normaliseMemoryParagraph(candidate) === formatMemoryParagraph(memories)
  );
}
