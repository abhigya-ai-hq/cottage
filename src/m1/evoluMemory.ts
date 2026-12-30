/**
 * Memory repository over Evolu.
 *
 * Mirrors the conversation repository: writes resolve only after Evolu stored
 * them (`onSuccess`) and reject on a refused or failed mutation (`onError`).
 * Memory text is never placed in an error message or a log line.
 */

import { DateIso, NonEmptyTrimmedString, createId, createRandomBytes } from "@evolu/common";
import {
  MemoryId,
  allMemoriesQuery,
  buildMemories,
  memoryRowValues,
  normaliseMemoryText,
  type MemoryRow,
  type M1Evolu
} from "./evoluSchema";
import { MEMORY_COUNT_MAX, type MemoryRecord, type MemorySource } from "./memory/types";

export type { MemoryRecord, MemorySource } from "./memory/types";

export class MemoryPersistenceError extends Error {
  constructor(message = "The memory change could not be stored.") {
    super(message);
    this.name = "MemoryPersistenceError";
  }
}

export interface MemoryRepository {
  /** Loads the initial rows and starts subscriptions. Idempotent. */
  load(): Promise<readonly MemoryRecord[]>;
  /** Stable snapshot for React 18's useSyncExternalStore. */
  getSnapshot(): readonly MemoryRecord[];
  subscribe(listener: () => void): () => void;
  create(text: string, source?: MemorySource): Promise<string>;
  update(id: string, text: string): Promise<void>;
  remove(id: string): Promise<void>;
  clear(): Promise<void>;
  replaceProfile(text: string): Promise<void>;
  markUsed(ids: readonly string[]): Promise<void>;
  dispose(): void;
}

const MARK_USED_INTERVAL_MS = 60 * 60 * 1000;

function mutation(
  write: (options: { onSuccess: () => void; onError: (error: unknown) => void }) => unknown
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    try {
      write({
        onSuccess: () => {
          if (settled) return;
          settled = true;
          resolve();
        },
        onError: () => {
          if (settled) return;
          settled = true;
          reject(new MemoryPersistenceError());
        }
      });
    } catch {
      settled = true;
      reject(new MemoryPersistenceError());
    }
  });
}

/** Normalises memory text for storage, keeping the refusal free of the text. */
function validatedText(text: string): NonNullable<MemoryRow["text"]> {
  try {
    return NonEmptyTrimmedString.orThrow(normaliseMemoryText(text));
  } catch (error) {
    throw new MemoryPersistenceError(
      error instanceof Error ? error.message : "The memory could not be stored."
    );
  }
}

function sameMemories(a: readonly MemoryRecord[], b: readonly MemoryRecord[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]!;
    const right = b[index]!;
    if (
      left.id !== right.id ||
      left.text !== right.text ||
      left.createdAt !== right.createdAt ||
      left.updatedAt !== right.updatedAt ||
      left.lastUsedAt !== right.lastUsedAt ||
      left.sourceConversationId !== right.sourceConversationId ||
      left.sourceMessageId !== right.sourceMessageId
    ) {
      return false;
    }
  }
  return true;
}

