import { expect, test } from "bun:test";
import {
  ControlClientError,
  ControlRelayClient,
  type ControlRelayClientOptions,
  type ControlWebSocketConstructor
} from "./client.js";
import { base64UrlDecode, encodeControlPublicKey, x25519PublicKey } from "./crypto.js";
import { parseControlHandshake, parseControlSealedPayload } from "./protocol.js";
import type { ControlClientStatus, ControlEventMessage, ControlPresence } from "./protocol.js";
import {
  FakeRelayHub,
  FakeTimers,
  HostRequestError,
  NO_REPLY,
  SimulatedHost,
  flushMicrotasks,
  type SimulatedHostOptions
} from "./testSupport.js";

const CLIENT_ID = "web-controller-1";
const HOST_ID = "host-desktop-1";
const RELAY_URL = "ws://relay.test/control/v1";

interface Env {
  readonly hub: FakeRelayHub;
  readonly timers: FakeTimers;
  readonly clientSecret: Uint8Array;
  readonly hostSecret: Uint8Array;
  readonly clientPublicKeyBytes: Uint8Array;
  readonly hostPublicKeyBytes: Uint8Array;
  readonly clientPublicKey: string;
  readonly hostPublicKey: string;
}

function createEnv(): Env {
  const clientSecret = new Uint8Array(32).fill(0x31);
  const hostSecret = new Uint8Array(32).fill(0x32);
  const clientPublicKeyBytes = x25519PublicKey(clientSecret);
  const hostPublicKeyBytes = x25519PublicKey(hostSecret);
  return {
    hub: new FakeRelayHub(),
    timers: new FakeTimers(),
    clientSecret,
    hostSecret,
    clientPublicKeyBytes,
    hostPublicKeyBytes,
    clientPublicKey: encodeControlPublicKey(clientPublicKeyBytes),
    hostPublicKey: encodeControlPublicKey(hostPublicKeyBytes)
  };
}

interface ClientHarness {
  readonly client: ControlRelayClient;
  readonly statuses: ControlClientStatus[];
  readonly presences: ControlPresence[];
  readonly events: ControlEventMessage[];
  readonly errors: ControlClientError[];
  readonly tokens: string[];
  readonly peerKeys: Map<string, string>;
}

function createClient(env: Env, overrides: Partial<ControlRelayClientOptions> = {}): ClientHarness {
  const statuses: ControlClientStatus[] = [];
  const presences: ControlPresence[] = [];
  const events: ControlEventMessage[] = [];
  const errors: ControlClientError[] = [];
  const tokens: string[] = [];
  const peerKeys = new Map<string, string>([[HOST_ID, env.hostPublicKey]]);
  const client = new ControlRelayClient({
    url: RELAY_URL,
    token: () => {
      const token = `token-${tokens.length + 1}`;
      tokens.push(token);
      return token;
    },
    deviceId: CLIENT_ID,
    identityPrivateKey: env.clientSecret,
    lookupPeerKey: async (deviceId) => peerKeys.get(deviceId) ?? null,
    onPresence: (presence) => presences.push(presence),
    onEvent: (event) => events.push(event),
    onStatus: (status) => statuses.push(status),
    onError: (error) => errors.push(error),
    WebSocket: env.hub.webSocketCtor(),
    reconnect: true,
    now: () => env.timers.nowMs,
    random: () => 0,
    timers: env.timers,
    ...overrides
  });
  return { client, statuses, presences, events, errors, tokens, peerKeys };
}

function createHost(env: Env, overrides: Partial<SimulatedHostOptions> = {}): SimulatedHost {
  return new SimulatedHost(env.hub, {
    deviceId: HOST_ID,
    staticPrivateKey: env.hostSecret,
    peerStaticPublicKey: env.clientPublicKeyBytes,
    url: RELAY_URL,
    capabilities: { host: true, agent: true, ssh: true, push: false },
    ...overrides
  });
}

function settle<T>(
  promise: Promise<T>
): Promise<
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }
> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );
}

function decodeText(payload: string): string {
  return new TextDecoder().decode(base64UrlDecode(payload));
}

