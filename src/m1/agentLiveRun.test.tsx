import { expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { AGENT_MESSAGE_CHANNEL, AGENT_TOOL_CHANNEL, agentMessageRowId } from "./evoluAgent";
import {
  EMPTY_AGENT_RUN,
  parseAgentRunEvent,
  reduceAgentRun,
  useAgentLiveRun,
  type AgentLiveRunState,
  type AgentRunEvent
} from "./agentLiveRun";
import type { AgentEventSource } from "./useAgentHistory";

const CONVERSATION_ID = "conversation-a";
const OTHER_CONVERSATION_ID = "conversation-b";
const MESSAGE_ID = "msg_0123456789abcdef";
const TOOL_CALL_ID = "call-1";
const STARTED_AT = "2026-12-01T10:00:00.000Z";
const SENT_AT = "2026-12-01T10:00:01.000Z";
const NOW = 1_000_000;
/** The session a turn is watching, and a session a start replaced. */
const SESSION_ID = "ses_watched";
const REPLACED_SESSION_ID = "ses_replaced";

const DELTA_CHANNEL = "agent://delta";
const THINKING_CHANNEL = "agent://thinking";
const PERMISSION_CHANNEL = "agent://permission";
const SETTLED_CHANNEL = "agent://settled";
const ERROR_CHANNEL = "agent://error";
const RUN_CHANNELS = [
  DELTA_CHANNEL,
  THINKING_CHANNEL,
  AGENT_MESSAGE_CHANNEL,
  AGENT_TOOL_CHANNEL,
  PERMISSION_CHANNEL,
  SETTLED_CHANNEL,
  ERROR_CHANNEL
];

type LiveRun = AgentLiveRunState & {
  reset(): void;
  watchSession(sessionId: string | null): void;
};

interface Subscription {
  readonly channel: string;
  readonly handler: (payload: unknown) => void;
  detached: boolean;
}

function createSource(options: { failOn?: string } = {}): {
  source: AgentEventSource;
  subscriptions: Subscription[];
  channels: string[];
} {
  const subscriptions: Subscription[] = [];
  const channels: string[] = [];

  const source: AgentEventSource = {
    async listen(channel, handler) {
      channels.push(channel);
      if (channel === options.failOn) throw new Error("listen failed");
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

function deltaPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { conversationId: CONVERSATION_ID, text: "Hel", ...overrides };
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

function permissionPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conversationId: CONVERSATION_ID,
    requestId: "request-1",
    toolName: "bash",
    summary: "Run ls in the workspace",
    timeoutMs: 12_000,
    deviceTool: false,
    canRemember: false,
    ...overrides
  };
}

function settledPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { conversationId: CONVERSATION_ID, sessionId: SESSION_ID, aborted: false, ...overrides };
}

function errorPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conversationId: CONVERSATION_ID,
    sessionId: SESSION_ID,
    code: "agent-failed",
    message: "The agent stopped.",
    ...overrides
  };
}

const DELTA: AgentRunEvent = { kind: "delta", conversationId: CONVERSATION_ID, text: "Hel" };
const ASSISTANT: AgentRunEvent = {
  kind: "message",
  conversationId: CONVERSATION_ID,
  messageId: MESSAGE_ID,
  role: "assistant",
  text: "The file says so.",
  createdAt: SENT_AT
};
const PERMISSION: AgentRunEvent = {
  kind: "permission",
  conversationId: CONVERSATION_ID,
  requestId: "request-1",
  toolName: "bash",
  summary: "Run ls in the workspace",
  timeoutMs: 12_000,
  deviceTool: false,
  canRemember: false,
  remote: false
};
const SETTLED: AgentRunEvent = {
  kind: "settled",
  conversationId: CONVERSATION_ID,
  sessionId: SESSION_ID,
  aborted: false
};
const ERROR: AgentRunEvent = {
  kind: "error",
  conversationId: CONVERSATION_ID,
  sessionId: SESSION_ID,
  code: "agent-failed",
  message: "The agent stopped."
};

test("a delta appends to the live text", () => {
  const once = reduceAgentRun(EMPTY_AGENT_RUN, DELTA, NOW);
  const twice = reduceAgentRun(once, { ...DELTA, text: "lo" }, NOW);

  expect(once.liveText).toBe("Hel");
  expect(twice.liveText).toBe("Hello");
});

