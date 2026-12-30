/**
 * Test-only fake WebSocket relay, fake timers, and simulated host for the
 * control client tests. No network access.
 */

import {
  base64UrlDecodeJson,
  base64UrlEncode,
  base64UrlEncodeJson,
  deriveResponderControlKeys,
  utf8Encode,
  x25519GenerateKeyPair
} from "./crypto.js";
import {
  createControlHandshake,
  isPlainRecord,
  normalizeCapabilities,
  parseControlHandshake,
  serializeControlHandshake,
  type HostCapabilities
} from "./protocol.js";
import { ControlSecureChannel, ControlSessionError } from "./session.js";
import type { ControlTimers, ControlWebSocketConstructor, ControlWebSocketLike } from "./client.js";

export async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve();
  }
}

export class FakeTimers implements ControlTimers {
  nowMs = 0;
  private nextId = 1;
  private entries = new Map<number, { readonly at: number; readonly fn: () => void }>();

  setTimeout(handler: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.entries.set(id, { at: this.nowMs + Math.max(0, ms), fn: handler });
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === "number") this.entries.delete(handle);
  }

  get pendingCount(): number {
    return this.entries.size;
  }

  nextDelay(): number | null {
    let minimum: number | null = null;
    for (const entry of this.entries.values()) {
      const delay = entry.at - this.nowMs;
      if (minimum === null || delay < minimum) minimum = delay;
    }
    return minimum;
  }

  advance(ms: number): void {
    const target = this.nowMs + ms;
    for (let guard = 0; guard < 1000; guard += 1) {
      let chosenId: number | null = null;
      let chosenAt = Number.POSITIVE_INFINITY;
      for (const [id, entry] of this.entries) {
        if (
          entry.at <= target &&
          (entry.at < chosenAt || (entry.at === chosenAt && (chosenId === null || id < chosenId)))
        ) {
          chosenId = id;
          chosenAt = entry.at;
        }
      }
      if (chosenId === null) break;
      const chosen = this.entries.get(chosenId);
      if (chosen === undefined) continue;
      this.entries.delete(chosenId);
      this.nowMs = chosen.at;
      chosen.fn();
    }
    this.nowMs = target;
  }
}

export interface RelayHelloRecord {
  readonly deviceId: string;
  readonly token: string;
  readonly capabilities: Record<string, unknown>;
}

export interface RelayFrameRecord {
  readonly from: string;
  readonly to: string;
  readonly id: string;
  readonly payload: string;
}

export class FakeWebSocket implements ControlWebSocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readyState = 0;
  readonly sentTexts: string[] = [];
  readonly receivedTexts: string[] = [];
  readonly url: string;

  constructor(
    private readonly hub: FakeRelayHub,
    url: string
  ) {
    this.url = url;
    this.hub.register(this);
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.({});
    });
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("socket is not open");
    this.sentTexts.push(data);
    this.hub.receive(this, data);
  }

  close(code?: number, reason?: string): void {
    this.hub.closeSocket(this, code ?? 1000, reason ?? "");
  }

  deliverText(text: string): void {
    if (this.readyState !== 1) return;
    queueMicrotask(() => {
      if (this.readyState !== 1) return;
      this.receivedTexts.push(text);
      this.onmessage?.({ data: text });
    });
  }

  deliver(message: Record<string, unknown>): void {
    this.deliverText(JSON.stringify(message));
  }
}

function hubWebSocketCtor(hub: FakeRelayHub): ControlWebSocketConstructor {
  return class HubWebSocket extends FakeWebSocket {
    constructor(url: string) {
      super(hub, url);
    }
  };
}

export class FakeRelayHub {
  readonly hellos: RelayHelloRecord[] = [];
  readonly frames: RelayFrameRecord[] = [];
  /** Test seam: skips presence broadcasts while true. */
  suppressPresence = false;
  private readonly sockets = new Set<FakeWebSocket>();
  private readonly deviceSockets = new Map<string, Set<FakeWebSocket>>();
  private readonly deviceCapabilities = new Map<string, Record<string, unknown>>();
  private readonly socketDevice = new WeakMap<FakeWebSocket, string>();

