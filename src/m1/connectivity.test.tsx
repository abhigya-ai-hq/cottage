import { describe, expect, test } from "bun:test";
import type { EvoluDeps, Name } from "@evolu/common";
import type { OwnerId, SyncState } from "@evolu/common/local-first";
import { act, create } from "react-test-renderer";
import {
  BROWSER_NETWORK,
  M1_LOCAL_ONLY_DETAIL,
  M1_LOCAL_ONLY_LABEL,
  M1_OFFLINE_DETAIL,
  M1_OFFLINE_LABEL,
  M1_STILL_CONNECTED_DETAIL,
  M1_STILL_CONNECTED_LABEL,
  M1_SYNC_PARTIAL_DETAIL,
  M1_SYNC_PARTIAL_LABEL,
  M1_SYNC_PAUSED_LABEL,
  M1_SYNC_UNREACHABLE_DETAIL,
  M1_SYNC_UNREACHABLE_LABEL,
  deriveM1Connectivity,
  m1ConnectivityStatusLine,
  m1SyncPausedDetail,
  relayLinksFromSyncState,
  useM1Connectivity,
  type M1AdmissionLink,
  type M1ConnectivityState,
  type M1NetworkPort,
  type M1RelayConnection
} from "./connectivity";
import { createEvoluConversationRepository } from "./evoluConversations";
import {
  allConversationsQuery,
  allMessagesQuery,
  allProjectsQuery,
  conversationRowValues,
  messageRowValues,
  type M1Evolu
} from "./evoluSchema";
import type { M1EvoluRuntime } from "./evoluRuntime";
import { createMessage, newConversation } from "./session";

const NAME = "cottage-owner-database" as Name;
const OWNER = "owner-abc123" as OwnerId;

const open: M1RelayConnection = "open";
const disconnected: M1RelayConnection = "disconnected";
const connecting: M1RelayConnection = "connecting";

/**
 * A sync snapshot shaped exactly as Evolu publishes one. The relay state in
 * these tests is the real transport state a tab would hold, not a stub for
 * `navigator.onLine`.
 */
function syncState(connections: readonly M1RelayConnection[]): SyncState {
  const transports = connections.map((connection, index) => ({
    type: "WebSocket",
    id: `transport-${index}`,
    label: `ws://127.0.0.1:${4400 + index * 10}/`,
    connection:
      connection === "open"
        ? { type: "Open", openedAt: 1, error: null }
        : connection === "disconnected"
          ? { type: "Disconnected", disconnectedAt: 2, openedAt: null, error: null }
          : { type: "Connecting" }
  }));
  return {
    transports,
    tenants: [
      {
        type: "Active",
        name: NAME,
        owners: [
          {
            type: "Writable",
            ownerId: OWNER,
            routes: transports.map((transport) => ({
              type: "Complete",
              transportId: transport.id,
              completeAt: 3,
              lastSentAt: 3,
              lastReceivedAt: 3
            }))
          }
        ]
      }
    ]
  } as unknown as SyncState;
}

function links(connections: readonly M1RelayConnection[]) {
  return relayLinksFromSyncState(syncState(connections), NAME, OWNER);
}

function fakeSyncStore(initial: SyncState | null) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    store: {
      get: () => value,
      set: (next: SyncState | null) => {
        value = next;
        for (const listener of listeners) listener();
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      }
    },
    emit: () => {
      for (const listener of listeners) listener();
    }
  };
}

function fakeNetwork(initial: boolean | null) {
  let online = initial;
  const listeners = new Set<() => void>();
  return {
    port: {
      online: () => online,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      }
    } satisfies M1NetworkPort,
    set(next: boolean | null) {
      online = next;
      for (const listener of listeners) listener();
    },
    listenerCount: () => listeners.size
  };
}

function depsOf(store: ReturnType<typeof fakeSyncStore>["store"]): EvoluDeps {
  return { syncState: store } as unknown as EvoluDeps;
}

function runtimeOf(): M1EvoluRuntime {
  return {
    evolu: { name: NAME, appOwner: { id: OWNER } }
  } as unknown as M1EvoluRuntime;
}

