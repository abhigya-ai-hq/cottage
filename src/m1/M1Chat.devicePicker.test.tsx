import { expect, test } from "bun:test";
import type { AuthPort } from "@/ports/auth";
import type { M1ChatAgent, M1ChatHistory } from "./M1Chat";
import { M1Chat } from "./M1Chat";
import type { AgentCommands } from "./agentCommands";
import type { AgentRemoteCommands } from "./agentRemote";
import type { AgentEventSource } from "./useAgentHistory";
import type { ConversationRecord, ProjectRecord } from "./conversationStore";
import type { Message } from "./session";
import type { DeviceRow, M1Evolu } from "./evoluSchema";
import type { M1Connection } from "./inference";
import type { ControlEventMessage, ControlPort } from "./remoteControl";
import { DEVICE_OFFLINE_REASON, WEB_LOCAL_CHAT_ONLY_REASON } from "./remoteControl";
import { hasLocalTargetOverride } from "./remoteControl/conversationTargetOverride";
import { getProjectRunTarget, setProjectRunTarget } from "./remoteControl/projectRunTarget";
import { readRemoteTargets, setRemoteTarget } from "./remote/remoteTarget";
import { getSshReadyKeys } from "./hosts/sshReadiness";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

const LOCAL = "local-device";
const DESKTOP = "desktop-device";
const CONVERSATION = "conversation-agent";
const KEY = "A".repeat(43);
const DESKTOP_KEY = "b".repeat(42) + "_";
const NOW = new Date(2026, 10, 30, 12, 0, 0);

const PILOT: ProjectRecord = {
  id: "pilot",
  name: "Pilot renewal",
  createdAt: "2026-12-01T09:00:00.000Z",
  instructions: null
};

class MemoryStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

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

function controllableSource() {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const source: AgentEventSource = {
    async listen(channel, handler) {
      let set = handlers.get(channel);
      if (set === undefined) {
        set = new Set();
        handlers.set(channel, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    }
  };
  return {
    source,
    emit(channel: string, payload: unknown) {
      for (const handler of [...(handlers.get(channel) ?? [])]) handler(payload);
    }
  };
}

function fakeRemoteCommands() {
  const calls = {
    hosts: 0,
    connect: [] as Array<{ conversationId: string; options: Record<string, unknown> }>,
    prompt: [] as Array<{ conversationId: string; text: string }>,
    disconnect: [] as string[]
  };
  let opened = 0;
  const remote: AgentRemoteCommands = {
    async hosts() {
      calls.hosts += 1;
      return [{ alias: "studio", hostname: "studio.example", user: "reader", port: 22 }];
    },
    async connect(conversationId, options) {
      const sessionId = `ses_remote_${++opened}`;
      calls.connect.push({
        conversationId,
        options: options as unknown as Record<string, unknown>
      });
      return {
        conversationId,
        sessionId,
        alias: options.alias,
        workspace: options.workspace ?? "/workspace",
        installed: false
      };
    },
    async disconnect(conversationId) {
      calls.disconnect.push(conversationId);
    },
    async fsList() {
      return [];
    },
    async prompt(conversationId, text) {
      calls.prompt.push({ conversationId, text });
      return { accepted: true };
    },
    async cancel() {
      return { cancelled: true };
    },
    async stop() {
      return { stopped: true };
    },
    async rulesList() {
      return [];
    },
    async ruleAdd() {
      return [];
    },
    async ruleRevoke() {
      return { removed: true, rules: [] };
    },
    async permissionReply() {
      return true;
    }
  };
  return { remote, calls };
}

function agentRecord(messages: readonly Message[] = [], projectId?: string): ConversationRecord {
  return {
    id: CONVERSATION,
    title: "Device chat",
    model: "gpt-oss-120b",
    // Catalog model so the composer's model control and stream agree.
    createdAt: "2026-12-07T09:12:00.000Z",
    ...(projectId === undefined ? {} : { projectId }),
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

function makeHistory(
  records: readonly ConversationRecord[],
  projects: readonly ProjectRecord[] = []
) {
  const appended: Array<{ conversationId: string; message: Message }> = [];
  const history: M1ChatHistory = {
    userId: "user-1",
    records,
    projects,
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
  control?: {
    port: ControlPort;
    evolu: M1Evolu;
    localDeviceId: string;
    userId: string;
    relayUrl: string;
    token: string;
    isWeb?: boolean;
  } | null;
  localDeviceId?: string | null;
  history: M1ChatHistory;
  storage?: NonNullable<Parameters<typeof M1Chat>[0]["storage"]> | null;
  streamChat?: () => Promise<{ text: string; model: string }>;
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
        storage={options.storage ?? null}
        conversationStorage={null}
        history={options.history}
        agent={options.agent ?? null}
        control={options.control ?? null}
        localDeviceId={options.localDeviceId}
        now={() => NOW}
      />
    );
  });
  await settle(5);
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

async function openPicker(tree: ReactTestRenderer): Promise<void> {
  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }).props.onClick();
  });
  await settle();
}

async function chooseOption(tree: ReactTestRenderer, key: string): Promise<void> {
  await openPicker(tree);
  const option = tree.root
    .findAllByProps({ "data-testid": "m1-device-picker-option" })
    .find((node) => node.props["data-device-key"] === key);
  if (option === undefined) throw new Error(`missing picker option ${key}`);
  await act(async () => {
    option.props.onClick();
  });
  await settle(5);
}

function pickerOption(tree: ReactTestRenderer, key: string): ReactTestInstance | undefined {
  return tree.root
    .findAllByProps({ "data-testid": "m1-device-picker-option" })
    .find((node) => node.props["data-device-key"] === key);
}

async function chooseNoProject(tree: ReactTestRenderer): Promise<void> {
  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-project-picker-trigger" }).props.onClick();
  });
  await settle(5);
  const row = tree.root
    .findAllByProps({ role: "menuitemradio" })
    .find((node) => visibleText(node).trim().startsWith("No project"));
  if (row === undefined) throw new Error("missing No project row");
  await act(async () => {
    row.props.onClick();
  });
  await settle(5);
}

async function openProjectNewThread(tree: ReactTestRenderer, projectName: string): Promise<void> {
  await act(async () => {
    tree.root
      .findByProps({ "aria-label": `Open project ${projectName}` })
      .props.onClick({ currentTarget: null });
  });
  await settle(5);
  const projectPage = tree.root.findByProps({ "data-testid": "m1-project-home" });
  const pageNewChat = projectPage
    .findAllByType("button")
    .find((node) => visibleText(node).trim() === "New thread");
  if (pageNewChat === undefined) throw new Error(`missing New thread for ${projectName}`);
  await act(async () => {
    pageNewChat.props.onClick();
  });
  await settle(10);
}

