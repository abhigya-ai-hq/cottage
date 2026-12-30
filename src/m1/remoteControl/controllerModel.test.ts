import { expect, test } from "bun:test";
import {
  applyControllerEvent,
  applyControllerSnapshot,
  beginControllerLoad,
  EMPTY_REMOTE_CONTROLLER_STATE,
  errorCodeOf,
  findSnapshotFailure,
  finishControllerLoadUnavailable,
  isAlreadyResolvedError,
  markControllerApprovalResolved,
  markControllerOffline,
  parseHostSessionList,
  parseSessionSnapshot,
  snapshotErrorFromPortError,
  type RemoteControllerState
} from "./controllerModel";
import { parseControlEvent, type RemoteControlEvent } from "./eventBridge";

const HOST = "host-device";
const CONV = "conversation-1";

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    conversationId: CONV,
    status: "running",
    hostKind: "local",
    hostAlias: null,
    events: [{ kind: "delta", text: "Hello" }],
    pendingApprovals: [],
    seq: 2,
    truncated: false,
    ...overrides
  };
}

function eventFrom(raw: Record<string, unknown>): RemoteControlEvent {
  const parsed = parseControlEvent({
    deviceId: HOST,
    v: 1,
    seq: 1,
    conversationId: CONV,
    ...raw
  } as never);
  if (parsed === null) throw new Error("test event did not parse");
  return parsed;
}

function loadedState(overrides: Record<string, unknown> = {}): RemoteControllerState {
  const snap = parseSessionSnapshot(snapshot(overrides), CONV);
  if (snap === null) throw new Error("test snapshot did not parse");
  return applyControllerSnapshot(
    beginControllerLoad(EMPTY_REMOTE_CONTROLLER_STATE, HOST, CONV),
    snap
  );
}

test("parses sessions list and snapshot strictly and rejects mismatches", () => {
  expect(
    parseHostSessionList({
      sessions: [
        {
          conversationId: CONV,
          title: "Chat",
          status: "running",
          hostKind: "ssh",
          hostAlias: "build",
          projectId: "p1"
        }
      ]
    })
  ).toEqual([
    {
      conversationId: CONV,
      title: "Chat",
      status: "running",
      hostKind: "ssh",
      hostAlias: "build",
      projectId: "p1"
    }
  ]);
  expect(parseHostSessionList({ sessions: [{ conversationId: CONV }] })).toBeNull();
  expect(parseHostSessionList({})).toBeNull();

  expect(parseSessionSnapshot(snapshot(), CONV)?.seq).toBe(2);
  expect(parseSessionSnapshot(snapshot(), "other")).toBeNull();
  expect(parseSessionSnapshot(snapshot({ seq: -1 }), CONV)).toBeNull();
  expect(parseSessionSnapshot(snapshot({ status: "weird" }), CONV)).toBeNull();
  expect(
    parseSessionSnapshot(
      snapshot({
        pendingApprovals: [{ approvalRequestId: "a", tool: "bash", summary: "x", options: [1] }]
      }),
      CONV
    )
  ).toBeNull();
});

test("snapshot baseline ignores stale events and reports forward gaps", () => {
  const state = loadedState({ seq: 5 });
  const stale = applyControllerEvent(
    state,
    eventFrom({
      kind: "session.event",
      eventSeq: 5,
      event: { kind: "delta", text: "old" }
    }),
    0
  );
  expect(stale.accepted).toBe(false);
  expect(stale.reload).toBe(false);
  expect(stale.state).toBe(state);

  const gap = applyControllerEvent(
    state,
    eventFrom({
      kind: "session.event",
      eventSeq: 8,
      event: { kind: "delta", text: "lost" }
    }),
    0,
    { allowGap: false }
  );
  expect(gap.accepted).toBe(false);
  expect(gap.reload).toBe(true);

  const next = applyControllerEvent(
    state,
    eventFrom({
      kind: "session.event",
      eventSeq: 6,
      event: { kind: "delta", text: "new" }
    }),
    0,
    { allowGap: false }
  );
  expect(next.accepted).toBe(true);
  expect(next.state.lastSeq).toBe(6);
});

test("live-only fallback accepts gaps without a snapshot baseline", () => {
  const fallback = finishControllerLoadUnavailable(
    beginControllerLoad(EMPTY_REMOTE_CONTROLLER_STATE, HOST, CONV),
    null
  );
  expect(fallback.snapshotLoaded).toBe(false);
  expect(fallback.lastSeq).toBeNull();
  const result = applyControllerEvent(
    fallback,
    eventFrom({
      kind: "session.event",
      eventSeq: 10,
      event: { kind: "delta", text: "live" }
    }),
    0,
    { allowGap: true }
  );
  expect(result.accepted).toBe(true);
  expect(result.state.lastSeq).toBe(10);
});