test("connect sends hello, emits status and welcome presence, and disconnect stops reconnect", async () => {
  const env = createEnv();
  const host = createHost(env);
  await host.connect();
  const harness = createClient(env);
  await harness.client.connect();
  await flushMicrotasks();

  const hello = env.hub.hellos.find((record) => record.deviceId === CLIENT_ID);
  expect(hello?.token).toBe("token-1");
  expect(hello?.capabilities).toEqual({ host: false, agent: false, ssh: false, push: false });
  expect(harness.tokens).toEqual(["token-1"]);
  expect(harness.statuses.at(-1)).toEqual({ connected: true, at: 0 });
  expect(harness.presences.at(-1)?.online).toEqual([
    {
      deviceId: HOST_ID,
      capabilities: { host: true, agent: true, ssh: true, push: false }
    }
  ]);
  expect(harness.client.isConnected).toBe(true);
  expect(harness.client.onlineDevices).toHaveLength(1);

  host.disconnect();
  await flushMicrotasks();
  expect(harness.presences.at(-1)?.online).toEqual([]);

  harness.client.disconnect();
  await flushMicrotasks();
  expect(harness.statuses.at(-1)).toEqual({ connected: false, reason: "disconnected", at: 0 });
  expect(harness.client.isConnected).toBe(false);
  expect(env.timers.pendingCount).toBe(0);
  expect(env.hub.deviceOnline(CLIENT_ID)).toBe(false);
  await expect(harness.client.request(HOST_ID, "sessions.list", {})).rejects.toMatchObject({
    code: "disconnected"
  });
});

test("presence tracks host joining and leaving after connect", async () => {
  const env = createEnv();
  const harness = createClient(env);
  await harness.client.connect();
  await flushMicrotasks();
  expect(harness.presences.at(-1)?.online).toEqual([]);

  const host = createHost(env);
  await host.connect();
  await flushMicrotasks();
  expect(harness.presences.at(-1)?.online).toEqual([
    {
      deviceId: HOST_ID,
      capabilities: { host: true, agent: true, ssh: true, push: false }
    }
  ]);

  host.disconnect();
  await flushMicrotasks();
  expect(harness.presences.at(-1)?.online).toEqual([]);
});

test("request/reply crosses the relay encrypted with exact handshake frames and no plaintext", async () => {
  const env = createEnv();
  const host = createHost(env);
  host.onRequest = (inner) => {
    if (inner.kind === "sessions.list") return { sessions: [] };
    if (inner.kind === "session.prompt") return { accepted: true };
    return null;
  };
  await host.connect();
  const harness = createClient(env);
  await harness.client.connect();
  await flushMicrotasks();

  await expect(harness.client.request(HOST_ID, "sessions.list", {})).resolves.toEqual({
    sessions: []
  });
  await expect(
    harness.client.request(HOST_ID, "session.prompt", {
      conversationId: "conv-1",
      text: "top-secret-prompt"
    })
  ).resolves.toEqual({ accepted: true });

  expect(host.seenReadySeqs).toEqual([1]);
  expect(host.seenRequestSeqs).toEqual([2, 3]);
  expect(host.seenRequests).toHaveLength(2);
  const listRequest = host.seenRequests[0];
  const promptRequest = host.seenRequests[1];
  expect(listRequest).toMatchObject({
    v: 1,
    seq: 2,
    kind: "sessions.list"
  });
  expect(typeof listRequest.requestId).toBe("string");
  expect(promptRequest).toMatchObject({
    v: 1,
    seq: 3,
    kind: "session.prompt",
    conversationId: "conv-1",
    text: "top-secret-prompt"
  });
  expect(promptRequest.requestId).not.toBe(listRequest.requestId);

  // Relay frames from the controller: hs1, ready msg, two encrypted requests.
  const frames = env.hub.framesFrom(CLIENT_ID);
  expect(frames).toHaveLength(4);
  const hs1Text = decodeText(frames[0]?.payload ?? "");
  expect(
    hs1Text.startsWith(`{"t":"hs1","v":1,"from":"${CLIENT_ID}","to":"${HOST_ID}","ephemeral":"`)
  ).toBe(true);
  const hs1Raw = JSON.parse(hs1Text) as Record<string, unknown>;
  expect(Object.keys(hs1Raw)).toEqual(["t", "v", "from", "to", "ephemeral"]);
  const parsedHs1 = parseControlHandshake(hs1Raw);
  expect(parsedHs1?.ephemeral.byteLength).toBe(32);
  expect(host.hs1Messages).toHaveLength(1);
  expect(host.hs2Messages[0]).toMatchObject({ t: "hs2", v: 1, from: HOST_ID, to: CLIENT_ID });

  for (const frame of frames.slice(1)) {
    const text = decodeText(frame.payload);
    expect(text).not.toContain("top-secret-prompt");
    expect(text).not.toContain("session.prompt");
    expect(frame.payload).not.toContain("top-secret-prompt");
    expect(frame.payload).not.toContain("session.prompt");
    const raw = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(raw)).toEqual(["t", "v", "n", "c"]);
    const sealed = parseControlSealedPayload(raw);
    expect(sealed).not.toBeNull();
    expect(sealed?.nonce.byteLength).toBe(12);
    expect((sealed?.ciphertext.byteLength ?? 0) >= 16).toBe(true);
  }
});