test("an empty delta returns the same state", () => {
  const state = reduceAgentRun(EMPTY_AGENT_RUN, DELTA, NOW);
  expect(reduceAgentRun(state, { ...DELTA, text: "" }, NOW)).toBe(state);
});

test("thinking deltas build one part until it is ended", () => {
  const started = reduceAgentRun(
    EMPTY_AGENT_RUN,
    { kind: "thinking", conversationId: CONVERSATION_ID, index: 0, phase: "start", text: "" },
    NOW
  );
  const grown = reduceAgentRun(
    started,
    { kind: "thinking", conversationId: CONVERSATION_ID, index: 0, phase: "delta", text: "Plan." },
    NOW
  );
  const ended = reduceAgentRun(
    grown,
    { kind: "thinking", conversationId: CONVERSATION_ID, index: 0, phase: "end", text: "" },
    NOW + 2_000
  );

  expect(ended.thinking).toHaveLength(1);
  expect(ended.thinking[0]?.text).toBe("Plan.");
  expect(ended.thinking[0]?.endedAt).not.toBeNull();
});

test("thinking after an ended part starts a separate part", () => {
  const first = reduceAgentRun(
    EMPTY_AGENT_RUN,
    { kind: "thinking", conversationId: CONVERSATION_ID, index: 0, phase: "delta", text: "First." },
    NOW
  );
  const closed = reduceAgentRun(
    first,
    { kind: "thinking", conversationId: CONVERSATION_ID, index: 0, phase: "end", text: "" },
    NOW
  );
  const second = reduceAgentRun(
    closed,
    {
      kind: "thinking",
      conversationId: CONVERSATION_ID,
      index: 1,
      phase: "delta",
      text: "Second."
    },
    NOW
  );

  expect(second.thinking.map((part) => part.text)).toEqual(["First.", "Second."]);
  expect(second.thinking[1]?.endedAt).toBeNull();
});

test("settling closes an open thinking part", () => {
  const open = reduceAgentRun(
    EMPTY_AGENT_RUN,
    { kind: "thinking", conversationId: CONVERSATION_ID, index: 0, phase: "delta", text: "Half." },
    NOW
  );

  const settled = reduceAgentRun(open, SETTLED, NOW + 1_500);

  expect(settled.thinking[0]?.endedAt).toBe(new Date(NOW + 1_500).toISOString());
});

test("an assistant message carries the thinking the runtime sent", () => {
  const thinking = [{ text: "Plan.", startedAt: STARTED_AT, endedAt: SENT_AT }];

  const next = reduceAgentRun(EMPTY_AGENT_RUN, { ...ASSISTANT, thinking }, NOW);

  expect(next.thinking).toEqual(thinking);
});

test("a thinking frame without a valid phase or index is ignored", () => {
  expect(
    parseAgentRunEvent(THINKING_CHANNEL, {
      conversationId: CONVERSATION_ID,
      index: 0,
      phase: "middle",
      text: ""
    })
  ).toBeNull();
  expect(
    parseAgentRunEvent(THINKING_CHANNEL, {
      conversationId: CONVERSATION_ID,
      index: -1,
      phase: "delta",
      text: "x"
    })
  ).toBeNull();
});

test("an assistant message replaces the live text, sets the message id and clears the error", () => {
  const errored = reduceAgentRun({ ...EMPTY_AGENT_RUN, liveText: "partial" }, ERROR, NOW);

  const next = reduceAgentRun(errored, ASSISTANT, NOW);

  expect(next.liveText).toBe("The file says so.");
  // The id is the row id the writer stores, not the Pi message id it arrived
  // under: the transcript compares it with Evolu's rows.
  expect(next.activeMessageId).toBe(agentMessageRowId(CONVERSATION_ID, MESSAGE_ID));
  expect(next.error).toBeNull();
});

test("the message id is the row id the writer derives", () => {
  const next = reduceAgentRun(EMPTY_AGENT_RUN, ASSISTANT, NOW);

  expect(next.activeMessageId).toBe(agentMessageRowId(CONVERSATION_ID, MESSAGE_ID));
  expect(next.activeMessageId).not.toBe(MESSAGE_ID);
});

