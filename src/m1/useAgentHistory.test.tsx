import { expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createIdFromString } from "@evolu/common";
import { AGENT_MESSAGE_CHANNEL, AGENT_TOOL_CHANNEL, createEvoluAgentWriter } from "./evoluAgent";
import type { AgentHistoryWriter, AgentMessageEvent, AgentToolEvent } from "./evoluAgent";
import type { M1Evolu } from "./evoluSchema";
import {
  createAgentHistoryBridge,
  parseAgentMessagePayload,
  parseAgentToolPayload,
  useAgentHistory,
  type AgentEventSource
} from "./useAgentHistory";

const CONVERSATION_ID = createIdFromString("test-conversation-agent");
const MESSAGE_ID = "msg_0123456789abcdef";
const TOOL_CALL_ID = "call-1";
const STARTED_AT = "2026-12-01T10:00:00.000Z";
const SENT_AT = "2026-12-01T10:00:01.000Z";
const DEVICE_ID = "device-a";

type Row = Record<string, unknown>;
type Tables = Record<string, Map<string, Row>>;

interface Subscription {
  readonly channel: string;
  readonly handler: (payload: unknown) => void;
  detached: boolean;
}

function createSource(): {
  source: AgentEventSource;
  subscriptions: Subscription[];
  channels: string[];
} {
  const subscriptions: Subscription[] = [];
  const channels: string[] = [];

  const source: AgentEventSource = {
    async listen(channel, handler) {
      channels.push(channel);
      const subscription: Subscription = { channel, handler, detached: false };
      subscriptions.push(subscription);
      return () => {
        subscription.detached = true;
      };
    }
  };

  return { source, subscriptions, channels };
}

function emit(subscriptions: readonly Subscription[], channel: string, payload: unknown): void {
  for (const subscription of subscriptions) {
    if (subscription.channel === channel && !subscription.detached) subscription.handler(payload);
  }
}

function createRecordingWriter(): {
  writer: AgentHistoryWriter;
  messages: AgentMessageEvent[];
  tools: AgentToolEvent[];
} {
  const messages: AgentMessageEvent[] = [];
  const tools: AgentToolEvent[] = [];

  return {
    writer: {
      async writeMessage(event) {
        messages.push(event);
        return true;
      },
      async writeTool(event) {
        tools.push(event);
      }
    },
    messages,
    tools
  };
}

/**
 * Only `upsert` is exercised by the writer: every agent event is an upsert of
 * one row keyed by a derived id.
 */
function createFakeEvolu(): { evolu: M1Evolu; tables: Tables } {
  const tables: Tables = {};

  const evolu = {
    upsert(
      table: string,
      values: Row,
      options?: { onSuccess?: () => void; onError?: (error: unknown) => void }
    ) {
      const rows = (tables[table] ??= new Map());
      rows.set(String(values.id), { ...values });
      options?.onSuccess?.();
      return { id: values.id };
    }
  } as unknown as M1Evolu;

  return { evolu, tables };
}

function messagePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conversationId: CONVERSATION_ID,
    messageId: MESSAGE_ID,
    role: "assistant",
    text: "The file says so.",
    createdAt: SENT_AT,
    ...overrides
  };
}

function toolPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conversationId: CONVERSATION_ID,
    toolCallId: TOOL_CALL_ID,
    messageId: MESSAGE_ID,
    name: "read",
    status: "running",
    input: { path: "notes/today.md" },
    output: null,
    startedAt: STARTED_AT,
    ...overrides
  };
}