test("host error replies reject with the remote code and preserve correlation", async () => {
  const env = createEnv();
  const host = createHost(env);
  host.onRequest = () => {
    throw new HostRequestError("already_resolved", "Already resolved.");
  };
  await host.connect();
  const harness = createClient(env);
  await harness.client.connect();
  await flushMicrotasks();

  await expect(
    harness.client.request(HOST_ID, "session.approval_reply", {
      conversationId: "conv-1",
      approvalRequestId: "approval-1",
      confirmed: true,
      remember: false
    })
  ).rejects.toMatchObject({ code: "already_resolved", message: "Already resolved." });

  host.onRequest = () => ({ accepted: true });
  await expect(
    harness.client.request(HOST_ID, "session.prompt", { conversationId: "conv-1", text: "next" })
  ).resolves.toEqual({ accepted: true });
  expect(host.seenRequestSeqs).toEqual([2, 3]);
});

test("concurrent requests correlate out-of-order replies by requestId", async () => {
  const env = createEnv();
  const host = createHost(env);
  const gates = new Map<string, (value: unknown) => void>();
  host.onRequest = (inner) =>
    new Promise((resolve) => {
      const key = typeof inner.conversationId === "string" ? inner.conversationId : "list";
      gates.set(key, resolve);
    });
  await host.connect();
  const harness = createClient(env);
  await harness.client.connect();
  await flushMicrotasks();

  const snapshotPromise = harness.client.request(HOST_ID, "session.snapshot", {
    conversationId: "conv-a"
  });
  const listPromise = harness.client.request(HOST_ID, "sessions.list", {});
  await flushMicrotasks(80);
  expect(gates.has("conv-a")).toBe(true);
  expect(gates.has("list")).toBe(true);

  // Reply to the second request first.
  gates.get("list")?.({ sessions: [{ conversationId: "conv-a" }] });
  await flushMicrotasks(20);
  gates.get("conv-a")?.({ conversationId: "conv-a", status: "idle" });

  const [snapshot, list] = await Promise.all([snapshotPromise, listPromise]);
  expect(snapshot).toEqual({ conversationId: "conv-a", status: "idle" });
  expect(list).toEqual({ sessions: [{ conversationId: "conv-a" }] });
  expect(host.seenRequestSeqs).toEqual([2, 3]);
});

test("request times out after the configured timeout and the next request re-handshakes", async () => {
  const env = createEnv();
  const host = createHost(env);
  host.onRequest = () => NO_REPLY;
  await host.connect();
  const harness = createClient(env);
  await harness.client.connect();
  await flushMicrotasks();

  const pending = settle(harness.client.request(HOST_ID, "sessions.list", {}));
  await flushMicrotasks(80);
  expect(host.seenRequests).toHaveLength(1);
  env.timers.advance(30_000);
  const outcome = await pending;
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) expect(outcome.error).toMatchObject({ code: "timeout" });

  host.onRequest = () => ({ sessions: [] });
  await expect(harness.client.request(HOST_ID, "sessions.list", {})).resolves.toEqual({
    sessions: []
  });
  expect(host.hs1Messages).toHaveLength(2);
  expect(host.channelCount).toBe(2);
  expect(host.seenReadySeqs).toEqual([1, 1]);
  expect(host.seenRequestSeqs).toEqual([2, 2]);
});

