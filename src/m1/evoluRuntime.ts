/**
 * Evolu runtime for one owner.
 *
 * One Evolu instance is created for the app lifetime. React StrictMode runs
 * effects twice, so the module keeps a reference-counted runtime and disposes it
 * only after a short grace period, allowing the second mount to reuse it.
 *
 * The entry is keyed by owner only, never by relay URL. A refreshed certificate
 * changes the transport URL. Evolu cannot change the URL of a transport, but it
 * can stop using one owner registration and start another, so the runtime swaps
 * its relay transports in place (`setRelayWsUrls`). One owner therefore has at
 * most one live Evolu instance and one database handle, even when the
 * certificate refreshes mid-session or two callers hold different cached
 * certificates.
 *
 * Acquire and dispose are serialized per owner (`serialize` below). The swap
 * and registration happen inside that critical section, so two concurrent
 * acquires for one owner always converge on the same entry instead of creating
 * a second runtime.
 *
 * Creation is asynchronous because `createEvolu` is a Task. The runtime opens
 * from the stored Account Secret, before relay admission: the transport starts
 * with it and may fail until registration, while local reads and writes keep
 * working. Admission never disposes or replaces this runtime.
 */

import {
  AppName,
  assertNonEmptyReadonlyArray,
  createEvolu,
  createIdFromString,
  type AppOwner,
  type EvoluDeps
} from "@evolu/common";
import { createEvoluDeps, createRun } from "@evolu/web";
import { applyEvoluNativeBootstrap } from "./evoluNativeBootstrap";
import {
  createEvoluConversationRepository,
  type ConversationHistoryRepository
} from "./evoluConversations";
import { createEvoluMemoryRepository, type MemoryRepository } from "./evoluMemory";
import { m1EvoluSchema, type M1Evolu } from "./evoluSchema";
import { M1_RELAY_WS_URLS } from "./config";
import { createRelayTransport } from "./relay";

export interface M1EvoluRuntime {
  readonly deps: EvoluDeps;
  readonly evolu: M1Evolu;
  readonly repository: ConversationHistoryRepository;
  readonly memoryRepository: MemoryRepository;
  /**
   * Replaces the relay transports without recreating Evolu. An empty list stops
   * syncing and keeps the local database open.
   */
  readonly setRelayWsUrls: (wsUrls: readonly string[]) => void;
  /** Deletes this instance's local database through Evolu's coordinated path. */
  readonly deleteLocalDatabase: () => Promise<DeleteM1EvoluDatabaseResult>;
  readonly dispose: () => Promise<void>;
}

interface Entry {
  /** The transport URLs last applied to `runtimePromise`. */
  wsUrls: readonly string[];
  /** `wsUrls.join("|")`, kept for the cheap unchanged check. */
  wsKey: string;
  readonly runtimePromise: Promise<M1EvoluRuntime>;
  users: number;
  disposeTimer: ReturnType<typeof setTimeout> | null;
  /** A database deletion is in flight; the grace timer must not dispose first. */
  deleting: boolean;
  /** Removed from the map by an explicit disposal; dispose when users reach zero. */
  retired: boolean;
}

const entries = new Map<string, Entry>();
const DISPOSE_GRACE_MS = 1_000;
/**
 * Per-owner critical sections. Retiring an entry waits for its disposal, and
 * that wait must not let a second acquire slip in and register a new entry that
 * the first then overwrites — the orphan would never be disposed.
 */
const queues = new Map<string, Promise<unknown>>();

function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  queues.set(key, run);
  const settle = (): void => {
    if (queues.get(key) === run) queues.delete(key);
  };
  void run.then(settle, settle);
  return run;
}

/** One Evolu transport per configured relay; a failed relay must not stop the rest. */
export function createRelayTransports(appOwner: AppOwner, wsUrls: readonly string[]) {
  return wsUrls.map((wsUrl) => createRelayTransport(appOwner, wsUrl));
}

const M1_APP_NAME = AppName.orThrow("cottage");

/**
 * The stored database name Evolu derives for one owner:
 * `${appName}-${createIdFromString(appOwner.id)}`. Kept here so deletion and
 * its error messages name exactly the database Evolu would open.
 */