function expectDevicePill(tree: ReactTestRenderer, label: string): void {
  const triggers = tree.root.findAllByProps({ "data-testid": "m1-device-picker-trigger" });
  expect(triggers.length).toBeGreaterThan(0);
  expect(triggers.every((node) => visibleText(node).includes(label))).toBe(true);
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

test("a native chat with the control picker keeps the local agent path unchanged", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const { commands, calls } = agentCommands();
  const { history, appended } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history
  });

  expect(tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" })).toBeDefined();
  expect(
    tree.root.findByType("header").findAllByProps({ "data-testid": "m1-device-picker-trigger" })
  ).toHaveLength(0);
  expect(
    tree.root
      .findByProps({ "data-testid": "m1-thread-console" })
      .findAllByProps({ "data-testid": "m1-device-picker-trigger" })
  ).toHaveLength(1);
  expect(tree.root.findByProps({ "data-testid": "m1-thread-tray" })).toBeDefined();
  expect(
    tree.root
      .findByProps({ "data-testid": "m1-composer-toolbar" })
      .findAllByProps({ "data-testid": "m1-device-picker-trigger" })
  ).toHaveLength(0);
  await submitPrompt(tree, "Hello local");

  expect(calls.status).toBe(1);
  expect(calls.prompt).toEqual([{ conversationId: CONVERSATION, text: "Hello local" }]);
  expect(fake.calls.requests.filter((call) => call.kind.startsWith("session."))).toEqual([]);
  expect(appended).toHaveLength(1);
  expect(appended[0]?.message.role).toBe("user");
  expect(state.tables.conversation[0]?.executionDeviceId).toBeNull();
  tree.unmount();
});

test("an active thread keeps the project picker in its composer toolbar", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const localProject = {
    id: "local-notes",
    name: "Local notes",
    createdAt: "2026-12-01T09:00:00.000Z",
    instructions: null
  };
  const { commands } = agentCommands();
  const { history } = makeHistory(
    [agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")], "pilot")],
    [PILOT, localProject]
  );
  const assignments: Array<{ conversationId: string; projectId: string | null }> = [];
  history.setConversationProject = async (conversationId, projectId) => {
    assignments.push({ conversationId, projectId });
  };
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history
  });

  const slot = tree.root.findByProps({ "data-testid": "m1-project-slot" });
  expect(visibleText(slot.findByProps({ "data-testid": "m1-project-picker-trigger" }))).toContain(
    "Pilot renewal"
  );
  for (const tray of tree.root.findAllByProps({ "data-testid": "m1-thread-tray" })) {
    expect(tray.findAllByProps({ "data-testid": "m1-project-picker-trigger" })).toHaveLength(0);
  }
  await act(async () => {
    slot.findByProps({ "data-testid": "m1-project-picker-trigger" }).props.onClick();
  });
  await settle(5);
  const row = tree.root
    .findAllByProps({ role: "menuitemradio" })
    .find((node) => visibleText(node).trim().startsWith("Local notes"));
  expect(row).toBeDefined();
  await act(async () => {
    row?.props.onClick();
  });
  await settle(5);
  expect(assignments).toEqual([{ conversationId: CONVERSATION, projectId: "local-notes" }]);
  tree.unmount();
});

test("selecting another host mid-chat persists it, prompts remotely, and mirrors live events without duplicate assistant writes", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const { commands, calls } = agentCommands();
  const { history, appended } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history
  });

  await chooseOption(tree, `host:${DESKTOP}`);
  expect(state.tables.conversation[0]?.executionDeviceId).toBe(DESKTOP);
  expect(tree.root.findAllByProps({ "data-testid": "m1-device-picker-notice" })).toHaveLength(0);

  await submitPrompt(tree, "Run remotely");

  const sessionCalls = fake.calls.requests.filter((call) => call.kind.startsWith("session."));
  expect(sessionCalls.map((call) => call.kind)).toEqual(["session.start", "session.prompt"]);
  expect(sessionCalls[0]).toMatchObject({
    deviceId: DESKTOP,
    payload: { conversationId: CONVERSATION }
  });
  expect(sessionCalls[0]?.payload.workspaceRoot).toBeUndefined();
  expect(sessionCalls[1]?.payload).toEqual({
    conversationId: CONVERSATION,
    text: "Run remotely"
  });
  // No local runtime turn was started for the remote target.
  expect(calls.prompt).toEqual([]);
  expect(calls.start).toEqual([]);
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);

  // A live delta from the host appears in the transcript through the existing reducer.
  await act(async () => {
    fake.emitEvent({
      deviceId: DESKTOP,
      v: 1,
      seq: 1,
      kind: "session.event",
      conversationId: CONVERSATION,
      eventSeq: 1,
      event: { kind: "delta", text: "Remote hello" }
    });
  });
  await settle(5);
  expect(text(tree)).toContain("Remote hello");
  // The controller never appends an assistant row; the host owns the stored transcript.
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  tree.unmount();
});

test("a host that goes offline greys the console, marks the tray pill, and keeps the draft", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const { commands } = agentCommands();
  const { history, appended } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history
  });

  await chooseOption(tree, `host:${DESKTOP}`);
  await act(async () => {
    fake.emitPresence([]);
  });
  await settle(5);

  expect(tree.root.findAllByProps({ "data-testid": "m1-device-picker-notice" })).toEqual([]);
  expect(tree.root.findByProps({ "data-testid": "m1-thread-console" }).props["data-state"]).toBe(
    "blocked"
  );
  const trigger = tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" });
  expect(trigger.props.title).toContain(DEVICE_OFFLINE_REASON);
  expect(trigger.props["aria-label"]).toContain("offline");
  expect(
    visibleText(tree.root.findByProps({ "data-testid": "m1-device-picker-current-status" }))
  ).toBe("Offline");
  expect(
    visibleText(tree.root.findByProps({ "data-testid": "m1-composer-blocked-reason" }))
  ).toContain(DEVICE_OFFLINE_REASON);
  const textarea = tree.root.findByType("textarea");
  expect(textarea.props.disabled).toBe(true);
  await act(async () => {
    textarea.props.onChange({ target: { value: "Wait for host" } });
  });
  const form = tree.root.findByType("form");
  await act(async () => {
    form.props.onSubmit({ preventDefault() {} });
    await Promise.resolve();
  });
  await settle(5);

  expect(fake.calls.requests.filter((call) => call.kind.startsWith("session."))).toEqual([]);
  expect(appended).toEqual([]);
  expect(tree.root.findByType("textarea").props.value).toBe("Wait for host");

  await openPicker(tree);
  const offline = pickerOption(tree, `host:${DESKTOP}`);
  expect(offline?.props.disabled).toBe(true);
  expect(visibleText(offline!)).toContain("Offline");
  expect(offline?.props.title).toContain(DEVICE_OFFLINE_REASON);
  tree.unmount();
});