test("a non-assistant message is ignored and keeps the same identity", () => {
  const state = reduceAgentRun(EMPTY_AGENT_RUN, DELTA, NOW);
  const user: AgentRunEvent = { ...ASSISTANT, role: "user", text: "hello" };

  expect(reduceAgentRun(state, user, NOW)).toBe(state);
});

test("a tool event is ignored by the live reducer and keeps the same identity", () => {
  const state = reduceAgentRun(EMPTY_AGENT_RUN, DELTA, NOW);
  const tool: AgentRunEvent = {
    kind: "tool",
    conversationId: CONVERSATION_ID,
    toolCallId: TOOL_CALL_ID,
    messageId: MESSAGE_ID,
    name: "read",
    status: "completed",
    input: null,
    output: "ok",
    startedAt: STARTED_AT
  };

  expect(reduceAgentRun(state, tool, NOW)).toBe(state);
});

test("a permission sets its expiry from now and a second one replaces the first", () => {
  const first = reduceAgentRun(EMPTY_AGENT_RUN, PERMISSION, NOW);
  expect(first.permission).toEqual({
    requestId: "request-1",
    toolName: "bash",
    summary: "Run ls in the workspace",
    expiresAt: NOW + 12_000,
    deviceTool: false,
    canRemember: false,
    remote: false
  });

  const second = reduceAgentRun(
    first,
    { ...PERMISSION, requestId: "request-2", timeoutMs: 5_000 },
    NOW + 1_000
  );
  expect(second.permission).toEqual({
    requestId: "request-2",
    toolName: "bash",
    summary: "Run ls in the workspace",
    expiresAt: NOW + 6_000,
    deviceTool: false,
    canRemember: false,
    remote: false
  });
});

test("settled sets the flags, clears the permission and keeps the live text", () => {
  const pending = reduceAgentRun(reduceAgentRun(EMPTY_AGENT_RUN, DELTA, NOW), PERMISSION, NOW);

  const next = reduceAgentRun(pending, { ...SETTLED, aborted: true }, NOW);

  expect(next.settled).toBe(true);
  expect(next.aborted).toBe(true);
  expect(next.permission).toBeNull();
  // Evolu's row lands after the final frame: the text must survive until then.
  expect(next.liveText).toBe("Hel");
});

test("an error sets the error, clears the permission and keeps the live text", () => {
  const pending = reduceAgentRun(reduceAgentRun(EMPTY_AGENT_RUN, DELTA, NOW), PERMISSION, NOW);

  const next = reduceAgentRun(pending, ERROR, NOW);

  expect(next.error).toEqual({ code: "agent-failed", message: "The agent stopped." });
  expect(next.permission).toBeNull();
  expect(next.liveText).toBe("Hel");
});

test("a valid payload on each channel parses to its event", () => {
  expect(parseAgentRunEvent(DELTA_CHANNEL, deltaPayload())).toEqual(DELTA);
  expect(parseAgentRunEvent(AGENT_MESSAGE_CHANNEL, messagePayload())).toEqual(ASSISTANT);
  expect(parseAgentRunEvent(AGENT_TOOL_CHANNEL, toolPayload())).toEqual({
    kind: "tool",
    conversationId: CONVERSATION_ID,
    toolCallId: TOOL_CALL_ID,
    messageId: MESSAGE_ID,
    name: "read",
    status: "running",
    input: { path: "notes/today.md" },
    output: null,
    startedAt: STARTED_AT
  });
  expect(parseAgentRunEvent(PERMISSION_CHANNEL, permissionPayload())).toEqual(PERMISSION);
  expect(parseAgentRunEvent(SETTLED_CHANNEL, settledPayload())).toEqual(SETTLED);
  expect(parseAgentRunEvent(ERROR_CHANNEL, errorPayload())).toEqual(ERROR);
});

test("an empty delta text is a valid frame", () => {
  expect(parseAgentRunEvent(DELTA_CHANNEL, deltaPayload({ text: "" }))).toEqual({
    ...DELTA,
    text: ""
  });
});

test("an unknown channel and a payload for the wrong channel parse to null", () => {
  expect(parseAgentRunEvent("agent://unknown", deltaPayload())).toBeNull();
  expect(parseAgentRunEvent(DELTA_CHANNEL, settledPayload())).toBeNull();
  expect(parseAgentRunEvent(SETTLED_CHANNEL, deltaPayload())).toBeNull();
});