test("approval request and resolution update pending banner state", () => {
  let state = loadedState();
  const request = applyControllerEvent(
    state,
    eventFrom({
      kind: "session.approval_request",
      approvalRequestId: "apr-1",
      tool: "bash",
      summary: "Run ls",
      options: ["once", "remember"]
    }),
    0
  );
  state = request.state;
  expect(state.status).toBe("needs_approval");
  expect(state.pendingApprovals).toEqual([
    {
      approvalRequestId: "apr-1",
      tool: "bash",
      summary: "Run ls",
      options: ["once", "remember"],
      timeoutMs: 120_000
    }
  ]);

  const resolved = applyControllerEvent(
    state,
    eventFrom({
      kind: "session.approval_resolved",
      approvalRequestId: "apr-1",
      confirmed: true
    }),
    0
  );
  state = resolved.state;
  expect(state.pendingApprovals).toEqual([]);
  expect(state.status).toBe("running");
  expect(state.lastResolved).toEqual({
    approvalRequestId: "apr-1",
    confirmed: true,
    reason: "host"
  });
});

test("local resolution and terminal states clear pending approvals", () => {
  let state = applyControllerEvent(
    loadedState({ status: "running" }),
    eventFrom({
      kind: "session.approval_request",
      approvalRequestId: "apr-1",
      tool: "bash",
      summary: "Run ls",
      options: ["once"]
    }),
    0
  ).state;
  state = markControllerApprovalResolved(state, CONV, "apr-1", true, "already_resolved");
  expect(state.pendingApprovals).toEqual([]);
  expect(state.status).toBe("running");
  expect(state.lastResolved?.reason).toBe("already_resolved");

  const stopped = applyControllerEvent(
    loadedState({
      status: "needs_approval",
      pendingApprovals: [
        { approvalRequestId: "apr-2", tool: "bash", summary: "x", options: ["once"] }
      ]
    }),
    eventFrom({ kind: "session.state", status: "stopped" }),
    0
  );
  expect(stopped.state.status).toBe("stopped");
  expect(stopped.state.pendingApprovals).toEqual([]);
  expect(stopped.resolvedRemoved).toEqual(["apr-2"]);
  expect(stopped.state.lastResolved).toBeNull();
});

test("offline state drops pending approvals and clears sequence baseline", () => {
  const state = loadedState({
    status: "needs_approval",
    pendingApprovals: [
      { approvalRequestId: "apr-1", tool: "bash", summary: "x", options: ["once"] }
    ]
  });
  const offline = markControllerOffline(state, HOST, CONV, "Host offline");
  expect(offline.online).toBe(false);
  expect(offline.offlineReason).toBe("Host offline");
  expect(offline.pendingApprovals).toEqual([]);
  expect(offline.lastSeq).toBeNull();
  expect(offline.snapshotSeq).toBeNull();
});

test("snapshot failure and error code helpers cover web and native errors", () => {
  const failure = findSnapshotFailure(HOST, CONV, [
    { kind: "delta", text: "Hi" },
    { kind: "error", sessionId: CONV, code: "provider_error", message: "Host failed" }
  ]);
  expect(failure).toEqual({ code: "provider_error", message: "Host failed" });

  expect(errorCodeOf(Object.assign(new Error("x"), { code: "already_resolved" }))).toBe(
    "already_resolved"
  );
  expect(isAlreadyResolvedError("already_resolved")).toBe(true);
  expect(isAlreadyResolvedError(new Error("already_resolved"))).toBe(true);
  expect(isAlreadyResolvedError(new Error("other"))).toBe(false);

  expect(snapshotErrorFromPortError(Object.assign(new Error("t"), { code: "timeout" }))).toContain(
    "could not be loaded"
  );
  expect(snapshotErrorFromPortError(new Error("unhandled"))).toContain("could not be loaded");
});

test("snapshot refresh preserves known pending approval timeout", () => {
  const state = applyControllerEvent(
    loadedState({ status: "running", seq: 0 }),
    eventFrom({
      kind: "session.approval_request",
      approvalRequestId: "apr-keep",
      tool: "bash",
      summary: "Run ls",
      options: ["once"],
      timeoutMs: 5000
    }),
    0
  ).state;
  expect(state.pendingApprovals[0]?.timeoutMs).toBe(5000);
  const reloading = beginControllerLoad(state, HOST, CONV);
  const refreshed = applyControllerSnapshot(
    reloading,
    parseSessionSnapshot(
      snapshot({
        status: "needs_approval",
        seq: 1,
        pendingApprovals: [
          { approvalRequestId: "apr-keep", tool: "bash", summary: "Run ls", options: ["once"] }
        ]
      }),
      CONV
    )!
  );
  expect(refreshed.pendingApprovals[0]?.timeoutMs).toBe(5000);
});