test("a remote prompt failure keeps the user's text recoverable and never falls back locally", async () => {
  const fake = fakeControlPort();
  fake.handle("session.prompt", () => {
    const error = new Error("device offline") as Error & { code?: string };
    error.code = "offline";
    throw error;
  });
  const state = fakeEvolu();
  const { commands, calls } = agentCommands();
  const { history, appended } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history
  });

  await chooseOption(tree, `host:${DESKTOP}`);
  await submitPrompt(tree, "Will fail");

  expect(
    fake.calls.requests.filter((call) => call.kind.startsWith("session.")).map((call) => call.kind)
  ).toEqual(["session.start", "session.prompt"]);
  expect(calls.prompt).toEqual([]);
  expect(calls.start).toEqual([]);
  expect(tree.root.findByType("textarea").props.value).toBe("Will fail");
  expect(text(tree)).toContain("This device is offline.");
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  tree.unmount();
});

test("web local stays chat-only with the stream, and switching to a host and back routes each turn correctly", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const { history, appended } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    agent: null,
    control: controlProp(fake.port, state.evolu, true),
    history
  });

  await openPicker(tree);
  const local = pickerOption(tree, "local");
  expect(local?.props.disabled).toBe(false);
  expect(local?.props["data-chat-only"]).toBe("true");
  expect(visibleText(local!)).toContain("Chat only");
  expect(visibleText(local!)).not.toContain(WEB_LOCAL_CHAT_ONLY_REASON);

  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }).props.onClick();
  });
  await submitPrompt(tree, "Web local chat");
  expect((tree as unknown as { streamCalls?: () => number }).streamCalls?.()).toBe(1);
  expect(fake.calls.requests.filter((call) => call.kind.startsWith("session."))).toEqual([]);
  const beforeRemote = appended.length;

  // Switching from web to a host and back to this device must work both ways.
  await chooseOption(tree, `host:${DESKTOP}`);
  await openPicker(tree);
  const localAgain = pickerOption(tree, "local");
  expect(localAgain?.props.disabled).toBe(false);
  expect(localAgain?.props["data-chat-only"]).toBe("true");
  await act(async () => {
    localAgain!.props.onClick();
  });
  await settle(5);
  expect(state.tables.conversation[0]?.executionDeviceId).toBeNull();
  expect(
    visibleText(tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }))
  ).toContain("This device");
  expect(fake.calls.requests.filter((call) => call.kind.startsWith("session."))).toEqual([]);

  await chooseOption(tree, `host:${DESKTOP}`);
  await submitPrompt(tree, "Web remote turn");
  expect((tree as unknown as { streamCalls?: () => number }).streamCalls?.()).toBe(1);
  const sessionCalls = fake.calls.requests.filter((call) => call.kind.startsWith("session."));
  expect(sessionCalls.map((call) => call.kind)).toEqual(["session.start", "session.prompt"]);
  expect(sessionCalls[1]?.payload).toEqual({
    conversationId: CONVERSATION,
    text: "Web remote turn"
  });
  // Local stream appended its own reply; the remote turn adds only its user row.
  expect(appended.length).toBe(beforeRemote + 1);
  expect(appended[appended.length - 1]?.message.role).toBe("user");
  tree.unmount();
});

test("a nested SSH target pulls ssh.list and starts the session with sshAlias", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const storage = new MemoryStorage();
  setProjectRunTarget(storage, "pilot", {
    deviceId: `ssh:${DESKTOP}:build`,
    path: "/home/reader/build"
  });
  const { commands } = agentCommands();
  const { history } = makeHistory(
    [agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")], "pilot")],
    [PILOT]
  );
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(10);

  expect(fake.calls.requests).toContainEqual({
    deviceId: DESKTOP,
    kind: "ssh.list",
    payload: {}
  });
  // The project's canonical default already names this target, so the row is
  // current and no conversation override is needed.
  expect(
    visibleText(tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }))
  ).toContain("build");
  expect(state.tables.conversation[0]?.executionDeviceId).toBeNull();

  await submitPrompt(tree, "SSH run");
  const start = fake.calls.requests.find((call) => call.kind === "session.start");
  expect(start).toMatchObject({
    deviceId: DESKTOP,
    payload: {
      conversationId: CONVERSATION,
      sshAlias: "build",
      workspaceRoot: "/home/reader/build"
    }
  });
  expect(fake.calls.requests.some((call) => call.kind === "session.prompt")).toBe(true);
  tree.unmount();
});

// Deliberately waits out two 2 s settle fallbacks; give it headroom beyond the
// default 5 s test budget so a slow runner does not leave act() overlapping.
test("switching from a local turn to a control host accepts the host settle and unlocks the run", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const { commands, calls } = agentCommands();
  const source = controllableSource();
  const { history } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: source.source },
    control: controlProp(fake.port, state.evolu),
    history
  });

  await submitPrompt(tree, "Local turn");
  expect(calls.prompt).toEqual([{ conversationId: CONVERSATION, text: "Local turn" }]);
  expect(tree.root.findAllByProps({ "aria-label": "Stop generating" })).toHaveLength(1);
  await act(async () => {
    source.emit("agent://settled", {
      conversationId: CONVERSATION,
      sessionId: "session-1",
      aborted: false
    });
  });
  await settle(2100);
  expect(tree.root.findAllByProps({ "aria-label": "Stop generating" })).toHaveLength(0);

  // Mid-chat switch: the control host's settle must end the run even though a
  // local session id was watched earlier in this same chat.
  await chooseOption(tree, `host:${DESKTOP}`);
  await submitPrompt(tree, "Remote turn after local");
  expect(fake.calls.requests.filter((call) => call.kind === "session.prompt")).toHaveLength(1);
  expect(tree.root.findAllByProps({ "aria-label": "Stop generating" })).toHaveLength(1);
  await act(async () => {
    fake.emitEvent({
      deviceId: DESKTOP,
      v: 1,
      seq: 2,
      kind: "session.event",
      conversationId: CONVERSATION,
      eventSeq: 2,
      event: { kind: "settled", sessionId: "host-session", aborted: false }
    });
  });
  await settle(2100);
  expect(tree.root.findAllByProps({ "aria-label": "Stop generating" })).toHaveLength(0);
  tree.unmount();
}, 15_000);

