import { expect, test } from "bun:test";
import { createIdFromString, type AppOwner, type EvoluDeps } from "@evolu/common";
import {
  acquireM1EvoluRuntime,
  deleteM1EvoluDatabase,
  disposeM1EvoluRuntime,
  m1EvoluDatabaseName,
  type M1EvoluRuntime
} from "./evoluRuntime";
import { createM1Owner } from "./owner";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakeEvolu(owner: AppOwner): M1EvoluRuntime["evolu"] {
  return { appOwner: owner, name: "cottage" } as unknown as M1EvoluRuntime["evolu"];
}

/**
 * Counts live runtimes. The factory replaces the real Evolu creation, so the
 * test asserts the lifecycle contract rather than SQLite behavior.
 */
function runtimeFactory(options: { readonly failFirstSwap?: boolean } = {}) {
  const made: {
    tag: number;
    owner: AppOwner;
    wsUrls: readonly string[];
    swaps: number;
    deletes: number;
  }[] = [];
  const disposed: number[] = [];
  const disposedMemories: number[] = [];
  let alive = 0;
  let maxAlive = 0;

  const create = async (owner: AppOwner, wsUrls: readonly string[]): Promise<M1EvoluRuntime> => {
    const tag = made.length + 1;
    const record = { tag, owner, wsUrls, swaps: 0, deletes: 0 };
    made.push(record);
    alive += 1;
    maxAlive = Math.max(maxAlive, alive);
    const memoryRepository = {
      dispose: () => {
        disposedMemories.push(tag);
      }
    } as unknown as M1EvoluRuntime["memoryRepository"];
    return {
      deps: {} as EvoluDeps,
      evolu: fakeEvolu(owner),
      repository: {} as M1EvoluRuntime["repository"],
      memoryRepository,
      setRelayWsUrls: (urls) => {
        if (options.failFirstSwap === true && record.swaps === 0) {
          record.swaps += 1;
          throw new Error("transport swap failed");
        }
        record.wsUrls = urls;
        record.swaps += 1;
      },
      deleteLocalDatabase: async () => {
        record.deletes += 1;
        return { ok: true } as const;
      },
      dispose: async () => {
        alive -= 1;
        memoryRepository.dispose();
        disposed.push(tag);
      }
    };
  };

  return {
    create,
    made,
    disposed,
    disposedMemories,
    get maxAlive() {
      return maxAlive;
    },
    get alive() {
      return alive;
    }
  };
}

test("a certificate URL change swaps the transport on the one runtime", async () => {
  const owner = createM1Owner(new Uint8Array(32).fill(71));
  const factory = runtimeFactory();
  try {
    const first = await acquireM1EvoluRuntime(owner, ["ws://relay.test/first"], factory.create);
    expect(first.runtime.memoryRepository).toBeDefined();
    first.release();
    const second = await acquireM1EvoluRuntime(owner, ["ws://relay.test/second"], factory.create);

    await flush();
    // The owner identity, not the certificate URL, keys the runtime. A refresh
    // must not open a second Evolu instance or database handle.
    expect(factory.made).toHaveLength(1);
    expect(factory.made[0]?.wsUrls).toEqual(["ws://relay.test/second"]);
    expect(factory.made[0]?.swaps).toBe(1);
    expect(factory.disposed).toEqual([]);
    expect(factory.maxAlive).toBe(1);

    second.release();
  } finally {
    await disposeM1EvoluRuntime(owner);
  }
  expect(factory.disposed).toEqual([1]);
  expect(factory.disposedMemories).toEqual([1]);
  expect(factory.alive).toBe(0);
});

test("a StrictMode remount with the same URLs reuses one runtime", async () => {
  const owner = createM1Owner(new Uint8Array(32).fill(72));
  const factory = runtimeFactory();
  try {
    const first = await acquireM1EvoluRuntime(owner, ["ws://relay.test/same"], factory.create);
    first.release();
    const second = await acquireM1EvoluRuntime(owner, ["ws://relay.test/same"], factory.create);

    expect(factory.made).toHaveLength(1);
    expect(factory.made[0]?.swaps).toBe(0);
    expect(factory.disposed).toEqual([]);
    expect(factory.maxAlive).toBe(1);

    second.release();
  } finally {
    await disposeM1EvoluRuntime(owner);
  }
});

test("a URL change to no transports keeps the runtime and stops sync", async () => {
  const owner = createM1Owner(new Uint8Array(32).fill(77));
  const factory = runtimeFactory();
  try {
    const first = await acquireM1EvoluRuntime(owner, ["ws://relay.test/live"], factory.create);
    // The removed-device path gives the runtime an empty transport list: local
    // reads must stay on the same instance.
    const second = await acquireM1EvoluRuntime(owner, [], factory.create);

    expect(factory.made).toHaveLength(1);
    expect(factory.made[0]?.wsUrls).toEqual([]);
    expect(factory.made[0]?.swaps).toBe(1);
    expect(factory.maxAlive).toBe(1);
    expect(factory.disposed).toEqual([]);

    first.release();
    second.release();
  } finally {
    await disposeM1EvoluRuntime(owner);
  }
  expect(factory.disposed).toEqual([1]);
  expect(factory.alive).toBe(0);
});