export function m1EvoluDatabaseName(appOwner: AppOwner): string {
  return `${M1_APP_NAME}-${createIdFromString(appOwner.id)}`;
}

export type DeleteM1EvoluDatabaseResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly message: string;
      /** Another context holds the database's pool lock. */
      readonly reason?: "held";
    };

/**
 * Deletes the local Evolu database for one owner.
 *
 * Deletion always runs through `Evolu.deleteDatabase`, which takes the shared
 * worker's pool leader lock. A raw OPFS unlink would corrupt or lose another
 * tab's live history, so there is no unlink fallback: if Evolu reports the
 * database held or the deletion fails, nothing is removed and the caller
 * reports it.
 *
 * When no runtime is open, this opens a local-only instance for the owner and
 * asks it to delete the database. That also covers an empty or freshly created
 * database, and the temporary instance is disposed afterwards.
 *
 * Never throws: a reset must still clear the identity and continue.
 */
export function deleteM1EvoluDatabase(
  appOwner: AppOwner,
  createRuntimeForTest: typeof createRuntime = createRuntime
): Promise<DeleteM1EvoluDatabaseResult> {
  return serialize(appOwner.id, async () => {
    const entry = entries.get(appOwner.id);
    if (entry !== undefined) return deleteEntryDatabase(appOwner, entry);

    let runtime: M1EvoluRuntime | null = null;
    try {
      runtime = await createRuntimeForTest(appOwner, []);
      return await runtime.deleteLocalDatabase();
    } catch {
      return {
        ok: false,
        message: `The local database ${m1EvoluDatabaseName(appOwner)} could not be deleted.`
      };
    } finally {
      if (runtime !== null) {
        try {
          await runtime.dispose();
        } catch {
          // The deletion result is authoritative; a dispose failure must not
          // turn a successful delete into a reset failure.
        }
      }
    }
  });
}

async function deleteEntryDatabase(
  appOwner: AppOwner,
  entry: Entry
): Promise<DeleteM1EvoluDatabaseResult> {
  // The release path may have armed the StrictMode grace timer before the
  // reset started. Clear it and block rescheduling while Evolu deletes, or the
  // instance could dispose mid-delete and leave a partial database.
  if (entry.disposeTimer !== null) {
    clearTimeout(entry.disposeTimer);
    entry.disposeTimer = null;
  }
  entry.deleting = true;

  let result: DeleteM1EvoluDatabaseResult;
  try {
    const runtime = await entry.runtimePromise;
    result = await runtime.deleteLocalDatabase();
  } catch {
    result = {
      ok: false,
      message: `The local database ${m1EvoluDatabaseName(appOwner)} could not be deleted.`
    };
  }

  entry.deleting = false;
  if (result.ok) {
    if (entries.get(appOwner.id) === entry) entries.delete(appOwner.id);
    entry.retired = true;
    await disposeEntry(entry);
    return result;
  }

  // A held or failed deletion keeps the live instance and its entry so the
  // reset can be retried without opening a second runtime.
  if (entry.users === 0 && entries.get(appOwner.id) === entry) {
    entry.disposeTimer = setTimeout(() => {
      const latest = entries.get(appOwner.id);
      if (!latest || latest !== entry || latest.users > 0 || latest.deleting) return;
      entries.delete(appOwner.id);
      void disposeEntry(latest);
    }, DISPOSE_GRACE_MS);
  }
  return result;
}