test("a malformed delta is refused", () => {
  expect(parseAgentRunEvent(DELTA_CHANNEL, null)).toBeNull();
  expect(parseAgentRunEvent(DELTA_CHANNEL, [])).toBeNull();
  expect(parseAgentRunEvent(DELTA_CHANNEL, deltaPayload({ conversationId: "" }))).toBeNull();
  expect(parseAgentRunEvent(DELTA_CHANNEL, deltaPayload({ text: 3 }))).toBeNull();
  expect(parseAgentRunEvent(DELTA_CHANNEL, deltaPayload({ text: undefined }))).toBeNull();
});

test("a malformed message is refused by the history bridge's shape check", () => {
  expect(parseAgentRunEvent(AGENT_MESSAGE_CHANNEL, messagePayload({ messageId: "" }))).toBeNull();
  expect(parseAgentRunEvent(AGENT_MESSAGE_CHANNEL, messagePayload({ text: null }))).toBeNull();
  expect(
    parseAgentRunEvent(AGENT_MESSAGE_CHANNEL, messagePayload({ createdAt: "2026-12-01T10:00:01Z" }))
  ).toBeNull();
});

test("a tool status outside the schema union is refused", () => {
  expect(parseAgentRunEvent(AGENT_TOOL_CHANNEL, toolPayload({ status: "paused" }))).toBeNull();
  expect(parseAgentRunEvent(AGENT_TOOL_CHANNEL, toolPayload({ status: "" }))).toBeNull();
  expect(parseAgentRunEvent(AGENT_TOOL_CHANNEL, toolPayload({ status: "denied" }))).toMatchObject({
    kind: "tool",
    status: "denied"
  });
});

test("a malformed tool card is refused", () => {
  const withoutInput = toolPayload();
  delete withoutInput.input;

  expect(parseAgentRunEvent(AGENT_TOOL_CHANNEL, withoutInput)).toBeNull();
  expect(parseAgentRunEvent(AGENT_TOOL_CHANNEL, toolPayload({ toolCallId: "" }))).toBeNull();
  expect(parseAgentRunEvent(AGENT_TOOL_CHANNEL, toolPayload({ startedAt: null }))).toBeNull();
});

test("a permission must carry a positive finite timeout and non-blank fields", () => {
  for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "12000", null]) {
    expect(parseAgentRunEvent(PERMISSION_CHANNEL, permissionPayload({ timeoutMs }))).toBeNull();
  }
  expect(parseAgentRunEvent(PERMISSION_CHANNEL, permissionPayload({ requestId: "" }))).toBeNull();
  expect(parseAgentRunEvent(PERMISSION_CHANNEL, permissionPayload({ toolName: " " }))).toBeNull();
  expect(
    parseAgentRunEvent(PERMISSION_CHANNEL, permissionPayload({ summary: undefined }))
  ).toBeNull();
});

test("a permission needs an explicit device-tool flag", () => {
  for (const deviceTool of [undefined, null, "true", 1]) {
    expect(parseAgentRunEvent(PERMISSION_CHANNEL, permissionPayload({ deviceTool }))).toBeNull();
  }
  expect(
    parseAgentRunEvent(PERMISSION_CHANNEL, permissionPayload({ deviceTool: true }))
  ).toMatchObject({ kind: "permission", deviceTool: true });
  expect(
    parseAgentRunEvent(PERMISSION_CHANNEL, permissionPayload({ deviceTool: false }))
  ).toMatchObject({ kind: "permission", deviceTool: false });
});

test("a remote alias marks the card as remote and is bounded", () => {
  const parsed = parseAgentRunEvent(
    PERMISSION_CHANNEL,
    permissionPayload({ remoteAlias: "studio" })
  );
  expect(parsed).toMatchObject({ kind: "permission", remote: true, remoteAlias: "studio" });
  expect(
    parseAgentRunEvent(PERMISSION_CHANNEL, permissionPayload({ remoteAlias: "x".repeat(129) }))
  ).toBeNull();
});