describe("deriveM1Connectivity", () => {
  test("an open transport outranks a platform that reports no network", () => {
    // `navigator.onLine` has known false negatives on VPNs and in desktop
    // webviews. A socket that is open is direct evidence the path works, so
    // the flag downgrades the state instead of claiming the reader is offline.
    expect(deriveM1Connectivity({ browserOnline: false, relays: links([open]) })).toEqual({
      status: "degraded",
      cause: "platform-offline"
    });
    expect(deriveM1Connectivity({ browserOnline: false, relays: links([open, open]) })).toEqual({
      status: "degraded",
      cause: "platform-offline"
    });
  });

  test("the platform alone reports offline, with no relay evidence at all", () => {
    // This is the cold start: the runtime may not have a transport yet, so the
    // platform is all there is to read.
    expect(deriveM1Connectivity({ browserOnline: false, relays: [] })).toEqual({
      status: "offline"
    });
    expect(deriveM1Connectivity({ browserOnline: false, relays: links([disconnected]) })).toEqual({
      status: "offline"
    });
    expect(deriveM1Connectivity({ browserOnline: false, relays: links([connecting]) })).toEqual({
      status: "offline"
    });
  });

  test("every relay disconnected is not called offline while the platform claims a network", () => {
    // This is the captive-portal case: `navigator.onLine` is true, and Evolu
    // cannot tell a dead relay from a device with no route. The state says the
    // sync server cannot be reached, and never that the reader is offline.
    const state = deriveM1Connectivity({ browserOnline: true, relays: links([disconnected]) });
    expect(state).toEqual({ status: "degraded", cause: "unreachable" });
  });

  test("every relay open is online", () => {
    expect(deriveM1Connectivity({ browserOnline: true, relays: links([open, open]) })).toEqual({
      status: "online"
    });
  });

  test("one relay up and one failed is partly synced", () => {
    expect(
      deriveM1Connectivity({ browserOnline: true, relays: links([open, disconnected]) })
    ).toEqual({ status: "degraded", cause: "partial" });
  });

  test("a relay still connecting is never called unreachable", () => {
    // [open, connecting] has nothing that failed yet: the copy that says a
    // server is unreachable would be a claim about a transport that is still
    // trying. Nothing is said until it resolves.
    expect(
      deriveM1Connectivity({ browserOnline: true, relays: links([open, connecting]) })
    ).toEqual({ status: "unknown" });
    expect(
      deriveM1Connectivity({ browserOnline: true, relays: links([open, disconnected, connecting]) })
    ).toEqual({ status: "unknown" });
    expect(
      deriveM1Connectivity({ browserOnline: false, relays: links([open, connecting]) })
    ).toEqual({ status: "unknown" });
  });

  test("a first connection still in flight claims nothing", () => {
    expect(deriveM1Connectivity({ browserOnline: true, relays: links([connecting]) })).toEqual({
      status: "unknown"
    });
    expect(
      deriveM1Connectivity({ browserOnline: true, relays: links([connecting, disconnected]) })
    ).toEqual({ status: "unknown" });
  });

  test("a platform with no connectivity flag is not assumed online", () => {
    expect(deriveM1Connectivity({ browserOnline: null, relays: [] })).toEqual({
      status: "unknown"
    });
    expect(deriveM1Connectivity({ browserOnline: null, relays: links([disconnected]) })).toEqual({
      status: "degraded",
      cause: "unreachable"
    });
  });
});

describe("relayLinksFromSyncState", () => {
  test("reads the transport state Evolu tracks for this owner", () => {
    expect(links([open, connecting, disconnected]).map((link) => link.connection)).toEqual([
      "open",
      "connecting",
      "disconnected"
    ]);
  });

  test("an owner with no routes yet reads as no evidence, not as a lost connection", () => {
    expect(relayLinksFromSyncState(null, NAME, OWNER)).toEqual([]);
    expect(relayLinksFromSyncState(syncState([]), NAME, OWNER)).toEqual([]);
  });

  test("another owner's relays are not this owner's evidence", () => {
    const other = "a-different-owner-id" as OwnerId;
    expect(relayLinksFromSyncState(syncState([open]), NAME, other)).toEqual([]);
  });
});