test("control approvals answer through the control port and clear when the host resolves them", async () => {
  const fake = fakeControlPort();
  fake.handle("session.approval_reply", () => ({ ok: true }));
  const state = fakeEvolu();
  const { history } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    agent: null,
    control: controlProp(fake.port, state.evolu, true),
    history
  });

  await chooseOption(tree, `host:${DESKTOP}`);
  await submitPrompt(tree, "Run remote with approval");
  const request = (approvalRequestId: string) => {
    fake.emitEvent({
      deviceId: DESKTOP,
      v: 1,
      seq: 3,
      kind: "session.approval_request",
      conversationId: CONVERSATION,
      approvalRequestId,
      tool: "bash",
      summary: "Run the test suite.",
      options: ["once", "deny", "remember"]
    });
  };
  const button = (label: string) =>
    tree.root
      .findAllByType("button")
      .find((node) => visibleText(node).replace(/\s+/g, " ").trim() === label);

  await act(async () => {
    request("approval-1");
  });
  await settle(5);
  await act(async () => {
    button("Once")?.props.onClick();
  });
  await settle(5);
  const replies = fake.calls.requests.filter((call) => call.kind === "session.approval_reply");
  expect(replies).toEqual([
    {
      deviceId: DESKTOP,
      kind: "session.approval_reply",
      payload: {
        conversationId: CONVERSATION,
        approvalRequestId: "approval-1",
        confirmed: true,
        remember: false
      }
    }
  ]);
  expect(button("Once")).toBeUndefined();

  await act(async () => {
    request("approval-2");
  });
  await settle(5);
  await act(async () => {
    button("Deny")?.props.onClick();
  });
  await settle(5);
  expect(
    fake.calls.requests
      .filter((call) => call.kind === "session.approval_reply")
      .map((call) => call.payload)
  ).toEqual([
    {
      conversationId: CONVERSATION,
      approvalRequestId: "approval-1",
      confirmed: true,
      remember: false
    },
    {
      conversationId: CONVERSATION,
      approvalRequestId: "approval-2",
      confirmed: false,
      remember: false
    }
  ]);

  await act(async () => {
    request("approval-3");
  });
  await settle(5);
  expect(button("Once")).toBeDefined();
  await act(async () => {
    fake.emitEvent({
      deviceId: DESKTOP,
      v: 1,
      seq: 4,
      kind: "session.approval_resolved",
      conversationId: CONVERSATION,
      approvalRequestId: "approval-3",
      confirmed: false
    });
  });
  await settle(5);
  expect(button("Once")).toBeUndefined();
  tree.unmount();
});

test("a saved remote target that is no longer listed still shows the picker and can recover to local", async () => {
  const fake = fakeControlPort();
  fake.setOnline([]);
  const state = fakeEvolu({
    executionDeviceId: DESKTOP,
    devices: [deviceRow(LOCAL, "My laptop")]
  });
  const { commands } = agentCommands();
  const { history } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history
  });

  const trigger = tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" });
  expect(trigger.props.title).toContain("isn't available");
  expect(trigger.props["aria-label"]).toContain("isn't available");
  expect(
    visibleText(tree.root.findByProps({ "data-testid": "m1-device-picker-current-status" }))
  ).toBe("Unavailable");
  expect(tree.root.findAllByProps({ "data-testid": "m1-device-picker-notice" })).toEqual([]);
  expect(tree.root.findByProps({ "data-testid": "m1-thread-console" }).props["data-state"]).toBe(
    "blocked"
  );
  expect(tree.root.findByType("textarea").props.disabled).toBe(true);
  await openPicker(tree);
  const local = pickerOption(tree, "local");
  expect(local?.props.disabled).toBe(false);
  await act(async () => {
    local?.props.onClick();
  });
  await settle(5);
  expect(state.tables.conversation[0]?.executionDeviceId).toBeNull();
  expect(
    tree.root.findByProps({ "data-testid": "m1-thread-console" }).props["data-state"]
  ).toBeUndefined();
  expect(tree.root.findByType("textarea").props.disabled).toBe(false);
  tree.unmount();
});

test("Stop on a web control-remote turn sends session.cancel to the host", async () => {
  const fake = fakeControlPort();
  fake.handle("session.cancel", () => ({ cancelled: true }));
  const state = fakeEvolu();
  const { history } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    agent: null,
    control: controlProp(fake.port, state.evolu, true),
    history
  });

  await chooseOption(tree, `host:${DESKTOP}`);
  await submitPrompt(tree, "Cancel me remotely");
  const stop = tree.root.findAllByProps({ "aria-label": "Stop generating" })[0];
  expect(stop).toBeDefined();
  await act(async () => {
    stop?.props.onClick();
  });
  await settle(5);
  expect(fake.calls.requests).toContainEqual({
    deviceId: DESKTOP,
    kind: "session.cancel",
    payload: { conversationId: CONVERSATION }
  });
  tree.unmount();
});

test("a canonical host project default drives the header picker and control prompt for a conversation without override", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const storage = new MemoryStorage();
  setProjectRunTarget(storage, "pilot", { deviceId: DESKTOP, path: null });
  const { commands, calls } = agentCommands();
  const { history, appended } = makeHistory(
    [agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")], "pilot")],
    [PILOT]
  );
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(10);

  expect(
    visibleText(tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }))
  ).toContain("Studio Mac");
  await submitPrompt(tree, "Run on project host");
  const sessionCalls = fake.calls.requests.filter((call) => call.kind.startsWith("session."));
  expect(sessionCalls.map((call) => call.kind)).toEqual(["session.start", "session.prompt"]);
  expect(sessionCalls[0]).toMatchObject({
    deviceId: DESKTOP,
    payload: { conversationId: CONVERSATION }
  });
  expect(calls.prompt).toEqual([]);
  expect(calls.start).toEqual([]);
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  tree.unmount();
});

test("a migrated legacy SSH default loads local aliases and runs through the native remote path", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const storage = new MemoryStorage();
  setRemoteTarget(storage, "pilot", { alias: "studio", path: "/home/reader/pilot" });
  const { commands, calls } = agentCommands();
  const remote = fakeRemoteCommands();
  const { history } = makeHistory(
    [agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")], "pilot")],
    [PILOT]
  );
  const tree = await renderChat({
    agent: {
      commands,
      realm: "desktop",
      evolu: state.evolu,
      source: fakeSource(),
      remote: remote.remote
    },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(15);

  expect(getProjectRunTarget(storage, "pilot")).toEqual({
    kind: "target",
    deviceId: `ssh:${LOCAL}:studio`,
    path: "/home/reader/pilot"
  });
  expect(readRemoteTargets(storage)).toEqual({});
  expect(
    visibleText(tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }))
  ).toContain("studio");

  await submitPrompt(tree, "Run on local SSH default");
  expect(remote.calls.connect).toHaveLength(1);
  expect(remote.calls.connect[0]).toMatchObject({ conversationId: CONVERSATION });
  expect(remote.calls.connect[0]?.options).toMatchObject({
    alias: "studio",
    workspace: "/home/reader/pilot"
  });
  expect(remote.calls.prompt).toEqual([
    { conversationId: CONVERSATION, text: "Run on local SSH default" }
  ]);
  expect(fake.calls.requests.filter((call) => call.kind.startsWith("session."))).toEqual([]);
  expect(calls.prompt).toEqual([]);
  tree.unmount();
});