test("peer presence offline resets the secure session so a host reconnect starts a new handshake", async () => {
  const env = createEnv();
  const firstHost = createHost(env);
  firstHost.onRequest = () => ({ sessions: [{ conversationId: "conv-old" }] });
  await firstHost.connect();
  const harness = createClient(env);
  await harness.client.connect();
  await flushMicrotasks();
  await expect(harness.client.request(HOST_ID, "sessions.list", {})).resolves.toEqual({
    sessions: [{ conversationId: "conv-old" }]
  });
  expect(firstHost.channelCount).toBe(1);

  firstHost.disconnect();
  await flushMicrotasks();
  expect(harness.presences.at(-1)?.online).toEqual([]);

  const secondHost = createHost(env);
  secondHost.onRequest = () => ({ sessions: [{ conversationId: "conv-new" }] });
  await secondHost.connect();
  await flushMicrotasks();
  expect(harness.presences.at(-1)?.online.map((peer) => peer.deviceId)).toEqual([HOST_ID]);

  const outcome: { value: Awaited<ReturnType<typeof settle>> | null } = { value: null };
  void settle(harness.client.request(HOST_ID, "sessions.list", {})).then((result) => {
    outcome.value = result;
  });
  await flushMicrotasks(160);
  expect(outcome.value).not.toBeNull();
  if (outcome.value !== null && outcome.value.ok) {
    expect(outcome.value.value).toEqual({ sessions: [{ conversationId: "conv-new" }] });
  }
  expect(secondHost.hs1Messages).toHaveLength(1);
  expect(secondHost.channelCount).toBe(1);
  expect(secondHost.seenReadySeqs).toEqual([1]);
  expect(secondHost.seenRequestSeqs).toEqual([2]);
});

test("offline frame.ack resets the stale channel so the next request starts a new handshake", async () => {
  const env = createEnv();
  env.hub.suppressPresence = true;
  const firstHost = createHost(env);
  firstHost.onRequest = () => ({ n: 1 });
  await firstHost.connect();
  const harness = createClient(env);
  await harness.client.connect();
  await flushMicrotasks();
  await expect(harness.client.request(HOST_ID, "sessions.list", {})).resolves.toEqual({ n: 1 });
  expect(firstHost.channelCount).toBe(1);

  env.hub.forceCloseDevice(HOST_ID, 1001, "gone");
  await flushMicrotasks();
  await expect(harness.client.request(HOST_ID, "sessions.list", {})).rejects.toMatchObject({
    code: "offline"
  });

  const secondHost = createHost(env);
  secondHost.onRequest = () => ({ n: 2 });
  await secondHost.connect();
  await flushMicrotasks();
  const outcome: { value: Awaited<ReturnType<typeof settle>> | null } = { value: null };
  void settle(harness.client.request(HOST_ID, "sessions.list", {})).then((result) => {
    outcome.value = result;
  });
  await flushMicrotasks(160);
  expect(outcome.value).not.toBeNull();
  if (outcome.value !== null && outcome.value.ok) {
    expect(outcome.value.value).toEqual({ n: 2 });
  }
  expect(secondHost.hs1Messages).toHaveLength(1);
  expect(secondHost.channelCount).toBe(1);
  expect(secondHost.seenReadySeqs).toEqual([1]);
  expect(secondHost.seenRequestSeqs).toEqual([2]);
});

test("with reconnect disabled, failed token fetch leaves the client retryable", async () => {
  const env = createEnv();
  const host = createHost(env);
  await host.connect();
  let tokenCalls = 0;
  const harness = createClient(env, {
    reconnect: false,
    token: () => {
      tokenCalls += 1;
      if (tokenCalls === 1) throw new Error("token unavailable");
      return "token-retry";
    }
  });
  await harness.client.connect();
  await flushMicrotasks();
  expect(harness.statuses.at(-1)).toMatchObject({ connected: false, reason: "token_unavailable" });
  expect(env.timers.pendingCount).toBe(0);
  expect(harness.client.isConnected).toBe(false);

  await harness.client.connect();
  await flushMicrotasks();
  expect(harness.statuses.at(-1)).toMatchObject({ connected: true });
  expect(harness.client.isConnected).toBe(true);
  expect(env.hub.hellos.find((record) => record.deviceId === CLIENT_ID)?.token).toBe("token-retry");
});