describe("m1ConnectivityStatusLine", () => {
  const line = (state: M1ConnectivityState) => m1ConnectivityStatusLine(state);

  test("nothing is added while the connection is open or unknown", () => {
    expect(line({ status: "online" })).toBeNull();
    expect(line({ status: "unknown" })).toBeNull();
  });

  test("offline reads as a state, not as a failure", () => {
    expect(line({ status: "offline" })).toEqual({
      label: M1_OFFLINE_LABEL,
      detail: M1_OFFLINE_DETAIL,
      tone: "ok"
    });
    expect(M1_OFFLINE_DETAIL).toContain("still readable");
    expect(M1_OFFLINE_DETAIL.toLowerCase()).not.toContain("error");
    expect(M1_OFFLINE_DETAIL.toLowerCase()).not.toContain("failed");
  });

  test("a relay the app cannot reach names the service, never the reader", () => {
    expect(line({ status: "degraded", cause: "unreachable" })).toEqual({
      label: M1_SYNC_UNREACHABLE_LABEL,
      detail: M1_SYNC_UNREACHABLE_DETAIL,
      tone: "pending"
    });
    expect(M1_SYNC_UNREACHABLE_DETAIL).not.toContain("You're offline");
  });

  test("a partly synced transcript says what still works", () => {
    expect(line({ status: "degraded", cause: "partial" })).toEqual({
      label: M1_SYNC_PARTIAL_LABEL,
      detail: M1_SYNC_PARTIAL_DETAIL,
      tone: "pending"
    });
    // Partial is only reached once every non-open transport has failed, so the
    // copy may name one as unreachable.
    expect(line({ status: "degraded", cause: "partial" })?.detail).toContain("unreachable");
  });

  test("a stale platform flag reads as connected, not as a warning", () => {
    expect(line({ status: "degraded", cause: "platform-offline" })).toEqual({
      label: M1_STILL_CONNECTED_LABEL,
      detail: M1_STILL_CONNECTED_DETAIL,
      tone: "ok"
    });
  });

  test("no state is painted as an error", () => {
    // A sync failure already owns the error tone, and precedence keeps it.
    const states: M1ConnectivityState[] = [
      { status: "offline" },
      { status: "degraded", cause: "partial" },
      { status: "degraded", cause: "unreachable" },
      { status: "degraded", cause: "platform-offline" }
    ];
    const tones = states.map((state) => m1ConnectivityStatusLine(state)?.tone);
    expect(tones).toEqual(["ok", "pending", "pending", "ok"]);
  });
});

function Harness({
  deps,
  runtime,
  admission,
  network,
  onState
}: {
  readonly deps: EvoluDeps | null;
  readonly runtime: M1EvoluRuntime | null;
  readonly admission?: M1AdmissionLink | null;
  readonly network: M1NetworkPort;
  readonly onState: (state: M1ConnectivityState) => void;
}) {
  onState(useM1Connectivity(deps, runtime, { admission, network }));
  return null;
}

/** A mutable cell: a callback assignment is invisible to control-flow narrowing. */
function capture() {
  const cell: { state: M1ConnectivityState | null } = { state: null };
  return {
    onState: (next: M1ConnectivityState) => {
      cell.state = next;
    },
    read: (): M1ConnectivityState | null => cell.state
  };
}

describe("useM1Connectivity", () => {
  test("clears without a reload when the connection returns", async () => {
    const { store } = fakeSyncStore(syncState([disconnected]));
    const network = fakeNetwork(false);
    const { onState, read } = capture();

    await act(async () => {
      create(
        <Harness
          deps={depsOf(store)}
          runtime={runtimeOf()}
          network={network.port}
          onState={onState}
        />
      );
    });
    expect(read()).toEqual({ status: "offline" });

    // The relay reconnects and the platform reports a network again: two
    // events, no reload, no remount.
    await act(async () => {
      store.set(syncState([open]));
      network.set(true);
    });
    expect(read()).toEqual({ status: "online" });
  });

  test("follows the relay state down without the platform flag changing", async () => {
    const { store } = fakeSyncStore(syncState([open]));
    const network = fakeNetwork(true);
    const { onState, read } = capture();

    await act(async () => {
      create(
        <Harness
          deps={depsOf(store)}
          runtime={runtimeOf()}
          network={network.port}
          onState={onState}
        />
      );
    });
    expect(read()).toEqual({ status: "online" });

    await act(async () => {
      store.set(syncState([disconnected]));
    });
    expect(read()).toEqual({ status: "degraded", cause: "unreachable" });

    await act(async () => {
      store.set(syncState([open]));
    });
    expect(read()).toEqual({ status: "online" });
  });

  test("reports offline from the platform with no relay evidence at all", async () => {
    const { store } = fakeSyncStore(null);
    const network = fakeNetwork(false);
    const { onState, read } = capture();

    let root!: ReturnType<typeof create>;
    await act(async () => {
      root = create(
        <Harness
          deps={depsOf(store)}
          runtime={runtimeOf()}
          network={network.port}
          onState={onState}
        />
      );
    });
    expect(read()).toEqual({ status: "offline" });

    await act(async () => {
      root.unmount();
    });
    expect(network.listenerCount()).toBe(0);
  });

  test("a cold offline start reports offline before any runtime exists", async () => {
    // The runtime opens from the Account Secret, but a cold start may not have a
    // transport yet. The platform's claim must answer on its own — this is the
    // case the module exists for, so it cannot depend on the runtime.
    const network = fakeNetwork(false);
    const { onState, read } = capture();

    let root!: ReturnType<typeof create>;
    await act(async () => {
      root = create(
        <Harness deps={null} runtime={null} network={network.port} onState={onState} />
      );
    });
    expect(read()).toEqual({ status: "offline" });

    // The platform's listeners are subscribed even with no runtime, so the
    // line clears when the network comes back.
    await act(async () => {
      network.set(true);
    });
    expect(read()).toEqual({ status: "unknown" });

    await act(async () => {
      root.unmount();
    });
    expect(network.listenerCount()).toBe(0);
  });
});