test("a URL change while users are mounted keeps one live runtime", async () => {
  const owner = createM1Owner(new Uint8Array(32).fill(73));
  const factory = runtimeFactory();
  try {
    const first = await acquireM1EvoluRuntime(owner, ["ws://relay.test/old"], factory.create);
    const second = await acquireM1EvoluRuntime(owner, ["ws://relay.test/new"], factory.create);

    await flush();
    expect(factory.made).toHaveLength(1);
    expect(factory.made[0]?.wsUrls).toEqual(["ws://relay.test/new"]);
    expect(factory.maxAlive).toBe(1);
    expect(factory.disposed).toEqual([]);

    first.release();
    await flush();
    // The shared instance keeps serving the other mounted user; it is not a
    // retired runtime that must finish before the new transport can work.
    expect(factory.disposed).toEqual([]);

    second.release();
  } finally {
    await disposeM1EvoluRuntime(owner);
  }
  expect(factory.disposed).toEqual([1]);
  expect(factory.alive).toBe(0);
});

test("concurrent acquires of one owner create one runtime and converge on the latest URLs", async () => {
  const owner = createM1Owner(new Uint8Array(32).fill(74));
  const factory = runtimeFactory();
  try {
    const old = await acquireM1EvoluRuntime(owner, ["ws://relay.test/old"], factory.create);
    old.release();
    const [first, second] = await Promise.all([
      acquireM1EvoluRuntime(owner, ["ws://relay.test/new"], factory.create),
      acquireM1EvoluRuntime(owner, ["ws://relay.test/new"], factory.create)
    ]);

    expect(factory.made).toHaveLength(1);
    expect(factory.made[0]?.wsUrls).toEqual(["ws://relay.test/new"]);
    expect(factory.maxAlive).toBe(1);
    first.release();
    second.release();
  } finally {
    await disposeM1EvoluRuntime(owner);
  }
  expect(factory.disposed).toEqual([1]);
  expect(factory.alive).toBe(0);
});

test("a failed transport swap releases the acquire and drops the entry", async () => {
  const owner = createM1Owner(new Uint8Array(32).fill(87));
  const factory = runtimeFactory({ failFirstSwap: true });
  try {
    const first = await acquireM1EvoluRuntime(owner, ["ws://relay.test/old"], factory.create);
    first.release();

    let failure = "";
    try {
      await acquireM1EvoluRuntime(owner, ["ws://relay.test/new"], factory.create);
    } catch (error) {
      failure = (error as Error).message;
    }
    expect(failure).toBe("transport swap failed");
    // No user holds the failed entry, so it is dropped and disposed instead of
    // leaking its worker and a stale wsKey.
    expect(factory.disposed).toEqual([1]);
    expect(factory.alive).toBe(0);

    const retried = await acquireM1EvoluRuntime(owner, ["ws://relay.test/new"], factory.create);
    expect(factory.made).toHaveLength(2);
    retried.release();
  } finally {
    await disposeM1EvoluRuntime(owner);
  }
});

test("releasing the last user still disposes the runtime after the grace period", async () => {
  const owner = createM1Owner(new Uint8Array(32).fill(76));
  const factory = runtimeFactory();
  const acquired = await acquireM1EvoluRuntime(owner, ["ws://relay.test/only"], factory.create);
  acquired.release();

  // The grace period belongs to StrictMode remounts; a real release must still
  // dispose the database handle.
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  expect(factory.disposed).toEqual([1]);
  expect(factory.alive).toBe(0);
});

test("a runtime that fails to open is not cached and is retried", async () => {
  const owner = createM1Owner(new Uint8Array(32).fill(75));
  const factory = runtimeFactory();
  let calls = 0;
  const create = async (appOwner: AppOwner, wsUrls: readonly string[]) => {
    calls += 1;
    // A creation that never settles is bounded elsewhere; here the factory
    // rejects, and the entry must not poison the owner for later acquires.
    if (calls === 1) throw new Error("timed out");
    return factory.create(appOwner, wsUrls);
  };
  let failure = "none";
  try {
    await acquireM1EvoluRuntime(owner, ["ws://relay.test/new"], create);
  } catch (error) {
    failure = (error as Error).message;
  }
  expect(failure).toBe("timed out");

  const acquired = await acquireM1EvoluRuntime(owner, ["ws://relay.test/new"], create);
  expect(calls).toBe(2);
  expect(factory.made).toHaveLength(1);
  expect(factory.maxAlive).toBe(1);

  acquired.release();
  await disposeM1EvoluRuntime(owner);
  expect(factory.disposed).toEqual([1]);
  expect(factory.alive).toBe(0);
});

test("the database name is Evolu's appName plus the owner hash", () => {
  const owner = createM1Owner(new Uint8Array(32).fill(78));
  const other = createM1Owner(new Uint8Array(32).fill(79));

  expect(m1EvoluDatabaseName(owner)).toBe(`cottage-${createIdFromString(owner.id)}`);
  expect(m1EvoluDatabaseName(owner)).not.toBe(m1EvoluDatabaseName(other));
});

