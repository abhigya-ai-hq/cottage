/**
 * Raw host peer for the phone-control smoke harness.
 *
 * The controller side uses the real framework-free `ControlRelayClient` over a
 * real WebSocket. The host side is a small protocol peer in this harness that
 * speaks the same relay frames and end-to-end handshake directly so the smoke
 * test can answer requests without a desktop app or Tauri runtime.
 */

import {
  base64UrlDecodeJson,
  base64UrlEncode,
  base64UrlEncodeJson,
  deriveResponderControlKeys,
  encodeControlPublicKey,
  parseControlPublicKey,
  utf8Encode,
  x25519GenerateKeyPair,
  x25519PublicKey
} from "../../src/m1/control/crypto.ts";
import {
  CONTROL_PROTOCOL_VERSION,
  createControlHandshake,
  isPlainRecord,
  normalizeCapabilities,
  parseControlHandshake,
  parseRelayServerText,
  serializeControlHandshake,
  type ControlHelloMessage,
  type ControlInnerMessage,
  type HostCapabilities,
  type HostSessionSummary
} from "../../src/m1/control/protocol.ts";
import { ControlSecureChannel } from "../../src/m1/control/session.ts";
import { serializeSmokeHello } from "./relayStub.ts";

export interface SmokeHostRequest {
  readonly from: string;
  readonly kind: string;
  readonly requestId: string | null;
  readonly payload: Record<string, unknown>;
}

export interface SmokeHostOptions {
  readonly wsUrl: string;
  readonly deviceId: string;
  readonly token: string;
  readonly privateKey: Uint8Array;
  readonly lookupPeerKey: (deviceId: string) => string | null;
  readonly capabilities?: Partial<HostCapabilities>;
}

const SMOKE_SESSION: HostSessionSummary = {
  conversationId: "conv-smoke-1",
  title: "Smoke session",
  status: "idle",
  hostKind: "local",
  hostAlias: null,
  projectId: null
};

function replyResult(kind: string, payload: Record<string, unknown>): Record<string, unknown> | null {
  switch (kind) {
    case "sessions.list":
      return { sessions: [SMOKE_SESSION] };
    case "session.snapshot": {
      const conversationId =
        typeof payload.conversationId === "string" ? payload.conversationId : "conv-smoke-1";
      return {
        conversationId,
        status: "idle",
        hostKind: "local",
        hostAlias: null,
        events: [],
        pendingApprovals: [],
        seq: 0,
        truncated: false
      };
    }
    case "session.prompt":
      return { accepted: true };
    case "session.cancel":
      return { cancelled: true };
    case "ssh.list":
      return { hosts: [] };
    case "session.start":
      return { started: true, hostKind: "local", hostAlias: null };
    case "session.approval_reply":
      return { ok: true };
    default:
      return null;
  }
}

export class SmokeHost {
  readonly publicKey: string;
  readonly requests: SmokeHostRequest[] = [];
  readonly presenceEvents: Array<{ readonly deviceId: string; readonly online: boolean }> = [];
  welcomeOnline: readonly unknown[] = [];
  closed: { readonly code: number; readonly reason: string } | null = null;

  private readonly options: SmokeHostOptions;
  private readonly channels = new Map<string, ControlSecureChannel>();
  private socket: WebSocket | null = null;
  private frameCounter = 0;
  private welcomed = false;
  private connectWaiter: {
    resolve: () => void;
    reject: (error: Error) => void;
  } | null = null;

  constructor(options: SmokeHostOptions) {
    this.options = options;
    this.publicKey = encodeControlPublicKey(x25519PublicKey(options.privateKey));
  }

