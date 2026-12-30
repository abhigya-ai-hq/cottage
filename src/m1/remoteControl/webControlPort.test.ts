import { expect, test } from "bun:test";
import {
  ControlClientError,
  ControlRelayClient,
  type ControlRelayClientOptions
} from "../control/client";
import { FakeRelayHub, FakeTimers, flushMicrotasks } from "../control/testSupport";
import { createWebControlPort, type WebControlClientLike } from "./webControlPort";
import type { ControlStatus } from "./types";

const PEER_KEY = "b".repeat(42) + "_";

function memoryStore() {
  const values = new Map<string, unknown>();
  return {
    values,
    async get(key: string) {
      return values.get(key);
    },
    async set(key: string, value: unknown) {
      values.set(key, value);
    }
  };
}

function fakeClient() {
  const calls = {
    connect: 0,
    disconnect: 0,
    requests: [] as Array<{
      deviceId: string;
      kind: string;
      payload: Record<string, unknown>;
      timeoutMs?: number;
    }>
  };
  let connected = false;
  let online: readonly {
    deviceId: string;
    capabilities: { host: boolean; agent: boolean; ssh: boolean; push: boolean };
  }[] = [];
  let options: ControlRelayClientOptions | null = null;
  const client: WebControlClientLike = {
    get isConnected() {
      return connected;
    },
    get onlineDevices() {
      return online;
    },
    async connect() {
      calls.connect += 1;
      connected = true;
      options?.onStatus?.({ connected: true, reason: "welcome", at: 1 });
    },
    disconnect() {
      calls.disconnect += 1;
      connected = false;
      online = [];
      options?.onStatus?.({ connected: false, reason: "disconnected", at: 2 });
    },
    request(deviceId, kind, payload, timeoutMs) {
      calls.requests.push({
        deviceId,
        kind,
        payload: { ...payload },
        ...(timeoutMs === undefined ? {} : { timeoutMs })
      });
      return Promise.resolve({ started: true });
    }
  };
  return {
    calls,
    client,
    setOptions(next: ControlRelayClientOptions) {
      options = next;
    },
    setOnline(next: typeof online) {
      online = next;
    },
    get options() {
      return options;
    }
  };
}

test("web control port loads account identity, configures client, and requests peers", async () => {
  const store = memoryStore();
  const fake = fakeClient();
  const captured: ControlRelayClientOptions[] = [];
  const port = createWebControlPort({
    userId: "user-1",
    deviceId: "local",
    relayUrl: "wss://relay.example.test/control/v1",
    token: async () => "fresh-jwt",
    valueStore: store,
    clientFactory: (options) => {
      captured.push(options);
      fake.setOptions(options);
      return fake.client;
    }
  });

  const status = (await port.configure({
    relayUrl: "wss://relay.example.test/control/v1",
    token: "fresh-jwt",
    deviceId: "local",
    userId: "user-1"
  })) as ControlStatus;
  expect(status).toMatchObject({
    configured: true,
    connected: false,
    userId: "user-1",
    deviceId: "local"
  });
  const identity = await port.identity();
  expect(identity.publicKey).toHaveLength(43);
  expect(status.ownPublicKey).toBe(identity.publicKey);

  await port.setPeerKeys([{ deviceId: "peer", controlKey: PEER_KEY }]);
  await port.connect();
  expect(fake.calls.connect).toBe(1);
  const relayOptions = captured[0];
  expect(relayOptions).toBeDefined();
  expect(relayOptions?.deviceId).toBe("local");
  expect(typeof relayOptions?.token).toBe("function");
  expect(await relayOptions?.lookupPeerKey("peer")).toBe(PEER_KEY);
  expect(await relayOptions?.lookupPeerKey("missing")).toBeNull();

  expect(await port.request("peer", "session.start", { conversationId: "c1" }, 2500)).toEqual({
    started: true
  });
  expect(fake.calls.requests).toEqual([
    {
      deviceId: "peer",
      kind: "session.start",
      payload: { conversationId: "c1" },
      timeoutMs: 2500
    }
  ]);

  const disconnected = (await port.disconnect()) as ControlStatus;
  expect(disconnected.connected).toBe(false);
  expect(fake.calls.disconnect).toBe(1);
});

