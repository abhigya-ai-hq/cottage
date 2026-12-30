import { expect, test } from "bun:test";
import type { AuthPort } from "@/ports/auth";
import type { M1ChatAgent, M1ChatHistory } from "./M1Chat";
import { chatLiveEventSource, M1Chat } from "./M1Chat";
import type { MemoryRepository } from "./evoluMemory";
import { agentMessageRowId } from "./evoluAgent";
import { MEMORY_ENABLED_STORAGE_KEY } from "./memory/memoryEnabled";
import { MEMORY_BLOCK_HEADING } from "./memory/prompt";
import type { MemoryRecord } from "./memory/types";
import type { AgentCommands } from "./agentCommands";
import type { AgentEventSource } from "./useAgentHistory";
import type { ConversationRecord } from "./conversationStore";
import type { Message } from "./session";
import type { DeviceRow, M1Evolu } from "./evoluSchema";
import type { M1Connection } from "./inference";
import type { ControlEventMessage, ControlPort } from "./remoteControl";
import {
  DEVICE_OFFLINE_REASON,
  REMOTE_RUN_LOADING_TEXT,
  REMOTE_RUN_TRUNCATED_TEXT
} from "./remoteControl";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

const LOCAL = "local-device";
const DESKTOP = "desktop-device";
const CONVERSATION = "conversation-agent";
const KEY = "A".repeat(43);
const DESKTOP_KEY = "b".repeat(42) + "_";
const NOW = new Date(2026, 10, 30, 12, 0, 0);