test("canRemember is a boolean when present and defaults to false", () => {
  // A payload from an older runtime carries no flag and must not gain one.
  expect(parseAgentRunEvent(PERMISSION_CHANNEL, permissionPayload())).toMatchObject({
    kind: "permission",
    canRemember: false
  });
  expect(
    parseAgentRunEvent(PERMISSION_CHANNEL, permissionPayload({ canRemember: true }))
  ).toMatchObject({ kind: "permission", canRemember: true });
  for (const canRemember of [null, "true", 1]) {
    expect(parseAgentRunEvent(PERMISSION_CHANNEL, permissionPayload({ canRemember }))).toBeNull();
  }
});

test("settled needs a boolean aborted flag and the session that ended", () => {
  expect(parseAgentRunEvent(SETTLED_CHANNEL, settledPayload({ aborted: true }))).toEqual({
    ...SETTLED,
    aborted: true
  });
  expect(parseAgentRunEvent(SETTLED_CHANNEL, settledPayload({ aborted: "yes" }))).toBeNull();
  // A settle that names no session cannot be matched against the one the turn
  // is watching, so it is not a run event at all.
  expect(parseAgentRunEvent(SETTLED_CHANNEL, { conversationId: CONVERSATION_ID })).toBeNull();
  expect(parseAgentRunEvent(SETTLED_CHANNEL, settledPayload({ sessionId: "" }))).toBeNull();
  expect(parseAgentRunEvent(SETTLED_CHANNEL, settledPayload({ sessionId: undefined }))).toBeNull();
});

test("an error needs a non-blank code, message and session", () => {
  expect(parseAgentRunEvent(ERROR_CHANNEL, errorPayload({ code: "" }))).toBeNull();
  expect(parseAgentRunEvent(ERROR_CHANNEL, errorPayload({ message: "  " }))).toBeNull();
  expect(parseAgentRunEvent(ERROR_CHANNEL, errorPayload({ message: undefined }))).toBeNull();
  // A failure that names no session cannot be matched against the one the turn
  // is watching, so it is not a run event at all.
  expect(parseAgentRunEvent(ERROR_CHANNEL, { conversationId: CONVERSATION_ID })).toBeNull();
  expect(parseAgentRunEvent(ERROR_CHANNEL, errorPayload({ sessionId: "" }))).toBeNull();
  expect(parseAgentRunEvent(ERROR_CHANNEL, errorPayload({ sessionId: undefined }))).toBeNull();
  expect(parseAgentRunEvent(ERROR_CHANNEL, errorPayload())).toEqual(ERROR);
});

function Harness(props: {
  record: LiveRun[];
  conversationId: string | null;
  native: boolean;
  source: AgentEventSource;
  now?: () => number;
}) {
  const { record, ...options } = props;
  record.push(useAgentLiveRun(options));
  return null;
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
  });
}

function latestOf(record: readonly LiveRun[]): LiveRun {
  const latest = record[record.length - 1];
  if (latest === undefined) throw new Error("the hook has not rendered");
  return latest;
}

test("the hook subscribes to all six channels in order and folds their events", async () => {
  const { source, subscriptions, channels } = createSource();
  const record: LiveRun[] = [];
  let renderer: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <Harness record={record} conversationId={CONVERSATION_ID} native={true} source={source} />
    );
  });
  await settle();

  expect(channels).toEqual(RUN_CHANNELS);

  act(() => {
    emit(subscriptions, DELTA_CHANNEL, deltaPayload());
    emit(subscriptions, DELTA_CHANNEL, deltaPayload({ text: "lo" }));
  });
  expect(latestOf(record).liveText).toBe("Hello");

  act(() => {
    emit(subscriptions, PERMISSION_CHANNEL, permissionPayload());
  });
  expect(latestOf(record).permission?.requestId).toBe("request-1");

  act(() => {
    emit(subscriptions, AGENT_MESSAGE_CHANNEL, messagePayload());
  });
  expect(latestOf(record)).toMatchObject({
    liveText: "The file says so.",
    activeMessageId: agentMessageRowId(CONVERSATION_ID, MESSAGE_ID)
  });

  act(() => {
    emit(subscriptions, SETTLED_CHANNEL, settledPayload());
  });
  expect(latestOf(record)).toMatchObject({ settled: true, aborted: false, permission: null });

  await act(async () => {
    renderer!.unmount();
  });
});

