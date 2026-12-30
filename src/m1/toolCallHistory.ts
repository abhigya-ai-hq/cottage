/**
 * Tool-call history over Evolu: the read side of the `toolCall` table.
 *
 * `evoluAgent.ts` writes one row per Pi tool call, and this module is the only
 * reader. It follows `ConversationHistoryRepository`: one query subscription, a
 * snapshot that keeps its identity until the rows change, and a refresh that
 * never throws into Evolu's subscription callback.
 *
 * A row is grouped under the assistant turn that issued it. A row whose turn is
 * not stored yet has no turn to attach to, so it is returned as an orphan
 * rather than hidden: a card can sync before the turn it belongs to.
 */

import type { SqliteBoolean } from "@evolu/common";
import { allToolCallsQuery, ToolCallStatus, type M1Evolu, type ToolCallRow } from "./evoluSchema";

export interface ToolCallHistory {
  /** Loads the initial rows and starts the query subscription. Idempotent. */
  load(): Promise<readonly ToolCallRow[]>;
  /** Stable snapshot for React 18's useSyncExternalStore. */
  getSnapshot(): readonly ToolCallRow[];
  subscribe(listener: () => void): () => void;
  /** Releases the Evolu query subscription. */
  dispose(): void;
}

const EMPTY_ROWS: readonly ToolCallRow[] = [];

function isDeleted(isDeleted: SqliteBoolean | null): boolean {
  return isDeleted === 1 || (isDeleted as unknown) === true;
}

function present(value: unknown): boolean {
  return typeof value === "string" && value !== "";
}

/**
 * A row the reader can show: not deleted, with every required column present.
 * A status outside the union is a corrupt row, so it is skipped rather than
 * rendered as a card with no meaning.
 */
function isLiveRow(row: ToolCallRow): boolean {
  if (isDeleted(row.isDeleted)) return false;
  return (
    present(row.id) &&
    present(row.conversationId) &&
    present(row.name) &&
    present(row.startedAt) &&
    ToolCallStatus.is(row.status)
  );
}

/**
 * Compares every field the reader shows. A refresh that finds the same rows
 * keeps the old snapshot, so React does not re-render for an unchanged trace.
 * This is field identity, not JSON equality, so it stays cheap for large
 * inputs.
 */
function sameRow(a: ToolCallRow, b: ToolCallRow): boolean {
  return (
    a.id === b.id &&
    a.conversationId === b.conversationId &&
    a.messageId === b.messageId &&
    a.name === b.name &&
    a.status === b.status &&
    a.input === b.input &&
    a.output === b.output &&
    a.startedAt === b.startedAt
  );
}

function sameRows(a: readonly ToolCallRow[], b: readonly ToolCallRow[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((left, index) => {
    const right = b[index];
    return right !== undefined && sameRow(left, right);
  });
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Orders by start time, then id. A timestamp that does not parse maps to
 * infinity, so every malformed row sorts after every valid one, and the id
 * breaks the tie between them. Without that, a replayed update could reorder
 * the trace.
 */
function startedAtMillis(row: ToolCallRow): number {
  const millis = Date.parse(row.startedAt ?? "");
  return Number.isFinite(millis) ? millis : Number.POSITIVE_INFINITY;
}

function byStartedAtThenId(a: ToolCallRow, b: ToolCallRow): number {
  const left = startedAtMillis(a);
  const right = startedAtMillis(b);
  if (left !== right) return left < right ? -1 : 1;
  return compareIds(a.id, b.id);
}

export function createToolCallHistory(evolu: M1Evolu): ToolCallHistory {
  let snapshot: readonly ToolCallRow[] = EMPTY_ROWS;
  let loaded = false;
  let loading: Promise<readonly ToolCallRow[]> | null = null;
  const listeners = new Set<() => void>();
  let stopQuery: (() => void) | null = null;
  let disposed = false;

  /** Replaces the snapshot only when the live rows differ, then notifies. */
  function publish(rows: readonly ToolCallRow[]): void {
    const next = rows.filter(isLiveRow);
    if (sameRows(snapshot, next)) return;
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function refresh(): void {
    // Evolu calls this from its own subscription. A throw would surface in an
    // unrelated stack, and the next refresh recovers anyway, so a failed read
    // keeps the last good snapshot.
    try {
      publish(evolu.getQueryRows(allToolCallsQuery));
    } catch {
      // Keep the last good snapshot.
    }
  }

  /**
   * One query subscription per repository. Created by the first `load` or
   * `subscribe`, and never after `dispose`, so a disposed repository cannot
   * reattach to Evolu.
   */
  function ensureSubscribed(): void {
    if (stopQuery !== null || disposed) return;
    stopQuery = evolu.subscribeQuery(allToolCallsQuery)(refresh);
  }

  return {
    async load() {
      if (loaded) return snapshot;
      if (loading) return loading;
      ensureSubscribed();
      loading = evolu
        .loadQuery(allToolCallsQuery)
        .then((rows) => {
          loaded = true;
          publish(rows);
          return snapshot;
        })
        .finally(() => {
          loading = null;
        });
      return loading;
    },
    getSnapshot() {
      return snapshot;
    },
    subscribe(listener) {
      // A subscriber after dispose would hold a closure nothing will ever call.
      if (disposed) return () => {};
      listeners.add(listener);
      ensureSubscribed();
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      disposed = true;
      const stop = stopQuery;
      stopQuery = null;
      stop?.();
      listeners.clear();
    }
  };
}

/**
 * Groups rows by the assistant message that issued them, ordered per
 * `byStartedAtThenId`. Rows with no turn are returned in `orphans`, ordered the
 * same way, so a caller can decide what to show for them.
 *
 * The input is not mutated: every group is a new array, so sorting never
 * reorders the caller's rows.
 */
export function groupToolCalls(rows: readonly ToolCallRow[]): {
  readonly byMessage: ReadonlyMap<string, readonly ToolCallRow[]>;
  readonly orphans: readonly ToolCallRow[];
} {
  const byMessage = new Map<string, ToolCallRow[]>();
  const orphans: ToolCallRow[] = [];

  for (const row of rows) {
    const messageId = row.messageId;
    if (typeof messageId !== "string" || messageId === "") {
      orphans.push(row);
      continue;
    }
    const group = byMessage.get(messageId);
    if (group === undefined) {
      byMessage.set(messageId, [row]);
    } else {
      group.push(row);
    }
  }

  for (const group of byMessage.values()) group.sort(byStartedAtThenId);
  orphans.sort(byStartedAtThenId);

  return { byMessage, orphans };
}
