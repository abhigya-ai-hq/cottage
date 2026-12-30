/**
 * React 18 bindings for Evolu.
 *
 * @evolu/react requires React 19 and is intentionally not used. These hooks
 * wrap the same query subscription primitives with React 18's
 * useSyncExternalStore. Nullable inputs let the owner/admission shell mount
 * before any database or transport exists.
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { EvoluDeps } from "@evolu/common";
import { syncStateToOwnerSyncStatus, type OwnerSyncStatus } from "@evolu/common/local-first";
import type { ConversationRecord } from "./conversationStore";
import type { ConversationHistoryRepository } from "./evoluConversations";
import type { MemoryRepository } from "./evoluMemory";
import type { M1EvoluRuntime } from "./evoluRuntime";
import type { MemoryRecord } from "./memory/types";

const EMPTY_RECORDS: readonly ConversationRecord[] = [];
const EMPTY_MEMORIES: readonly MemoryRecord[] = [];

export interface EvoluHistoryState {
  readonly records: readonly ConversationRecord[];
  readonly status: "loading" | "ready" | "error";
  readonly error: string | null;
}

export function useEvoluHistory(
  repository: ConversationHistoryRepository | null
): EvoluHistoryState {
  const subscribe = useCallback(
    (listener: () => void) => (repository ? repository.subscribe(listener) : () => {}),
    [repository]
  );
  const getSnapshot = useCallback(
    () => (repository ? repository.getSnapshot() : EMPTY_RECORDS),
    [repository]
  );
  const records = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [status, setStatus] = useState<EvoluHistoryState["status"]>("loading");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!repository) {
      setStatus("loading");
      setError(null);
      return;
    }
    let active = true;
    setStatus("loading");
    repository.load().then(
      () => {
        if (active) setStatus("ready");
      },
      () => {
        if (!active) return;
        setStatus("error");
        setError("The local conversation database could not be opened.");
      }
    );
    return () => {
      active = false;
    };
  }, [repository]);

  return useMemo(() => ({ records, status, error }), [error, records, status]);
}

export interface EvoluMemoryState {
  readonly memories: readonly MemoryRecord[];
  readonly status: "loading" | "ready" | "error";
  readonly error: string | null;
}

export function useEvoluMemory(repository: MemoryRepository | null): EvoluMemoryState {
  const subscribe = useCallback(
    (listener: () => void) => (repository ? repository.subscribe(listener) : () => {}),
    [repository]
  );
  const getSnapshot = useCallback(
    () => (repository ? repository.getSnapshot() : EMPTY_MEMORIES),
    [repository]
  );
  const memories = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [status, setStatus] = useState<EvoluMemoryState["status"]>("loading");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!repository) {
      setStatus("loading");
      setError(null);
      return;
    }
    let active = true;
    setStatus("loading");
    repository.load().then(
      () => {
        if (active) setStatus("ready");
      },
      () => {
        if (!active) return;
        setStatus("error");
        setError("The local memory database could not be opened.");
      }
    );
    return () => {
      active = false;
    };
  }, [repository]);

  return useMemo(() => ({ memories, status, error }), [error, memories, status]);
}

export function useOwnerSyncStatus(
  deps: EvoluDeps | null,
  runtime: M1EvoluRuntime | null
): OwnerSyncStatus | null {
  const subscribe = useCallback(
    (listener: () => void) => (deps ? deps.syncState.subscribe(listener) : () => {}),
    [deps]
  );
  const getSnapshot = useCallback((): OwnerSyncStatus | null => {
    if (!deps || !runtime) return null;
    return syncStateToOwnerSyncStatus(
      deps.syncState.get(),
      runtime.evolu.name,
      runtime.evolu.appOwner.id
    );
  }, [deps, runtime]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useEvoluError(deps: EvoluDeps | null): string | null {
  const subscribe = useCallback(
    (listener: () => void) => (deps ? deps.evoluError.subscribe(listener) : () => {}),
    [deps]
  );
  const getSnapshot = useCallback((): string | null => {
    if (!deps) return null;
    return deps.evoluError.get() === null
      ? null
      : "The local conversation database reported an error.";
  }, [deps]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