  connect(): Promise<void> {
    if (this.socket !== null) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.connectWaiter = { resolve, reject };
      const ws = new WebSocket(this.options.wsUrl);
      this.socket = ws;
      ws.onopen = () => {
        const hello: ControlHelloMessage = {
          type: "hello",
          v: CONTROL_PROTOCOL_VERSION,
          role: "device",
          deviceId: this.options.deviceId,
          token: this.options.token,
          capabilities: normalizeCapabilities(this.options.capabilities ?? { host: true, agent: true, ssh: true })
        };
        ws.send(serializeSmokeHello(hello));
      };
      ws.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        this.handleMessage(event.data);
      };
      ws.onclose = (event) => {
        this.socket = null;
        this.closed = { code: event.code, reason: event.reason };
        if (!this.welcomed) {
          this.connectWaiter?.reject(new Error(`host socket closed before welcome (${event.code})`));
          this.connectWaiter = null;
        }
      };
      ws.onerror = () => {
        if (!this.welcomed) {
          this.connectWaiter?.reject(new Error("host socket error"));
          this.connectWaiter = null;
        }
      };
    });
  }

  close(): void {
    const ws = this.socket;
    this.socket = null;
    if (ws !== null) {
      try {
        ws.close(1000, "smoke_done");
      } catch {
        // Ignore.
      }
    }
  }

  private sendFrame(to: string, payload: string): void {
    const ws = this.socket;
    if (ws === null || ws.readyState !== 1) {
      throw new Error("host socket is not open");
    }
    this.frameCounter += 1;
    ws.send(
      JSON.stringify({
        type: "frame",
        id: `host-${this.options.deviceId}-${this.frameCounter}`,
        to,
        payload
      })
    );
  }

  private handleMessage(text: string): void {
    const message = parseRelayServerText(text);
    if (message === null) return;
    if (message.type === "welcome") {
      this.welcomed = true;
      this.welcomeOnline = message.online;
      this.connectWaiter?.resolve();
      this.connectWaiter = null;
      return;
    }
    if (message.type === "presence") {
      this.presenceEvents.push({ deviceId: message.deviceId, online: message.online });
      return;
    }
    if (message.type !== "frame") return;
    let raw: unknown;
    try {
      raw = base64UrlDecodeJson(message.payload);
    } catch {
      return;
    }
    if (!isPlainRecord(raw)) return;
    if (raw.t === "hs1") {
      this.handleHs1(message.from, raw);
      return;
    }
    if (raw.t === "msg") {
      this.handleSealed(message.from, raw);
    }
  }

  private handleHs1(from: string, raw: Record<string, unknown>): void {
    const hs1 = parseControlHandshake(raw);
    if (hs1 === null || hs1.t !== "hs1" || hs1.from !== from || hs1.to !== this.options.deviceId) {
      return;
    }
    const peerKeyValue = this.options.lookupPeerKey(from);
    const peerStatic = parseControlPublicKey(peerKeyValue);
    if (peerStatic === null) return;
    const ephemeral = x25519GenerateKeyPair();
    const keys = deriveResponderControlKeys({
      responderStaticSecret: this.options.privateKey,
      responderEphemeralSecret: ephemeral.privateKey,
      initiatorStaticPublic: peerStatic,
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
    this.channels.set(from, channel);
    const hs2 = createControlHandshake("hs2", this.options.deviceId, from, ephemeral.publicKey);
    this.sendFrame(from, base64UrlEncode(utf8Encode(serializeControlHandshake(hs2))));
    this.sendFrame(from, base64UrlEncodeJson(channel.encodeReady()));
  }

  private handleSealed(from: string, raw: Record<string, unknown>): void {
    const channel = this.channels.get(from);
    if (channel === undefined) return;
    let inner: ControlInnerMessage;
    try {
      inner = channel.open(raw);
    } catch {
      return;
    }
    if (inner.kind === "ready" || inner.kind === "reply") return;
    const record = inner as unknown as Record<string, unknown>;
    const requestId = typeof record.requestId === "string" ? record.requestId : null;
    const payload: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (key === "v" || key === "seq" || key === "kind" || key === "requestId") continue;
      payload[key] = value;
    }
    this.requests.push({ from, kind: inner.kind, requestId, payload });
    if (requestId === null || !channel.isReady) return;
    const result = replyResult(inner.kind, payload);
    if (result !== null) {
      const sealed = channel.encodeMessage("reply", { ok: true, result }, requestId);
      this.sendFrame(from, base64UrlEncodeJson(sealed));
      return;
    }
    const error = channel.encodeMessage(
      "reply",
      { ok: false, error: { code: "unsupported", message: "Unsupported request." } },
      requestId
    );
    this.sendFrame(from, base64UrlEncodeJson(error));
  }
}
