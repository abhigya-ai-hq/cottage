/**
 * One model reasoning block, as the transcript stores and draws it.
 *
 * A reply can reason more than once: before a tool call, after its result, and
 * again before the answer. Each stretch is its own part with its own start and
 * end, so two instances are never joined into one block and their order around
 * the tool calls survives. `endedAt` is null only while the block is still
 * streaming; a stored part always has one.
 *
 * The text is display-only. It is never part of the model context, the copied
 * reply, or an export: `Message.text` remains the whole answer.
 */
export interface ThinkingPart {
  readonly text: string;
  /** ISO 8601, the first reasoning delta of this part. */
  readonly startedAt: string;
  /** ISO 8601, the last delta of this part; null while it is still streaming. */
  readonly endedAt: string | null;
}

/** The most one part may carry. Matches the runtime's own cap in characters. */
export const M1_THINKING_MAX_CHARS = 64_000;

/** Whole seconds between the first and last delta, at least one. */
export function thinkingSeconds(part: ThinkingPart): number {
  const start = Date.parse(part.startedAt);
  const end = part.endedAt === null ? Number.NaN : Date.parse(part.endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 1;
  return Math.max(1, Math.round((end - start) / 1000));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

/**
 * Reads a completed parts array, or null when the value is not one. Used on
 * the `agent://message` payload, where a malformed detail is refused rather
 * than stored; the column reader below stays tolerant instead.
 */
export function parseThinkingParts(value: unknown): readonly ThinkingPart[] | null {
  if (!Array.isArray(value)) return null;

  const parts: ThinkingPart[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const { text, startedAt, endedAt } = entry;
    if (typeof text !== "string" || text.trim() === "") continue;
    if (!isTimestamp(startedAt) || !isTimestamp(endedAt)) return null;
    parts.push({
      text: text.slice(0, M1_THINKING_MAX_CHARS),
      startedAt: new Date(Date.parse(startedAt)).toISOString(),
      endedAt: new Date(Date.parse(endedAt)).toISOString()
    });
  }
  return parts;
}

/**
 * Reads the `message.thinking` column. A row written before the column existed
 * reads null, and a value that is not the expected array is treated the same
 * way: a corrupt detail must not hide the reply it belongs to.
 */
export function parseMessageThinking(
  raw: string | null | undefined
): readonly ThinkingPart[] {
  if (typeof raw !== "string" || raw.trim() === "") return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  return parseThinkingParts(parsed) ?? [];
}

/**
 * Serialises the parts for the message row. A part that would not read back is
 * dropped rather than refusing the whole reply: thinking is a detail of the
 * answer, and the answer is what the row exists to keep.
 */
export function serialiseMessageThinking(parts: readonly ThinkingPart[]): string {
  const values: ThinkingPart[] = [];
  for (const part of parts) {
    if (part.text.trim() === "") continue;
    if (!isTimestamp(part.startedAt) || !isTimestamp(part.endedAt)) continue;
    values.push({
      text: part.text.slice(0, M1_THINKING_MAX_CHARS),
      startedAt: new Date(Date.parse(part.startedAt)).toISOString(),
      endedAt: new Date(Date.parse(part.endedAt)).toISOString()
    });
  }
  return JSON.stringify(values);
}