test("an explicit This device choice beats a remote project default and runs locally", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const storage = new MemoryStorage();
  setProjectRunTarget(storage, "pilot", { deviceId: DESKTOP, path: null });
  const { commands, calls } = agentCommands();
  const { history } = makeHistory(
    [agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")], "pilot")],
    [PILOT]
  );
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(10);
  expect(
    visibleText(tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }))
  ).toContain("Studio Mac");

  await chooseOption(tree, "local");
  await settle(5);
  expect(hasLocalTargetOverride(storage, CONVERSATION)).toBe(true);
  expect(state.tables.conversation[0]?.executionDeviceId).toBeNull();
  expect(
    visibleText(tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }))
  ).toContain("This device");

  await submitPrompt(tree, "Local override");
  expect(calls.prompt).toEqual([{ conversationId: CONVERSATION, text: "Local override" }]);
  expect(fake.calls.requests.filter((call) => call.kind.startsWith("session."))).toEqual([]);
  tree.unmount();
});

test("a remote project created with a known local device id saves a canonical SSH default", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const storage = new MemoryStorage();
  const remote = fakeRemoteCommands();
  const { commands } = agentCommands();
  const { history } = makeHistory([], []);
  history.createProject = async () => "remote-project";
  const tree = await renderChat({
    agent: {
      commands,
      realm: "desktop",
      evolu: state.evolu,
      source: fakeSource(),
      remote: remote.remote
    },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(10);

  await chooseOption(tree, `ssh:${LOCAL}:studio`);

  await act(async () => {
    tree.root
      .findByProps({ "data-testid": "m1-project-picker" })
      .findByProps({ "data-testid": "m1-project-picker-trigger" })
      .props.onClick();
  });
  await settle(5);
  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-project-picker-create" }).props.onClick();
  });
  await settle(5);
  await act(async () => {
    tree.root
      .findByProps({ "data-testid": "m1-create-project-name" })
      .props.onChange({ target: { value: "Site notes" } });
    tree.root
      .findByProps({ "data-testid": "m1-create-project-remote-path" })
      .props.onChange({ target: { value: "/srv/site-notes" } });
  });
  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-create-project-submit" }).props.onClick();
  });
  await settle(10);

  expect(getProjectRunTarget(storage, "remote-project")).toEqual({
    kind: "target",
    deviceId: `ssh:${LOCAL}:studio`,
    path: "/srv/site-notes"
  });
  expect(readRemoteTargets(storage)).toEqual({});
  tree.unmount();
});

test("clearing a canonical project default returns a draft to this device", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const storage = new MemoryStorage();
  setProjectRunTarget(storage, "pilot", {
    deviceId: `ssh:${LOCAL}:studio`,
    path: "/home/reader/pilot"
  });
  const remote = fakeRemoteCommands();
  const { commands } = agentCommands();
  const { history } = makeHistory([], [PILOT]);
  const tree = await renderChat({
    agent: {
      commands,
      realm: "desktop",
      evolu: state.evolu,
      source: fakeSource(),
      remote: remote.remote
    },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(10);

  const projectPicker = () => tree.root.findByProps({ "data-testid": "m1-project-picker" });
  await chooseOption(tree, `ssh:${LOCAL}:studio`);

  await act(async () => {
    projectPicker().findByProps({ "data-testid": "m1-project-picker-trigger" }).props.onClick();
  });
  await settle(5);
  const projectRow = tree.root
    .findAllByProps({ role: "menuitemradio" })
    .find((node) => visibleText(node).trim().startsWith("Pilot renewal"));
  expect(projectRow).toBeDefined();
  await act(async () => {
    projectRow?.props.onClick();
  });
  await settle(5);

  await chooseOption(tree, "local");
  await settle(10);

  // Switching the draft to this device clears the chosen project with a reason;
  // the project's own saved default is left alone.
  expect(getProjectRunTarget(storage, "pilot")).toEqual({
    kind: "target",
    deviceId: `ssh:${LOCAL}:studio`,
    path: "/home/reader/pilot"
  });
  const clearedTrigger = projectPicker().findByProps({
    "data-testid": "m1-project-picker-trigger"
  });
  expect(visibleText(clearedTrigger)).toBe("");
  expect(clearedTrigger.props["aria-label"]).toBe("Project for this thread: No project");
  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-project-picker-notice" }))).toBe(
    "Pilot renewal isn't on this device. Choose a project."
  );
  const triggers = tree.root.findAllByProps({ "data-testid": "m1-device-picker-trigger" });
  expect(triggers.length).toBeGreaterThan(0);
  expect(triggers.every((node) => visibleText(node).includes("This device"))).toBe(true);
  tree.unmount();
});

test("a canonical peer SSH project default starts the session on its host with the saved folder", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const storage = new MemoryStorage();
  setProjectRunTarget(storage, "pilot", {
    deviceId: `ssh:${DESKTOP}:build`,
    path: "/home/reader/pilot"
  });
  const { commands, calls } = agentCommands();
  const { history } = makeHistory(
    [agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")], "pilot")],
    [PILOT]
  );
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(15);

  expect(
    visibleText(tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }))
  ).toContain("build");

  await submitPrompt(tree, "Run on peer SSH default");
  const start = fake.calls.requests.find((call) => call.kind === "session.start");
  expect(start).toMatchObject({
    deviceId: DESKTOP,
    payload: {
      conversationId: CONVERSATION,
      sshAlias: "build",
      workspaceRoot: "/home/reader/pilot"
    }
  });
  expect(calls.prompt).toEqual([]);
  expect(getSshReadyKeys().has(`ssh:${DESKTOP}:build`)).toBe(true);
  tree.unmount();
});

test("a conversation SSH override keeps its project's remote folder for control prompts", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu({ executionDeviceId: `ssh:${DESKTOP}:build` });
  const storage = new MemoryStorage();
  setProjectRunTarget(storage, "pilot", {
    deviceId: `ssh:${DESKTOP}:build`,
    path: "/home/reader/pilot"
  });
  const { commands, calls } = agentCommands();
  const { history } = makeHistory(
    [agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")], "pilot")],
    [PILOT]
  );
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(15);

  await submitPrompt(tree, "Override keeps folder");
  const start = fake.calls.requests.find((call) => call.kind === "session.start");
  expect(start).toMatchObject({
    deviceId: DESKTOP,
    payload: {
      conversationId: CONVERSATION,
      sshAlias: "build",
      workspaceRoot: "/home/reader/pilot"
    }
  });
  expect(calls.prompt).toEqual([]);
  tree.unmount();
});