async function createRuntime(
  appOwner: AppOwner,
  wsUrls: readonly string[]
): Promise<M1EvoluRuntime> {
  // Evolu picks SharedWorker vs. its one-tab dedicated-worker polyfill when
  // deps are created. The native webview origin cannot register a
  // SharedWorker, so the override must run first. On the web this is a no-op.
  applyEvoluNativeBootstrap();
  const deps = createEvoluDeps();
  const run = createRun(deps);
  let disposed = false;
  let evolu: M1Evolu | null = null;
  let unuseOwner: (() => void) | null = null;

  try {
    // Sync is registered below instead of in the config, because Evolu cannot
    // change a configured transport's URL. `useOwner` can add and remove
    // registrations on a live instance, which is how a certificate refresh
    // reconnects without a second runtime.
    evolu = await run.ok(
      createEvolu(m1EvoluSchema, {
        appName: M1_APP_NAME,
        appOwner,
        transports: [],
        // Reset replaces the runtime in app state, so Evolu must not reload the
        // page out from under the identity cleanup that follows the deletion.
        onDatabaseDeleted: () => {}
      })
    );
    const instance = evolu;
    const repository = createEvoluConversationRepository(instance);
    const memoryRepository = createEvoluMemoryRepository(instance);

    const setRelayWsUrls = (urls: readonly string[]): void => {
      // Build the new transports before dropping the old registration, so a
      // bad URL fails without leaving sync stopped.
      const transports = urls.length === 0 ? null : createRelayTransports(appOwner, urls);
      if (transports !== null) assertNonEmptyReadonlyArray(transports);
      unuseOwner?.();
      unuseOwner = null;
      if (transports !== null) {
        unuseOwner = instance.useOwner(appOwner, { transports });
      }
    };

    const dispose = async (): Promise<void> => {
      if (disposed) return;
      disposed = true;
      unuseOwner?.();
      unuseOwner = null;
      repository.dispose();
      memoryRepository.dispose();
      try {
        await instance[Symbol.asyncDispose]();
      } finally {
        run[Symbol.dispose]();
        deps[Symbol.dispose]();
      }
    };

    const deleteLocalDatabase = async (): Promise<DeleteM1EvoluDatabaseResult> => {
      const result = await instance.deleteDatabase();
      if (result.ok) return { ok: true };
      if (result.error.type === "DatabaseHeldError") {
        return {
          ok: false,
          reason: "held",
          message: "Another tab has this workspace open. Close it, then retry deleting local data."
        };
      }
      return {
        ok: false,
        message: `The local database ${m1EvoluDatabaseName(appOwner)} could not be deleted (${result.error.type}).`
      };
    };

    try {
      setRelayWsUrls(wsUrls);
    } catch (error) {
      // The instance and repository already exist; dispose them before the
      // outer catch runs, or its worker would keep the database locked and a
      // later reset could not delete it.
      await dispose();
      throw error;
    }

    return {
      deps,
      evolu: instance,
      repository,
      memoryRepository,
      setRelayWsUrls,
      deleteLocalDatabase,
      dispose
    };
  } catch (error) {
    if (!disposed) {
      if (evolu !== null) {
        try {
          await evolu[Symbol.asyncDispose]();
        } catch {
          // The failure that brought us here is the one to report.
        }
      }
      run[Symbol.dispose]();
      deps[Symbol.dispose]();
    }
    throw error;
  }
}

function disposeEntry(entry: Entry): Promise<void> {
  if (entry.disposeTimer !== null) {
    clearTimeout(entry.disposeTimer);
    entry.disposeTimer = null;
  }
  return entry.runtimePromise
    .then((value) => value.dispose())
    .catch(() => {})
    .then(() => {});
}

/**
 * Acquires the shared runtime for this owner, creating it on first use. Callers
 * must wait for the promise before rendering anything that reads history.
 *
 * Acquires for one owner are ordered: the second joins the entry the first
 * registered instead of racing it.
 *
 * `createRuntimeForTest` is a seam for tests; production always creates a real
 * Evolu runtime.
 */
export function acquireM1EvoluRuntime(
  appOwner: AppOwner,
  wsUrls: readonly string[] = M1_RELAY_WS_URLS,
  createRuntimeForTest: typeof createRuntime = createRuntime
): Promise<{ runtime: M1EvoluRuntime; release: () => void }> {
  return serialize(appOwner.id, () => acquireForOwner(appOwner, wsUrls, createRuntimeForTest));
}

