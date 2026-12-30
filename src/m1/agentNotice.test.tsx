import { expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { AGENT_NOTICE_CHANNEL, parseAgentNotice, useAgentNotice } from "./agentNotice";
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

function noticePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conversationId: CONVERSATION_ID,
    message: "Bash is unavailable: no sandbox backend is available",
    level: "warning",
    ...overrides
  };
}

type NoticeHook = ReturnType<typeof useAgentNotice>;

function harness(options: { native?: boolean; conversationId?: string | null } = {}): {
  source: AgentEventSource;
  subscriptions: Subscription[];
  channels: string[];
  latest(): NoticeHook;
  render(): ReactTestRenderer;
} {
  const created = createSource();
  let latest: NoticeHook = { notice: null, dismiss: () => {} };

  function Probe() {
    latest = useAgentNotice({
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

test("a notice payload parses into the banner shape", () => {
  expect(parseAgentNotice(noticePayload())).toEqual({
    conversationId: CONVERSATION_ID,
    message: "Bash is unavailable: no sandbox backend is available",
    level: "warning"
  });
});

test("a payload that is not the promised shape is refused", () => {
  for (const payload of [
    null,
    "notice",
    {},
    noticePayload({ conversationId: "" }),
    noticePayload({ message: "  " }),
    noticePayload({ level: "fatal" }),
    noticePayload({ level: undefined })
  ]) {
    expect(parseAgentNotice(payload)).toBeNull();
  }
});

test("a notice for this conversation is kept and a newer one replaces it", async () => {
  const probe = harness();
  let root: ReactTestRenderer | null = null;
  await act(async () => {
    root = probe.render();
  });

  expect(probe.channels).toEqual([AGENT_NOTICE_CHANNEL]);
  await act(async () => {
    emit(probe.subscriptions, AGENT_NOTICE_CHANNEL, noticePayload());
  });
  expect(probe.latest().notice?.message).toContain("Bash is unavailable");

  await act(async () => {
    emit(
      probe.subscriptions,
      AGENT_NOTICE_CHANNEL,
      noticePayload({ message: "Bash is unavailable: no sandbox backend", level: "error" })
    );
  });
  expect(probe.latest().notice?.level).toBe("error");
  expect(probe.subscriptions).toHaveLength(1);

  await act(async () => root?.unmount());
});

test("another conversation's notice is dropped and dismiss clears the banner", async () => {
  const probe = harness();
  let root: ReactTestRenderer | null = null;
  await act(async () => {
    root = probe.render();
  });
  await act(async () => {
    emit(
      probe.subscriptions,
      AGENT_NOTICE_CHANNEL,
      noticePayload({ conversationId: OTHER_CONVERSATION_ID })
    );
  });
  expect(probe.latest().notice).toBeNull();

  await act(async () => {
    emit(probe.subscriptions, AGENT_NOTICE_CHANNEL, noticePayload());
  });
  expect(probe.latest().notice).not.toBeNull();
  await act(async () => probe.latest().dismiss());
  expect(probe.latest().notice).toBeNull();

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
    expect(probe.latest().notice).toBeNull();
    await act(async () => root?.unmount());
  }
});