  webSocketCtor(): ControlWebSocketConstructor {
    return hubWebSocketCtor(this);
  }

  register(socket: FakeWebSocket): void {
    this.sockets.add(socket);
  }

  receive(socket: FakeWebSocket, text: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      socket.deliver({ type: "error", code: "bad_message" });
      return;
    }
    if (!isPlainRecord(raw)) return;
    if (raw.type === "hello") {
      this.handleHello(socket, raw);
      return;
    }
    if (raw.type === "frame") {
      this.handleFrame(socket, raw);
      return;
    }
    socket.deliver({ type: "error", code: "bad_message" });
  }

  private handleHello(socket: FakeWebSocket, raw: Record<string, unknown>): void {
    const deviceId = raw.deviceId;
    if (typeof deviceId !== "string" || deviceId.length === 0) return;
    const token = typeof raw.token === "string" ? raw.token : "";
    const capabilities = isPlainRecord(raw.capabilities) ? raw.capabilities : {};
    this.hellos.push({ deviceId, token, capabilities });
    this.socketDevice.set(socket, deviceId);
    let set = this.deviceSockets.get(deviceId);
    if (set === undefined) {
      set = new Set();
      this.deviceSockets.set(deviceId, set);
    }
    set.add(socket);
    this.deviceCapabilities.set(deviceId, capabilities);
    const online: Record<string, unknown>[] = [];
    for (const [otherId, otherSet] of this.deviceSockets) {
      if (otherId === deviceId || otherSet.size === 0) continue;
      online.push({
        deviceId: otherId,
        capabilities: this.deviceCapabilities.get(otherId) ?? {}
      });
    }
    socket.deliver({ type: "welcome", v: 1, deviceId, online });
    this.broadcastPresence(deviceId, true, capabilities);
  }

  private handleFrame(socket: FakeWebSocket, raw: Record<string, unknown>): void {
    const from = this.socketDevice.get(socket);
    if (from === undefined) return;
    const id = raw.id;
    const to = raw.to;
    const payload = raw.payload;
    if (typeof id !== "string" || typeof to !== "string" || typeof payload !== "string") return;
    this.frames.push({ from, to, id, payload });
    const targetSockets = this.deviceSockets.get(to);
    let delivered = false;
    if (targetSockets !== undefined) {
      for (const target of [...targetSockets]) {
        if (target.readyState !== 1) continue;
        target.deliver({ type: "frame", from, id, payload });
        delivered = true;
      }
    }
    if (delivered) {
      socket.deliver({ type: "frame.ack", id, ok: true });
    } else {
      socket.deliver({ type: "frame.ack", id, ok: false, reason: "offline" });
    }
  }

  private broadcastPresence(
    deviceId: string,
    online: boolean,
    capabilities?: Record<string, unknown>
  ): void {
    if (this.suppressPresence) return;
    for (const socket of this.sockets) {
      if (socket.readyState !== 1) continue;
      const socketDevice = this.socketDevice.get(socket);
      if (socketDevice === undefined || socketDevice === deviceId) continue;
      const payload: Record<string, unknown> = {
        type: "presence",
        deviceId,
        online,
        capabilities: capabilities ?? this.deviceCapabilities.get(deviceId) ?? {}
      };
      socket.deliver(payload);
    }
  }

  closeSocket(socket: FakeWebSocket, code: number, reason: string): void {
    this.detach(socket);
    if (socket.readyState === 3) return;
    socket.readyState = 3;
    socket.onclose?.({ code, reason });
  }

  private detach(socket: FakeWebSocket): void {
    this.sockets.delete(socket);
    const deviceId = this.socketDevice.get(socket);
    if (deviceId === undefined) return;
    this.socketDevice.delete(socket);
    const set = this.deviceSockets.get(deviceId);
    if (set === undefined) return;
    set.delete(socket);
    if (set.size === 0) {
      this.deviceSockets.delete(deviceId);
      this.deviceCapabilities.delete(deviceId);
      this.broadcastPresence(deviceId, false);
    }
  }

  forceCloseDevice(deviceId: string, code: number, reason: string): void {
    const set = this.deviceSockets.get(deviceId);
    if (set === undefined) return;
    for (const socket of [...set]) {
      this.closeSocket(socket, code, reason);
    }
  }

  deliverToDevice(deviceId: string, message: Record<string, unknown>): void {
    const set = this.deviceSockets.get(deviceId);
    if (set === undefined) return;
    for (const socket of [...set]) {
      socket.deliver(message);
    }
  }

  deviceOnline(deviceId: string): boolean {
    return (this.deviceSockets.get(deviceId)?.size ?? 0) > 0;
  }

  framesFrom(deviceId: string): RelayFrameRecord[] {
    return this.frames.filter((frame) => frame.from === deviceId);
  }
}