function entitlementToken(): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ exp: Math.floor(Date.now() / 1000) + 900, sub: "user-1", scope: "chat" })}.c2lnbmF0dXJl`;
}

function signedInAuth(): AuthPort {
  return {
    getSession: async () => ({ userId: "user-1", entitled: true }),
    mintToken: async () => entitlementToken(),
    signIn: async () => {},
    signUp: async () => ({ sessionCreated: true }),
    sendVerificationEmail: async () => {},
    signOut: async () => {}
  };
}

const fixtureReport = {
  metadata: {
    verifiedAt: "2026-11-27T13:00:00.000Z",
    host: "inference.tinfoil.sh"
  },
  steps: [
    { layer: "envelope", status: "passed" },
    { layer: "provenance", status: "passed" },
    { layer: "quote", status: "passed" },
    { layer: "policy", status: "passed" }
  ],
  verifiedFacts: {},
  toJSON: () => ({
    schema_version: 1,
    steps: [
      { layer: "envelope", status: "passed" },
      { layer: "provenance", status: "passed" },
      { layer: "quote", status: "passed" },
      { layer: "policy", status: "passed" }
    ],
    verified_facts: {
      config_repo: "tinfoilsh/confidential-model-router",
      code_digest: "ab".repeat(32),
      code_measurement: { platform: "sev-snp", launch: "cd".repeat(48) },
      enclave_measurement: { platform: "sev-snp", launch: "ef".repeat(48) },
      crypto_material: [
        { id: "hpke", format: "application/vnd.tinfoil.key.x25519-hpke.v1", data: "12".repeat(32) },
        { id: "tls", format: "application/vnd.tinfoil.key.spki-sha256.v1", data: "34".repeat(32) }
      ],
      freshness_expires_at: "2099-01-01T00:00:00.000Z"
    },
    metadata: {
      verified_at: "2026-11-27T13:00:00.000Z",
      verifier: { name: "@tinfoilsh/verifier", version: "2.0.0-rc.6" },
      host: "inference.tinfoil.sh"
    }
  })
} as unknown as M1Connection["report"];

const connection = {
  client: {
    baseURL: "http://localhost:8080/",
    ensureVerified: async () => fixtureReport,
    fetch: async () => new Response("{}", { status: 200 }),
    close: async () => {}
  },
  host: "inference.tinfoil.sh",
  baseURL: "http://localhost:8080/",
  proxyUrl: "http://localhost:8080/",
  report: fixtureReport
} as unknown as M1Connection;

function deviceRow(deviceId: string, label: string, controlKey: string | null = null): DeviceRow {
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
  } as unknown as DeviceRow;
}

function fakeEvolu(options: { executionDeviceId?: string | null; devices?: DeviceRow[] } = {}) {
  const tables = {
    conversation: [
      {
        id: CONVERSATION,
        executionDeviceId: options.executionDeviceId ?? null,
        isDeleted: 0
      }
    ],
    device: options.devices ?? [
      deviceRow(LOCAL, "My laptop"),
      deviceRow(DESKTOP, "Studio Mac", DESKTOP_KEY)
    ]
  };
  const updates: Array<{ table: string; values: Record<string, unknown> }> = [];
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
      updates.push({ table, values });
      const rows = table === "device" ? tables.device : tables.conversation;
      const row = rows.find((entry) => entry.id === values.id);
      if (row !== undefined) Object.assign(row, values);
      options?.onSuccess?.();
      return { id: values.id };
    }
  } as unknown as M1Evolu & { update: (...args: never[]) => unknown };
  return { evolu, tables, updates };
}

type RequestCall = {
  deviceId: string;
  kind: string;
  payload: Readonly<Record<string, unknown>>;
  timeoutMs?: number;
};

function fakeControlPort() {
  const calls = {
    configure: [] as unknown[],
    identity: 0,
    peerKeys: [] as unknown[],
    connect: 0,
    disconnect: 0,
    requests: [] as RequestCall[]
  };
  let online: Array<{
    deviceId: string;
    capabilities: { host: boolean; agent: boolean; ssh: boolean; push: boolean };
  }> = [
    {
      deviceId: DESKTOP,
      capabilities: { host: true, agent: true, ssh: true, push: false }
    }
  ];
  let connected = false;
  let configured = false;
  let connectionEpoch = 0;
  const presenceListeners = new Set<(value: { online: typeof online }) => void>();
  const statusListeners = new Set<(status: { connected: boolean; at: number }) => void>();
  const eventListeners = new Set<(message: ControlEventMessage) => void>();
  const handlers = new Map<string, (payload: Readonly<Record<string, unknown>>) => unknown>();
  handlers.set("ssh.list", () => ({
    hosts: [{ alias: "build", hostname: "build.local", user: "ci", port: 22 }]
  }));
  handlers.set("session.start", (payload) => ({
    started: true,
    hostKind: typeof payload.sshAlias === "string" ? "ssh" : "local",
    hostAlias: typeof payload.sshAlias === "string" ? payload.sshAlias : null
  }));
  handlers.set("session.prompt", () => ({ accepted: true }));
  handlers.set("session.approval_reply", () => ({ ok: true }));
  handlers.set("session.cancel", () => ({ cancelled: true }));
  handlers.set("sessions.list", () => ({
    sessions: [
      {
        conversationId: CONVERSATION,
        title: "Device chat",
        status: "idle",
        hostKind: "local",
        hostAlias: null,
        projectId: null
      }
    ]
  }));
  handlers.set("session.snapshot", (payload) => ({
    conversationId: payload.conversationId,
    status: "idle",
    hostKind: "local",
    hostAlias: null,
    events: [],
    pendingApprovals: [],
    seq: 0,
    truncated: false
  }));

  function emitConnected(): void {
    for (const listener of [...statusListeners]) {
      listener({ connected: true, at: Date.now() });
    }
    for (const listener of [...presenceListeners]) listener({ online });
  }

  const port: ControlPort = {
    async configure(input) {
      calls.configure.push(input);
      // Faithful lifecycle: configure aborts the old connection and presence;
      // `identity()` is rejected until it has run.
      configured = true;
      connected = false;
      connectionEpoch += 1;
      return status();
    },
    async identity() {
      calls.identity += 1;
      if (!configured) {
        const error = new Error("control is not configured") as Error & { code?: string };
        error.code = "not_configured";
        throw error;
      }
      return { publicKey: KEY };
    },
    async setPeerKeys(keys) {
      calls.peerKeys.push(keys);
    },
    async connect() {
      calls.connect += 1;
      // Returns before the relay welcome arrives, like the Tauri command.
      if (configured && !connected) {
        const epoch = connectionEpoch;
        setTimeout(() => {
          if (!configured || epoch !== connectionEpoch || connected) return;
          connected = true;
          emitConnected();
        }, 1);
      }
      return status();
    },
    async disconnect() {
      calls.disconnect += 1;
      connected = false;
      return status();
    },
    async status() {
      return status();
    },
    request(deviceId, kind, payload, timeoutMs) {
      if (!configured || !connected) {
        const error = new Error("control is not connected") as Error & { code?: string };
        error.code = "not_connected";
        return Promise.reject(error);
      }
      calls.requests.push({
        deviceId,
        kind,
        payload: { ...payload },
        ...(timeoutMs === undefined ? {} : { timeoutMs })
      });
      const handler = handlers.get(kind);
      if (handler === undefined) return Promise.reject(new Error(`unhandled ${kind}`));
      try {
        return Promise.resolve(handler(payload));
      } catch (error) {
        return Promise.reject(error);
      }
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

  return {
    port,
    calls,
    handle(kind: string, handler: (payload: Readonly<Record<string, unknown>>) => unknown) {
      handlers.set(kind, handler);
    },
    setOnline(next: typeof online) {
      online = next;
    },
    emitPresence(next: typeof online) {
      online = next;
      for (const listener of presenceListeners) listener({ online });
    },
    emitEvent(message: ControlEventMessage) {
      for (const listener of eventListeners) listener(message);
    },
    emitStatus(isConnected: boolean, reason?: string) {
      connected = isConnected;
      for (const listener of statusListeners) {
        listener({
          connected: isConnected,
          at: Date.now(),
          ...(reason === undefined ? {} : { reason })
        });
      }
    }
  };
}

function agentCommands() {
  const calls = {
    start: [] as Array<{ conversationId: string; options: unknown }>,
    prompt: [] as Array<{ conversationId: string; text: string }>,
    status: 0,
    consent: [] as string[],
    cancel: [] as string[]
  };
  const commands: AgentCommands = {
    async start(conversationId, options) {
      calls.start.push({ conversationId, options });
      return {
        conversationId,
        sessionId: "session-1",
        workspace: "/workspace",
        tools: [],
        model: "gpt-oss-120b"
      };
    },
    async prompt(conversationId, text) {
      calls.prompt.push({ conversationId, text });
    },
    async cancel(conversationId) {
      calls.cancel.push(conversationId);
    },
    async stop() {},
    async status() {
      calls.status += 1;
      return {
        running: true,
        queued: false,
        consentRequired: false,
        model: "gpt-oss-120b",
        effort: "low"
      };
    },
    async consent(conversationId) {
      calls.consent.push(conversationId);
    },
    async permissionReply() {},
    async permissionModeGet() {
      return "ask" as const;
    },
    async permissionModeSet(_conversationId, mode) {
      return mode;
    },
    async grants() {
      return [];
    },
    async grantAdd() {},
    async grantRemove() {},
    async grantsClear() {}
  };
  return { commands, calls };
}

function fakeSource(): AgentEventSource {
  return {
    async listen() {
      return () => {};
    }
  };
}

function agentRecord(messages: readonly Message[] = []): ConversationRecord {
  return {
    id: CONVERSATION,
    title: "Device chat",
    model: "gpt-oss-120b",
    // Catalog model so the composer's model control and stream agree.
    createdAt: "2026-12-07T09:12:00.000Z",
    messages: messages.map((message) => ({ ...message }))
  };
}

function message(id: string, role: Message["role"], text: string): Message {
  return {
    id,
    conversationId: CONVERSATION,
    role,
    text,
    createdAt: "2026-12-07T09:13:00.000Z",
    deviceId: "device",
    status: "complete"
  };
}

function makeHistory(records: readonly ConversationRecord[]) {
  const appended: Array<{ conversationId: string; message: Message }> = [];
  const history: M1ChatHistory = {
    userId: "user-1",
    records,
    projects: [],
    status: "ready",
    error: null,
    notices: [],
    syncStatus: null,
    appendMessage: async (conversation, stored) => {
      appended.push({ conversationId: conversation.id, message: stored });
    },
    branchConversation: async () => {},
    removeMessage: async () => {},
    deleteConversation: async () => {},
    createProject: async () => "",
    renameProject: async () => {},
    deleteProject: async () => {},
    clearAll: async () => {}
  };
  return { history, appended };
}

function visibleText(instance: ReactTestInstance): string {
  return instance.children
    .map((child) => (typeof child === "string" ? child : visibleText(child)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function text(tree: ReactTestRenderer): string {
  return visibleText(tree.root).replace(/\s+([.,!?])/g, "$1");
}

async function settle(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

type RenderOptions = {
  agent?: M1ChatAgent | null;
  control: {
    port: ControlPort;
    evolu: M1Evolu;
    localDeviceId: string;
    userId: string;
    relayUrl: string;
    token: string;
    isWeb?: boolean;
  };
  history: M1ChatHistory;
  streamChat?: () => Promise<{ text: string; model: string }>;
  memorySend?: NonNullable<Parameters<typeof M1Chat>[0]["memorySend"]>;
};

async function renderChat(options: RenderOptions): Promise<ReactTestRenderer> {
  let streamCalls = 0;
  const streamChat =
    options.streamChat ??
    (async () => {
      streamCalls += 1;
      return { text: "Local reply", model: "gpt-oss-120b" };
    });
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <M1Chat
        auth={signedInAuth()}
        connect={async () => connection}
        streamChat={streamChat as never}
        storage={null}
        conversationStorage={null}
        history={options.history}
        agent={options.agent ?? null}
        control={options.control}
        memorySend={options.memorySend}
        now={() => NOW}
      />
    );
  });
  await settle(15);
  (root as unknown as { streamCalls?: () => number }).streamCalls = () => streamCalls;
  return root;
}

async function submitPrompt(tree: ReactTestRenderer, prompt: string): Promise<void> {
  const textarea = tree.root.findByType("textarea");
  await act(async () => {
    textarea.props.onChange({ target: { value: prompt } });
  });
  const form = tree.root.findByType("form");
  await act(async () => {
    form.props.onSubmit({ preventDefault() {} });
    await Promise.resolve();
  });
  await settle(5);
}

function controlProp(port: ControlPort, evolu: M1Evolu, isWeb = false) {
  return {
    port,
    evolu,
    localDeviceId: LOCAL,
    userId: "user-1",
    relayUrl: "wss://relay.example.test/control/v1",
    token: "jwt-token",
    isWeb
  };
}

function snapshotResponse(
  overrides: Partial<{
    status: "idle" | "running" | "needs_approval" | "failed" | "stopped";
    events: unknown[];
    pendingApprovals: Array<{
      approvalRequestId: string;
      tool: string;
      summary: string;
      options: string[];
    }>;
    seq: number;
    truncated: boolean;
  }> = {}
) {
  return {
    conversationId: CONVERSATION,
    status: overrides.status ?? "idle",
    hostKind: "local",
    hostAlias: null,
    events: overrides.events ?? [],
    pendingApprovals: overrides.pendingApprovals ?? [],
    seq: overrides.seq ?? 0,
    truncated: overrides.truncated ?? false
  };
}

function remoteEvent(eventSeq: number, event: Record<string, unknown>): ControlEventMessage {
  return {
    deviceId: DESKTOP,
    v: 1,
    seq: eventSeq,
    kind: "session.event",
    conversationId: CONVERSATION,
    eventSeq,
    event
  };
}

function findButton(tree: ReactTestRenderer, label: string): ReactTestInstance {
  const button = tree.root
    .findAllByType("button")
    .find((node) => visibleText(node) === label || node.props["aria-label"] === label);
  if (button === undefined) throw new Error(`missing button ${label}`);
  return button;
}

async function clickButton(tree: ReactTestRenderer, label: string): Promise<void> {
  const button = findButton(tree, label);
  await act(async () => {
    button.props.onClick();
  });
  await settle(5);
}

function controllerRequests(fake: ReturnType<typeof fakeControlPort>, kind: string) {
  return fake.calls.requests.filter((call) => call.kind === kind);
}

test("loads sessions.list then session.snapshot, replays snapshot, and drops stale events", async () => {
  const fake = fakeControlPort();
  fake.handle("session.snapshot", () =>
    snapshotResponse({
      status: "running",
      seq: 2,
      events: [{ kind: "delta", text: "Snapshot hello" }]
    })
  );
  const state = fakeEvolu({ executionDeviceId: DESKTOP });
  const { history, appended } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    control: controlProp(fake.port, state.evolu, true),
    history
  });

  expect(fake.calls.requests.map((call) => call.kind)).toEqual([
    "ssh.list",
    "sessions.list",
    "session.snapshot"
  ]);
  expect(fake.calls.requests[1]?.payload).toEqual({});
  expect(fake.calls.requests[2]?.payload).toEqual({ conversationId: CONVERSATION });
  expect(text(tree)).toContain("Snapshot hello");
  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-chat-remote-status" }))).toContain(
    "Running on Studio Mac"
  );
  // Without local agent commands (for example a web controller), approval and
  // capability controls are absent; native hosts keep them visible elsewhere.
  expect(tree.root.findAllByProps({ "data-testid": "m1-permission-picker" })).toHaveLength(0);
  expect(tree.root.findAllByProps({ "data-testid": "m1-web-search-toggle" })).toHaveLength(0);
  // The controller never persists assistant rows from snapshot or live events.
  expect(appended).toEqual([]);

  await act(async () => {
    fake.emitEvent(remoteEvent(1, { kind: "delta", text: " Stale" }));
  });
  await settle(5);
  expect(text(tree)).not.toContain("Stale");

  await act(async () => {
    fake.emitEvent(remoteEvent(3, { kind: "delta", text: " Live" }));
    fake.emitEvent(remoteEvent(4, { kind: "tool", name: "bash", status: "started" }));
  });
  await settle(5);
  expect(text(tree)).toContain("Snapshot hello Live");
  expect(controllerRequests(fake, "session.snapshot")).toHaveLength(1);
  tree.unmount();
});

test("approve, deny, and remember send exact session.approval_reply payloads and show the pending banner", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu({ executionDeviceId: DESKTOP });
  const { history } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    control: controlProp(fake.port, state.evolu, true),
    history
  });

  await act(async () => {
    fake.emitEvent({
      deviceId: DESKTOP,
      v: 1,
      seq: 1,
      kind: "session.approval_request",
      conversationId: CONVERSATION,
      approvalRequestId: "apr-once",
      tool: "bash",
      summary: "Run ls",
      options: ["once", "deny", "remember"]
    });
  });
  await settle(5);
  expect(tree.root.findAllByProps({ "aria-label": "Allow just this once" })).toHaveLength(1);
  expect(text(tree)).toContain("Run ls");
  expect(
    tree.root.findAllByProps({ "data-testid": "m1-remote-controller-approval-banner" })
  ).toHaveLength(0);

  await clickButton(tree, "Once");
  expect(controllerRequests(fake, "session.approval_reply")[0]?.payload).toEqual({
    conversationId: CONVERSATION,
    approvalRequestId: "apr-once",
    confirmed: true,
    remember: false
  });
  expect(tree.root.findAllByProps({ "aria-label": "Allow just this once" })).toHaveLength(0);

  await act(async () => {
    fake.emitEvent({
      deviceId: DESKTOP,
      v: 1,
      seq: 2,
      kind: "session.approval_request",
      conversationId: CONVERSATION,
      approvalRequestId: "apr-always",
      tool: "bash",
      summary: "Run build",
      options: ["once", "deny", "remember"]
    });
  });
  await settle(5);
  await clickButton(tree, "Always");
  expect(controllerRequests(fake, "session.approval_reply")[1]?.payload).toEqual({
    conversationId: CONVERSATION,
    approvalRequestId: "apr-always",
    confirmed: true,
    remember: true
  });

  await act(async () => {
    fake.emitEvent({
      deviceId: DESKTOP,
      v: 1,
      seq: 3,
      kind: "session.approval_request",
      conversationId: CONVERSATION,
      approvalRequestId: "apr-deny",
      tool: "bash",
      summary: "Run rm",
      options: ["once", "deny", "remember"]
    });
  });
  await settle(5);
  await clickButton(tree, "Deny");
  expect(controllerRequests(fake, "session.approval_reply")[2]?.payload).toEqual({
    conversationId: CONVERSATION,
    approvalRequestId: "apr-deny",
    confirmed: false,
    remember: false
  });
  expect(tree.root.findAllByProps({ "aria-label": "Allow just this once" })).toHaveLength(0);
  tree.unmount();
});

test("already_resolved clears the pending prompt and shows resolved state without error spam", async () => {
  const fake = fakeControlPort();
  fake.handle("session.approval_reply", () => {
    const error = new Error("approval already resolved") as Error & { code?: string };
    error.code = "already_resolved";
    throw error;
  });
  const state = fakeEvolu({ executionDeviceId: DESKTOP });
  const { history } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    control: controlProp(fake.port, state.evolu, true),
    history
  });

  await act(async () => {
    fake.emitEvent({
      deviceId: DESKTOP,
      v: 1,
      seq: 1,
      kind: "session.approval_request",
      conversationId: CONVERSATION,
      approvalRequestId: "apr-race",
      tool: "bash",
      summary: "Run tests",
      options: ["once", "deny", "remember"]
    });
  });
  await settle(5);
  await clickButton(tree, "Once");

  expect(controllerRequests(fake, "session.approval_reply")).toHaveLength(1);
  expect(
    tree.root.findAllByProps({ "data-testid": "m1-remote-controller-approval-banner" })
  ).toHaveLength(0);
  expect(tree.root.findAllByProps({ "aria-label": "Allow just this once" })).toHaveLength(0);
  expect(
    tree.root.findAllByProps({ "data-testid": "m1-remote-controller-action-error" })
  ).toHaveLength(0);
  expect(text(tree)).not.toContain("No reply");

  // A host-side resolution also clears the banner and card.
  await act(async () => {
    fake.emitEvent({
      deviceId: DESKTOP,
      v: 1,
      seq: 2,
      kind: "session.approval_request",
      conversationId: CONVERSATION,
      approvalRequestId: "apr-host",
      tool: "bash",
      summary: "Run lint",
      options: ["once", "deny"]
    });
  });
  await settle(5);
  expect(tree.root.findAllByProps({ "aria-label": "Allow just this once" })).toHaveLength(1);
  await act(async () => {
    fake.emitEvent({
      deviceId: DESKTOP,
      v: 1,
      seq: 3,
      kind: "session.approval_resolved",
      conversationId: CONVERSATION,
      approvalRequestId: "apr-host",
      confirmed: true
    });
  });
  await settle(5);
  expect(tree.root.findAllByProps({ "aria-label": "Allow just this once" })).toHaveLength(0);
  tree.unmount();
});

test("stop sends session.cancel and renders stopped, idle, and failed states", async () => {
  const fake = fakeControlPort();
  fake.handle("session.snapshot", () => snapshotResponse({ status: "running", seq: 3 }));
  const state = fakeEvolu({ executionDeviceId: DESKTOP });
  const { history } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    control: controlProp(fake.port, state.evolu, true),
    history
  });

  await clickButton(tree, "Stop generating");
  expect(controllerRequests(fake, "session.cancel")[0]?.payload).toEqual({
    conversationId: CONVERSATION
  });

  await act(async () => {
    fake.emitEvent({
      deviceId: DESKTOP,
      v: 1,
      seq: 1,
      kind: "session.state",
      conversationId: CONVERSATION,
      status: "stopped"
    });
  });
  await settle(5);
  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-chat-remote-status" }))).toContain(
    "Stopped on Studio Mac"
  );
  expect(tree.root.findAllByProps({ "aria-label": "Stop generating" })).toHaveLength(0);

  await act(async () => {
    fake.emitEvent(
      remoteEvent(4, {
        kind: "error",
        sessionId: CONVERSATION,
        code: "provider_error",
        message: "Model unreachable"
      })
    );
    fake.emitEvent({
      deviceId: DESKTOP,
      v: 1,
      seq: 2,
      kind: "session.state",
      conversationId: CONVERSATION,
      status: "failed"
    });
  });
  await settle(5);
  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-chat-remote-status" }))).toContain(
    "Failed on Studio Mac"
  );
  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-remote-run-failed" }))).toContain(
    "Model unreachable"
  );

  await act(async () => {
    fake.emitEvent({
      deviceId: DESKTOP,
      v: 1,
      seq: 3,
      kind: "session.state",
      conversationId: CONVERSATION,
      status: "idle"
    });
  });
  await settle(5);
  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-chat-remote-status" }))).toContain(
    "Idle on Studio Mac"
  );
  tree.unmount();
});

test("offline host disables send and controls, keeps draft, and reconnects with a fresh snapshot", async () => {
  const fake = fakeControlPort();
  fake.handle("session.snapshot", () => snapshotResponse({ status: "running", seq: 0 }));
  const state = fakeEvolu({ executionDeviceId: DESKTOP });
  const { history, appended } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    control: controlProp(fake.port, state.evolu, true),
    history
  });

  await act(async () => {
    fake.emitPresence([]);
  });
  await settle(5);
  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-remote-run-offline" }))).toContain(
    DEVICE_OFFLINE_REASON
  );
  expect(tree.root.findAllByProps({ "data-testid": "m1-remote-controller-stop" })).toHaveLength(0);

  const textarea = tree.root.findByType("textarea");
  await act(async () => {
    textarea.props.onChange({ target: { value: "Keep my draft" } });
  });
  await settle(2);
  const sendButton = tree.root.findByProps({ "aria-label": "Send message" });
  expect(sendButton.props.disabled).toBe(true);
  const form = tree.root.findByType("form");
  await act(async () => {
    form.props.onSubmit({ preventDefault() {} });
    await Promise.resolve();
  });
  await settle(5);
  expect(tree.root.findByType("textarea").props.value).toBe("Keep my draft");
  expect(controllerRequests(fake, "session.prompt")).toHaveLength(0);
  expect(appended).toEqual([]);

  const beforeReconnect = controllerRequests(fake, "session.snapshot").length;
  await clickButton(tree, "Retry connection");
  expect(controllerRequests(fake, "session.snapshot").length).toBe(beforeReconnect);

  fake.handle("session.snapshot", () =>
    snapshotResponse({
      status: "running",
      seq: 2,
      events: [{ kind: "delta", text: "Back online" }]
    })
  );
  await act(async () => {
    fake.emitPresence([
      {
        deviceId: DESKTOP,
        capabilities: { host: true, agent: true, ssh: true, push: false }
      }
    ]);
  });
  await settle(8);
  expect(controllerRequests(fake, "session.snapshot").length).toBe(beforeReconnect + 1);
  expect(controllerRequests(fake, "sessions.list").length).toBeGreaterThanOrEqual(2);
  expect(text(tree)).toContain("Back online");
  expect(tree.root.findAllByProps({ "data-testid": "m1-remote-run-offline" })).toHaveLength(0);
  tree.unmount();
});

test("eventSeq gap re-requests a snapshot and replays without duplicating response text", async () => {
  const fake = fakeControlPort();
  fake.handle("session.snapshot", () =>
    snapshotResponse({
      status: "running",
      seq: 2,
      events: [{ kind: "delta", text: "First " }]
    })
  );
  const state = fakeEvolu({ executionDeviceId: DESKTOP });
  const { history } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    control: controlProp(fake.port, state.evolu, true),
    history
  });
  expect(text(tree)).toContain("First ");

  fake.handle("session.snapshot", () =>
    snapshotResponse({
      status: "running",
      seq: 4,
      events: [
        { kind: "delta", text: "First " },
        { kind: "delta", text: "Second " }
      ]
    })
  );
  await act(async () => {
    fake.emitEvent(remoteEvent(4, { kind: "delta", text: "missed" }));
  });
  await settle(10);

  expect(controllerRequests(fake, "session.snapshot")).toHaveLength(2);
  const afterGap = text(tree);
  expect(afterGap).toContain("First Second ");
  expect(afterGap.split("First").length - 1).toBe(1);
  expect(afterGap).not.toContain("missed");

  await act(async () => {
    fake.emitEvent(remoteEvent(3, { kind: "delta", text: " stale" }));
  });
  await settle(5);
  expect(text(tree)).not.toContain("stale");

  await act(async () => {
    fake.emitEvent(remoteEvent(5, { kind: "delta", text: "Third" }));
  });
  await settle(5);
  expect(text(tree)).toContain("First Second Third");
  expect(controllerRequests(fake, "session.snapshot")).toHaveLength(2);
  tree.unmount();
});

test("shows loading and truncated indicators and recovers from a snapshot error via retry", async () => {
  const fake = fakeControlPort();
  let resolveSnapshot!: (value: unknown) => void;
  fake.handle(
    "session.snapshot",
    () =>
      new Promise((resolve) => {
        resolveSnapshot = resolve;
      })
  );
  const state = fakeEvolu({ executionDeviceId: DESKTOP });
  const { history } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    control: controlProp(fake.port, state.evolu, true),
    history
  });

  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-remote-run-loading" }))).toContain(
    REMOTE_RUN_LOADING_TEXT
  );
  await act(async () => {
    resolveSnapshot(snapshotResponse({ status: "idle", seq: 1, truncated: true }));
  });
  await settle(5);
  expect(
    visibleText(tree.root.findByProps({ "data-testid": "m1-remote-run-truncated" }))
  ).toContain(REMOTE_RUN_TRUNCATED_TEXT);
  tree.unmount();

  const secondFake = fakeControlPort();
  secondFake.handle("session.snapshot", () => {
    const error = new Error("snapshot timeout") as Error & { code?: string };
    error.code = "timeout";
    throw error;
  });
  const secondState = fakeEvolu({ executionDeviceId: DESKTOP });
  const secondTree = await renderChat({
    control: controlProp(secondFake.port, secondState.evolu, true),
    history: makeHistory([
      agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
    ]).history
  });
  expect(
    visibleText(secondTree.root.findByProps({ "data-testid": "m1-remote-run-snapshot-error" }))
  ).toContain("could not be loaded");
  secondFake.handle("session.snapshot", () =>
    snapshotResponse({ status: "idle", seq: 1, events: [{ kind: "delta", text: "Recovered" }] })
  );
  await clickButton(secondTree, "Retry loading");
  expect(text(secondTree)).toContain("Recovered");
  expect(
    secondTree.root.findAllByProps({ "data-testid": "m1-remote-run-snapshot-error" })
  ).toHaveLength(0);
  secondTree.unmount();
});

test("web controller shares the ControlPort path with native and prompts the remote host", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu({ executionDeviceId: DESKTOP });
  const { history, appended } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    control: controlProp(fake.port, state.evolu, true),
    history
  });

  await submitPrompt(tree, "From the web");
  expect(controllerRequests(fake, "session.start")).toHaveLength(1);
  expect(controllerRequests(fake, "session.prompt")[0]?.payload).toEqual({
    conversationId: CONVERSATION,
    text: "From the web"
  });
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  await act(async () => {
    fake.emitEvent(remoteEvent(1, { kind: "delta", text: "Web reply" }));
  });
  await settle(5);
  expect(text(tree)).toContain("Web reply");
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  tree.unmount();
});

test("a remote-control prompt includes current memories only when memory is enabled", async () => {
  const memory: MemoryRecord = {
    id: "mem-tea",
    text: "Drinks tea after lunch",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: null,
    lastUsedAt: null,
    sourceConversationId: null,
    sourceMessageId: null
  };
  const repository: MemoryRepository = {
    async load() {
      return [memory];
    },
    getSnapshot() {
      return [memory];
    },
    subscribe() {
      return () => {};
    },
    async create() {
      return "id";
    },
    async update() {},
    async remove() {},
    async clear() {},
    async replaceProfile() {},
    async markUsed() {},
    dispose() {}
  };
  const runPrompt = async (enabled: boolean): Promise<string> => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const values = new Map<string, string>([
      [MEMORY_ENABLED_STORAGE_KEY, JSON.stringify({ schema: 1, enabled })]
    ]);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => {
          values.set(key, value);
        },
        removeItem: (key: string) => {
          values.delete(key);
        }
      }
    });
    try {
      const fake = fakeControlPort();
      const state = fakeEvolu({ executionDeviceId: DESKTOP });
      const { history } = makeHistory([
        agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
      ]);
      const tree = await renderChat({
        control: controlProp(fake.port, state.evolu, true),
        history: { ...history, memory: repository }
      });
      await submitPrompt(tree, "Tea on the host");
      const instructions =
        (controllerRequests(fake, "session.start")[0]?.payload.instructions as
          | string
          | undefined) ?? "";
      tree.unmount();
      return instructions;
    } finally {
      if (descriptor === undefined) {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      } else {
        Object.defineProperty(globalThis, "localStorage", descriptor);
      }
    }
  };

  const enabledInstructions = await runPrompt(true);
  expect(enabledInstructions).toContain("App instructions:");
  expect(enabledInstructions).toContain(MEMORY_BLOCK_HEADING);
  expect(enabledInstructions).toContain("Drinks tea after lunch");

  const disabledInstructions = await runPrompt(false);
  expect(disabledInstructions).toContain("App instructions:");
  expect(disabledInstructions).not.toContain(MEMORY_BLOCK_HEADING);
});

test("a settled remote-control turn with a stored reply schedules extraction", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu({ executionDeviceId: DESKTOP });
  const storedId = agentMessageRowId(CONVERSATION, "remote-reply-1");
  const stored = { ...message(storedId, "assistant", "Remote reply"), parentId: "m1" };
  const { history } = makeHistory([agentRecord([message("m1", "user", "Hi"), stored])]);
  const replaced: string[] = [];
  const repository: MemoryRepository = {
    async load() {
      return [];
    },
    getSnapshot() {
      return [];
    },
    subscribe() {
      return () => {};
    },
    async create() {
      return "id";
    },
    async update() {},
    async remove() {},
    async clear() {},
    async replaceProfile(text) {
      replaced.push(text);
    },
    async markUsed() {},
    dispose() {}
  };
  const sendCalls: unknown[] = [];
  const memorySend = (async (_client: unknown, context: unknown, model: string) => {
    sendCalls.push(context);
    return { text: '{"profile":"You prefer tea."}', model };
  }) as unknown as NonNullable<Parameters<typeof M1Chat>[0]["memorySend"]>;

  const tree = await renderChat({
    control: controlProp(fake.port, state.evolu, true),
    history: { ...history, memory: repository },
    memorySend
  });

  await submitPrompt(tree, "From the web");
  await act(async () => {
    fake.emitEvent(
      remoteEvent(1, {
        kind: "message",
        messageId: "remote-reply-1",
        role: "assistant",
        text: "Remote reply",
        createdAt: "2026-12-07T09:14:03.000Z"
      })
    );
  });
  await settle(5);
  await act(async () => {
    fake.emitEvent(
      remoteEvent(2, {
        kind: "settled",
        sessionId: CONVERSATION,
        aborted: false
      })
    );
  });
  await settle(5);
  await settle(5);

  expect(sendCalls).toHaveLength(1);
  expect(replaced).toEqual(["You prefer tea."]);
  tree.unmount();
});

test("a remote host keeps approval and web controls visible and configures the host", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu({ executionDeviceId: DESKTOP });
  const { commands } = agentCommands();
  let webSets = 0;
  commands.permissionModeSet = async (_conversationId, mode) => mode;
  commands.webSearchGet = async () => false;
  commands.webSearchSet = async (enabled) => {
    webSets += 1;
    return enabled;
  };
  const { history } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu, false),
    history
  });
  await settle(15);

  // Both capability controls stay present when the turn runs on another host.
  const trigger = tree.root.findByProps({ "data-testid": "m1-permission-picker-trigger" });
  expect(trigger.props["aria-label"]).toContain("Ask");
  const globe = tree.root.findByProps({ "data-testid": "m1-web-search-toggle" });
  expect(globe.props["aria-pressed"]).toBe(false);

  await act(async () => {
    globe.props.onClick();
  });
  await settle(5);
  expect(webSets).toBe(1);
  expect(controllerRequests(fake, "session.configure").at(-1)?.payload).toEqual({
    conversationId: CONVERSATION,
    webSearchEnabled: true
  });

  await act(async () => {
    trigger.props.onClick();
  });
  await act(async () => {
    await tree.root.findByProps({ "data-testid": "m1-permission-option-auto" }).props.onClick();
  });
  await settle(5);
  expect(controllerRequests(fake, "session.configure").at(-1)?.payload).toEqual({
    conversationId: CONVERSATION,
    permissionMode: "auto"
  });

  await submitPrompt(tree, "Hello remote");
  expect(controllerRequests(fake, "session.start").at(-1)?.payload).toMatchObject({
    conversationId: CONVERSATION,
    permissionMode: "auto",
    webSearchEnabled: true
  });
  tree.unmount();
});

test("an SSH control target keeps approval and web controls visible and sends settings", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu({ executionDeviceId: `ssh:${DESKTOP}:build` });
  const { commands } = agentCommands();
  commands.permissionModeSet = async (_conversationId, mode) => mode;
  commands.webSearchGet = async () => false;
  commands.webSearchSet = async (enabled) => enabled;
  const { history } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu, false),
    history
  });
  await settle(20);

  const trigger = tree.root.findByProps({ "data-testid": "m1-permission-picker-trigger" });
  const globe = tree.root.findByProps({ "data-testid": "m1-web-search-toggle" });
  expect(trigger.props["aria-label"]).toContain("Ask");
  expect(globe.props["aria-pressed"]).toBe(false);

  await act(async () => {
    globe.props.onClick();
  });
  await settle(5);
  expect(controllerRequests(fake, "session.configure").at(-1)?.payload).toEqual({
    conversationId: CONVERSATION,
    webSearchEnabled: true
  });

  await act(async () => {
    trigger.props.onClick();
  });
  await act(async () => {
    await tree.root.findByProps({ "data-testid": "m1-permission-option-auto" }).props.onClick();
  });
  await settle(5);
  expect(controllerRequests(fake, "session.configure").at(-1)?.payload).toEqual({
    conversationId: CONVERSATION,
    permissionMode: "auto"
  });

  await submitPrompt(tree, "Hello SSH");
  expect(controllerRequests(fake, "session.start").at(-1)?.payload).toMatchObject({
    conversationId: CONVERSATION,
    sshAlias: "build",
    permissionMode: "auto",
    webSearchEnabled: true
  });
  tree.unmount();
});

test("native controller renders the same remote controller view and routes through the same ControlPort", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu({ executionDeviceId: DESKTOP });
  const { commands } = agentCommands();
  const { history } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu, false),
    history
  });

  expect(tree.root.findByProps({ "data-testid": "m1-chat-remote-status" })).toBeDefined();
  expect(controllerRequests(fake, "sessions.list")).toHaveLength(1);
  expect(controllerRequests(fake, "session.snapshot")).toHaveLength(1);
  tree.unmount();
});

test("snapshot replay ignores historical permission frames and keeps only pendingApprovals cards", async () => {
  const fake = fakeControlPort();
  fake.handle("session.snapshot", () =>
    snapshotResponse({
      status: "needs_approval",
      seq: 3,
      events: [
        {
          kind: "permission",
          conversationId: CONVERSATION,
          requestId: "apr-old",
          toolName: "bash",
          summary: "Old resolved command",
          timeoutMs: 120000,
          deviceTool: false,
          canRemember: true
        },
        { kind: "delta", text: "Snapshot body " }
      ],
      pendingApprovals: [
        {
          approvalRequestId: "apr-current",
          tool: "bash",
          summary: "Current pending command",
          options: ["once", "deny", "remember"]
        }
      ]
    })
  );
  const state = fakeEvolu({ executionDeviceId: DESKTOP });
  const { history } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    control: controlProp(fake.port, state.evolu, true),
    history
  });

  expect(text(tree)).toContain("Current pending command");
  expect(text(tree)).not.toContain("Old resolved command");
  expect(text(tree)).toContain("Snapshot body");
  expect(tree.root.findAllByProps({ "aria-label": "Allow just this once" })).toHaveLength(1);
  tree.unmount();
});

test("a failed approval reply clears answeredPermission on snapshot reset so replayed pending card returns", async () => {
  const fake = fakeControlPort();
  fake.handle("session.snapshot", () => snapshotResponse({ status: "running", seq: 0 }));
  fake.handle("session.approval_reply", () => {
    throw new Error("reply network failure");
  });
  const state = fakeEvolu({ executionDeviceId: DESKTOP });
  const { history } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    control: controlProp(fake.port, state.evolu, true),
    history
  });

  await act(async () => {
    fake.emitEvent({
      deviceId: DESKTOP,
      v: 1,
      seq: 1,
      kind: "session.approval_request",
      conversationId: CONVERSATION,
      approvalRequestId: "apr-retry",
      tool: "bash",
      summary: "Run tests",
      options: ["once", "deny", "remember"]
    });
  });
  await settle(5);
  expect(findButton(tree, "Once")).toBeDefined();
  await clickButton(tree, "Once");
  expect(tree.root.findAllByProps({ "aria-label": "Allow just this once" })).toHaveLength(0);

  fake.handle("session.snapshot", () =>
    snapshotResponse({
      status: "needs_approval",
      seq: 2,
      pendingApprovals: [
        {
          approvalRequestId: "apr-retry",
          tool: "bash",
          summary: "Run tests",
          options: ["once", "deny", "remember"]
        }
      ]
    })
  );
  await act(async () => {
    fake.emitStatus(false, "relay down");
    fake.emitStatus(true);
    fake.emitPresence([
      {
        deviceId: DESKTOP,
        capabilities: { host: true, agent: true, ssh: true, push: false }
      }
    ]);
  });
  await settle(15);
  expect(text(tree)).toContain("Run tests");
  expect(tree.root.findAllByProps({ "aria-label": "Allow just this once" })).toHaveLength(1);
  tree.unmount();
});

test("malformed sessions.list and uncoded snapshot errors surface the snapshot-error banner", async () => {
  const malformed = fakeControlPort();
  malformed.handle("sessions.list", () => ({ sessions: "bad" }));
  const malformedState = fakeEvolu({ executionDeviceId: DESKTOP });
  const malformedTree = await renderChat({
    control: controlProp(malformed.port, malformedState.evolu, true),
    history: makeHistory([agentRecord()]).history
  });
  expect(
    visibleText(malformedTree.root.findByProps({ "data-testid": "m1-remote-run-snapshot-error" }))
  ).toContain("could not be loaded");
  expect(controllerRequests(malformed, "session.snapshot")).toHaveLength(0);
  malformedTree.unmount();

  const uncoded = fakeControlPort();
  uncoded.handle("session.snapshot", () => {
    throw new Error("plain failure without code");
  });
  const uncodedState = fakeEvolu({ executionDeviceId: DESKTOP });
  const uncodedTree = await renderChat({
    control: controlProp(uncoded.port, uncodedState.evolu, true),
    history: makeHistory([agentRecord()]).history
  });
  expect(
    visibleText(uncodedTree.root.findByProps({ "data-testid": "m1-remote-run-snapshot-error" }))
  ).toContain("could not be loaded");
  uncodedTree.unmount();
});

test("repeated snapshot replay renders every live reply without timer races", async () => {
  for (let index = 0; index < 8; index += 1) {
    const fake = fakeControlPort();
    fake.handle("session.snapshot", () =>
      snapshotResponse({
        status: "running",
        seq: 2,
        events: [{ kind: "delta", text: `Replay ${index}` }]
      })
    );
    const state = fakeEvolu({ executionDeviceId: DESKTOP });
    const { history } = makeHistory([
      agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
    ]);
    const tree = await renderChat({
      control: controlProp(fake.port, state.evolu, true),
      history
    });
    expect(text(tree)).toContain(`Replay ${index}`);
    tree.unmount();
  }
});

test("a local native live turn keeps Tauri events when control events are also wired", async () => {
  const makeSource = () => {
    const handlers = new Map<string, Set<(payload: unknown) => void>>();
    const source: AgentEventSource = {
      async listen(channel, handler) {
        const set = handlers.get(channel) ?? new Set();
        set.add(handler);
        handlers.set(channel, set);
        return () => {
          set.delete(handler);
        };
      }
    };
    return {
      source,
      emit(channel: string, payload: unknown) {
        for (const handler of handlers.get(channel) ?? []) handler(payload);
      }
    };
  };
  const local = makeSource();
  const control = makeSource();
  const combined = chatLiveEventSource(true, undefined, control.source, () => local.source);
  expect(combined).toBeDefined();
  const seen: string[] = [];
  const detach = await combined!.listen("agent://settled", (payload) => {
    seen.push((payload as { sessionId: string }).sessionId);
  });
  local.emit("agent://settled", { sessionId: "local-session" });
  control.emit("agent://settled", { sessionId: "control-session" });
  expect(seen).toEqual(["local-session", "control-session"]);
  detach();

  const controlOnly = chatLiveEventSource(false, undefined, control.source, () => local.source);
  expect(controlOnly).toBe(control.source);
  const localOnly = chatLiveEventSource(true, local.source, null, () => local.source);
  expect(localOnly).toBe(local.source);
});

test("native controller activation attaches fresh live listeners and replays the snapshot", async () => {
  // On a native shell the live hook is already subscribed to the local source
  // before remote control turns on. Activation must reattach it so the
  // snapshot handshake sees the new attachment generation instead of waiting
  // forever while every live event buffers behind the loading gate.
  const fake = fakeControlPort();
  fake.handle("session.snapshot", () =>
    snapshotResponse({
      status: "running",
      seq: 1,
      events: [{ kind: "delta", text: "Snapshot hello" }]
    })
  );
  const state = fakeEvolu({ executionDeviceId: DESKTOP });
  const { commands } = agentCommands();
  const { history } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu, false),
    history
  });
  expect(controllerRequests(fake, "session.snapshot")).toHaveLength(1);
  expect(text(tree)).toContain("Snapshot hello");
  tree.unmount();
});

test("a host holds Not sent while the runtime is answering a synced prompt", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const { commands } = agentCommands();
  const { history } = makeHistory([
    agentRecord([message("u1", "user", "Turn off the flashlight")])
  ]);
  const tree = await renderChat({
    agent: { commands, realm: "android", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu, false),
    history
  });
  await settle(30);
  expect(tree.root.findAllByProps({ "data-testid": "m1-turn-recovery" })).toHaveLength(0);
  expect(text(tree)).not.toContain("Not sent");

  commands.status = async () => ({
    running: false,
    queued: true,
    consentRequired: false,
    model: null,
    effort: null
  });
  await settle(300);
  expect(tree.root.findAllByProps({ "data-testid": "m1-turn-recovery" })).toHaveLength(0);

  commands.status = async () => ({
    running: false,
    queued: false,
    consentRequired: true,
    model: null,
    effort: null
  });
  await settle(300);
  expect(tree.root.findAllByProps({ "data-testid": "m1-turn-recovery" })).toHaveLength(0);

  commands.status = async () => ({
    running: false,
    queued: false,
    consentRequired: false,
    model: null,
    effort: null
  });
  await settle(300);
  expect(tree.root.findAllByProps({ "data-testid": "m1-turn-recovery" })).toHaveLength(0);
  await settle(1350);
  expect(tree.root.findAllByProps({ "data-testid": "m1-turn-recovery" })).toHaveLength(1);
  tree.unmount();
});

test("a freshly synced prompt waits through the dispatch grace before Not sent", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const { commands } = agentCommands();
  commands.status = async () => ({
    running: false,
    queued: false,
    consentRequired: false,
    model: null,
    effort: null
  });
  const fresh = {
    ...message("u1", "user", "Turn off the flashlight"),
    createdAt: new Date().toISOString()
  };
  const { history } = makeHistory([agentRecord([fresh])]);
  const tree = await renderChat({
    agent: { commands, realm: "android", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu, false),
    history
  });
  await settle(50);
  expect(tree.root.findAllByProps({ "data-testid": "m1-turn-recovery" })).toHaveLength(0);
  await settle(1650);
  expect(tree.root.findAllByProps({ "data-testid": "m1-turn-recovery" })).toHaveLength(1);
  tree.unmount();
});

test("a controller holds Not sent while the remote host is running or needs approval", async () => {
  const cases: Array<{
    status: "running" | "needs_approval";
    pendingApprovals: Array<{
      approvalRequestId: string;
      tool: string;
      summary: string;
      options: string[];
    }>;
  }> = [
    { status: "running", pendingApprovals: [] },
    {
      status: "needs_approval",
      pendingApprovals: [
        {
          approvalRequestId: "apr-1",
          tool: "device_flashlight",
          summary: "Turn off the flashlight",
          options: ["once", "always"]
        }
      ]
    }
  ];
  for (const { status, pendingApprovals } of cases) {
    const fake = fakeControlPort();
    fake.handle("session.snapshot", () => snapshotResponse({ status, seq: 0, pendingApprovals }));
    const state = fakeEvolu({ executionDeviceId: DESKTOP });
    const { history } = makeHistory([
      agentRecord([message("u1", "user", "Turn off the flashlight")])
    ]);
    const tree = await renderChat({
      control: controlProp(fake.port, state.evolu, true),
      history
    });
    await settle(30);
    expect(tree.root.findAllByProps({ "data-testid": "m1-turn-recovery" })).toHaveLength(0);
    expect(text(tree)).not.toContain("Not sent");
    tree.unmount();
  }
});