/** Lets the parse, the write and the promise callbacks all settle. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test("a payload with the runtime's shape is accepted", () => {
  expect(parseAgentMessagePayload(messagePayload())).toEqual({
    conversationId: CONVERSATION_ID,
    messageId: MESSAGE_ID,
    role: "assistant",
    text: "The file says so.",
    createdAt: SENT_AT
  });

  expect(parseAgentToolPayload(toolPayload())).toEqual({
    conversationId: CONVERSATION_ID,
    toolCallId: TOOL_CALL_ID,
    messageId: MESSAGE_ID,
    name: "read",
    status: "running",
    input: { path: "notes/today.md" },
    output: null,
    startedAt: STARTED_AT
  });
});

test("a tool card without a turn or a result reads as explicit nulls", () => {
  const parsed = parseAgentToolPayload(toolPayload({ messageId: null, output: null }));
  expect(parsed?.messageId).toBeNull();
  expect(parsed?.output).toBeNull();

  // An omitted field is the same "no turn": it must never hash `undefined`.
  const omitted = parseAgentToolPayload(toolPayload({ messageId: undefined }));
  expect(omitted?.messageId).toBeNull();
});

test("a message payload may carry ordered thinking parts", () => {
  const thinking = [
    {
      text: "Read the notes first.",
      startedAt: "2026-12-01T10:00:00.000Z",
      endedAt: "2026-12-01T10:00:02.000Z"
    }
  ];

  expect(parseAgentMessagePayload(messagePayload({ thinking }))?.thinking).toEqual(thinking);
  // Absent stays absent: a runtime that does not send parts writes none.
  expect(parseAgentMessagePayload(messagePayload())).not.toHaveProperty("thinking");
  // A malformed part refuses the payload rather than storing half of it.
  expect(
    parseAgentMessagePayload(messagePayload({ thinking: [{ text: "Half.", startedAt: SENT_AT }] }))
  ).toBeNull();
  expect(parseAgentMessagePayload(messagePayload({ thinking: "Plan." }))).toBeNull();
});

test("malformed message payloads are refused", () => {
  expect(parseAgentMessagePayload(null)).toBeNull();
  expect(parseAgentMessagePayload("text")).toBeNull();
  expect(parseAgentMessagePayload([])).toBeNull();
  expect(parseAgentMessagePayload(messagePayload({ conversationId: "" }))).toBeNull();
  expect(parseAgentMessagePayload(messagePayload({ messageId: undefined }))).toBeNull();
  expect(parseAgentMessagePayload(messagePayload({ role: 3 }))).toBeNull();
  expect(parseAgentMessagePayload(messagePayload({ text: null }))).toBeNull();
  expect(parseAgentMessagePayload(messagePayload({ createdAt: null }))).toBeNull();
});

test("malformed tool payloads are refused", () => {
  expect(parseAgentToolPayload(null)).toBeNull();
  expect(parseAgentToolPayload({})).toBeNull();
  expect(parseAgentToolPayload(toolPayload({ toolCallId: "" }))).toBeNull();
  expect(parseAgentToolPayload(toolPayload({ name: "  " }))).toBeNull();
  expect(parseAgentToolPayload(toolPayload({ status: null }))).toBeNull();
  expect(parseAgentToolPayload(toolPayload({ startedAt: null }))).toBeNull();
  expect(parseAgentToolPayload(toolPayload({ messageId: 42 }))).toBeNull();
  expect(parseAgentToolPayload(toolPayload({ output: 42 }))).toBeNull();

  const withoutInput = toolPayload();
  delete withoutInput.input;
  expect(parseAgentToolPayload(withoutInput)).toBeNull();
});

test("a timestamp must be the exact runtime shape", () => {
  // Valid: the runtime's DateIso form, and one that parses back unchanged.
  expect(parseAgentMessagePayload(messagePayload({ createdAt: SENT_AT }))?.createdAt).toBe(SENT_AT);
  expect(parseAgentToolPayload(toolPayload({ startedAt: STARTED_AT }))?.startedAt).toBe(STARTED_AT);

  // An offset spells the same moment but not the contract shape.
  expect(
    parseAgentMessagePayload(messagePayload({ createdAt: "2026-12-01T12:00:01.000+02:00" }))
  ).toBeNull();
  expect(
    parseAgentToolPayload(toolPayload({ startedAt: "2026-12-01T12:00:00.000+02:00" }))
  ).toBeNull();

  // No milliseconds, and a date that rolls over, are not an instant the
  // runtime could have emitted.
  expect(
    parseAgentMessagePayload(messagePayload({ createdAt: "2026-12-01T10:00:01Z" }))
  ).toBeNull();
  expect(parseAgentToolPayload(toolPayload({ startedAt: "2026-12-01T10:00:00Z" }))).toBeNull();
  expect(
    parseAgentMessagePayload(messagePayload({ createdAt: "2026-02-30T10:00:01.000Z" }))
  ).toBeNull();
  expect(parseAgentToolPayload(toolPayload({ startedAt: "2026-12-01T24:00:00.000Z" }))).toBeNull();
});

test("the bridge subscribes to both channels and drops malformed payloads", async () => {
  const { source, subscriptions, channels } = createSource();
  const { writer, messages, tools } = createRecordingWriter();
  const bridge = createAgentHistoryBridge(writer, source);

  const stop = await bridge.start();
  expect(channels).toEqual([AGENT_MESSAGE_CHANNEL, AGENT_TOOL_CHANNEL]);

  emit(subscriptions, AGENT_MESSAGE_CHANNEL, { role: "assistant" });
  emit(subscriptions, AGENT_TOOL_CHANNEL, "not a card");
  await flush();

  // Nothing reaches the writer, so nothing can reach Evolu.
  expect(messages).toEqual([]);
  expect(tools).toEqual([]);

  stop();
  expect(subscriptions.every((subscription) => subscription.detached)).toBe(true);
});

test("a user turn is ignored and an assistant turn is written", async () => {
  const { source, subscriptions } = createSource();
  const { writer, messages } = createRecordingWriter();
  const bridge = createAgentHistoryBridge(writer, source);

  const stop = await bridge.start();
  // The chat send path already stored this turn; mirroring it would duplicate
  // the row because the writer derives its id from the event.
  emit(subscriptions, AGENT_MESSAGE_CHANNEL, messagePayload({ role: "user", text: "hello" }));
  emit(subscriptions, AGENT_MESSAGE_CHANNEL, messagePayload({ role: "system" }));
  await flush();
  expect(messages).toEqual([]);

  emit(subscriptions, AGENT_MESSAGE_CHANNEL, messagePayload());
  await flush();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({ role: "assistant", text: "The file says so." });

  stop();
});

test("a message event writes one row and a repeat is idempotent", async () => {
  const { source, subscriptions } = createSource();
  const { evolu, tables } = createFakeEvolu();
  const bridge = createAgentHistoryBridge(
    createEvoluAgentWriter(evolu, { deviceId: DEVICE_ID }),
    source
  );

  const stop = await bridge.start();
  emit(subscriptions, AGENT_MESSAGE_CHANNEL, messagePayload());
  await flush();
  emit(subscriptions, AGENT_MESSAGE_CHANNEL, messagePayload());
  await flush();

  const rows = tables.message;
  expect(rows?.size).toBe(1);
  expect([...(rows?.values() ?? [])][0]).toMatchObject({
    conversationId: CONVERSATION_ID,
    role: "assistant",
    text: "The file says so.",
    deviceId: DEVICE_ID
  });

  stop();
});

test("a tool start then its completion updates one card", async () => {
  const { source, subscriptions } = createSource();
  const { evolu, tables } = createFakeEvolu();
  const bridge = createAgentHistoryBridge(
    createEvoluAgentWriter(evolu, { deviceId: DEVICE_ID }),
    source
  );

  const stop = await bridge.start();
  emit(subscriptions, AGENT_TOOL_CHANNEL, toolPayload());
  await flush();
  emit(
    subscriptions,
    AGENT_TOOL_CHANNEL,
    toolPayload({ status: "completed", output: "today: ship it" })
  );
  await flush();

  const rows = tables.toolCall;
  expect(rows?.size).toBe(1);
  const [card] = [...(rows?.values() ?? [])];
  expect(card).toMatchObject({
    name: "read",
    status: "completed",
    startedAt: STARTED_AT
  });
  // Both columns hold JSON text. The completion must keep the arguments the
  // start wrote and store its result, not just flip the status.
  expect(JSON.parse(String(card?.input))).toEqual({ path: "notes/today.md" });
  expect(JSON.parse(String(card?.output))).toBe("today: ship it");

  stop();
});

test("a second start reuses the first pair instead of leaking it", async () => {
  const { source, subscriptions, channels } = createSource();
  const { writer } = createRecordingWriter();
  const bridge = createAgentHistoryBridge(writer, source);

  const first = await bridge.start();
  const second = await bridge.start();

  // One pair of listeners, and either handle detaches exactly that pair.
  expect(channels).toEqual([AGENT_MESSAGE_CHANNEL, AGENT_TOOL_CHANNEL]);
  second();
  expect(subscriptions.every((subscription) => subscription.detached)).toBe(true);
  first();
  expect(subscriptions.every((subscription) => subscription.detached)).toBe(true);

  // Starting after a stop never opens a listener that nothing will close.
  expect(await bridge.start()).toBe(second);
  expect(channels).toHaveLength(2);
});

test("a stopped bridge ignores an event that arrives after cleanup", async () => {
  const { source, subscriptions } = createSource();
  const { writer, messages } = createRecordingWriter();
  const bridge = createAgentHistoryBridge(writer, source);

  const stop = await bridge.start();
  stop();
  // A Tauri unlisten is not a guarantee that a queued callback never runs.
  for (const subscription of subscriptions) {
    subscription.handler(messagePayload());
  }
  await flush();

  expect(messages).toEqual([]);
});

function Harness(props: {
  evolu: M1Evolu | null;
  deviceId: string | null;
  native: boolean;
  source: AgentEventSource;
}) {
  useAgentHistory(props);
  return null;
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
  });
}

test("the hook subscribes on a native shell, and unmount detaches both channels", async () => {
  const { source, subscriptions, channels } = createSource();
  let renderer: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <Harness evolu={createFakeEvolu().evolu} deviceId={DEVICE_ID} native={true} source={source} />
    );
  });
  await settle();

  expect(channels).toEqual([AGENT_MESSAGE_CHANNEL, AGENT_TOOL_CHANNEL]);
  expect(subscriptions.some((subscription) => subscription.detached)).toBe(false);

  await act(async () => {
    renderer!.unmount();
  });

  expect(subscriptions.every((subscription) => subscription.detached)).toBe(true);
});

test("a device swap detaches the old pair before attaching the new one", async () => {
  const { source, subscriptions, channels } = createSource();
  const { evolu } = createFakeEvolu();

  let renderer: ReactTestRenderer;
  await act(async () => {
    renderer = create(<Harness evolu={evolu} deviceId="device-a" native={true} source={source} />);
  });
  await settle();
  const first = [...subscriptions];

  await act(async () => {
    renderer!.update(<Harness evolu={evolu} deviceId="device-b" native={true} source={source} />);
  });
  await settle();

  expect(first.every((subscription) => subscription.detached)).toBe(true);
  expect(channels).toHaveLength(4);
  const second = subscriptions.slice(2);
  expect(second.some((subscription) => subscription.detached)).toBe(false);

  await act(async () => {
    renderer!.unmount();
  });
  expect(second.every((subscription) => subscription.detached)).toBe(true);
});

test("a runtime swap detaches the old subscription and writes through the new one", async () => {
  const { source, subscriptions } = createSource();
  const first = createFakeEvolu();
  const second = createFakeEvolu();

  let renderer: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <Harness evolu={first.evolu} deviceId={DEVICE_ID} native={true} source={source} />
    );
  });
  await settle();
  const firstPair = [...subscriptions];
  expect(firstPair).toHaveLength(2);

  // Same device id, a different Evolu instance: the rows must follow the live
  // runtime, so the effect has to depend on the instance itself.
  await act(async () => {
    renderer!.update(
      <Harness evolu={second.evolu} deviceId={DEVICE_ID} native={true} source={source} />
    );
  });
  await settle();

  expect(firstPair.every((subscription) => subscription.detached)).toBe(true);
  const live = subscriptions.filter((subscription) => !subscription.detached);
  expect(live).toHaveLength(2);

  emit(live, AGENT_MESSAGE_CHANNEL, messagePayload());
  await flush();

  expect(first.tables.message?.size ?? 0).toBe(0);
  expect(second.tables.message?.size).toBe(1);

  await act(async () => {
    renderer!.unmount();
  });
  expect(live.every((subscription) => subscription.detached)).toBe(true);
});

test("native gates the subscription on its own", async () => {
  const { evolu } = createFakeEvolu();

  const native = createSource();
  let nativeRenderer: ReactTestRenderer;
  await act(async () => {
    nativeRenderer = create(
      <Harness evolu={evolu} deviceId={DEVICE_ID} native={true} source={native.source} />
    );
  });
  await settle();
  expect(native.channels).toEqual([AGENT_MESSAGE_CHANNEL, AGENT_TOOL_CHANNEL]);

  // Web is the only realm without the channels: the same runtime and device id
  // must still open nothing.
  const web = createSource();
  let webRenderer: ReactTestRenderer;
  await act(async () => {
    webRenderer = create(
      <Harness evolu={evolu} deviceId={DEVICE_ID} native={false} source={web.source} />
    );
  });
  await settle();
  expect(web.channels).toEqual([]);

  await act(async () => {
    nativeRenderer!.unmount();
    webRenderer!.unmount();
  });
});

test("no subscription is opened without a runtime or without a device id", async () => {
  const noRuntime = createSource();
  let runtimeRenderer: ReactTestRenderer;
  await act(async () => {
    runtimeRenderer = create(
      <Harness evolu={null} deviceId={DEVICE_ID} native={true} source={noRuntime.source} />
    );
  });
  await settle();

  const noDevice = createSource();
  let deviceRenderer: ReactTestRenderer;
  await act(async () => {
    deviceRenderer = create(
      <Harness
        evolu={createFakeEvolu().evolu}
        deviceId="  "
        native={true}
        source={noDevice.source}
      />
    );
  });
  await settle();

  // The Tauri event module is never imported in either state.
  expect(noRuntime.channels).toEqual([]);
  expect(noDevice.channels).toEqual([]);

  await act(async () => {
    runtimeRenderer!.unmount();
    deviceRenderer!.unmount();
  });
});
