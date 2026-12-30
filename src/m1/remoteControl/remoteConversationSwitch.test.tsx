import { expect, test } from "bun:test";
import { useEffect, useMemo } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { useAgentLiveRun } from "../agentLiveRun";
import type { M1Evolu } from "../evoluSchema";
import type { ControlEventMessage, ControlPort, M1ChatControl } from "./types";
import { useChatControl } from "./useChatControl";

const LOCAL = "local-device";
const DESKTOP = "desktop-device";
const CONV_A = "conversation-alpha";
const CONV_B = "conversation-beta";
const KEY = "A".repeat(43);
const DESKTOP_KEY = "b".repeat(42) + "_";

function deviceRow(deviceId: string, label: string, controlKey: string | null) {
  return {
    id: `row-${deviceId}`,
    deviceId,
    publicKey: "public-key",
    credential: "credential",
    signedAt: "2026-12-01T00:00:00.000Z",
    revokedAt: null,
    label,
    controlKey,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: null,
    isDeleted: 0,
    ownerId: "owner"
  };
}

function fakeEvolu() {
  const tables = {
    conversation: [
      { id: CONV_A, executionDeviceId: DESKTOP, isDeleted: 0 },
      { id: CONV_B, executionDeviceId: DESKTOP, isDeleted: 0 }
    ],
    device: [
      deviceRow(LOCAL, "My laptop", KEY),
      deviceRow(DESKTOP, "Studio Mac", DESKTOP_KEY)
    ]
  };
  function rowsFor(query: unknown) {
    const text = String(query);
    if (text.includes("device")) return tables.device;
    if (text.includes("toolCall")) return [];
    return tables.conversation;
  }
  const evolu = {
    async loadQuery(query: unknown) {
      return rowsFor(query);
    },
    getQueryRows(query: unknown) {
      return rowsFor(query);
    },
    subscribeQuery() {
      return () => () => {};
    },
    update(
      table: "conversation" | "device",
      values: Record<string, unknown>,
      options?: { onSuccess?: () => void; onError?: (error: unknown) => void }
    ) {
      const rows = table === "device" ? tables.device : tables.conversation;
      const row = rows.find((entry) => entry.id === values.id);
      if (row !== undefined) Object.assign(row, values);
      options?.onSuccess?.();
      return { id: values.id };
    }
  } as unknown as M1Evolu;
  return { evolu };
}

