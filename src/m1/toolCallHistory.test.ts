import { expect, test } from "bun:test";
import type { M1Evolu, ToolCallRow } from "./evoluSchema";
import { createToolCallHistory, groupToolCalls } from "./toolCallHistory";

const CONVERSATION = "conversation-a";
const STARTED_AT = "2026-12-01T10:00:00.000Z";

interface FakeState {
  rows: ToolCallRow[];
  loads: number;
  subscriptions: number;
  unsubscribed: number;
  listeners: Set<() => void>;
  failLoad: boolean;
  failRead: boolean;
}

function toolRow(overrides: Record<string, unknown> = {}): ToolCallRow {
  return {
    id: "tool-1",
    conversationId: CONVERSATION,
    messageId: "message-1",
    name: "read",
    status: "running",
    input: null,
    output: null,
    startedAt: STARTED_AT,
    isDeleted: null,
    ...overrides
  } as unknown as ToolCallRow;
}

/**
 * The three query calls the repository makes. Each returns the fake's current
 * rows, and `subscribeQuery` records every subscription so a test can count the
 * ones that were opened and closed.
 */
function createFakeEvolu(initial: ToolCallRow[] = []): { evolu: M1Evolu; state: FakeState } {
  const state: FakeState = {
    rows: initial,
    loads: 0,
    subscriptions: 0,
    unsubscribed: 0,
    listeners: new Set(),
    failLoad: false,
    failRead: false
  };

  const evolu = {
    async loadQuery() {
      state.loads += 1;
      if (state.failLoad) throw new Error("refused");
      return state.rows;
    },
    getQueryRows() {
      if (state.failRead) throw new Error("read refused");
      return state.rows;
    },
    subscribeQuery() {
      return (listener: () => void) => {
        state.subscriptions += 1;
        state.listeners.add(listener);
        return () => {
          state.unsubscribed += 1;
          state.listeners.delete(listener);
        };
      };
    }
  } as unknown as M1Evolu;

  return { evolu, state };
}

/** Replaces the rows and fires the query subscription, as Evolu does on a change. */
function setRows(state: FakeState, rows: ToolCallRow[]): void {
  state.rows = rows;
  for (const listener of [...state.listeners]) listener();
}

test("load is idempotent and both entry points share one query subscription", async () => {
  const { evolu, state } = createFakeEvolu([toolRow()]);
  const history = createToolCallHistory(evolu);

  const [first, second] = await Promise.all([history.load(), history.load()]);
  const third = await history.load();

  expect(state.loads).toBe(1);
  expect(first).toBe(second);
  expect(third).toBe(first);
  expect(state.subscriptions).toBe(1);

  history.subscribe(() => {});
  expect(state.subscriptions).toBe(1);

  history.dispose();
});

test("subscribing before load still opens exactly one subscription", async () => {
  const { evolu, state } = createFakeEvolu([toolRow()]);
  const history = createToolCallHistory(evolu);

  history.subscribe(() => {});
  await history.load();

  expect(state.subscriptions).toBe(1);
  expect(state.loads).toBe(1);

  history.dispose();
});

test("a refresh notifies listeners and the snapshot follows the rows", async () => {
  const { evolu, state } = createFakeEvolu([toolRow()]);
  const history = createToolCallHistory(evolu);
  await history.load();

  let calls = 0;
  history.subscribe(() => {
    calls += 1;
  });

  setRows(state, [toolRow(), toolRow({ id: "tool-2" })]);

  expect(calls).toBe(1);
  expect(history.getSnapshot().map((row) => String(row.id))).toEqual(["tool-1", "tool-2"]);

  history.dispose();
});

test("the snapshot keeps its identity until a refresh changes a row", async () => {
  const { evolu, state } = createFakeEvolu([toolRow()]);
  const history = createToolCallHistory(evolu);
  await history.load();

  let calls = 0;
  history.subscribe(() => {
    calls += 1;
  });

  const before = history.getSnapshot();
  // Same fields, new objects: an unchanged refresh must not look like an update.
  setRows(state, [toolRow()]);
  expect(history.getSnapshot()).toBe(before);
  expect(calls).toBe(0);

  setRows(state, [toolRow({ status: "completed", output: '"done"' })]);
  const after = history.getSnapshot();
  expect(after).not.toBe(before);
  expect(after[0]?.status).toBe("completed");
  expect(calls).toBe(1);

  history.dispose();
});

test("a change to the arguments alone is seen by the snapshot", async () => {
  const { evolu, state } = createFakeEvolu([toolRow({ input: '{"path":"a"}' })]);
  const history = createToolCallHistory(evolu);
  await history.load();

  const before = history.getSnapshot();
  setRows(state, [toolRow({ input: '{"path":"b"}' })]);

  expect(history.getSnapshot()).not.toBe(before);
  expect(String(history.getSnapshot()[0]?.input)).toBe('{"path":"b"}');

  history.dispose();
});