export const NO_REPLY: unique symbol = Symbol("no-reply");

export class HostRequestError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "HostRequestError";
    this.code = code;
  }
}

export interface SimulatedHostOptions {
  readonly deviceId: string;
  readonly staticPrivateKey: Uint8Array;
  readonly peerStaticPublicKey: Uint8Array;
  readonly url?: string;
  readonly token?: string;
  readonly capabilities?: Partial<HostCapabilities>;
  readonly ignoreHs1Count?: number;
}

export class SimulatedHost {
  onRequest:
    | ((inner: Record<string, unknown>, host: SimulatedHost) => unknown | Promise<unknown>)
    | null = null;
  dropRequests = false;
  ignoreHs1Count: number;

  readonly seenReadySeqs: number[] = [];
  readonly seenRequestSeqs: number[] = [];
  readonly seenRequests: Record<string, unknown>[] = [];
  readonly hs1Messages: Record<string, unknown>[] = [];
  readonly hs2Messages: Record<string, unknown>[] = [];
  readonly sentPayloads: string[] = [];
  channelCount = 0;

  private readonly ws: ControlWebSocketLike;
  private readonly openPromise: Promise<void>;
  private resolveOpen!: () => void;
  private channel: ControlSecureChannel | null = null;
  private pendingChannel: ControlSecureChannel | null = null;
  private peerId: string | null = null;
  private frameCounter = 0;

  constructor(
    hub: FakeRelayHub,
    private readonly options: SimulatedHostOptions
  ) {
    this.ignoreHs1Count = options.ignoreHs1Count ?? 0;
    const Ctor = hub.webSocketCtor();
    this.ws = new Ctor(options.url ?? "ws://relay.test/control/v1");
    this.openPromise = new Promise<void>((resolve) => {
      this.resolveOpen = resolve;
    });
    this.ws.onopen = () => {
      this.sendHello();
      this.resolveOpen();
    };
    this.ws.onmessage = (event) => {
      if (typeof event.data === "string") this.handleMessage(event.data);
    };
  }

  async connect(): Promise<void> {
    await this.openPromise;
    await flushMicrotasks();
  }

  disconnect(): void {
    this.ws.close(1000, "host_disconnect");
  }

  private sendHello(): void {
    this.ws.send(
      JSON.stringify({
        type: "hello",
        v: 1,
        role: "device",
        deviceId: this.options.deviceId,
        token: this.options.token ?? "host-token",
        capabilities: normalizeCapabilities(this.options.capabilities)
      })
    );
  }