test("a local SSH override without a project uses the app-managed workspace", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu({ executionDeviceId: `ssh:${LOCAL}:studio` });
  const storage = new MemoryStorage();
  const { commands, calls } = agentCommands();
  const remote = fakeRemoteCommands();
  const { history, appended } = makeHistory([
    agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")])
  ]);
  const tree = await renderChat({
    agent: {
      commands,
      realm: "desktop",
      evolu: state.evolu,
      source: fakeSource(),
      remote: remote.remote
    },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(15);

  expect(tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" })).toBeDefined();
  await submitPrompt(tree, "No project folder");
  expect(remote.calls.connect).toHaveLength(1);
  expect(remote.calls.connect[0]?.conversationId).toBe(CONVERSATION);
  expect(remote.calls.connect[0]?.options).toMatchObject({ alias: "studio" });
  expect(remote.calls.connect[0]?.options).not.toHaveProperty("workspace");
  expect(remote.calls.prompt).toEqual([
    { conversationId: CONVERSATION, text: "No project folder" }
  ]);
  expect(calls.prompt).toEqual([]);
  expect(calls.start).toEqual([]);
  expect(fake.calls.requests.filter((call) => call.kind.startsWith("session."))).toEqual([]);
  expect(tree.root.findAllByProps({ "data-testid": "m1-run-target-blocker" })).toHaveLength(0);
  expect(tree.root.findByType("textarea").props.value).toBe("");
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  tree.unmount();
});

test("a linked host draft without a project starts remotely without a workspace", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const { commands, calls } = agentCommands();
  const { history, appended } = makeHistory([]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history
  });
  await settle(10);

  await chooseOption(tree, `host:${DESKTOP}`);
  await submitPrompt(tree, "Remote no project");
  const sessionCalls = fake.calls.requests.filter((call) => call.kind.startsWith("session."));
  expect(sessionCalls.map((call) => call.kind)).toEqual(["session.start", "session.prompt"]);
  expect(sessionCalls[0]?.deviceId).toBe(DESKTOP);
  expect(sessionCalls[0]?.payload).not.toHaveProperty("workspaceRoot");
  expect(sessionCalls[0]?.payload).toMatchObject({ conversationId: expect.any(String) });
  expect(sessionCalls[1]?.payload).toEqual({
    conversationId: sessionCalls[0]?.payload.conversationId,
    text: "Remote no project"
  });
  expect(calls.prompt).toEqual([]);
  expect(calls.start).toEqual([]);
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  tree.unmount();
});

test("a peer SSH draft without a project starts remotely without a workspace root", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const { commands, calls } = agentCommands();
  const { history, appended } = makeHistory([]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history
  });
  await settle(15);

  await chooseOption(tree, `ssh:${DESKTOP}:build`);
  await submitPrompt(tree, "Peer SSH no project");
  const sessionCalls = fake.calls.requests.filter((call) => call.kind.startsWith("session."));
  expect(sessionCalls.map((call) => call.kind)).toEqual(["session.start", "session.prompt"]);
  expect(sessionCalls[0]?.deviceId).toBe(DESKTOP);
  expect(sessionCalls[0]?.payload).not.toHaveProperty("workspaceRoot");
  expect(sessionCalls[0]?.payload).toMatchObject({
    conversationId: expect.any(String),
    sshAlias: "build"
  });
  expect(sessionCalls[1]?.payload).toEqual({
    conversationId: sessionCalls[0]?.payload.conversationId,
    text: "Peer SSH no project"
  });
  expect(calls.prompt).toEqual([]);
  expect(calls.start).toEqual([]);
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  tree.unmount();
});

test("a remote conversation whose project is gone sends without a workspace root", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu({ executionDeviceId: `ssh:${LOCAL}:studio` });
  const storage = new MemoryStorage();
  const { commands, calls } = agentCommands();
  const remote = fakeRemoteCommands();
  const { history, appended } = makeHistory(
    [
      agentRecord(
        [message("m1", "user", "Hi"), message("m2", "assistant", "Hello")],
        "deleted-project"
      )
    ],
    []
  );
  const tree = await renderChat({
    agent: {
      commands,
      realm: "desktop",
      evolu: state.evolu,
      source: fakeSource(),
      remote: remote.remote
    },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(15);

  expect(tree.root.findAllByProps({ "data-testid": "m1-run-target-blocker" })).toHaveLength(0);
  await submitPrompt(tree, "Continues after project loss");
  expect(remote.calls.connect).toHaveLength(1);
  expect(remote.calls.connect[0]?.conversationId).toBe(CONVERSATION);
  expect(remote.calls.connect[0]?.options).toMatchObject({ alias: "studio" });
  expect(remote.calls.connect[0]?.options).not.toHaveProperty("workspace");
  expect(remote.calls.prompt).toEqual([
    { conversationId: CONVERSATION, text: "Continues after project loss" }
  ]);
  expect(calls.prompt).toEqual([]);
  expect(calls.start).toEqual([]);
  expect(fake.calls.requests.filter((call) => call.kind.startsWith("session."))).toEqual([]);
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  tree.unmount();
});

test("a no-project remote session start failure keeps the draft and never runs locally", async () => {
  const fake = fakeControlPort();
  fake.handle("session.start", () => {
    const error = new Error("host rejected") as Error & { code?: string };
    error.code = "offline";
    throw error;
  });
  const state = fakeEvolu();
  const { commands, calls } = agentCommands();
  const { history, appended } = makeHistory([]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history
  });
  await settle(10);

  await chooseOption(tree, `host:${DESKTOP}`);
  await submitPrompt(tree, "Remote start fails");
  expect(fake.calls.requests.filter((call) => call.kind === "session.start")).toHaveLength(1);
  expect(fake.calls.requests.filter((call) => call.kind === "session.prompt")).toEqual([]);
  expect(calls.prompt).toEqual([]);
  expect(calls.start).toEqual([]);
  expect(tree.root.findByType("textarea").props.value).toBe("Remote start fails");
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  tree.unmount();
});

test("an invalid saved target still blocks a send", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const storage = new MemoryStorage();
  storage.setItem("cottage.m1.project.runtarget.v1", "null");
  const { commands, calls } = agentCommands();
  const { history, appended } = makeHistory(
    [agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")], "pilot")],
    [PILOT]
  );
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(15);

  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-run-target-blocker" }))).toContain(
    "unreadable"
  );
  await submitPrompt(tree, "Blocked by invalid target");
  expect(appended).toEqual([]);
  expect(calls.prompt).toEqual([]);
  expect(calls.start).toEqual([]);
  expect(fake.calls.requests.filter((call) => call.kind.startsWith("session."))).toEqual([]);
  expect(tree.root.findByType("textarea").props.value).toBe("Blocked by invalid target");
  tree.unmount();
});