describe("BROWSER_NETWORK", () => {
  test("reads the platform flag, and no claim where there is none", () => {
    const globals = globalThis as { navigator?: unknown };
    const originalNavigator = globals.navigator;
    try {
      globals.navigator = { onLine: false };
      expect(BROWSER_NETWORK.online()).toBe(false);
      globals.navigator = { onLine: true };
      expect(BROWSER_NETWORK.online()).toBe(true);
      // A webview with no `onLine` is not evidence of being online.
      globals.navigator = {};
      expect(BROWSER_NETWORK.online()).toBeNull();
      delete globals.navigator;
      expect(BROWSER_NETWORK.online()).toBeNull();
    } finally {
      globals.navigator = originalNavigator;
    }
  });

  test("listens for both platform events and removes both", () => {
    const added: Array<[string, unknown]> = [];
    const removed: Array<[string, unknown]> = [];
    const originalWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      addEventListener: (type: string, listener: unknown) => {
        added.push([type, listener]);
      },
      removeEventListener: (type: string, listener: unknown) => {
        removed.push([type, listener]);
      }
    };

    try {
      const listener = () => {};
      const unsubscribe = BROWSER_NETWORK.subscribe(listener);
      expect(added.map(([type]) => type)).toEqual(["online", "offline"]);
      expect(added.every(([, registered]) => registered === listener)).toBe(true);

      unsubscribe();
      expect(removed.map(([type]) => type)).toEqual(["online", "offline"]);
      expect(removed.every(([, registered]) => registered === listener)).toBe(true);
    } finally {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  test("does nothing where there is no window", () => {
    const globals = globalThis as { window?: unknown };
    const originalWindow = globals.window;
    delete globals.window;
    try {
      const unsubscribe = BROWSER_NETWORK.subscribe(() => {});
      expect(() => unsubscribe()).not.toThrow();
    } finally {
      globals.window = originalWindow;
    }
  });
});

/**
 * A read-only Evolu stand-in: the three queries the repository loads are
 * seeded with rows, and nothing here can reach a network.
 */
function seededEvolu(): M1Evolu {
  const conversation = newConversation("gpt-oss-120b", "Offline read");
  const message = createMessage(conversation, [], {
    role: "user",
    text: "still readable",
    deviceId: "device-a"
  });
  const tables = new Map<unknown, readonly unknown[]>([
    [allConversationsQuery, [{ ...conversationRowValues(conversation), isDeleted: 0 as const }]],
    [allMessagesQuery, [{ ...messageRowValues(message), isDeleted: 0 as const }]],
    [allProjectsQuery, []]
  ]);
  return {
    async loadQuery(query: unknown) {
      return tables.get(query) ?? [];
    },
    subscribeQuery() {
      return () => () => {};
    }
  } as unknown as M1Evolu;
}

describe("reading history with the relay down", () => {
  test("the repository returns the transcript while every transport has failed", async () => {
    // Every relay Evolu tracks is closed and the platform still claims a
    // network, so the connection model reports a lost sync path.
    expect(
      deriveM1Connectivity({ browserOnline: true, relays: links([disconnected, disconnected]) })
    ).toEqual({ status: "degraded", cause: "unreachable" });

    // The same condition on the read path: three local queries, no transport,
    // and the full transcript comes back.
    const repository = createEvoluConversationRepository(seededEvolu());
    const records = await repository.load();

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ title: "Offline read" });
    expect(records[0]?.messages.map((entry) => entry.text)).toEqual(["still readable"]);

    repository.dispose();
  });
});