test("dispose stops updates, releases the Evolu subscription, and is idempotent", async () => {
  const { evolu, state } = createFakeEvolu([toolRow()]);
  const history = createToolCallHistory(evolu);
  await history.load();

  let calls = 0;
  history.subscribe(() => {
    calls += 1;
  });

  const before = history.getSnapshot();
  history.dispose();
  history.dispose();

  expect(state.unsubscribed).toBe(1);
  expect(state.listeners.size).toBe(0);

  setRows(state, [toolRow({ status: "failed" })]);
  expect(calls).toBe(0);
  expect(history.getSnapshot()).toBe(before);

  // A subscriber after dispose must not reattach to Evolu.
  history.subscribe(() => {});
  expect(state.subscriptions).toBe(1);
});

test("deleted and malformed rows are filtered out of the snapshot", async () => {
  const { evolu } = createFakeEvolu([
    toolRow({ id: "live" }),
    toolRow({ id: "deleted", isDeleted: 1 }),
    toolRow({ id: "" }),
    toolRow({ id: "no-name", name: "" }),
    toolRow({ id: "no-start", startedAt: "" }),
    toolRow({ id: "bad-status", status: "exploded" })
  ]);
  const history = createToolCallHistory(evolu);

  const rows = await history.load();

  expect(rows.map((row) => String(row.id))).toEqual(["live"]);
  history.dispose();
});

test("a refresh that cannot read rows keeps the last good snapshot", async () => {
  const { evolu, state } = createFakeEvolu([toolRow()]);
  const history = createToolCallHistory(evolu);
  await history.load();

  const before = history.getSnapshot();
  state.failRead = true;

  expect(() => setRows(state, [toolRow({ id: "other" })])).not.toThrow();
  expect(history.getSnapshot()).toBe(before);

  history.dispose();
});

test("a rejected load is reported to its caller and can be retried", async () => {
  const { evolu, state } = createFakeEvolu([toolRow()]);
  const history = createToolCallHistory(evolu);

  state.failLoad = true;
  await expect(history.load()).rejects.toThrow("refused");

  state.failLoad = false;
  const rows = await history.load();

  expect(rows.map((row) => String(row.id))).toEqual(["tool-1"]);
  expect(state.loads).toBe(2);

  history.dispose();
});

test("groupToolCalls orders each turn by start time, then id", () => {
  const rows = [
    toolRow({ id: "a", startedAt: "2026-12-01T10:00:02.000Z" }),
    toolRow({ id: "c", startedAt: "2026-12-01T10:00:01.000Z" }),
    toolRow({ id: "b", startedAt: "2026-12-01T10:00:01.000Z" }),
    toolRow({ id: "d", messageId: "message-2", startedAt: "2026-12-01T09:00:00.000Z" })
  ];

  const { byMessage } = groupToolCalls(rows);

  expect([...byMessage.keys()].sort()).toEqual(["message-1", "message-2"]);
  expect(byMessage.get("message-1")?.map((row) => String(row.id))).toEqual(["b", "c", "a"]);
  expect(byMessage.get("message-2")?.map((row) => String(row.id))).toEqual(["d"]);
});

test("a malformed timestamp sorts after every valid one, by id", () => {
  const rows = [
    toolRow({ id: "bad-2", startedAt: "not a date" }),
    toolRow({ id: "valid", startedAt: "2026-12-01T10:00:05.000Z" }),
    toolRow({ id: "bad-1", startedAt: "" })
  ];

  const { byMessage } = groupToolCalls(rows);

  expect(byMessage.get("message-1")?.map((row) => String(row.id))).toEqual([
    "valid",
    "bad-1",
    "bad-2"
  ]);
});

test("rows with no turn are separated as orphans", () => {
  const rows = [
    toolRow({ id: "turned" }),
    toolRow({ id: "orphan-null", messageId: null }),
    toolRow({ id: "orphan-empty", messageId: "" })
  ];

  const { byMessage, orphans } = groupToolCalls(rows);

  expect([...byMessage.keys()]).toEqual(["message-1"]);
  expect(byMessage.get("message-1")?.map((row) => String(row.id))).toEqual(["turned"]);
  expect(orphans.map((row) => String(row.id))).toEqual(["orphan-empty", "orphan-null"]);
});

test("groupToolCalls never mutates its input", () => {
  // Frozen: a sort on the caller's array would throw in strict mode.
  const rows: readonly ToolCallRow[] = Object.freeze([
    toolRow({ id: "a", startedAt: "2026-12-01T10:00:02.000Z" }),
    toolRow({ id: "b", startedAt: "2026-12-01T10:00:01.000Z" }),
    toolRow({ id: "c", messageId: null, startedAt: "2026-12-01T10:00:03.000Z" })
  ]);
  const before = rows.map((row) => String(row.id));

  groupToolCalls(rows);

  expect(rows.map((row) => String(row.id))).toEqual(before);
});
