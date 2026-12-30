import { expect, test } from "bun:test";
import { createNativeControlPort, type NativeControlBridge } from "./nativeControlPort";

const KEY = "A".repeat(43);

function fakeBridge(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const invokes: Array<{ command: string; args: Record<string, unknown> }> = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const bridge: NativeControlBridge = {
    async invoke(command, args) {
      invokes.push({ command, args });
      const handler = handlers[command];
      if (handler === undefined) throw new Error(`unexpected command ${command}`);
      return handler(args);
    },
    async listen(event, handler) {
      const set = listeners.get(event) ?? new Set();
      set.add(handler);
      listeners.set(event, set);
      return () => set.delete(handler);
    }
  };
  return {
    bridge,
    invokes,
    emit(event: string, payload: unknown) {
      for (const handler of listeners.get(event) ?? []) handler(payload);
    },
    listenerCount(event: string) {
      return listeners.get(event)?.size ?? 0;
    }
  };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
}

test("native port maps control_* commands to Tauri invokes and validates identity", async () => {
  const fake = fakeBridge({
    control_configure: () => ({
      configured: true,
      connected: false,
      userId: "user-1",
      deviceId: "local",
      ownPublicKey: KEY,
      online: []
    }),
    control_identity: () => ({ publicKey: KEY }),
    control_set_peer_keys: () => null,
    control_connect: () => ({ configured: true, connected: true, online: [] }),
    control_disconnect: () => ({ configured: true, connected: false, online: [] }),
    control_status: () => ({
      configured: true,
      connected: true,
      userId: "user-1",
      deviceId: "local",
      ownPublicKey: KEY,
      online: [{ deviceId: "peer", capabilities: { host: true, agent: true } }]
    }),
    control_request: () => ({ started: true, hostKind: "local", hostAlias: null })
  });
  const port = createNativeControlPort(fake.bridge);

  const configured = await port.configure({
    relayUrl: "wss://relay.test/control/v1",
    token: "jwt",
    deviceId: "local",
    userId: "user-1"
  });
  expect(configured).toMatchObject({ configured: true, connected: false });
  expect(await port.identity()).toEqual({ publicKey: KEY });
  await port.setPeerKeys([{ deviceId: "peer", controlKey: KEY }]);
  await port.connect();
  await port.disconnect();
  const status = await port.status();
  expect(status.online).toEqual([
    { deviceId: "peer", capabilities: { host: true, agent: true, ssh: false, push: false } }
  ]);
  const reply = await port.request("peer", "session.start", { conversationId: "c1" }, 5000);
  expect(reply).toEqual({ started: true, hostKind: "local", hostAlias: null });

  expect(fake.invokes).toEqual([
    {
      command: "control_configure",
      args: {
        input: {
          relayUrl: "wss://relay.test/control/v1",
          token: "jwt",
          deviceId: "local",
          userId: "user-1"
        }
      }
    },
    { command: "control_identity", args: {} },
    {
      command: "control_set_peer_keys",
      args: { keys: [{ deviceId: "peer", controlKey: KEY }] }
    },
    { command: "control_connect", args: {} },
    { command: "control_disconnect", args: {} },
    { command: "control_status", args: {} },
    {
      command: "control_request",
      args: {
        deviceId: "peer",
        kind: "session.start",
        payload: { conversationId: "c1" },
        timeoutMs: 5000
      }
    }
  ]);
});

test("native port rejects an invalid identity key and preserves command error codes", async () => {
  const fake = fakeBridge({
    control_identity: () => ({ publicKey: "short" })
  });
  const port = createNativeControlPort(fake.bridge);
  await expect(port.identity()).rejects.toMatchObject({ code: "invalid_identity" });

  const failing = fakeBridge({});
  failing.bridge.invoke = async () => {
    const error = new Error("device offline") as Error & { code?: string };
    error.code = "offline";
    throw error;
  };
  const failingPort = createNativeControlPort(failing.bridge);
  await expect(
    failingPort.request("peer", "session.start", { conversationId: "c1" })
  ).rejects.toMatchObject({ code: "offline", message: "device offline" });
});

test("native port subscribes once to control:// events and fans out presence, status and events", async () => {
  const fake = fakeBridge({});
  const port = createNativeControlPort(fake.bridge);
  const presences: unknown[] = [];
  const statuses: unknown[] = [];
  const events: unknown[] = [];

  const offPresence = port.subscribePresence((presence) => presences.push(presence));
  const offPresence2 = port.subscribePresence(() => {
    throw new Error("bad subscriber");
  });
  const offStatus = port.subscribeStatus((status) => statuses.push(status));
  const offEvents = port.subscribeEvents((message) => events.push(message));
  await flush();

  expect(fake.listenerCount("control://presence")).toBe(1);
  expect(fake.listenerCount("control://status")).toBe(1);
  expect(fake.listenerCount("control://event")).toBe(1);

  fake.emit("control://presence", {
    online: [{ deviceId: "peer", capabilities: { host: true, ssh: true } }]
  });
  fake.emit("control://status", { connected: true, reason: "welcome" });
  fake.emit("control://event", {
    deviceId: "peer",
    kind: "session.event",
    conversationId: "chat-1",
    eventSeq: 3,
    event: { kind: "delta", text: "hi" }
  });

  expect(presences).toEqual([
    {
      online: [
        { deviceId: "peer", capabilities: { host: true, agent: false, ssh: true, push: false } }
      ]
    }
  ]);
  expect(statuses).toMatchObject([{ connected: true, reason: "welcome" }]);
  expect(events).toMatchObject([
    {
      deviceId: "peer",
      v: 1,
      seq: 0,
      kind: "session.event",
      conversationId: "chat-1",
      event: { kind: "delta", text: "hi" }
    }
  ]);

  offPresence();
  offPresence2();
  offStatus();
  offEvents();
  fake.emit("control://presence", { online: [] });
  expect(presences).toHaveLength(1);
});

test("native port dispose unlistens every control event and ignores later subscriptions", async () => {
  const fake = fakeBridge({});
  const port = createNativeControlPort(fake.bridge);
  const presences: unknown[] = [];
  const statuses: unknown[] = [];
  const events: unknown[] = [];

  port.subscribePresence((presence) => presences.push(presence));
  port.subscribeStatus((status) => statuses.push(status));
  port.subscribeEvents((message) => events.push(message));
  await flush();

  expect(fake.listenerCount("control://presence")).toBe(1);
  expect(fake.listenerCount("control://status")).toBe(1);
  expect(fake.listenerCount("control://event")).toBe(1);

  port.dispose?.();
  expect(fake.listenerCount("control://presence")).toBe(0);
  expect(fake.listenerCount("control://status")).toBe(0);
  expect(fake.listenerCount("control://event")).toBe(0);

  fake.emit("control://presence", {
    online: [{ deviceId: "peer", capabilities: { host: true } }]
  });
  fake.emit("control://status", { connected: true, reason: "welcome" });
  fake.emit("control://event", {
    deviceId: "peer",
    kind: "session.event",
    conversationId: "chat-1",
    event: { kind: "delta", text: "late" }
  });
  expect(presences).toEqual([]);
  expect(statuses).toEqual([]);
  expect(events).toEqual([]);

  const off = port.subscribeEvents(() => {});
  await flush();
  expect(fake.listenerCount("control://event")).toBe(0);
  off();
  port.dispose?.();
});