export function createEvoluMemoryRepository(evolu: M1Evolu): MemoryRepository {
  let snapshot: readonly MemoryRecord[] = [];
  let rows: readonly MemoryRow[] = [];
  let loaded = false;
  let loading: Promise<readonly MemoryRecord[]> | null = null;
  const listeners = new Set<() => void>();
  const unsubscribers: Array<() => void> = [];
  let subscribed = false;
  /** Creates that have reserved a slot but whose snapshot refresh has not run. */
  let pendingCreates = 0;

  function emit(): void {
    const next = buildMemories(rows);
    if (sameMemories(snapshot, next)) return;
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function refresh(): void {
    rows = evolu.getQueryRows(allMemoriesQuery);
    emit();
  }

  function ensureSubscribed(): void {
    if (subscribed) return;
    subscribed = true;
    unsubscribers.push(evolu.subscribeQuery(allMemoriesQuery)(refresh));
  }

  async function create(text: string, source?: MemorySource): Promise<string> {
    const value = validatedText(text);
    if (snapshot.length + pendingCreates >= MEMORY_COUNT_MAX) {
      throw new MemoryPersistenceError("The memory list is full.");
    }
    pendingCreates += 1;
    try {
      const id = createId({ randomBytes: createRandomBytes() });
      let values: ReturnType<typeof memoryRowValues>;
      try {
        values = memoryRowValues({
          id,
          text: value,
          lastUsedAt: null,
          sourceConversationId: source?.conversationId ?? null,
          sourceMessageId: source?.messageId ?? null
        });
      } catch {
        throw new MemoryPersistenceError("The memory source is not valid.");
      }
      await mutation((options) => evolu.upsert("memory", values, options));
      refresh();
      return id;
    } finally {
      pendingCreates -= 1;
    }
  }

  async function updateMemory(id: string, text: string): Promise<void> {
    const value = validatedText(text);
    if (!snapshot.some((memory) => memory.id === id)) {
      throw new MemoryPersistenceError("That memory is no longer available.");
    }
    await mutation((options) =>
      evolu.update("memory", { id: MemoryId.orThrow(id), text: value }, options)
    );
    refresh();
  }

  async function removeMemory(id: string): Promise<void> {
    if (!snapshot.some((memory) => memory.id === id)) {
      throw new MemoryPersistenceError("That memory is no longer available.");
    }
    await mutation((options) =>
      evolu.update("memory", { id: MemoryId.orThrow(id), isDeleted: 1 }, options)
    );
    refresh();
  }

  async function markUsed(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const wanted = new Set(ids);
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    let wrote = false;
    for (const memory of snapshot) {
      if (!wanted.has(memory.id)) continue;
      const previous = memory.lastUsedAt === null ? null : Date.parse(memory.lastUsedAt);
      const stale =
        previous === null || !Number.isFinite(previous) || now - previous > MARK_USED_INTERVAL_MS;
      if (!stale) continue;
      wrote = true;
      try {
        await mutation((options) =>
          evolu.update(
            "memory",
            { id: MemoryId.orThrow(memory.id), lastUsedAt: DateIso.orThrow(nowIso) },
            options
          )
        );
      } catch {
        // Best effort: marking usage must never fail a send.
      }
    }
    if (wrote) refresh();
  }

  return {
    async load() {
      if (loaded) return snapshot;
      if (loading) return loading;
      ensureSubscribed();
      loading = (async () => {
        rows = await evolu.loadQuery(allMemoriesQuery);
        loaded = true;
        emit();
        return snapshot;
      })().finally(() => {
        loading = null;
      });
      return loading;
    },
    getSnapshot() {
      return snapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      ensureSubscribed();
      return () => {
        listeners.delete(listener);
      };
    },
    create,
    update: updateMemory,
    remove: removeMemory,
    async clear() {
      const live = snapshot.map((memory) => memory.id);
      try {
        for (const id of live) {
          await mutation((options) =>
            evolu.update("memory", { id: MemoryId.orThrow(id), isDeleted: 1 }, options)
          );
        }
      } finally {
        refresh();
      }
    },
    /**
     * Stores the profile paragraph in one live row. Existing live rows are
     * consolidated: the newest row is updated in place and the rest are
     * soft-deleted, so a full table can still be rewritten without creating.
     */
    async replaceProfile(text) {
      const value = validatedText(text);
      const live = snapshot;
      if (live.length === 1 && live[0]!.text === value) return;
      if (live.length === 0) {
        await create(value);
        return;
      }
      const [primary, ...others] = live;
      if (primary!.text !== value) {
        await mutation((options) =>
          evolu.update("memory", { id: MemoryId.orThrow(primary!.id), text: value }, options)
        );
      }
      try {
        for (const other of others) {
          await mutation((options) =>
            evolu.update("memory", { id: MemoryId.orThrow(other.id), isDeleted: 1 }, options)
          );
        }
      } finally {
        refresh();
      }
    },
    markUsed,
    dispose() {
      for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
      listeners.clear();
    }
  };
}
