import { expect, test } from "bun:test";
import {
  prepareRemoteControl,
  REMOTE_PROMPT_OFFLINE_MESSAGE,
  REMOTE_PROMPT_START_FAILED_MESSAGE,
  REMOTE_PROMPT_TIMEOUT_MESSAGE,
  RemoteControlPromptError,
  sendRemotePrompt
} from "./remotePrompt";
import type { ControlConfigureInput, ControlPeerKey, ControlPort, ControlStatus } from "./types";
import type { DeviceRow, M1Evolu } from "../evoluSchema";

const LOCAL = "local-device";
const PEER = "peer-device";
const KEY = "A".repeat(43);
const PEER_KEY = "b".repeat(42) + "_";

type RequestCall = {
  deviceId: string;
  kind: string;
  payload: Readonly<Record<string, unknown>>;
  timeoutMs?: number;
};

function fakePort() {
  const calls = {
    configure: [] as ControlConfigureInput[],
    identity: 0,
    setPeerKeys: [] as (readonly ControlPeerKey[])[],
    connect: 0,
    disconnect: 0,
    updateToken: [] as string[],
    events: [] as string[],
    requests: [] as RequestCall[]
  };
  let configured = false;
  let connected = false;
  let online: readonly {
    deviceId: string;
    capabilities: { host: boolean; agent: boolean; ssh: boolean; push: boolean };
  }[] = [];
  const statusListeners = new Set<(status: { connected: boolean; at: number }) => void>();
  const handlers = new Map<
    string,
    (payload: Readonly<Record<string, unknown>>) => Promise<unknown> | unknown
  >();

  function scheduleConnected(): void {
    setTimeout(() => {
      if (!configured) return;
      connected = true;
      calls.events.push("connected");
      for (const listener of [...statusListeners]) {
        listener({ connected: true, at: Date.now() });
      }
    }, 1);
  }

  const port: ControlPort = {
    async configure(input) {
      calls.configure.push(input);
      // Faithful lifecycle: configuring aborts any active connection and
      // clears presence; identity is unavailable until this has run.
      configured = true;
      connected = false;
      online = [];
      return status();
    },
    async updateToken(nextToken) {
      calls.updateToken.push(nextToken);
      if (connected) {
        connected = false;
        online = [];
        scheduleConnected();
      }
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
      calls.setPeerKeys.push(keys);
    },
    async connect() {
      calls.connect += 1;
      // Returns before the relay welcome arrives, like the Tauri command.
      if (!connected) scheduleConnected();
      return status();
    },
    async disconnect() {
      calls.disconnect += 1;
      connected = false;
      return status();
    },
    async status(): Promise<ControlStatus> {
      return status();
    },
    request(deviceId, kind, payload, timeoutMs) {
      calls.requests.push({
        deviceId,
        kind,
        payload,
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
    subscribePresence() {
      return () => {};
    },
    subscribeStatus(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    subscribeEvents() {
      return () => {};
    }
  };
  function status(): ControlStatus {
    return {
      configured,
      connected,
      userId: configured ? "user-1" : null,
      deviceId: configured ? LOCAL : null,
      ownPublicKey: configured ? KEY : null,
      online
    };
  }
  return {
    port,
    calls,
    setOnline(next: typeof online) {
      online = next;
    },
    handle(
      kind: string,
      handler: (payload: Readonly<Record<string, unknown>>) => Promise<unknown> | unknown
    ) {
      handlers.set(kind, handler);
    }
  };
}

function deviceRow(deviceId: string, controlKey: string | null = null): DeviceRow {
  return {
    id: `row-${deviceId}`,
    deviceId,
    publicKey: "public-key",
    credential: "credential",
    signedAt: "2026-12-01T00:00:00.000Z",
    revokedAt: null,
    label: "Label",
    controlKey,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: null,
    isDeleted: 0,
    ownerId: "owner"
  } as unknown as DeviceRow;
}

function fakeEvolu(options: { devices?: DeviceRow[]; withUpdate?: boolean } = {}) {
  const devices = options.devices ?? [
    deviceRow(LOCAL, null),
    deviceRow(PEER, PEER_KEY),
    { ...deviceRow("revoked", "C".repeat(43)), revokedAt: "2026-12-02T00:00:00.000Z" } as DeviceRow
  ];
  const updates: Array<{ table: string; values: Record<string, unknown> }> = [];
  const base = {
    async loadQuery(query: unknown) {
      return String(query).includes("device") ? devices : [];
    }
  };
  const evolu = (options.withUpdate === false
    ? base
    : {
        ...base,
        update(
          table: "conversation" | "device",
          values: Record<string, unknown>,
          opts?: { onSuccess?: () => void }
        ) {
          updates.push({ table, values });
          const row = devices.find((entry) => entry.id === values.id);
          if (row !== undefined) Object.assign(row, values);
          opts?.onSuccess?.();
          return { id: values.id };
        }
      }) as unknown as Pick<M1Evolu, "loadQuery"> & Partial<Pick<M1Evolu, "update">>;
  return { evolu, devices, updates };
}

test("prepareRemoteControl configures identity, synced peer keys, and connects", async () => {
  const { port, calls } = fakePort();
  const { evolu, devices, updates } = fakeEvolu();

  const prepared = await prepareRemoteControl({
    port,
    relayUrl: "wss://relay.example.test/control/v1",
    token: async () => "jwt-token",
    localDeviceId: LOCAL,
    userId: "user-1",
    evolu,
    pushUrl: "https://push.example.test",
    proxyUrl: "https://app.cottage.abhigya.ai/"
  });

  expect(calls.identity).toBe(1);
  expect(calls.configure).toEqual([
    {
      relayUrl: "wss://relay.example.test/control/v1",
      token: "jwt-token",
      deviceId: LOCAL,
      userId: "user-1",
      pushUrl: "https://push.example.test",
      proxyUrl: "https://app.cottage.abhigya.ai/"
    }
  ]);
  // Peer keys come from active Evolu rows only; revoked rows are excluded.
  expect(calls.setPeerKeys).toEqual([[{ deviceId: PEER, controlKey: PEER_KEY }]]);
  expect(calls.connect).toBe(1);
  expect(prepared.publicKey).toBe(KEY);
  expect(prepared.peerKeys).toEqual([{ deviceId: PEER, controlKey: PEER_KEY }]);
  // Own public key is published on the existing local device row.
  expect(updates).toEqual([{ table: "device", values: { id: `row-${LOCAL}`, controlKey: KEY } }]);
  expect(String(devices[0]?.controlKey)).toBe(KEY);
  expect(prepared.status?.connected).toBe(true);
});

test("prepareRemoteControl configures before identity, waits for an async connect, and does not reconfigure per prompt", async () => {
  const { port, calls } = fakePort();
  const { evolu } = fakeEvolu();
  const base = {
    port,
    relayUrl: "wss://relay.example.test/control/v1",
    localDeviceId: LOCAL,
    userId: "user-1",
    evolu
  };

  // Fresh start: identity rejects until configure ran, connect returns before
  // the socket is usable, and prepare must not resolve until connected.
  const first = await prepareRemoteControl({ ...base, token: "jwt-token", connectTimeoutMs: 500 });
  expect(first.status?.connected).toBe(true);
  expect(calls.configure).toHaveLength(1);
  expect(calls.identity).toBe(1);
  expect(calls.connect).toBe(1);
  expect(calls.updateToken).toEqual([]);

  // Same prompt retry: already configured and connected, so neither configure
  // nor connect runs again (re-configuring would abort active host sessions).
  const second = await prepareRemoteControl({ ...base, token: "jwt-token", connectTimeoutMs: 500 });
  expect(second.status?.connected).toBe(true);
  expect(calls.configure).toHaveLength(1);
  expect(calls.identity).toBe(2);
  expect(calls.connect).toBe(1);

  // Rotated token: refreshed in place, not by tearing configuration down.
  const third = await prepareRemoteControl({
    ...base,
    token: "jwt-token-2",
    connectTimeoutMs: 500
  });
  expect(third.status?.connected).toBe(true);
  expect(calls.configure).toHaveLength(1);
  expect(calls.updateToken).toEqual(["jwt-token-2"]);
});

test("prepareRemoteControl keeps a connection when a function token source mints fresh JWTs", async () => {
  const { port, calls } = fakePort();
  const { evolu } = fakeEvolu();
  let mints = 0;
  const token = async (): Promise<string> => `jwt-${++mints}`;
  const options = {
    port,
    relayUrl: "wss://relay.example.test/control/v1",
    localDeviceId: LOCAL,
    userId: "user-1",
    evolu,
    token,
    connectTimeoutMs: 500
  };

  const first = await prepareRemoteControl(options);
  expect(first.status?.connected).toBe(true);
  expect(mints).toBe(1);

  const second = await prepareRemoteControl(options);
  expect(second.status?.connected).toBe(true);
  expect(mints).toBe(1);
  expect(calls.configure).toHaveLength(1);
  expect(calls.updateToken).toEqual([]);
  expect(calls.connect).toBe(1);
});

test("prepareRemoteControl reports a connect timeout instead of requesting while disconnected", async () => {
  const { port, calls } = fakePort();
  port.connect = async () => {
    calls.connect += 1;
    return port.status();
  };
  const { evolu } = fakeEvolu();
  await expect(
    prepareRemoteControl({
      port,
      relayUrl: "wss://relay.example.test/control/v1",
      token: "jwt",
      localDeviceId: LOCAL,
      userId: "user-1",
      evolu,
      connectTimeoutMs: 30
    })
  ).rejects.toMatchObject({ name: "RemoteControlPromptError", code: "offline" });
  expect(calls.configure).toHaveLength(1);
  expect(calls.identity).toBe(1);
});

test("prepareRemoteControl works without an update-capable Evolu and rejects invalid config", async () => {
  const { port, calls } = fakePort();
  const { evolu } = fakeEvolu({ withUpdate: false });
  await prepareRemoteControl({
    port,
    relayUrl: "wss://relay.example.test/control/v1",
    token: "jwt",
    localDeviceId: LOCAL,
    userId: "user-1",
    evolu,
    connect: false
  });
  expect(calls.connect).toBe(0);

  await expect(
    prepareRemoteControl({
      port,
      relayUrl: "",
      token: "jwt",
      localDeviceId: LOCAL,
      userId: "user-1",
      evolu
    })
  ).rejects.toBeInstanceOf(RemoteControlPromptError);
});

test("sendRemotePrompt starts with workspaceRoot then prompts on a host device", async () => {
  const { port, calls, handle } = fakePort();
  handle("session.start", () => ({
    started: true,
    hostKind: "local",
    hostAlias: null
  }));
  handle("session.prompt", () => ({ accepted: true }));

  const result = await sendRemotePrompt({
    port,
    target: { deviceId: PEER },
    conversationId: "chat-1",
    text: "Run the tests",
    workspaceRoot: "/Users/me/project",
    instructions: "Be brief",
    model: "gpt-oss-120b",
    reasoningEffort: "low",
    permissionMode: "auto",
    webSearchEnabled: true
  });

  expect(result).toEqual({
    started: true,
    hostKind: "local",
    hostAlias: null,
    accepted: true
  });
  expect(calls.requests).toEqual([
    {
      deviceId: PEER,
      kind: "session.start",
      payload: {
        conversationId: "chat-1",
        workspaceRoot: "/Users/me/project",
        instructions: "Be brief",
        model: "gpt-oss-120b",
        reasoningEffort: "low",
        permissionMode: "auto",
        webSearchEnabled: true
      }
    },
    {
      deviceId: PEER,
      kind: "session.prompt",
      payload: { conversationId: "chat-1", text: "Run the tests" }
    }
  ]);
});

test("sendRemotePrompt sends sshAlias and workspaceRoot for a nested SSH target", async () => {
  const { port, calls, handle } = fakePort();
  handle("session.start", (payload) => ({
    started: true,
    hostKind: "ssh",
    hostAlias: payload.sshAlias ?? null
  }));
  handle("session.prompt", () => ({ accepted: true }));

  const result = await sendRemotePrompt({
    port,
    target: { deviceId: PEER, sshAlias: "studio" },
    conversationId: "chat-2",
    text: "List files",
    workspaceRoot: "/local/path"
  });

  expect(result).toEqual({
    started: true,
    hostKind: "ssh",
    hostAlias: "studio",
    accepted: true
  });
  expect(calls.requests[0]?.payload).toEqual({
    conversationId: "chat-2",
    sshAlias: "studio",
    workspaceRoot: "/local/path"
  });
  expect(calls.requests[1]?.payload).toEqual({
    conversationId: "chat-2",
    text: "List files"
  });
});

test("sendRemotePrompt omits workspaceRoot when it is missing or blank", async () => {
  for (const workspaceRoot of [undefined, "", "   "]) {
    const { port, calls, handle } = fakePort();
    handle("session.start", (payload) => ({
      started: true,
      hostKind: "ssh",
      hostAlias: payload.sshAlias ?? null
    }));
    handle("session.prompt", () => ({ accepted: true }));

    const result = await sendRemotePrompt({
      port,
      target: { deviceId: PEER, sshAlias: "studio" },
      conversationId: "chat-3",
      text: "List files",
      workspaceRoot
    });

    expect(result).toEqual({
      started: true,
      hostKind: "ssh",
      hostAlias: "studio",
      accepted: true
    });
    expect(calls.requests[0]?.payload).toEqual({
      conversationId: "chat-3",
      sshAlias: "studio"
    });
    expect(calls.requests[0]?.payload).not.toHaveProperty("workspaceRoot");
    expect(calls.requests[1]?.payload).toEqual({
      conversationId: "chat-3",
      text: "List files"
    });
  }
});

test("sendRemotePrompt reports offline/timeout failures without falling back", async () => {
  const offline = fakePort();
  offline.handle("session.start", () => {
    const error = new Error("device offline") as Error & { code?: string };
    error.code = "offline";
    throw error;
  });
  await expect(
    sendRemotePrompt({
      port: offline.port,
      target: { deviceId: PEER },
      conversationId: "chat-1",
      text: "hello"
    })
  ).rejects.toMatchObject({
    name: "RemoteControlPromptError",
    code: "offline",
    message: REMOTE_PROMPT_OFFLINE_MESSAGE,
    stage: "start"
  });
  // Only the control request ran; nothing fell back to a local runtime.
  expect(offline.calls.requests.map((request) => request.kind)).toEqual(["session.start"]);

  const timeout = fakePort();
  timeout.handle("session.start", () => ({ started: true, hostKind: "local", hostAlias: null }));
  timeout.handle("session.prompt", () => {
    throw new Error("request timed out");
  });
  await expect(
    sendRemotePrompt({
      port: timeout.port,
      target: { deviceId: PEER },
      conversationId: "chat-1",
      text: "hello"
    })
  ).rejects.toMatchObject({
    code: "timeout",
    message: REMOTE_PROMPT_TIMEOUT_MESSAGE,
    stage: "prompt"
  });
  expect(timeout.calls.requests.map((request) => request.kind)).toEqual([
    "session.start",
    "session.prompt"
  ]);
});

test("sendRemotePrompt rejects invalid start/prompt replies with stage-specific errors", async () => {
  const invalidStart = fakePort();
  invalidStart.handle("session.start", () => ({ started: false }));
  await expect(
    sendRemotePrompt({
      port: invalidStart.port,
      target: { deviceId: PEER },
      conversationId: "chat-1",
      text: "hello"
    })
  ).rejects.toMatchObject({
    code: "start_failed",
    message: REMOTE_PROMPT_START_FAILED_MESSAGE,
    stage: "start"
  });
  expect(invalidStart.calls.requests.map((request) => request.kind)).toEqual(["session.start"]);

  const refused = fakePort();
  refused.handle("session.start", () => ({ started: true, hostKind: "local", hostAlias: null }));
  refused.handle("session.prompt", () => ({ accepted: false }));
  await expect(
    sendRemotePrompt({
      port: refused.port,
      target: { deviceId: PEER },
      conversationId: "chat-1",
      text: "hello"
    })
  ).rejects.toMatchObject({ code: "prompt_failed", stage: "prompt" });

  await expect(
    sendRemotePrompt({
      port: refused.port,
      target: { deviceId: "" },
      conversationId: "chat-1",
      text: "hello"
    })
  ).rejects.toMatchObject({ code: "configuration" });
});