function fakeControlPort() {
  const calls: Array<{ deviceId: string; kind: string; payload: Record<string, unknown> }> = [];
  const online = [
    {
      deviceId: DESKTOP,
      capabilities: { host: true, agent: true, ssh: false, push: false }
    }
  ];
  let connected = false;
  let configured = false;
  const presenceListeners = new Set<(value: { online: typeof online }) => void>();
  const statusListeners = new Set<(status: { connected: boolean; at: number }) => void>();
  const eventListeners = new Set<(message: ControlEventMessage) => void>();

  function status() {
    return {
      configured,
      connected,
      userId: configured ? "user-1" : null,
      deviceId: configured ? LOCAL : null,
      ownPublicKey: configured ? KEY : null,
      online: connected ? online : []
    };
  }

  const port: ControlPort = {
    async configure() {
      configured = true;
      connected = false;
      return status();
    },
    async identity() {
      if (!configured) {
        const error = new Error("control is not configured") as Error & { code?: string };
        error.code = "not_configured";
        throw error;
      }
      return { publicKey: KEY };
    },
    async setPeerKeys() {},
    async connect() {
      if (configured && !connected) {
        setTimeout(() => {
          if (!configured || connected) return;
          connected = true;
          for (const listener of [...statusListeners]) {
            listener({ connected: true, at: Date.now() });
          }
          for (const listener of [...presenceListeners]) listener({ online });
        }, 1);
      }
      return status();
    },
    async disconnect() {
      connected = false;
      return status();
    },
    async status() {
      return status();
    },
    request(deviceId, kind, payload) {
      if (!configured || !connected) {
        const error = new Error("control is not connected") as Error & { code?: string };
        error.code = "not_connected";
        return Promise.reject(error);
      }
      calls.push({ deviceId, kind, payload: { ...payload } });
      if (kind === "ssh.list") return Promise.resolve({ hosts: [] });
      if (kind === "sessions.list") {
        return Promise.resolve({
          sessions: [
            {
              conversationId: CONV_A,
              title: "Alpha",
              status: "running",
              hostKind: "local",
              hostAlias: null,
              projectId: null
            },
            {
              conversationId: CONV_B,
              title: "Beta",
              status: "needs_approval",
              hostKind: "local",
              hostAlias: null,
              projectId: null
            }
          ]
        });
      }
      if (kind === "session.snapshot") {
        if (payload.conversationId === CONV_B) {
          return Promise.resolve({
            conversationId: CONV_B,
            status: "needs_approval",
            hostKind: "local",
            hostAlias: null,
            events: [{ kind: "delta", text: "Beta reply" }],
            pendingApprovals: [
              {
                approvalRequestId: "apr-beta",
                tool: "bash",
                summary: "Run beta tests",
                options: ["once", "deny", "remember"]
              }
            ],
            seq: 2,
            truncated: false
          });
        }
        return Promise.resolve({
          conversationId: CONV_A,
          status: "running",
          hostKind: "local",
          hostAlias: null,
          events: [{ kind: "delta", text: "Alpha reply" }],
          pendingApprovals: [],
          seq: 2,
          truncated: false
        });
      }
      return Promise.reject(new Error(`unhandled ${kind}`));
    },
    subscribePresence(listener) {
      presenceListeners.add(listener);
      return () => presenceListeners.delete(listener);
    },
    subscribeStatus(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    subscribeEvents(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    }
  };
  return { port, calls };
}

function Harness({
  conversationId,
  control
}: {
  readonly conversationId: string;
  readonly control: M1ChatControl;
}) {
  const chat = useChatControl({
    control,
    isWeb: true,
    conversationId,
    midChat: true
  });
  const runtime = chat.runtime;
  const source = runtime?.eventSource ?? null;
  const native = runtime?.remoteActive ?? false;
  const liveSource = useMemo(() => {
    if (source === null) return undefined;
    const failOpen = runtime?.failOpenLiveReplay;
    if (failOpen === undefined) return source;
    return {
      async listen(channel: string, handler: (payload: unknown) => void) {
        try {
          return await source.listen(channel, handler);
        } catch (error) {
          failOpen();
          throw error;
        }
      }
    };
  }, [source, runtime?.failOpenLiveReplay]);
  const expectLiveReplay = runtime?.expectLiveReplay;
  const failOpenLiveReplay = runtime?.failOpenLiveReplay;

  useEffect(() => {
    if (!native || expectLiveReplay === undefined || failOpenLiveReplay === undefined) return;
    expectLiveReplay();
    return () => {
      failOpenLiveReplay();
    };
  }, [native, expectLiveReplay, failOpenLiveReplay, conversationId, liveSource]);

  const live = useAgentLiveRun({
    conversationId,
    native,
    ...(native && liveSource !== undefined ? { source: liveSource } : {})
  });

  const resetLiveRun = live.reset;
  useEffect(() => {
    if (runtime === null) return;
    return runtime.subscribeControllerReset(() => {
      resetLiveRun();
    });
  }, [runtime, resetLiveRun]);

  return (
    <div>
      <span data-testid="live-text">{live.liveText}</span>
      <span data-testid="live-permission">{live.permission?.requestId ?? ""}</span>
      <span data-testid="pending">
        {runtime?.controller.pendingApprovals.map((approval) => approval.approvalRequestId).join(",") ??
          ""}
      </span>
      <span data-testid="status">{runtime?.controller.status ?? ""}</span>
    </div>
  );
}

function text(tree: ReactTestRenderer, testId: string): string {
  const node = tree.root.findByProps({ "data-testid": testId });
  return node.children
    .map((child) => (typeof child === "string" ? child : ""))
    .join("")
    .trim();
}

async function settle(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

test("remote to remote conversation switch reattaches listeners and replays synthetic approvals and events", async () => {
  const { port, calls } = fakeControlPort();
  const { evolu } = fakeEvolu();
  const control: M1ChatControl = {
    port,
    evolu,
    localDeviceId: LOCAL,
    userId: "user-1",
    relayUrl: "wss://relay.example.test/control/v1",
    token: "jwt-token",
    isWeb: true
  };
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness conversationId={CONV_A} control={control} />);
  });
  await settle(25);
  expect(text(tree, "live-text")).toBe("Alpha reply");
  expect(text(tree, "live-permission")).toBe("");
  expect(text(tree, "pending")).toBe("");
  expect(text(tree, "status")).toBe("running");

  // Switch to a second remote conversation: the live hook detaches all seven
  // channels and reattaches for the new conversation while the snapshot loads.
  await act(async () => {
    tree.update(<Harness conversationId={CONV_B} control={control} />);
  });
  await settle(35);
  expect(text(tree, "live-text")).toBe("Beta reply");
  expect(text(tree, "live-permission")).toBe("apr-beta");
  expect(text(tree, "pending")).toBe("apr-beta");
  expect(text(tree, "status")).toBe("needs_approval");
  expect(
    calls.some(
      (call) =>
        call.kind === "session.snapshot" &&
        call.payload.conversationId === CONV_B
    )
  ).toBe(true);

  // Switching back replays the first conversation cleanly too.
  await act(async () => {
    tree.update(<Harness conversationId={CONV_A} control={control} />);
  });
  await settle(35);
  expect(text(tree, "live-text")).toBe("Alpha reply");
  expect(text(tree, "live-permission")).toBe("");
  expect(text(tree, "pending")).toBe("");
  expect(text(tree, "status")).toBe("running");

  await act(async () => {
    tree.unmount();
  });
});