test("another conversation's events are ignored", async () => {
  const { source, subscriptions } = createSource();
  const record: LiveRun[] = [];
  let renderer: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <Harness record={record} conversationId={CONVERSATION_ID} native={true} source={source} />
    );
  });
  await settle();

  act(() => {
    emit(subscriptions, DELTA_CHANNEL, deltaPayload({ conversationId: OTHER_CONVERSATION_ID }));
    emit(
      subscriptions,
      PERMISSION_CHANNEL,
      permissionPayload({ conversationId: OTHER_CONVERSATION_ID })
    );
    emit(subscriptions, ERROR_CHANNEL, errorPayload({ conversationId: OTHER_CONVERSATION_ID }));
  });

  expect(latestOf(record)).toEqual({
    ...EMPTY_AGENT_RUN,
    reset: latestOf(record).reset,
    watchSession: latestOf(record).watchSession
  });

  await act(async () => {
    renderer!.unmount();
  });
});

test("an ignored event returns the same object, so the chat does not re-render", async () => {
  const { source, subscriptions } = createSource();
  const record: LiveRun[] = [];
  let renderer: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <Harness record={record} conversationId={CONVERSATION_ID} native={true} source={source} />
    );
  });
  await settle();

  act(() => {
    emit(subscriptions, DELTA_CHANNEL, deltaPayload());
  });
  const before = latestOf(record);
  const rendersBefore = record.length;

  act(() => {
    emit(subscriptions, AGENT_TOOL_CHANNEL, toolPayload());
    emit(subscriptions, AGENT_MESSAGE_CHANNEL, messagePayload({ role: "user" }));
    emit(subscriptions, DELTA_CHANNEL, deltaPayload({ conversationId: OTHER_CONVERSATION_ID }));
    emit(subscriptions, DELTA_CHANNEL, deltaPayload({ text: "" }));
  });

  expect(latestOf(record)).toBe(before);
  expect(record.length).toBe(rendersBefore);

  await act(async () => {
    renderer!.unmount();
  });
});

test("reset clears the turn and keeps the subscription", async () => {
  const { source, subscriptions } = createSource();
  const record: LiveRun[] = [];
  let renderer: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <Harness record={record} conversationId={CONVERSATION_ID} native={true} source={source} />
    );
  });
  await settle();

  act(() => {
    emit(subscriptions, DELTA_CHANNEL, deltaPayload());
    emit(subscriptions, PERMISSION_CHANNEL, permissionPayload());
    emit(subscriptions, ERROR_CHANNEL, errorPayload());
    emit(subscriptions, SETTLED_CHANNEL, settledPayload({ aborted: true }));
  });
  expect(latestOf(record).settled).toBe(true);

  act(() => {
    latestOf(record).reset();
  });

  expect(latestOf(record)).toEqual({
    ...EMPTY_AGENT_RUN,
    reset: latestOf(record).reset,
    watchSession: latestOf(record).watchSession
  });
  expect(subscriptions.some((subscription) => subscription.detached)).toBe(false);

  act(() => {
    emit(subscriptions, DELTA_CHANNEL, deltaPayload({ text: "Again" }));
  });
  expect(latestOf(record).liveText).toBe("Again");

  await act(async () => {
    renderer!.unmount();
  });
});

test("unmount detaches every listener", async () => {
  const { source, subscriptions } = createSource();
  const record: LiveRun[] = [];
  let renderer: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <Harness record={record} conversationId={CONVERSATION_ID} native={true} source={source} />
    );
  });
  await settle();
  expect(subscriptions).toHaveLength(RUN_CHANNELS.length);

  await act(async () => {
    renderer!.unmount();
  });

  expect(subscriptions.every((subscription) => subscription.detached)).toBe(true);
});