  private handleMessage(text: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      return;
    }
    if (!isPlainRecord(raw) || raw.type !== "frame") return;
    const from = raw.from;
    const payload = raw.payload;
    if (typeof from !== "string" || typeof payload !== "string") return;
    let inner: unknown;
    try {
      inner = base64UrlDecodeJson(payload);
    } catch {
      return;
    }
    if (!isPlainRecord(inner)) return;
    if (inner.t === "hs1") {
      this.handleHs1(from, inner);
      return;
    }
    if (inner.t === "msg") {
      this.handleSealed(inner);
    }
  }

  private handleHs1(from: string, raw: Record<string, unknown>): void {
    if (this.peerId !== null && this.peerId !== from) return;
    const hs1 = parseControlHandshake(raw);
    if (
      hs1 === null ||
      hs1.t !== "hs1" ||
      hs1.from !== from ||
      hs1.to !== this.options.deviceId ||
      hs1.ephemeral.byteLength !== 32
    ) {
      return;
    }
    this.hs1Messages.push(raw);
    if (this.ignoreHs1Count > 0) {
      this.ignoreHs1Count -= 1;
      return;
    }
    this.peerId = from;
    const ephemeral = x25519GenerateKeyPair();
    const keys = deriveResponderControlKeys({
      responderStaticSecret: this.options.staticPrivateKey,
      responderEphemeralSecret: ephemeral.privateKey,
      initiatorStaticPublic: this.options.peerStaticPublicKey,
      initiatorEphemeralPublic: hs1.ephemeral,
      initiatorDeviceId: from,
      responderDeviceId: this.options.deviceId
    });
    const channel = new ControlSecureChannel({
      role: "responder",
      localDeviceId: this.options.deviceId,
      peerDeviceId: from,
      keys
    });
    const ready = channel.encodeReady();
    this.channel = null;
    this.pendingChannel = channel;
    this.channelCount += 1;
    const hs2 = createControlHandshake("hs2", this.options.deviceId, from, ephemeral.publicKey);
    this.hs2Messages.push(hs2 as unknown as Record<string, unknown>);
    this.sendFrame(from, base64UrlEncode(utf8Encode(serializeControlHandshake(hs2))));
    this.sendFrame(from, base64UrlEncodeJson(ready));
  }

  private handleSealed(raw: unknown): void {
    const channel = this.pendingChannel ?? this.channel;
    if (channel === null) return;
    let inner: unknown;
    try {
      inner = channel.open(raw);
    } catch (error) {
      if (error instanceof ControlSessionError) return;
      return;
    }
    if (!isPlainRecord(inner)) return;
    if (this.pendingChannel !== null && channel === this.pendingChannel) {
      if (inner.kind !== "ready") return;
      this.seenReadySeqs.push(typeof inner.seq === "number" ? inner.seq : -1);
      this.channel = channel;
      this.pendingChannel = null;
      return;
    }
    if (this.channel !== channel) return;
    if (inner.kind === "ready" || inner.kind === "reply") return;
    this.seenRequests.push(inner);
    if (typeof inner.seq === "number") this.seenRequestSeqs.push(inner.seq);
    void this.respond(inner);
  }

  private async respond(inner: Record<string, unknown>): Promise<void> {
    if (this.dropRequests) return;
    const requestId = inner.requestId;
    if (typeof requestId !== "string") return;
    try {
      const result = this.onRequest === null ? null : await this.onRequest(inner, this);
      if (result === NO_REPLY || this.dropRequests) return;
      this.sendInner("reply", { ok: true, result }, requestId);
    } catch (error) {
      if (error instanceof HostRequestError) {
        this.sendInner(
          "reply",
          { ok: false, error: { code: error.code, message: error.message } },
          requestId
        );
        return;
      }
      this.sendInner(
        "reply",
        { ok: false, error: { code: "host_error", message: "Host request failed." } },
        requestId
      );
    }
  }

  /** Sends an unsolicited inner message and returns the relay payload that carried it. */
  sendInner(kind: string, fields: Readonly<Record<string, unknown>>, requestId?: string): string {
    if (this.channel === null || !this.channel.isReady || this.peerId === null) {
      throw new Error("host channel is not ready");
    }
    const sealed = this.channel.encodeMessage(kind, fields, requestId);
    const payload = base64UrlEncodeJson(sealed);
    this.sendFrame(this.peerId, payload);
    return payload;
  }

  replayPayload(payload: string): void {
    if (this.peerId === null) throw new Error("host has no peer");
    this.sendFrame(this.peerId, payload);
  }

  private sendFrame(to: string, payload: string): void {
    this.frameCounter += 1;
    const id = `host-${this.frameCounter}`;
    this.ws.send(JSON.stringify({ type: "frame", id, to, payload }));
    this.sentPayloads.push(payload);
  }
}