test("with reconnect disabled, failed WebSocket construction leaves the client retryable", async () => {
  const env = createEnv();
  const host = createHost(env);
  await host.connect();
  const RealWebSocket = env.hub.webSocketCtor();
  let attempts = 0;
  const FlakyWebSocket = function (this: unknown, url: string) {
    attempts += 1;
    if (attempts === 1) throw new Error("socket construction failed");
    return new RealWebSocket(url);
  } as unknown as ControlWebSocketConstructor;
  const harness = createClient(env, { reconnect: false, WebSocket: FlakyWebSocket });
  await harness.client.connect();
  await flushMicrotasks();
  expect(harness.statuses.at(-1)).toMatchObject({ connected: false, reason: "connect_failed" });
  expect(env.timers.pendingCount).toBe(0);
  expect(harness.client.isConnected).toBe(false);

  await harness.client.connect();
  await flushMicrotasks();
  expect(harness.statuses.at(-1)).toMatchObject({ connected: true });
  expect(harness.client.isConnected).toBe(true);
  expect(attempts).toBe(2);
});

test("handshake timeout is 10s and the next send starts a fresh handshake", async () => {
  const env = createEnv();
  const host = createHost(env, { ignoreHs1Count: 1 });
  host.onRequest = () => ({ sessions: [] });
  await host.connect();
  const harness = createClient(env);
  await harness.client.connect();
  await flushMicrotasks();

  const first = settle(harness.client.request(HOST_ID, "sessions.list", {}));
  await flushMicrotasks(80);
  expect(host.hs1Messages).toHaveLength(1);
  env.timers.advance(10_000);
  const outcome = await first;
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) expect(outcome.error).toMatchObject({ code: "handshake_timeout" });
  expect(env.timers.pendingCount).toBe(0);

  await expect(harness.client.request(HOST_ID, "sessions.list", {})).resolves.toEqual({
    sessions: []
  });
  expect(host.hs1Messages).toHaveLength(2);
  expect(host.channelCount).toBe(1);
  expect(host.seenReadySeqs).toEqual([1]);
  expect(host.seenRequestSeqs).toEqual([2]);
});

test("offline peer ack rejects with offline; unknown peer key rejects without sending", async () => {
  const env = createEnv();
  const harness = createClient(env);
  await harness.client.connect();
  await flushMicrotasks();

  await expect(harness.client.request(HOST_ID, "sessions.list", {})).rejects.toMatchObject({
    code: "offline"
  });
  expect(env.hub.framesFrom(CLIENT_ID)).toHaveLength(1);
  expect(env.timers.pendingCount).toBe(0);

  const unknownHarness = createClient(env, {
    deviceId: "web-controller-2",
    identityPrivateKey: new Uint8Array(32).fill(0x55)
  });
  await unknownHarness.client.connect();
  await flushMicrotasks();
  await expect(
    unknownHarness.client.request("missing-peer", "sessions.list", {})
  ).rejects.toMatchObject({ code: "unknown_peer_key" });
  expect(env.hub.framesFrom("web-controller-2")).toHaveLength(0);
});

test("request validation rejects self, bad payloads, reserved fields and disconnect", async () => {
  const env = createEnv();
  const harness = createClient(env);
  await expect(harness.client.request(HOST_ID, "sessions.list", {})).rejects.toMatchObject({
    code: "disconnected"
  });
  await expect(harness.client.request(CLIENT_ID, "sessions.list", {})).rejects.toMatchObject({
    code: "self"
  });
  await expect(harness.client.request("", "sessions.list", {})).rejects.toMatchObject({
    code: "invalid_target"
  });
  await expect(harness.client.request(HOST_ID, "", {})).rejects.toMatchObject({
    code: "invalid_kind"
  });
  await expect(
    harness.client.request(HOST_ID, "sessions.list", null as unknown as Record<string, unknown>)
  ).rejects.toMatchObject({ code: "invalid_payload" });
  for (const reserved of ["v", "seq", "kind", "requestId"]) {
    await expect(
      harness.client.request(HOST_ID, "sessions.list", { [reserved]: "x" })
    ).rejects.toMatchObject({ code: "invalid_payload" });
  }
  await expect(harness.client.request(HOST_ID, "sessions.list", {}, 0)).rejects.toMatchObject({
    code: "invalid_timeout"
  });
  await expect(
    harness.client.request(HOST_ID, "sessions.list", {}, Number.NaN)
  ).rejects.toMatchObject({ code: "invalid_timeout" });
});