describe("admission", () => {
  test("a workspace the relay has not admitted is local, not a lost connection", () => {
    const state = deriveM1Connectivity({
      browserOnline: true,
      relays: links([disconnected]),
      admission: { status: "retryable" }
    });
    expect(state).toEqual({ status: "local", cause: "not-admitted" });
    expect(m1ConnectivityStatusLine(state)).toEqual({
      label: M1_LOCAL_ONLY_LABEL,
      detail: M1_LOCAL_ONLY_DETAIL,
      tone: "ok"
    });
  });

  test("a blocked admission names the safe reason", () => {
    const state = deriveM1Connectivity({
      browserOnline: true,
      relays: links([disconnected]),
      admission: { status: "blocked", reason: "quota-taken" }
    });
    expect(state).toEqual({ status: "local", cause: "blocked", reason: "quota-taken" });
    const line = m1ConnectivityStatusLine(state);
    expect(line?.label).toBe(M1_SYNC_PAUSED_LABEL);
    expect(line?.detail).toBe(m1SyncPausedDetail("quota-taken"));
    expect(line?.detail).toContain("storage is already in use");
    expect(line?.detail).not.toContain("quota_taken");
  });

  test("replace-required names the action and its effect on other devices", () => {
    const detail = m1SyncPausedDetail("replace-required");
    expect(detail).toContain("this device has a different sync registration");
    expect(detail).toContain("other devices must be linked again");
    expect(detail).not.toContain("main device");
  });

  test("a refused pass does not promise a sign-in that cannot change the verdict", () => {
    const detail = m1SyncPausedDetail("pass-refused");
    expect(detail).toContain("our servers refused this request");
    expect(detail).toContain("try again");
    expect(detail).not.toContain("sign in");
  });

  test("a blocked relay on an admitted owner reads as partly synced with safe reasons", () => {
    const state = deriveM1Connectivity({
      browserOnline: true,
      relays: links([open]),
      admission: {
        status: "admitted",
        blocked: [{ label: "relay-b", reason: "inactive" }]
      }
    });
    expect(state.status).toBe("degraded");
    if (state.status === "degraded") expect(state.cause).toBe("partial");
    const line = m1ConnectivityStatusLine(state);
    expect(line?.label).toBe(M1_SYNC_PARTIAL_LABEL);
    expect(line?.detail).toContain("relay-b");
    expect(line?.detail).toContain("this account is inactive");
  });

  test("a dead admitted relay stays unreachable even with a blocked relay", () => {
    const state = deriveM1Connectivity({
      browserOnline: true,
      relays: links([disconnected]),
      admission: {
        status: "admitted",
        blocked: [{ label: "relay-b", reason: "inactive" }]
      }
    });
    expect(state.status).toBe("degraded");
    if (state.status === "degraded") {
      expect(state.cause).toBe("unreachable");
      expect(state.blocked).toEqual([{ label: "relay-b", reason: "inactive" }]);
    }
    const line = m1ConnectivityStatusLine(state);
    expect(line?.label).toBe(M1_SYNC_UNREACHABLE_LABEL);
    expect(line?.detail).toContain("can't be reached");
    expect(line?.detail).toContain("relay-b");
    expect(line?.detail).toContain("this account is inactive");
  });

  test("offline outranks a workspace that is not admitted yet", () => {
    expect(
      deriveM1Connectivity({
        browserOnline: false,
        relays: links([open]),
        admission: { status: "checking" }
      })
    ).toEqual({ status: "offline" });
  });

  test("an admitted owner keeps the relay evidence", () => {
    expect(
      deriveM1Connectivity({
        browserOnline: true,
        relays: links([open]),
        admission: { status: "admitted" }
      })
    ).toEqual({ status: "online" });
  });
});