test("a conversation switch detaches the old listeners and starts from an empty turn", async () => {
  const { source, subscriptions, channels } = createSource();
  const record: LiveRun[] = [];
  let renderer: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <Harness record={record} conversationId={CONVERSATION_ID} native={true} source={source} />
    );
  });
  await settle();
  const first = [...subscriptions];
  act(() => {
    emit(subscriptions, DELTA_CHANNEL, deltaPayload());
  });
  expect(latestOf(record).liveText).toBe("Hel");

  await act(async () => {
    renderer!.update(
      <Harness
        record={record}
        conversationId={OTHER_CONVERSATION_ID}
        native={true}
        source={source}
      />
    );
  });
  await settle();

  expect(first.every((subscription) => subscription.detached)).toBe(true);
  expect(channels).toHaveLength(RUN_CHANNELS.length * 2);
  expect(latestOf(record)).toEqual({
    ...EMPTY_AGENT_RUN,
    reset: latestOf(record).reset,
    watchSession: latestOf(record).watchSession
  });

  const live = subscriptions.filter((subscription) => !subscription.detached);
  act(() => {
    emit(live, DELTA_CHANNEL, deltaPayload({ conversationId: CONVERSATION_ID }));
    emit(live, DELTA_CHANNEL, deltaPayload({ conversationId: OTHER_CONVERSATION_ID, text: "Yo" }));
  });
  expect(latestOf(record).liveText).toBe("Yo");

  await act(async () => {
    renderer!.unmount();
  });
});

test("a settle from the session a start replaced is not this turn's end", async () => {
  const { source, subscriptions } = createSource();
  const record: LiveRun[] = [];
  let renderer: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <Harness record={record} conversationId={CONVERSATION_ID} native={true} source={source} />
    );
  });
  await settle();

  act(() => {
    emit(subscriptions, DELTA_CHANNEL, deltaPayload());
    // The start that replaced the session named the one now answering.
    latestOf(record).watchSession(SESSION_ID);
  });
  const before = latestOf(record);

  act(() => {
    // The replaced session's run unwinds after the replacement was prompted.
    emit(
      subscriptions,
      SETTLED_CHANNEL,
      settledPayload({ sessionId: REPLACED_SESSION_ID, aborted: true })
    );
  });
  // Same object: the turn did not settle, so nothing re-rendered and the reply
  // keeps streaming.
  expect(latestOf(record)).toBe(before);
  expect(latestOf(record).settled).toBe(false);

  act(() => {
    emit(subscriptions, DELTA_CHANNEL, deltaPayload({ text: "lo" }));
  });
  expect(latestOf(record).liveText).toBe("Hello");

  act(() => {
    // Its own session's settle is still the end of the turn.
    emit(subscriptions, SETTLED_CHANNEL, settledPayload({ sessionId: SESSION_ID }));
  });
  expect(latestOf(record)).toMatchObject({ settled: true, aborted: false });

  await act(async () => {
    renderer!.unmount();
  });
});

test("a failure from the session a start replaced is not this turn's end", async () => {
  const { source, subscriptions } = createSource();
  const record: LiveRun[] = [];
  let renderer: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <Harness record={record} conversationId={CONVERSATION_ID} native={true} source={source} />
    );
  });
  await settle();

  act(() => {
    emit(subscriptions, DELTA_CHANNEL, deltaPayload());
    // The start that replaced the session named the one now answering.
    latestOf(record).watchSession(SESSION_ID);
  });
  const before = latestOf(record);

  act(() => {
    // The replaced session's run unwinds with a provider failure after the
    // replacement was prompted. It names that session, not this one.
    emit(subscriptions, ERROR_CHANNEL, errorPayload({ sessionId: REPLACED_SESSION_ID }));
  });
  // Same object: no failure was recorded, so nothing re-rendered and the reply
  // keeps streaming.
  expect(latestOf(record)).toBe(before);
  expect(latestOf(record).error).toBeNull();

  act(() => {
    emit(subscriptions, DELTA_CHANNEL, deltaPayload({ text: "lo" }));
  });
  expect(latestOf(record).liveText).toBe("Hello");

  act(() => {
    // Its own session's failure is still the end of the turn, and the text it
    // produced is kept.
    emit(subscriptions, ERROR_CHANNEL, errorPayload());
  });
  expect(latestOf(record)).toMatchObject({
    liveText: "Hello",
    error: { code: "agent-failed", message: "The agent stopped." }
  });

  await act(async () => {
    renderer!.unmount();
  });
});

