import { expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { AGENT_RECEIPT_CHANNEL, parseAgentReceipt, useAgentReceipts } from "./agentReceipts";
import type { AgentEventSource } from "./useAgentHistory";

const CONVERSATION_ID = "conversation-a";
const OTHER_CONVERSATION_ID = "conversation-b";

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

function receiptPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conversationId: CONVERSATION_ID,
    receipt: {
      command: "npm run build",
      cwd: "/work",
      decision: "allow",
      matchedRule: "allow-npm",
      sandboxKind: "seatbelt",
      filesystemOnly: false,
      exitCode: 0,
      durationMs: 42,
      truncated: false,
      cancelled: false,
      ...overrides
    }
  };
}

type ReceiptHook = ReturnType<typeof useAgentReceipts>;

function harness(options: { native?: boolean; conversationId?: string | null } = {}): {
  source: AgentEventSource;
  subscriptions: Subscription[];
  channels: string[];
  latest(): ReceiptHook;
  render(): ReactTestRenderer;
} {
  const created = createSource();
  let latest: ReceiptHook = { receipt: null, dismiss: () => {} };

  function Probe() {
    latest = useAgentReceipts({
      conversationId:
        options.conversationId === undefined ? CONVERSATION_ID : options.conversationId,
      native: options.native ?? true,
      source: created.source
    });
    return null;
  }

  return {
    ...created,
    latest: () => latest,
    render: () => create(<Probe />)
  };
}

test("a receipt payload parses into the row shape", () => {
  expect(parseAgentReceipt(receiptPayload())).toEqual({
    conversationId: CONVERSATION_ID,
    command: "npm run build",
    cwd: "/work",
    decision: "allow",
    matchedRule: "allow-npm",
    sandboxKind: "seatbelt",
    filesystemOnly: false,
    exitCode: 0,
    durationMs: 42,
    truncated: false,
    cancelled: false
  });
});

test("a remote receipt carries the host alias", () => {
  expect(parseAgentReceipt({ ...receiptPayload(), remoteAlias: "studio" })).toMatchObject({
    remoteAlias: "studio"
  });
  expect(parseAgentReceipt({ ...receiptPayload(), remoteAlias: "x".repeat(129) })).toBeNull();
});

test("a denial with no exit code and no rule parses", () => {
  expect(
    parseAgentReceipt(receiptPayload({ decision: "denied", matchedRule: null, exitCode: null }))
  ).toMatchObject({ decision: "denied", matchedRule: null, exitCode: null });
});

test("a payload that is not the promised shape is refused", () => {
  for (const payload of [
    null,
    "receipt",
    {},
    { ...receiptPayload(), conversationId: "" },
    receiptPayload({ command: "  " }),
    receiptPayload({ decision: "perhaps" }),
    receiptPayload({ matchedRule: "" }),
    receiptPayload({ sandboxKind: "" }),
    receiptPayload({ filesystemOnly: "no" }),
    receiptPayload({ exitCode: "zero" }),
    receiptPayload({ durationMs: -1 }),
    receiptPayload({ durationMs: Number.NaN }),
    receiptPayload({ truncated: null }),
    receiptPayload({ cancelled: undefined }),
    { conversationId: CONVERSATION_ID, receipt: null }
  ]) {
    expect(parseAgentReceipt(payload)).toBeNull();
  }
});

test("an overlong field is refused and the bound is exact", () => {
  const commandAtCap = "x".repeat(4096);
  expect(parseAgentReceipt(receiptPayload({ command: commandAtCap }))?.command).toBe(commandAtCap);
  expect(parseAgentReceipt(receiptPayload({ command: "x".repeat(4097) }))).toBeNull();
  expect(parseAgentReceipt(receiptPayload({ cwd: "/".padEnd(4097, "x") }))).toBeNull();
  expect(parseAgentReceipt(receiptPayload({ matchedRule: "r".repeat(257) }))).toBeNull();
  expect(parseAgentReceipt(receiptPayload({ sandboxKind: "s".repeat(257) }))).toBeNull();
});

