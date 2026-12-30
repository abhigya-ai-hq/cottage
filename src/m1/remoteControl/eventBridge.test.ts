import { expect, test } from "bun:test";
import {
  combineAgentEventSources,
  controlEventToAgentChannel,
  createControlEventHub,
  parseControlEvent
} from "./eventBridge";
import type { ControlEventMessage, ControlPort } from "./types";

const DEVICE = "peer-device";
const CONVERSATION = "chat-1";

function eventMessage(kind: string, fields: Record<string, unknown> = {}): ControlEventMessage {
  return { v: 1, seq: 1, deviceId: DEVICE, kind, conversationId: CONVERSATION, ...fields };
}

test("session.event maps delta, thinking, message, tool, settled and error to agent channels", () => {
  const delta = parseControlEvent(
    eventMessage("session.event", {
      eventSeq: 7,
      event: { kind: "delta", text: "Hello", conversationId: CONVERSATION }
    })
  );
  expect(delta).toMatchObject({
    kind: "session.event",
    deviceId: DEVICE,
    conversationId: CONVERSATION,
    eventSeq: 7,
    channel: "agent://delta",
    payload: { conversationId: CONVERSATION, text: "Hello" }
  });

  const wrapped = parseControlEvent(
    eventMessage("session.event", {
      event: {
        channel: "agent://message",
        payload: {
          conversationId: CONVERSATION,
          messageId: "m1",
          role: "assistant",
          text: "Done",
          createdAt: "2026-12-07T09:14:01.000Z"
        }
      }
    })
  );
  expect(wrapped).toMatchObject({
    channel: "agent://message",
    payload: { messageId: "m1", role: "assistant", text: "Done" }
  });

  const tool = parseControlEvent(
    eventMessage("session.event", {
      event: {
        kind: "tool",
        toolCallId: "t1",
        messageId: null,
        name: "read",
        status: "completed",
        input: { path: "a" },
        output: "ok",
        startedAt: "2026-12-07T09:14:02.000Z"
      }
    })
  );
  expect(tool).toMatchObject({
    channel: "agent://tool",
    payload: { conversationId: CONVERSATION, toolCallId: "t1" }
  });

  const settled = parseControlEvent(
    eventMessage("session.event", { event: { kind: "settled", aborted: false } })
  );
  expect(settled).toMatchObject({
    channel: "agent://settled",
    payload: { conversationId: CONVERSATION, sessionId: CONVERSATION, aborted: false }
  });

  const error = parseControlEvent(
    eventMessage("session.event", {
      event: { kind: "error", sessionId: "s1", code: "boom", message: "failed" }
    })
  );
  expect(error).toMatchObject({
    channel: "agent://error",
    payload: { sessionId: "s1", code: "boom" }
  });
});

test("session.event accepts flat eventKind frames and ignores unknown or malformed frames", () => {
  const flat = parseControlEvent(
    eventMessage("session.event", { eventKind: "delta", text: "flat" })
  );
  expect(flat).toMatchObject({
    channel: "agent://delta",
    payload: { conversationId: CONVERSATION, text: "flat" }
  });

  expect(parseControlEvent(eventMessage("session.event", { event: { kind: "nope" } }))).toBeNull();
  expect(parseControlEvent(eventMessage("session.event", {}))).toBeNull();
  expect(parseControlEvent(eventMessage("unknown.kind"))).toBeNull();
  expect(parseControlEvent({ ...eventMessage("session.event"), deviceId: "" })).toBeNull();
});

test("approval requests map to remote permission payloads and resolution/state normalize", () => {
  const request = parseControlEvent(
    eventMessage("session.approval_request", {
      approvalRequestId: "approval-1",
      tool: "bash",
      summary: "Run tests",
      options: ["once", "deny", "remember"]
    })
  );
  expect(request).toMatchObject({
    kind: "session.approval_request",
    approvalRequestId: "approval-1",
    tool: "bash",
    summary: "Run tests",
    options: ["once", "deny", "remember"],
    timeoutMs: 120_000
  });
  const channel = controlEventToAgentChannel(request!);
  expect(channel).toEqual({
    channel: "agent://permission",
    payload: {
      conversationId: CONVERSATION,
      requestId: "approval-1",
      toolName: "bash",
      summary: "Run tests",
      timeoutMs: 120_000,
      deviceTool: false,
      canRemember: true,
      remoteAlias: DEVICE
    }
  });

  const resolved = parseControlEvent(
    eventMessage("session.approval_resolved", {
      approvalRequestId: "approval-1",
      confirmed: true
    })
  );
  expect(resolved).toMatchObject({
    kind: "session.approval_resolved",
    approvalRequestId: "approval-1",
    confirmed: true
  });
  expect(controlEventToAgentChannel(resolved!)).toBeNull();

  const state = parseControlEvent(eventMessage("session.state", { status: "running" }));
  expect(state).toMatchObject({ kind: "session.state", status: "running" });
  expect(parseControlEvent(eventMessage("session.state", { status: "bogus" }))).toBeNull();
});

test("hub fans normalized events and agent channel payloads out to subscribers", async () => {
  const listeners = new Set<(message: ControlEventMessage) => void>();
  const port = {
    subscribeEvents(listener: (message: ControlEventMessage) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  } as unknown as Pick<ControlPort, "subscribeEvents">;
  const hub = createControlEventHub(port);
  const normalized: string[] = [];
  const deltas: unknown[] = [];
  hub.subscribe((event) => normalized.push(event.kind));
  const detach = await hub.source.listen("agent://delta", (payload) => deltas.push(payload));

  for (const listener of listeners) {
    listener(
      eventMessage("session.event", {
        event: { kind: "delta", text: "from host", conversationId: CONVERSATION }
      })
    );
    listener(eventMessage("session.state", { status: "running" }));
    listener(
      eventMessage("session.approval_resolved", { approvalRequestId: "a", confirmed: false })
    );
  }

  expect(normalized).toEqual(["session.event", "session.state", "session.approval_resolved"]);
  expect(deltas).toEqual([{ conversationId: CONVERSATION, text: "from host" }]);

  detach();
  for (const listener of listeners) {
    listener(
      eventMessage("session.event", {
        event: { kind: "delta", text: "late", conversationId: CONVERSATION }
      })
    );
  }
  expect(deltas).toHaveLength(1);
  hub.dispose();
  expect(listeners.size).toBe(0);
});

test("combineAgentEventSources listens through every source and detaches all", async () => {
  const calls: string[] = [];
  const makeSource = (name: string) => ({
    async listen(channel: string, handler: (payload: unknown) => void) {
      calls.push(`${name}:${channel}`);
      handler(name);
      return () => calls.push(`${name}:detach`);
    }
  });
  const source = combineAgentEventSources(makeSource("local"), null, makeSource("control"));
  const seen: unknown[] = [];
  const detach = await source.listen("agent://delta", (payload) => seen.push(payload));
  expect(calls).toEqual(["local:agent://delta", "control:agent://delta"]);
  expect(seen).toEqual(["local", "control"]);
  detach();
  expect(calls).toEqual([
    "local:agent://delta",
    "control:agent://delta",
    "local:detach",
    "control:detach"
  ]);
});