test("web port forwards presence, status and event callbacks and rejects when disconnected", async () => {
  const store = memoryStore();
  const fake = fakeClient();
  const port = createWebControlPort({
    userId: "user-1",
    deviceId: "local",
    relayUrl: "wss://relay.example.test/control/v1",
    token: "jwt",
    valueStore: store,
    clientFactory: (options) => {
      fake.setOptions(options);
      return fake.client;
    }
  });
  const presence: unknown[] = [];
  const statuses: unknown[] = [];
  const events: unknown[] = [];
  port.subscribePresence((value) => presence.push(value));
  port.subscribeStatus((value) => statuses.push(value));
  port.subscribeEvents((value) => events.push(value));

  await expect(port.request("peer", "session.start", {})).rejects.toMatchObject({
    code: "disconnected"
  });

  await port.configure({
    relayUrl: "wss://relay.example.test/control/v1",
    token: "jwt",
    deviceId: "local",
    userId: "user-1"
  });
  await port.connect();
  fake.options?.onPresence?.({
    online: [
      { deviceId: "peer", capabilities: { host: true, agent: true, ssh: true, push: false } }
    ]
  });
  fake.options?.onEvent?.({
    deviceId: "peer",
    v: 1,
    seq: 1,
    kind: "session.event",
    conversationId: "c1",
    event: { kind: "delta", text: "hi" }
  });
  expect(presence).toEqual([
    {
      online: [
        { deviceId: "peer", capabilities: { host: true, agent: true, ssh: true, push: false } }
      ]
    }
  ]);
  expect(events).toHaveLength(1);
  expect(statuses.some((status) => (status as { connected: boolean }).connected === true)).toBe(
    true
  );
});

test("web port clientFactory failures are normalized to ControlClientError", async () => {
  const port = createWebControlPort({
    userId: "user-1",
    deviceId: "local",
    relayUrl: "wss://relay.example.test/control/v1",
    token: "jwt",
    valueStore: memoryStore(),
    clientFactory: () => ({
      isConnected: false,
      onlineDevices: [],
      connect: async () => {
        throw new ControlClientError("token_expired", "expired");
      },
      disconnect: () => {},
      request: () => Promise.reject(new ControlClientError("offline", "offline"))
    })
  });
  await port.configure({
    relayUrl: "wss://relay.example.test/control/v1",
    token: "jwt",
    deviceId: "local",
    userId: "user-1"
  });
  await expect(port.connect()).rejects.toMatchObject({ code: "token_expired" });
});

test("web control port keeps resolving the dynamic provider after updateToken and 4001 reconnect", async () => {
  const hub = new FakeRelayHub();
  const timers = new FakeTimers();
  let providerCalls = 0;
  const provider = (): string => {
    providerCalls += 1;
    return `jwt-${providerCalls}`;
  };
  const port = createWebControlPort({
    userId: "user-1",
    deviceId: "web-1",
    relayUrl: "ws://relay.test/control/v1",
    token: provider,
    valueStore: memoryStore(),
    reconnect: true,
    WebSocket: hub.webSocketCtor(),
    now: () => timers.nowMs,
    clientFactory: (options) =>
      new ControlRelayClient({
        ...options,
        timers,
        random: () => 0
      })
  });

  await port.configure({
    relayUrl: "ws://relay.test/control/v1",
    token: "jwt-1",
    deviceId: "web-1",
    userId: "user-1"
  });
  await port.connect();
  await flushMicrotasks();
  expect(providerCalls).toBe(1);
  expect(hub.hellos.map((hello) => hello.token)).toEqual(["jwt-1"]);

  // Prompt resolution calls updateToken with a freshly minted JWT; the port
  // must keep the provider so later relay reconnects can refresh it again.
  await port.updateToken?.("jwt-from-prompt");
  await flushMicrotasks();
  expect(providerCalls).toBe(2);
  expect(hub.hellos.map((hello) => hello.token)).toEqual(["jwt-1", "jwt-2"]);

  hub.forceCloseDevice("web-1", 4001, "token_expired");
  await flushMicrotasks();
  expect(timers.nextDelay()).toBe(1000);
  timers.advance(1000);
  await flushMicrotasks(160);
  expect(providerCalls).toBe(3);
  expect(hub.hellos.map((hello) => hello.token)).toEqual(["jwt-1", "jwt-2", "jwt-3"]);
});