test("a canonical local SSH target runs through the native helper without a control shell", async () => {
  const state = fakeEvolu();
  const storage = new MemoryStorage();
  setProjectRunTarget(storage, "pilot", {
    deviceId: `ssh:${LOCAL}:studio`,
    path: "/home/reader/pilot"
  });
  const { commands, calls } = agentCommands();
  const remote = fakeRemoteCommands();
  const { history } = makeHistory(
    [agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")], "pilot")],
    [PILOT]
  );
  const tree = await renderChat({
    agent: {
      commands,
      realm: "desktop",
      evolu: state.evolu,
      source: fakeSource(),
      remote: remote.remote
    },
    localDeviceId: LOCAL,
    history,
    storage
  });
  await settle(15);

  await submitPrompt(tree, "Native local SSH");
  expect(remote.calls.connect).toHaveLength(1);
  expect(remote.calls.connect[0]?.options).toMatchObject({
    alias: "studio",
    workspace: "/home/reader/pilot"
  });
  expect(remote.calls.prompt).toEqual([{ conversationId: CONVERSATION, text: "Native local SSH" }]);
  expect(calls.prompt).toEqual([]);
  expect(getSshReadyKeys().has(`ssh:${LOCAL}:studio`)).toBe(true);
  tree.unmount();
});

test("a pending legacy SSH target with no native remote helper blocks instead of streaming locally", async () => {
  const storage = new MemoryStorage();
  setRemoteTarget(storage, "pilot", { alias: "studio", path: "/home/reader/pilot" });
  const { history, appended } = makeHistory(
    [agentRecord([message("m1", "user", "Hi"), message("m2", "assistant", "Hello")], "pilot")],
    [PILOT]
  );
  const tree = await renderChat({
    agent: null,
    history,
    storage
  });
  await settle(10);

  await submitPrompt(tree, "No remote helper");
  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-run-target-blocker" }))).toContain(
    "can't run on that SSH host"
  );
  expect(appended).toEqual([]);
  expect((tree as unknown as { streamCalls?: () => number }).streamCalls?.()).toBe(0);
  tree.unmount();
});

test("a new chat on an online host with no project is not blocked and sends without a workspace root", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const storage = new MemoryStorage();
  setProjectRunTarget(storage, "pilot", { deviceId: DESKTOP, path: null });
  const { commands, calls } = agentCommands();
  const { history } = makeHistory([], [PILOT]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(10);
  await chooseOption(tree, `host:${DESKTOP}`);
  await settle(5);

  expect(tree.root.findAllByProps({ "data-testid": "m1-device-picker-notice" })).toEqual([]);
  expect(tree.root.findAllByProps({ "data-testid": "m1-project-picker-notice" })).toEqual([]);
  expect(
    tree.root.findByProps({ "data-testid": "m1-start-console" }).props["data-state"]
  ).toBeUndefined();
  expect(tree.root.findByType("textarea").props.disabled).toBe(false);
  const projectTrigger = tree.root.findByProps({ "data-testid": "m1-project-picker-trigger" });
  expect(visibleText(projectTrigger)).toBe("");
  expect(projectTrigger.props["aria-label"]).toBe("Project for this thread: No project");
  expect(projectTrigger.props["title"]).toBe("No project");
  expect(projectTrigger.props["data-needs-project"]).toBeUndefined();
  expect(tree.root.findAllByProps({ "data-testid": "m1-composer-blocked-reason" })).toEqual([]);

  await submitPrompt(tree, "Remote no project");
  const sessionCalls = fake.calls.requests.filter((call) => call.kind.startsWith("session."));
  expect(sessionCalls.map((call) => call.kind)).toEqual(["session.start", "session.prompt"]);
  expect(sessionCalls[0]?.deviceId).toBe(DESKTOP);
  expect(sessionCalls[0]?.payload).not.toHaveProperty("workspaceRoot");
  expect(calls.prompt).toEqual([]);
  expect(calls.start).toEqual([]);
  tree.unmount();
});

test("a host-targeted project new chat shows the host in the project picker instead of this device", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const storage = new MemoryStorage();
  setProjectRunTarget(storage, "pilot", { deviceId: DESKTOP, path: null });
  const localProject = {
    id: "local-notes",
    name: "Local notes",
    createdAt: "2026-12-01T09:00:00.000Z",
    instructions: null
  };
  const { commands } = agentCommands();
  const { history } = makeHistory([], [PILOT, localProject]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(10);

  const projectPicker = () => tree.root.findByProps({ "data-testid": "m1-project-picker" });
  // A host-targeted project is not offered on this device.
  await act(async () => {
    projectPicker().findByProps({ "data-testid": "m1-project-picker-trigger" }).props.onClick();
  });
  await settle(5);
  expect(
    visibleText(tree.root.findByProps({ "data-testid": "m1-project-picker-menu" }))
  ).not.toContain("Pilot renewal");
  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-project-picker-menu" }))).toContain(
    "Local notes"
  );
  await act(async () => {
    projectPicker().findByProps({ "data-testid": "m1-project-picker-trigger" }).props.onClick();
  });
  await settle(5);

  // Opening a new thread from the project's page seeds the draft with the host target.
  await act(async () => {
    tree.root
      .findByProps({ "aria-label": "Open project Pilot renewal" })
      .props.onClick({ currentTarget: null });
  });
  await settle(5);
  const projectPage = tree.root.findByProps({ "data-testid": "m1-project-home" });
  const pageNewChat = projectPage
    .findAllByType("button")
    .find((node) => visibleText(node).trim() === "New thread");
  expect(pageNewChat).toBeDefined();
  await act(async () => {
    pageNewChat?.props.onClick();
  });
  await settle(10);

  const triggers = tree.root.findAllByProps({ "data-testid": "m1-device-picker-trigger" });
  expect(triggers.length).toBeGreaterThanOrEqual(1);
  expect(triggers.every((node) => visibleText(node).includes("Studio Mac"))).toBe(true);
  expect(triggers.every((node) => !visibleText(node).includes("This device"))).toBe(true);
  tree.unmount();
});

test("selecting No project after choosing a host keeps the host draft", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const { commands, calls } = agentCommands();
  const { history, appended } = makeHistory([]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history
  });
  await settle(10);

  await chooseOption(tree, `host:${DESKTOP}`);
  await chooseNoProject(tree);
  expectDevicePill(tree, "Studio Mac");

  await submitPrompt(tree, "Host stays after No project");
  const sessionCalls = fake.calls.requests.filter((call) => call.kind.startsWith("session."));
  expect(sessionCalls.map((call) => call.kind)).toEqual(["session.start", "session.prompt"]);
  expect(sessionCalls[0]?.deviceId).toBe(DESKTOP);
  expect(sessionCalls[0]?.payload).not.toHaveProperty("workspaceRoot");
  expect(sessionCalls[0]?.payload).toMatchObject({ conversationId: expect.any(String) });
  expect(sessionCalls[1]?.payload).toEqual({
    conversationId: sessionCalls[0]?.payload.conversationId,
    text: "Host stays after No project"
  });
  expect(calls.prompt).toEqual([]);
  expect(calls.start).toEqual([]);
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  tree.unmount();
});