test("reconnect on 4001 refreshes token, resets keys/seq, and re-handshakes", async () => {
  const env = createEnv();
  const host = createHost(env);
  host.onRequest = (inner) => {
    if (inner.kind === "sessions.list") return { sessions: [] };
    return { conversationId: inner.conversationId, status: "idle" };
  };
  await host.connect();
  const harness = createClient(env);
  await harness.client.connect();
  await flushMicrotasks();

  await expect(harness.client.request(HOST_ID, "sessions.list", {})).resolves.toEqual({
    sessions: []
  });
  expect(harness.tokens).toEqual(["token-1"]);
  expect(host.channelCount).toBe(1);
  expect(host.seenReadySeqs).toEqual([1]);
  expect(host.seenRequestSeqs).toEqual([2]);
  const firstHs1 = host.hs1Messages[0];
  const firstHs2 = host.hs2Messages[0];

  env.hub.forceCloseDevice(CLIENT_ID, 4001, "token_expired");
  await flushMicrotasks();
  expect(harness.statuses.at(-1)).toMatchObject({
    connected: false,
    reason: "token_expired"
  });
  expect(env.timers.nextDelay()).toBe(1000);
  await expect(harness.client.request(HOST_ID, "sessions.list", {})).rejects.toMatchObject({
    code: "disconnected"
  });

  env.timers.advance(1000);
  await flushMicrotasks(160);
  expect(harness.tokens).toEqual(["token-1", "token-2"]);
  expect(
    env.hub.hellos.filter((record) => record.deviceId === CLIENT_ID).map((record) => record.token)
  ).toEqual(["token-1", "token-2"]);
  expect(harness.statuses.at(-1)).toMatchObject({ connected: true });
  expect(harness.presences.at(-1)?.online.map((peer) => peer.deviceId)).toEqual([HOST_ID]);

  await expect(
    harness.client.request(HOST_ID, "session.snapshot", { conversationId: "conv-2" })
  ).resolves.toEqual({ conversationId: "conv-2", status: "idle" });
  expect(host.channelCount).toBe(2);
  expect(host.seenReadySeqs).toEqual([1, 1]);
  expect(host.seenRequestSeqs).toEqual([2, 2]);
  expect(host.hs1Messages).toHaveLength(2);
  expect(host.hs1Messages[1]?.ephemeral).not.toBe(firstHs1?.ephemeral);
  expect(host.hs2Messages[1]?.ephemeral).not.toBe(firstHs2?.ephemeral);
});

test("close codes 1013 reconnect with fresh token and 1008 stops reconnect", async () => {
  const env = createEnv();
  const host = createHost(env);
  host.onRequest = () => ({ campaigns: [] });
  await host.connect();
  const harness = createClient(env);
  await harness.client.connect();
  await flushMicrotasks();

  env.hub.forceCloseDevice(CLIENT_ID, 1013, "retry_later");
  await flushMicrotasks();
  expect(harness.statuses.at(-1)).toMatchObject({
    connected: false,
    reason: "relay_unavailable"
  });
  expect(env.timers.nextDelay()).toBe(1000);
  env.timers.advance(1000);
  await flushMicrotasks(160);
  expect(harness.statuses.at(-1)).toMatchObject({ connected: true });
  expect(harness.tokens).toEqual(["token-1", "token-2"]);

  env.hub.forceCloseDevice(CLIENT_ID, 1008, "rejected");
  await flushMicrotasks();
  expect(harness.statuses.at(-1)).toMatchObject({ connected: false, reason: "rejected" });
  expect(env.timers.pendingCount).toBe(0);
  expect(harness.client.isConnected).toBe(false);
  expect(harness.tokens).toEqual(["token-1", "token-2"]);
  await expect(harness.client.request(HOST_ID, "sessions.list", {})).rejects.toMatchObject({
    code: "disconnected"
  });
});

