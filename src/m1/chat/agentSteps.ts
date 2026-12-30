/**
 * The bridge from Evolu's stored tool-call rows to the trace's steps, and the
 * two rules that decide which rows a turn shows.
 *
 * A row normally names the assistant turn that issued it. A tool-only turn
 * writes no text row, so its cards name no reply; they are placed by the turn
 * they ran in instead. Placement happens in one place only, which is what keeps
 * an orphan from rendering twice.
 */

import type { ToolCallRow } from "../evoluSchema";
import type { AgentTraceStep, AgentTraceStepStatus } from "./AgentTrace";

function startedAtMillis(row: ToolCallRow): number {
  const millis = Date.parse(row.startedAt ?? "");
  return Number.isFinite(millis) ? millis : Number.POSITIVE_INFINITY;
}

/** Same order as the history reader: start time, then id for a stable tie. */
function byStartedAtThenId(a: ToolCallRow, b: ToolCallRow): number {
  const left = startedAtMillis(a);
  const right = startedAtMillis(b);
  if (left !== right) return left < right ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * One turn's rows: the ones stored under it, then the orphans it adopts, in
 * start order. The two lists arrive sorted, but a card written after the turn
 * can start before the turn's own last call, so the merge is re-sorted.
 */
export function mergeTraceRows(
  own: readonly ToolCallRow[],
  adopted: readonly ToolCallRow[]
): readonly ToolCallRow[] {
  if (adopted.length === 0) return own;
  if (own.length === 0) return adopted;
  return [...own, ...adopted].sort(byStartedAtThenId);
}

/** The transcript fields turn placement needs. */
export interface TraceTurnMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly createdAt: string;
}

/**
 * Attaches cards with no turn to the reply their turn produced.
 *
 * A tool-only assistant message stores no text row, so the cards it issued
 * carry no turn id. The turn is the one opened by the last prompt at or before
 * the card's start, and the card belongs under the first reply that follows it
 * in that turn. A card with no prompt above it, no reply below it, or an
 * unreadable start time stays unassigned: showing it under another turn is
 * worse than not showing it at all.
 *
 * The transcript arrives in time order, so the scan stops at the first message
 * past the card. Rows keep their incoming start order within a reply.
 */
export function assignOrphanRows(
  orphans: readonly ToolCallRow[],
  messages: readonly TraceTurnMessage[]
): ReadonlyMap<string, readonly ToolCallRow[]> {
  const assigned = new Map<string, ToolCallRow[]>();
  if (orphans.length === 0) return assigned;

  for (const row of orphans) {
    const startedAt = Date.parse(row.startedAt ?? "");
    if (!Number.isFinite(startedAt)) continue;

    let promptIndex = -1;
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index];
      if (message?.role !== "user") continue;
      const promptAt = Date.parse(message.createdAt);
      if (!Number.isFinite(promptAt)) continue;
      if (promptAt > startedAt) break;
      promptIndex = index;
    }
    if (promptIndex < 0) continue;

    let replyId: string | null = null;
    for (let index = promptIndex + 1; index < messages.length; index += 1) {
      const message = messages[index];
      if (message === undefined || message.role !== "assistant") continue;
      const replyAt = Date.parse(message.createdAt);
      if (!Number.isFinite(replyAt)) continue;
      if (replyAt < startedAt) continue;
      replyId = message.id;
      break;
    }
    if (replyId === null) continue;

    const group = assigned.get(replyId);
    if (group === undefined) {
      assigned.set(replyId, [row]);
    } else {
      group.push(row);
    }
  }

  return assigned;
}

/** The trace's shape, one step per row. A row missing a required field is a
 * corrupt read, so it is skipped rather than drawn as an unnamed step. */
export function traceSteps(rows: readonly ToolCallRow[]): readonly AgentTraceStep[] {
  const steps: AgentTraceStep[] = [];
  for (const row of rows) {
    if (row.name === null || row.startedAt === null || !isTraceStatus(row.status)) continue;
    steps.push({
      id: row.id,
      name: row.name,
      status: row.status,
      input: row.input ?? null,
      output: row.output ?? null,
      startedAt: row.startedAt
    });
  }
  return steps;
}

function isTraceStatus(value: unknown): value is AgentTraceStepStatus {
  return value === "running" || value === "completed" || value === "failed" || value === "denied";
}
