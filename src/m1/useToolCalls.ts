/**
 * The tool-call steps for one conversation, read through React 18's
 * useSyncExternalStore.
 *
 * The repository is rebuilt only when the Evolu instance changes, and the
 * previous one is disposed. It lives in state rather than a memo: under
 * StrictMode an effect runs, cleans up and runs again, and a memoised repository
 * would be disposed by that cleanup and then reused, delivering no updates.
 *
 * A failed load is not an error the transcript can show. The map stays empty
 * and the conversation remains readable.
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { M1Evolu, ToolCallRow } from "./evoluSchema";
import { createToolCallHistory, groupToolCalls, type ToolCallHistory } from "./toolCallHistory";

const EMPTY_ROWS: readonly ToolCallRow[] = [];

/** Returned for every "nothing to show" state, so the same reference reaches
 * the renderer and a memo keyed on the map does not churn. */
const EMPTY_STEPS: ReadonlyMap<string, readonly ToolCallRow[]> = new Map();
const EMPTY_ORPHANS: readonly ToolCallRow[] = [];

interface ToolCallGroups {
  /** Rows for this conversation, grouped and ordered per message. */
  readonly byMessage: ReadonlyMap<string, readonly ToolCallRow[]>;
  /**
   * Rows for this conversation whose assistant turn is not stored yet. The
   * transcript may adopt them; the hook itself does not decide where.
   */
  readonly orphans: readonly ToolCallRow[];
}

const EMPTY_GROUPS: ToolCallGroups = { byMessage: EMPTY_STEPS, orphans: EMPTY_ORPHANS };

function groupsFor(rows: readonly ToolCallRow[], conversationId: string | null): ToolCallGroups {
  if (conversationId === null) return EMPTY_GROUPS;
  const own = rows.filter((row) => row.conversationId === conversationId);
  if (own.length === 0) return EMPTY_GROUPS;
  const { byMessage, orphans } = groupToolCalls(own);
  if (byMessage.size === 0 && orphans.length === 0) return EMPTY_GROUPS;
  return { byMessage, orphans };
}

export function useToolCalls(options: { evolu: M1Evolu | null; conversationId: string | null }): {
  /** Rows for this conversation, grouped, already ordered per message. */
  readonly stepsByMessage: ReadonlyMap<string, readonly ToolCallRow[]>;
  readonly orphans: readonly ToolCallRow[];
  readonly loading: boolean;
} {
  const { evolu, conversationId } = options;
  const [history, setHistory] = useState<ToolCallHistory | null>(null);
  // The repository whose load has settled. `loading` is derived from it, so a
  // swapped repository reads as loading on the render that swaps it, not one
  // render later.
  const [settledFor, setSettledFor] = useState<ToolCallHistory | null>(null);

  useEffect(() => {
    if (evolu === null) {
      setHistory(null);
      return;
    }
    const repository = createToolCallHistory(evolu);
    setHistory(repository);
    return () => repository.dispose();
  }, [evolu]);

  useEffect(() => {
    if (history === null) return;
    let active = true;
    const settle = () => {
      if (active) setSettledFor(history);
    };
    history.load().then(settle, settle);
    return () => {
      active = false;
    };
  }, [history]);

  const subscribe = useCallback(
    (listener: () => void) => (history === null ? () => {} : history.subscribe(listener)),
    [history]
  );
  const getSnapshot = useCallback(
    () => (history === null ? EMPTY_ROWS : history.getSnapshot()),
    [history]
  );
  const rows = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const groups = useMemo(() => groupsFor(rows, conversationId), [rows, conversationId]);

  return {
    stepsByMessage: groups.byMessage,
    orphans: groups.orphans,
    // A live Evolu instance with no repository yet is still loading: the
    // repository is created by the effect above, one render after mount.
    loading: evolu !== null && (history === null || settledFor !== history)
  };
}
