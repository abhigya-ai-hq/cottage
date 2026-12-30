import { expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { M1Evolu, ToolCallRow } from "./evoluSchema";
import { useToolCalls } from "./useToolCalls";

const CONVERSATION = "conversation-a";
const OTHER_CONVERSATION = "conversation-b";
const STARTED_AT = "2026-12-01T10:00:00.000Z";

type Result = ReturnType<typeof useToolCalls>;
type View = { current: Result | null };

interface Props {
  evolu: M1Evolu | null;
  conversationId: string | null;
}

interface FakeState {
  rows: ToolCallRow[];
  listeners: Set<() => void>;
  subscriptions: number;
  unsubscribed: number;
  failLoad: boolean;
  gate: Promise<void> | null;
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

function createFakeEvolu(initial: ToolCallRow[] = []): { evolu: M1Evolu; state: FakeState } {
  const state: FakeState = {
    rows: initial,
    listeners: new Set(),
    subscriptions: 0,
    unsubscribed: 0,
    failLoad: false,
    gate: null
  };

  const evolu = {
    async loadQuery() {
      if (state.gate !== null) await state.gate;
      if (state.failLoad) throw new Error("refused");
      return state.rows;
    },
    getQueryRows() {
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

function setRows(state: FakeState, rows: ToolCallRow[]): void {
  state.rows = rows;
  for (const listener of [...state.listeners]) listener();
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release: () => release() };
}

function Probe({ view, evolu, conversationId }: Props & { view: View }) {
  view.current = useToolCalls({ evolu, conversationId });
  return null;
}

function current(view: View): Result {
  if (view.current === null) throw new Error("The hook has not rendered.");
  return view.current;
}

/** Lets the load promise and the store subscription settle. */
async function settle(): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
  });
}

function mount(initial: Props) {
  const view: View = { current: null };
  const slot: { renderer: ReactTestRenderer | null } = { renderer: null };

  return {
    view,
    async start() {
      await act(async () => {
        slot.renderer = create(<Probe view={view} {...initial} />);
      });
      await settle();
    },
    async update(props: Props) {
      await act(async () => {
        slot.renderer?.update(<Probe view={view} {...props} />);
      });
      await settle();
    },
    async unmount() {
      await act(async () => {
        slot.renderer?.unmount();
      });
    }
  };
}

test("a null Evolu yields an empty, stable map and is not loading", async () => {
  const idle = mount({ evolu: null, conversationId: CONVERSATION });
  await idle.start();

  const first = current(idle.view).stepsByMessage;
  expect(first.size).toBe(0);
  expect(current(idle.view).loading).toBe(false);

  await idle.update({ evolu: null, conversationId: CONVERSATION });
  expect(current(idle.view).stepsByMessage).toBe(first);

  await idle.unmount();
});

test("a null conversation shows nothing even when rows exist", async () => {
  const { evolu } = createFakeEvolu([toolRow()]);
  const view = mount({ evolu, conversationId: null });
  await view.start();

  expect(current(view.view).stepsByMessage.size).toBe(0);

  await view.unmount();
});

test("only rows for this conversation are grouped", async () => {
  const { evolu } = createFakeEvolu([
    toolRow({ id: "own", messageId: "message-1" }),
    toolRow({
      id: "elsewhere",
      conversationId: OTHER_CONVERSATION,
      messageId: "message-9"
    })
  ]);
  const view = mount({ evolu, conversationId: CONVERSATION });
  await view.start();

  const steps = current(view.view).stepsByMessage;
  expect([...steps.keys()]).toEqual(["message-1"]);
  expect(steps.get("message-1")?.map((row) => String(row.id))).toEqual(["own"]);

  await view.unmount();
});

test("a live update re-renders with the new status", async () => {
  const { evolu, state } = createFakeEvolu([toolRow({ status: "running" })]);
  const view = mount({ evolu, conversationId: CONVERSATION });
  await view.start();
  expect(current(view.view).stepsByMessage.get("message-1")?.[0]?.status).toBe("running");

  await act(async () => {
    setRows(state, [toolRow({ status: "completed", output: '"done"' })]);
  });

  expect(current(view.view).stepsByMessage.get("message-1")?.[0]?.status).toBe("completed");

  await view.unmount();
});

test("switching conversation shows only the new conversation's steps", async () => {
  const { evolu } = createFakeEvolu([
    toolRow({ id: "a-step", conversationId: CONVERSATION, messageId: "message-1" }),
    toolRow({ id: "b-step", conversationId: OTHER_CONVERSATION, messageId: "message-2" })
  ]);
  const view = mount({ evolu, conversationId: CONVERSATION });
  await view.start();

  await view.update({ evolu, conversationId: OTHER_CONVERSATION });

  const steps = current(view.view).stepsByMessage;
  expect([...steps.keys()]).toEqual(["message-2"]);
  expect(steps.get("message-2")?.map((row) => String(row.id))).toEqual(["b-step"]);

  await view.unmount();
});

test("a conversation with no rows yet keeps the same empty map across a switch", async () => {
  const { evolu } = createFakeEvolu([]);
  const view = mount({ evolu, conversationId: CONVERSATION });
  await view.start();
  const beforeSwitch = current(view.view).stepsByMessage;

  await view.update({ evolu, conversationId: OTHER_CONVERSATION });

  expect(beforeSwitch.size).toBe(0);
  expect(current(view.view).stepsByMessage).toBe(beforeSwitch);

  await view.unmount();
});

test("loading is true until the first load settles", async () => {
  const gate = deferred();
  const { evolu, state } = createFakeEvolu([toolRow()]);
  state.gate = gate.promise;

  const view = mount({ evolu, conversationId: CONVERSATION });
  await view.start();
  expect(current(view.view).loading).toBe(true);

  await act(async () => {
    gate.release();
  });
  await settle();

  expect(current(view.view).loading).toBe(false);
  expect(
    current(view.view)
      .stepsByMessage.get("message-1")
      ?.map((row) => String(row.id))
  ).toEqual(["tool-1"]);

  await view.unmount();
});

test("unmount releases the Evolu subscription", async () => {
  const { evolu, state } = createFakeEvolu([toolRow()]);
  const view = mount({ evolu, conversationId: CONVERSATION });
  await view.start();
  expect(state.subscriptions).toBeGreaterThan(0);
  expect(state.listeners.size).toBeGreaterThan(0);

  await view.unmount();

  expect(state.listeners.size).toBe(0);
  expect(state.unsubscribed).toBe(state.subscriptions);
});

test("swapping the Evolu instance disposes the old repository", async () => {
  const first = createFakeEvolu([toolRow({ id: "first" })]);
  const second = createFakeEvolu([toolRow({ id: "second" })]);
  const view = mount({ evolu: first.evolu, conversationId: CONVERSATION });
  await view.start();
  expect(String(current(view.view).stepsByMessage.get("message-1")?.[0]?.id)).toBe("first");

  await view.update({ evolu: second.evolu, conversationId: CONVERSATION });

  expect(first.state.listeners.size).toBe(0);
  expect(String(current(view.view).stepsByMessage.get("message-1")?.[0]?.id)).toBe("second");

  await view.unmount();
  expect(second.state.listeners.size).toBe(0);
});

test("a rejected load leaves an empty map and clears loading", async () => {
  const { evolu, state } = createFakeEvolu([toolRow()]);
  state.failLoad = true;

  const view = mount({ evolu, conversationId: CONVERSATION });
  await view.start();

  expect(current(view.view).loading).toBe(false);
  expect(current(view.view).stepsByMessage.size).toBe(0);

  await view.unmount();
});

test("rows whose turn is not stored are returned as orphans, not grouped", async () => {
  const { evolu } = createFakeEvolu([
    toolRow({ id: "orphan-1", messageId: null }),
    toolRow({ id: "own-1", messageId: "message-1" })
  ]);
  const mounted = mount({ evolu, conversationId: CONVERSATION });
  await mounted.start();

  const result = current(mounted.view);
  expect([...result.stepsByMessage.keys()]).toEqual(["message-1"]);
  expect(result.orphans.map((row) => String(row.id))).toEqual(["orphan-1"]);

  await mounted.unmount();
});