test("selecting No project after choosing a peer SSH target keeps the SSH draft", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const { commands, calls } = agentCommands();
  const { history, appended } = makeHistory([]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history
  });
  await settle(15);

  await chooseOption(tree, `ssh:${DESKTOP}:build`);
  await chooseNoProject(tree);
  expectDevicePill(tree, "build");

  await submitPrompt(tree, "Peer SSH stays after No project");
  const sessionCalls = fake.calls.requests.filter((call) => call.kind.startsWith("session."));
  expect(sessionCalls.map((call) => call.kind)).toEqual(["session.start", "session.prompt"]);
  expect(sessionCalls[0]?.deviceId).toBe(DESKTOP);
  expect(sessionCalls[0]?.payload).not.toHaveProperty("workspaceRoot");
  expect(sessionCalls[0]?.payload).toMatchObject({
    conversationId: expect.any(String),
    sshAlias: "build"
  });
  expect(sessionCalls[1]?.payload).toEqual({
    conversationId: sessionCalls[0]?.payload.conversationId,
    text: "Peer SSH stays after No project"
  });
  expect(calls.prompt).toEqual([]);
  expect(calls.start).toEqual([]);
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  tree.unmount();
});

test("selecting No project on a host project default keeps the host target", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const storage = new MemoryStorage();
  setProjectRunTarget(storage, "pilot", { deviceId: DESKTOP, path: null });
  const { commands, calls } = agentCommands();
  const { history, appended } = makeHistory([], [PILOT]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(10);

  await openProjectNewThread(tree, PILOT.name);
  expectDevicePill(tree, "Studio Mac");
  await chooseNoProject(tree);
  expectDevicePill(tree, "Studio Mac");

  await submitPrompt(tree, "Host default keeps target");
  const sessionCalls = fake.calls.requests.filter((call) => call.kind.startsWith("session."));
  expect(sessionCalls.map((call) => call.kind)).toEqual(["session.start", "session.prompt"]);
  expect(sessionCalls[0]?.deviceId).toBe(DESKTOP);
  expect(sessionCalls[0]?.payload).not.toHaveProperty("workspaceRoot");
  expect(sessionCalls[0]?.payload).toMatchObject({ conversationId: expect.any(String) });
  expect(calls.prompt).toEqual([]);
  expect(calls.start).toEqual([]);
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  tree.unmount();
});

test("selecting No project on a peer SSH project default keeps the SSH target", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const storage = new MemoryStorage();
  setProjectRunTarget(storage, "pilot", {
    deviceId: `ssh:${DESKTOP}:build`,
    path: "/home/reader/pilot"
  });
  const { commands, calls } = agentCommands();
  const { history, appended } = makeHistory([], [PILOT]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(15);

  await openProjectNewThread(tree, PILOT.name);
  expectDevicePill(tree, "build");
  await chooseNoProject(tree);
  expectDevicePill(tree, "build");

  await submitPrompt(tree, "SSH default keeps target");
  const sessionCalls = fake.calls.requests.filter((call) => call.kind.startsWith("session."));
  expect(sessionCalls.map((call) => call.kind)).toEqual(["session.start", "session.prompt"]);
  expect(sessionCalls[0]?.deviceId).toBe(DESKTOP);
  expect(sessionCalls[0]?.payload).not.toHaveProperty("workspaceRoot");
  expect(sessionCalls[0]?.payload).toMatchObject({
    conversationId: expect.any(String),
    sshAlias: "build"
  });
  expect(sessionCalls[1]?.payload).toEqual({
    conversationId: sessionCalls[0]?.payload.conversationId,
    text: "SSH default keeps target"
  });
  expect(calls.prompt).toEqual([]);
  expect(calls.start).toEqual([]);
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  tree.unmount();
});

test("selecting No project on a local SSH project default keeps the native remote target", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const storage = new MemoryStorage();
  setProjectRunTarget(storage, "pilot", {
    deviceId: `ssh:${LOCAL}:studio`,
    path: "/home/reader/pilot"
  });
  const remote = fakeRemoteCommands();
  const { commands, calls } = agentCommands();
  const { history, appended } = makeHistory([], [PILOT]);
  const tree = await renderChat({
    agent: {
      commands,
      realm: "desktop",
      evolu: state.evolu,
      source: fakeSource(),
      remote: remote.remote
    },
    control: controlProp(fake.port, state.evolu),
    history,
    storage
  });
  await settle(15);

  await openProjectNewThread(tree, PILOT.name);
  expectDevicePill(tree, "studio");
  await chooseNoProject(tree);
  expectDevicePill(tree, "studio");

  await submitPrompt(tree, "Local SSH default keeps target");
  expect(remote.calls.connect).toHaveLength(1);
  const remoteConversationId = remote.calls.connect[0]?.conversationId;
  expect(remoteConversationId).toEqual(expect.any(String));
  expect(remote.calls.connect[0]?.options).toMatchObject({ alias: "studio" });
  expect(remote.calls.connect[0]?.options).not.toHaveProperty("workspace");
  expect(remote.calls.prompt).toEqual([
    { conversationId: remoteConversationId, text: "Local SSH default keeps target" }
  ]);
  expect(calls.prompt).toEqual([]);
  expect(calls.start).toEqual([]);
  expect(fake.calls.requests.filter((call) => call.kind.startsWith("session."))).toEqual([]);
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  tree.unmount();
});

test("selecting No project on This device stays local", async () => {
  const fake = fakeControlPort();
  const state = fakeEvolu();
  const { commands, calls } = agentCommands();
  const { history, appended } = makeHistory([], [PILOT]);
  const tree = await renderChat({
    agent: { commands, realm: "desktop", evolu: state.evolu, source: fakeSource() },
    control: controlProp(fake.port, state.evolu),
    history
  });
  await settle(10);

  await openProjectNewThread(tree, PILOT.name);
  expectDevicePill(tree, "This device");
  await chooseNoProject(tree);
  expectDevicePill(tree, "This device");

  await submitPrompt(tree, "Local stays local");
  expect(calls.prompt).toEqual([{ conversationId: expect.any(String), text: "Local stays local" }]);
  expect(calls.start).toEqual([]);
  expect(fake.calls.requests.filter((call) => call.kind.startsWith("session."))).toEqual([]);
  expect(appended.map((entry) => entry.message.role)).toEqual(["user"]);
  tree.unmount();
});