test("a conversation switch forgets which session was watched", async () => {
  const { source, subscriptions } = createSource();
  const record: LiveRun[] = [];
  let renderer: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <Harness record={record} conversationId={CONVERSATION_ID} native={true} source={source} />
    );
  });
  await settle();
  act(() => {
    latestOf(record).watchSession(SESSION_ID);
  });

  await act(async () => {
    renderer!.update(
      <Harness
        record={record}
        conversationId={OTHER_CONVERSATION_ID}
        native={true}
        source={source}
      />
    );
  });
  await settle();

  // The other conversation's session was never named by a start here, so its
  // settle must not be mistaken for the one the previous conversation watched.
  const live = subscriptions.filter((subscription) => !subscription.detached);
  act(() => {
    emit(
      live,
      SETTLED_CHANNEL,
      settledPayload({ conversationId: OTHER_CONVERSATION_ID, sessionId: "ses_other" })
    );
  });
  expect(latestOf(record)).toMatchObject({ settled: true, aborted: false });

  await act(async () => {
    renderer!.unmount();
  });
});

test("a listener that resolves after unmount is detached at once", async () => {
  const resolvers: Array<(unsubscribe: () => void) => void> = [];
  const detached: string[] = [];
  const listened: string[] = [];
  const source: AgentEventSource = {
    listen(channel) {
      listened.push(channel);
      return new Promise((resolve) => {
        resolvers.push((unsubscribe) => resolve(unsubscribe));
      });
    }
  };
  const record: LiveRun[] = [];
  let renderer: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <Harness record={record} conversationId={CONVERSATION_ID} native={true} source={source} />
    );
  });

  await act(async () => {
    renderer!.unmount();
  });

  await act(async () => {
    resolvers[0]!(() => detached.push(DELTA_CHANNEL));
  });
  await settle();

  expect(detached).toEqual([DELTA_CHANNEL]);
  // Nothing after the first channel attaches once the hook is gone.
  expect(listened).toEqual([DELTA_CHANNEL]);
});

test("a failed attach detaches the channels it already holds", async () => {
  const { source, subscriptions, channels } = createSource({ failOn: SETTLED_CHANNEL });
  const record: LiveRun[] = [];
  let renderer: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <Harness record={record} conversationId={CONVERSATION_ID} native={true} source={source} />
    );
  });
  await settle();

  expect(channels).toEqual([
    DELTA_CHANNEL,
    THINKING_CHANNEL,
    AGENT_MESSAGE_CHANNEL,
    AGENT_TOOL_CHANNEL,
    PERMISSION_CHANNEL,
    SETTLED_CHANNEL
  ]);
  expect(subscriptions).toHaveLength(5);
  expect(subscriptions.every((subscription) => subscription.detached)).toBe(true);

  await act(async () => {
    renderer!.unmount();
  });
});

test("the permission countdown uses the injected clock and is not timed by the hook", async () => {
  const { source, subscriptions } = createSource();
  const record: LiveRun[] = [];
  let renderer: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <Harness
        record={record}
        conversationId={CONVERSATION_ID}
        native={true}
        source={source}
        now={() => NOW}
      />
    );
  });
  await settle();

  act(() => {
    emit(subscriptions, PERMISSION_CHANNEL, permissionPayload());
  });

  expect(latestOf(record).permission?.expiresAt).toBe(NOW + 12_000);

  await act(async () => {
    renderer!.unmount();
  });
});

test("off a native shell, without a conversation, nothing subscribes and the state is empty", async () => {
  const web = createSource();
  const webRecord: LiveRun[] = [];
  let webRenderer: ReactTestRenderer;
  await act(async () => {
    webRenderer = create(
      <Harness
        record={webRecord}
        conversationId={CONVERSATION_ID}
        native={false}
        source={web.source}
      />
    );
  });
  await settle();

  const noConversation = createSource();
  const noConversationRecord: LiveRun[] = [];
  let noConversationRenderer: ReactTestRenderer;
  await act(async () => {
    noConversationRenderer = create(
      <Harness
        record={noConversationRecord}
        conversationId={null}
        native={true}
        source={noConversation.source}
      />
    );
  });
  await settle();

  expect(web.channels).toEqual([]);
  expect(noConversation.channels).toEqual([]);
  expect(latestOf(webRecord)).toEqual({
    ...EMPTY_AGENT_RUN,
    reset: latestOf(webRecord).reset,
    watchSession: latestOf(webRecord).watchSession
  });
  expect(latestOf(noConversationRecord)).toEqual({
    ...EMPTY_AGENT_RUN,
    reset: latestOf(noConversationRecord).reset,
    watchSession: latestOf(noConversationRecord).watchSession
  });

  await act(async () => {
    webRenderer!.unmount();
    noConversationRenderer!.unmount();
  });
});