async function acquireForOwner(
  appOwner: AppOwner,
  wsUrls: readonly string[],
  createRuntimeForTest: typeof createRuntime
): Promise<{ runtime: M1EvoluRuntime; release: () => void }> {
  const key = appOwner.id;
  const wsKey = wsUrls.join("|");
  let entry = entries.get(key);

  if (entry === undefined) {
    entry = {
      wsUrls,
      wsKey,
      runtimePromise: createRuntimeForTest(appOwner, wsUrls),
      users: 0,
      disposeTimer: null,
      deleting: false,
      retired: false
    };
    entries.set(key, entry);
  }
  if (entry.disposeTimer !== null) {
    clearTimeout(entry.disposeTimer);
    entry.disposeTimer = null;
  }
  entry.users += 1;

  const acquired = entry;
  let runtime: M1EvoluRuntime;
  try {
    runtime = await acquired.runtimePromise;
  } catch (error) {
    // A rejected promise must not stay cached: a later acquire for the same
    // owner should be able to retry instead of rejecting forever.
    acquired.users = Math.max(0, acquired.users - 1);
    if (entries.get(key) === acquired) entries.delete(key);
    throw error;
  }

  // A refreshed certificate changes only the transport URL. Swap it on the live
  // instance; never create a second Evolu for one owner. The per-owner critical
  // section means no other acquire can change `wsKey` while this runs, and a
  // concurrent acquire that already applied the same URLs skips the swap.
  if (acquired.wsKey !== wsKey) {
    const previousUrls = acquired.wsUrls;
    const previousKey = acquired.wsKey;
    try {
      runtime.setRelayWsUrls(wsUrls);
    } catch (error) {
      // The acquire already took a reference. Give it back and restore the last
      // known transports so a later acquire is not trapped by a stale key.
      acquired.wsKey = previousKey;
      acquired.wsUrls = previousUrls;
      try {
        runtime.setRelayWsUrls(previousUrls);
      } catch {
        // The runtime is unusable for another owner URL set; the release path
        // below still disposes it once the refcount reaches zero.
      }
      acquired.users = Math.max(0, acquired.users - 1);
      if (acquired.users === 0 && entries.get(key) === acquired) {
        entries.delete(key);
        await disposeEntry(acquired);
      }
      throw error;
    }
    acquired.wsUrls = wsUrls;
    acquired.wsKey = wsKey;
  }

  return {
    runtime,
    release: () => {
      acquired.users = Math.max(0, acquired.users - 1);
      if (acquired.users > 0) return;
      if (acquired.retired) {
        // An explicit disposal already removed the entry; dispose at once.
        void disposeEntry(acquired);
        return;
      }
      if (acquired.deleting) {
        // The deletion owns the instance until Evolu finishes; it schedules
        // disposal itself if the deletion fails.
        return;
      }
      if (entries.get(key) !== acquired) return;
      acquired.disposeTimer = setTimeout(() => {
        const latest = entries.get(key);
        if (!latest || latest !== acquired || latest.users > 0) return;
        entries.delete(key);
        void disposeEntry(latest);
      }, DISPOSE_GRACE_MS);
    }
  };
}

/** Disposes a runtime immediately. Intended for tests and app shutdown. */
export function disposeM1EvoluRuntime(appOwnerOrId: AppOwner | string): Promise<void> {
  const ownerId = typeof appOwnerOrId === "string" ? appOwnerOrId : appOwnerOrId.id;
  // Queued behind any acquire for this owner, so a disposal cannot be undone by
  // an entry that was being created at the same moment.
  return serialize(ownerId, async () => {
    const entry = entries.get(ownerId);
    if (entry === undefined) return;
    entries.delete(ownerId);
    if (entry.disposeTimer !== null) clearTimeout(entry.disposeTimer);
    entry.retired = true;
    await disposeEntry(entry);
  });
}

/**
 * Maps the authenticated account to the owner it opened in this tab. Sign-out
 * uses it to dispose the in-memory Evolu runtime immediately, so no synced
 * history keeps running after the session ends.
 */
const workspaceOwners = new Map<string, string>();

export function rememberM1WorkspaceOwner(authUserId: string, ownerId: string): void {
  workspaceOwners.set(authUserId, ownerId);
}

export function disposeM1WorkspaceForUser(authUserId: string): void {
  const ownerId = workspaceOwners.get(authUserId);
  workspaceOwners.delete(authUserId);
  if (ownerId) void disposeM1EvoluRuntime(ownerId);
}

/** Test hook: forget a mapping without touching a runtime. */
export function forgetM1WorkspaceOwner(authUserId: string): void {
  workspaceOwners.delete(authUserId);
}