test("a receipt for this conversation is kept and a newer one replaces it", async () => {
  const probe = harness();
  let root: ReactTestRenderer | null = null;
  await act(async () => {
    root = probe.render();
  });

  expect(probe.channels).toEqual([AGENT_RECEIPT_CHANNEL]);
  await act(async () => {
    emit(probe.subscriptions, AGENT_RECEIPT_CHANNEL, receiptPayload());
  });
  expect(probe.latest().receipt?.command).toBe("npm run build");

  await act(async () => {
    emit(
      probe.subscriptions,
      AGENT_RECEIPT_CHANNEL,
      receiptPayload({ command: "rm -rf /", decision: "denied", exitCode: null })
    );
  });
  expect(probe.latest().receipt?.decision).toBe("denied");
  expect(probe.subscriptions).toHaveLength(1);

  await act(async () => root?.unmount());
});

test("a forwarded daemon receipt is parsed and filtered like a local one", async () => {
  const probe = harness();
  let root: ReactTestRenderer | null = null;
  await act(async () => {
    root = probe.render();
  });

  // The exact shape the daemon forwards, already rewritten to this app
  // conversation, with a decision only a remote approval produces.
  const forwarded = {
    conversationId: CONVERSATION_ID,
    receipt: {
      command: "ls -la",
      cwd: "/home/reader/pilot",
      decision: "askApproved",
      matchedRule: null,
      sandboxKind: "bwrap",
      filesystemOnly: false,
      exitCode: 0,
      durationMs: 12,
      truncated: false,
      cancelled: false
    }
  };
  await act(async () => {
    emit(probe.subscriptions, AGENT_RECEIPT_CHANNEL, forwarded);
  });
  expect(probe.latest().receipt).toMatchObject({
    command: "ls -la",
    decision: "askApproved",
    sandboxKind: "bwrap",
    exitCode: 0
  });

  // The same event for another conversation is still dropped.
  await act(async () => {
    emit(probe.subscriptions, AGENT_RECEIPT_CHANNEL, {
      ...forwarded,
      conversationId: OTHER_CONVERSATION_ID
    });
  });
  expect(probe.latest().receipt?.command).toBe("ls -la");

  await act(async () => probe.latest().dismiss());
  expect(probe.latest().receipt).toBeNull();
  await act(async () => root?.unmount());
});

test("a mode-approved receipt is parsed and keeps its own decision", () => {
  const parsed = parseAgentReceipt({
    conversationId: CONVERSATION_ID,
    receipt: {
      command: "echo hi",
      cwd: "/workspace",
      decision: "modeApproved",
      matchedRule: null,
      sandboxKind: "seatbelt",
      filesystemOnly: false,
      exitCode: 0,
      durationMs: 4,
      truncated: false,
      cancelled: false
    }
  });
  expect(parsed?.decision).toBe("modeApproved");
});

test("another conversation's receipt is dropped and dismiss clears the row", async () => {
  const probe = harness();
  let root: ReactTestRenderer | null = null;
  await act(async () => {
    root = probe.render();
  });
  await act(async () => {
    emit(probe.subscriptions, AGENT_RECEIPT_CHANNEL, {
      ...receiptPayload({ command: "echo other" }),
      conversationId: OTHER_CONVERSATION_ID
    });
  });
  expect(probe.latest().receipt).toBeNull();

  await act(async () => {
    emit(probe.subscriptions, AGENT_RECEIPT_CHANNEL, receiptPayload());
  });
  expect(probe.latest().receipt).not.toBeNull();
  await act(async () => probe.latest().dismiss());
  expect(probe.latest().receipt).toBeNull();

  await act(async () => root?.unmount());
});

test("off a native shell, or with no conversation, nothing subscribes", async () => {
  for (const options of [{ native: false }, { conversationId: null }]) {
    const probe = harness(options);
    let root: ReactTestRenderer | null = null;
    await act(async () => {
      root = probe.render();
    });
    expect(probe.channels).toEqual([]);
    expect(probe.latest().receipt).toBeNull();
    await act(async () => root?.unmount());
  }
});