test("unsolicited events reach onEvent and replayed ciphertext is ignored", async () => {
  const env = createEnv();
  const host = createHost(env);
  host.onRequest = () => ({ sessions: [] });
  await host.connect();
  const harness = createClient(env);
  await harness.client.connect();
  await flushMicrotasks();
  await harness.client.request(HOST_ID, "sessions.list", {});
  await flushMicrotasks();

  const payload = host.sendInner("session.event", {
    conversationId: "conv-1",
    event: { type: "text_delta", text: "hello" }
  });
  await flushMicrotasks();
  expect(harness.events).toHaveLength(1);
  expect(harness.events[0]).toMatchObject({
    deviceId: HOST_ID,
    v: 1,
    seq: 3,
    kind: "session.event",
    conversationId: "conv-1",
    event: { type: "text_delta", text: "hello" }
  });

  // Replaying the exact ciphertext must not be delivered again.
  host.replayPayload(payload);
  await flushMicrotasks();
  expect(harness.events).toHaveLength(1);

  // The session remains usable and the next event gets the next seq.
  host.sendInner("session.event", {
    conversationId: "conv-1",
    event: { type: "text_delta", text: "world" }
  });
  await flushMicrotasks();
  expect(harness.events).toHaveLength(2);
  expect(harness.events[1]).toMatchObject({ seq: 4, conversationId: "conv-1" });

  // An oversized inbound relay frame is ignored without breaking the session.
  env.hub.deliverToDevice(CLIENT_ID, {
    type: "frame",
    from: HOST_ID,
    id: "oversized",
    payload: "a".repeat(262145)
  });
  await flushMicrotasks();
  expect(harness.events).toHaveLength(2);

  // Inbound handshake from a peer with a valid key is answered as responder.
  // (The controller remains the initiator for requests; this checks the frame
  // parser does not throw on unexpected hs2 frames.)
  env.hub.deliverToDevice(CLIENT_ID, {
    type: "frame",
    from: HOST_ID,
    id: "unexpected-hs2",
    payload: btoa(
      JSON.stringify({ t: "hs2", v: 1, from: HOST_ID, to: CLIENT_ID, ephemeral: env.hostPublicKey })
    )
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "")
  });
  await flushMicrotasks();
  expect(harness.events).toHaveLength(2);
});

test("payload size bounds reject oversized requests without consuming session seq", async () => {
  const env = createEnv();
  const host = createHost(env);
  host.onRequest = (inner) =>
    inner.kind === "session.prompt" ? { accepted: true } : { sessions: [] };
  await host.connect();
  const harness = createClient(env);
  await harness.client.connect();
  await flushMicrotasks();

  // A large prompt that still fits the relay payload limit succeeds.
  await expect(
    harness.client.request(HOST_ID, "session.prompt", {
      conversationId: "conv-1",
      text: "x".repeat(140_000)
    })
  ).resolves.toEqual({ accepted: true });

  const framesBefore = env.hub.framesFrom(CLIENT_ID).length;
  await expect(
    harness.client.request(HOST_ID, "session.prompt", {
      conversationId: "conv-1",
      text: "x".repeat(150_000)
    })
  ).rejects.toMatchObject({ code: "payload_too_large" });
  expect(env.hub.framesFrom(CLIENT_ID)).toHaveLength(framesBefore);

  await expect(harness.client.request(HOST_ID, "sessions.list", {})).resolves.toEqual({
    sessions: []
  });
  expect(host.seenRequestSeqs).toEqual([2, 3]);
});

test("client and host never log tokens or plaintext", async () => {
  const env = createEnv();
  const host = createHost(env);
  host.onRequest = () => ({ accepted: true });
  const calls: unknown[][] = [];
  const target = console as unknown as Record<
    "log" | "info" | "warn" | "error" | "debug",
    (...args: unknown[]) => void
  >;
  const original = {
    log: target.log,
    info: target.info,
    warn: target.warn,
    error: target.error,
    debug: target.debug
  };
  target.log = (...args: unknown[]) => calls.push(args);
  target.info = (...args: unknown[]) => calls.push(args);
  target.warn = (...args: unknown[]) => calls.push(args);
  target.error = (...args: unknown[]) => calls.push(args);
  target.debug = (...args: unknown[]) => calls.push(args);
  try {
    await host.connect();
    const harness = createClient(env, { token: "super-secret-token-value" });
    await harness.client.connect();
    await flushMicrotasks();
    await harness.client.request(HOST_ID, "session.prompt", {
      conversationId: "conv-1",
      text: "private-prompt-text-123"
    });
    host.sendInner("session.event", {
      conversationId: "conv-1",
      event: { type: "text_delta", text: "private-answer-text-456" }
    });
    await flushMicrotasks();
    harness.client.disconnect();
    await flushMicrotasks();
  } finally {
    target.log = original.log;
    target.info = original.info;
    target.warn = original.warn;
    target.error = original.error;
    target.debug = original.debug;
  }
  const serialized = calls.map((args) => args.map((arg) => String(arg)).join(" ")).join("\n");
  expect(calls).toHaveLength(0);
  expect(serialized).not.toContain("super-secret-token-value");
  expect(serialized).not.toContain("private-prompt-text-123");
  expect(serialized).not.toContain("private-answer-text-456");
});