test("a live runtime deletes through Evolu and disposes afterwards", async () => {
  const owner = createM1Owner(new Uint8Array(32).fill(80));
  const factory = runtimeFactory();
  try {
    const acquired = await acquireM1EvoluRuntime(owner, ["ws://relay.test/live"], factory.create);
    expect(await deleteM1EvoluDatabase(owner)).toEqual({ ok: true });
    expect(factory.made[0]?.deletes).toBe(1);
    expect(factory.disposed).toEqual([1]);
    acquired.release();
  } finally {
    await disposeM1EvoluRuntime(owner);
  }
});

test("an existing or empty database with no live runtime is deleted through a temporary Evolu instance", async () => {
  const owner = createM1Owner(new Uint8Array(32).fill(81));
  const factory = runtimeFactory();
  const created: string[][] = [];

  const result = await deleteM1EvoluDatabase(owner, async (appOwner, urls) => {
    created.push([...urls]);
    return factory.create(appOwner, urls);
  });

  // No raw unlink path: the empty or existing database is opened local-only and
  // deleted by Evolu, which takes the pool lock.
  expect(result).toEqual({ ok: true });
  expect(created).toEqual([[]]);
  expect(factory.made[0]?.deletes).toBe(1);
  expect(factory.disposed).toEqual([1]);
});

test("a held live-runtime delete keeps the entry and a retry succeeds", async () => {
  const owner = createM1Owner(new Uint8Array(32).fill(82));
  const factory = runtimeFactory();
  let attempts = 0;
  const create = async (appOwner: AppOwner, urls: readonly string[]) => {
    const runtime = await factory.create(appOwner, urls);
    return {
      ...runtime,
      deleteLocalDatabase: async () => {
        attempts += 1;
        return attempts === 1
          ? ({ ok: false, reason: "held", message: "held by another tab" } as const)
          : ({ ok: true } as const);
      }
    };
  };
  try {
    const acquired = await acquireM1EvoluRuntime(owner, ["ws://relay.test/live"], create);
    acquired.release();

    const first = await deleteM1EvoluDatabase(owner);
    expect(first.ok).toBe(false);
    expect(first.ok ? null : first.reason).toBe("held");
    expect(factory.disposed).toEqual([]);

    const retried = await acquireM1EvoluRuntime(owner, ["ws://relay.test/live"], create);
    expect(factory.made).toHaveLength(1);
    retried.release();
    expect(await deleteM1EvoluDatabase(owner)).toEqual({ ok: true });
  } finally {
    await disposeM1EvoluRuntime(owner);
  }
  expect(factory.disposed).toEqual([1]);
});

test("a temporary instance dispose failure does not override a successful delete", async () => {
  const owner = createM1Owner(new Uint8Array(32).fill(89));
  const factory = runtimeFactory();
  const create = async (appOwner: AppOwner, urls: readonly string[]) => {
    const runtime = await factory.create(appOwner, urls);
    return {
      ...runtime,
      dispose: async () => {
        throw new Error("dispose failed");
      }
    };
  };

  expect(await deleteM1EvoluDatabase(owner, create)).toEqual({ ok: true });
});

test("a temporary instance reports a held database without removing it", async () => {
  const owner = createM1Owner(new Uint8Array(32).fill(88));
  const factory = runtimeFactory();
  const create = async (appOwner: AppOwner, urls: readonly string[]) => {
    const runtime = await factory.create(appOwner, urls);
    return {
      ...runtime,
      deleteLocalDatabase: async () =>
        ({ ok: false, reason: "held", message: "held by another tab" }) as const
    };
  };

  const result = await deleteM1EvoluDatabase(owner, create);
  expect(result.ok).toBe(false);
  expect(result.ok ? null : result.reason).toBe("held");
  expect(factory.disposed).toEqual([1]);
});

test("a deletion does not race the StrictMode grace timer", async () => {
  const owner = createM1Owner(new Uint8Array(32).fill(83));
  const factory = runtimeFactory();
  let finishDelete: (() => void) | null = null;
  let enteredDelete: (() => void) | null = null;
  const deleteStarted = new Promise<void>((resolve) => {
    enteredDelete = resolve;
  });
  const create = async (appOwner: AppOwner, urls: readonly string[]) => {
    const runtime = await factory.create(appOwner, urls);
    return {
      ...runtime,
      deleteLocalDatabase: async () => {
        enteredDelete?.();
        await new Promise<void>((resolve) => {
          finishDelete = resolve;
        });
        return { ok: true } as const;
      }
    };
  };

  const acquired = await acquireM1EvoluRuntime(owner, ["ws://relay.test/live"], create);
  acquired.release();
  const deletion = deleteM1EvoluDatabase(owner);
  await deleteStarted;

  // Well past the grace period, the deletion still owns the instance.
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  expect(factory.disposed).toEqual([]);

  const done = finishDelete as (() => void) | null;
  done?.();
  expect(await deletion).toEqual({ ok: true });
  expect(factory.disposed).toEqual([1]);
});
