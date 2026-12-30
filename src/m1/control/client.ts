/**
 * Framework-free TypeScript web control client for the control relay.
 *
 * The client connects with a device hello, tracks account-scoped presence,
 * establishes a fresh X25519/AES-256-GCM secure session per peer handshake,
 * and performs request/reply RPC over the encrypted channel. A dropped relay
 * link loses all session state; reconnect performs a new handshake with fresh
 * keys and sequence counters starting at 1. Nothing is queued while offline.
 *
 * Never logs tokens, payloads, plaintext, or frame JSON.
 */

import {
  ControlCryptoError,
  base64UrlDecodeJson,
  base64UrlEncode,
  base64UrlEncodeJson,
  defaultRandomBytes,
  deriveInitiatorControlKeys,
  deriveResponderControlKeys,
  parseControlPrivateKey,
  parseControlPublicKey,
  utf8Encode,
  x25519GenerateKeyPair,
  type ControlRandomSource,
  type ControlSessionKeys
} from "./crypto.js";
import {
  CONTROL_HANDSHAKE_TIMEOUT_MS,
  CONTROL_PROTOCOL_VERSION,
  CONTROL_READY_KIND,
  CONTROL_REPLY_KIND,
  CONTROL_REQUEST_TIMEOUT_MS,
  CONTROL_RESERVED_PAYLOAD_FIELDS,
  CONTROL_RECONNECT_MAX_DELAY_MS,
  CONTROL_RECONNECT_MIN_DELAY_MS,
  ControlProtocolError,
  createControlHandshake,
  isPlainRecord,
  normalizeCapabilities,
  parseControlHandshake,
  parseRelayServerText,
  serializeControlHandshake,
  serializeHello,
  serializeOutboundFrame,
  utf8ByteLength,
  type ControlClientStatus,
  type ControlEventMessage,
  type ControlFrameAck,
  type ControlHelloMessage,
  type ControlInnerMessage,
  type ControlPresence,
  type ControlReplyMessage,
  type ControlSealedPayload,
  type ControlWelcomeMessage,
  type HostCapabilities,
  type PeerPresence,
  type ParsedControlHandshake
} from "./protocol.js";
import { ControlSecureChannel, ControlSessionError } from "./session.js";

/** Conservative plaintext JSON budget so the sealed relay payload stays under 262144 chars. */
const MAX_REQUEST_PAYLOAD_JSON_BYTES = 145_000;
/** Upper bound on unanswered frame-ack callbacks retained across handshake failures. */
const MAX_PENDING_FRAME_ACKS = 256;

export class ControlClientError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ControlClientError";
    this.code = code;
  }
}

export interface ControlWebSocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readonly readyState?: number;
}

export type ControlWebSocketConstructor = new (url: string) => ControlWebSocketLike;

export interface ControlTimers {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type ControlTokenSource = string | (() => Promise<string> | string);

export interface ControlRelayClientOptions {
  readonly url: string;
  /** Static JWT or a provider called on every connect/reconnect for a fresh token. */
  readonly token: ControlTokenSource;
  readonly deviceId: string;
  /** Own X25519 static private key (raw 32 bytes or unpadded base64url). */
  readonly identityPrivateKey: Uint8Array | string;
  /** Resolves a peer's synced static control key (43-char base64url) by device id. */
  readonly lookupPeerKey: (deviceId: string) => Promise<string | null>;
  readonly onPresence?: (presence: ControlPresence) => void;
  readonly onEvent?: (message: ControlEventMessage) => void;
  readonly onStatus?: (status: ControlClientStatus) => void;
  /** Optional relay-level error reporting (auth/relay `{"type":"error"}` messages). */
  readonly onError?: (error: ControlClientError) => void;
  readonly WebSocket?: ControlWebSocketConstructor;
  readonly reconnect?: boolean;
  readonly now?: () => number;
  /** Capabilities advertised in the relay hello; defaults to all false (web controller). */
  readonly capabilities?: Partial<HostCapabilities>;
  /** Injectable seams for deterministic tests. */
  readonly randomBytes?: ControlRandomSource;
  readonly random?: () => number;
  readonly timers?: ControlTimers;
}

interface PendingRequest {
  readonly requestId: string;
  readonly deviceId: string;
  readonly kind: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  timer: unknown;
  channel: ControlSecureChannel | null;
}

interface PendingHandshake {
  readonly peerDeviceId: string;
  readonly role: "initiator" | "responder";
  readonly epoch: number;
  channel: ControlSecureChannel | null;
  ephemeralSecret: Uint8Array | null;
  peerStaticPublic: Uint8Array | null;
  waiters: PendingRequest[];
  timer: unknown;
}

const DEFAULT_TIMERS: ControlTimers = {
  setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms),
  clearTimeout: (handle) => {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  }
};

/**
 * Jittered exponential backoff in [1s, 30s]: base doubles per attempt up to
 * 30s, and jitter scales the delay between 50% and 100% of base.
 */
export function reconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const base = Math.min(
    CONTROL_RECONNECT_MAX_DELAY_MS,
    CONTROL_RECONNECT_MIN_DELAY_MS * 2 ** Math.min(safeAttempt, 5)
  );
  let sample: number;
  try {
    sample = random();
  } catch {
    sample = 0.5;
  }
  if (!Number.isFinite(sample)) sample = 0.5;
  const clamped = Math.min(1, Math.max(0, sample));
  const delay = Math.round(base * (0.5 + 0.5 * clamped));
  return Math.max(CONTROL_RECONNECT_MIN_DELAY_MS, Math.min(CONTROL_RECONNECT_MAX_DELAY_MS, delay));
}

function closeStatusReason(code: number): string {
  switch (code) {
    case 4001:
      return "token_expired";
    case 1013:
      return "relay_unavailable";
    case 1008:
      return "rejected";
    default:
      return "connection_closed";
  }
}

function isReconnectableClose(code: number): boolean {
  return code !== 1008;
}

function toClientError(error: unknown, fallbackCode = "send_failed"): ControlClientError {
  if (error instanceof ControlClientError) return error;
  if (
    error instanceof ControlProtocolError ||
    error instanceof ControlSessionError ||
    error instanceof ControlCryptoError
  ) {
    return new ControlClientError(error.code, error.message);
  }
  return new ControlClientError(fallbackCode, "Control operation failed.");
}

function hexOf(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.byteLength; index += 1) {
    out += (bytes[index] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
}

export class ControlRelayClient {
  private readonly url: string;
  private readonly tokenSource: ControlTokenSource;
  private readonly deviceId: string;
  private readonly privateKey: Uint8Array;
  private readonly lookupPeerKeyFn: (deviceId: string) => Promise<string | null>;
  private readonly onPresence?: (presence: ControlPresence) => void;
  private readonly onEvent?: (message: ControlEventMessage) => void;
  private readonly onStatus?: (status: ControlClientStatus) => void;
  private readonly onError?: (error: ControlClientError) => void;
  private readonly WebSocketCtor: ControlWebSocketConstructor;
  private readonly reconnectEnabled: boolean;
  private readonly now: () => number;
  private readonly capabilities: HostCapabilities;
  private readonly randomBytesFn: ControlRandomSource;
  private readonly randomFn: () => number;
  private readonly timers: ControlTimers;

  private active = false;
  private connecting = false;
  private lifecycle = 0;
  private socket: ControlWebSocketLike | null = null;
  private socketGeneration = 0;
  private connected = false;
  private reconnectAttempt = 0;
  private reconnectPending = false;
  private reconnectHandle: unknown = null;

  private online = new Map<string, HostCapabilities>();
  private sessions = new Map<string, { readonly channel: ControlSecureChannel }>();
  private handshakes = new Map<string, PendingHandshake>();
  private pendingRequests = new Map<string, PendingRequest>();
  private frameAcks = new Map<string, (ack: ControlFrameAck) => void>();
  private handshakeEpoch = 0;

  constructor(options: ControlRelayClientOptions) {
    if (typeof options.url !== "string" || options.url.length === 0) {
      throw new ControlClientError("invalid_url", "Control relay URL is required.");
    }
    if (
      typeof options.deviceId !== "string" ||
      options.deviceId.length < 1 ||
      options.deviceId.length > 100
    ) {
      throw new ControlClientError("invalid_device", "Control device id is invalid.");
    }
    if (typeof options.token !== "string" && typeof options.token !== "function") {
      throw new ControlClientError("invalid_token", "Control token source is invalid.");
    }
    let privateKey: Uint8Array;
    try {
      privateKey = parseControlPrivateKey(options.identityPrivateKey);
    } catch {
      throw new ControlClientError("invalid_identity", "Control identity private key is invalid.");
    }
    if (typeof options.lookupPeerKey !== "function") {
      throw new ControlClientError("invalid_options", "Peer key lookup is required.");
    }
    const ctor =
      options.WebSocket ??
      (globalThis.WebSocket as unknown as ControlWebSocketConstructor | undefined);
    if (typeof ctor !== "function") {
      throw new ControlClientError(
        "unsupported",
        "WebSocket is not available in this environment."
      );
    }
    this.url = options.url;
    this.tokenSource = options.token;
    this.deviceId = options.deviceId;
    this.privateKey = privateKey;
    this.lookupPeerKeyFn = options.lookupPeerKey;
    this.onPresence = options.onPresence;
    this.onEvent = options.onEvent;
    this.onStatus = options.onStatus;
    this.onError = options.onError;
    this.WebSocketCtor = ctor;
    this.reconnectEnabled = options.reconnect !== false;
    this.now = options.now ?? (() => Date.now());
    this.capabilities = normalizeCapabilities(options.capabilities);
    this.randomBytesFn = options.randomBytes ?? defaultRandomBytes;
    this.randomFn = options.random ?? Math.random;
    this.timers = options.timers ?? DEFAULT_TIMERS;
  }

  /** Current online peers (excluding this device). */
  get onlineDevices(): readonly PeerPresence[] {
    return this.onlineList();
  }

  get isConnected(): boolean {
    return this.connected;
  }

  /** Starts connecting (and reconnecting when enabled). Resolves once the socket opens or fails. */
  async connect(): Promise<void> {
    if (this.active) return;
    this.active = true;
    this.reconnectAttempt = 0;
    await this.openSocket();
  }

  /** Stops reconnect and closes the socket; pending requests reject with `disconnected`. */
  disconnect(): void {
    const wasRunning = this.active || this.connecting || this.socket !== null || this.connected;
    this.active = false;
    this.lifecycle += 1;
    if (this.reconnectPending) {
      this.reconnectPending = false;
      this.timers.clearTimeout(this.reconnectHandle);
      this.reconnectHandle = null;
    }
    const ws = this.socket;
    this.socket = null;
    this.socketGeneration += 1;
    this.connecting = false;
    if (ws !== null) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      try {
        ws.close(1000, "client_disconnect");
      } catch {
        // The socket is already gone.
      }
    }
    this.connected = false;
    this.rejectAllPending("disconnected", "Control client disconnected.");
    this.clearHandshakes();
    this.sessions.clear();
    this.frameAcks.clear();
    const hadOnline = this.online.size > 0;
    this.online.clear();
    if (hadOnline) this.emitPresence();
    if (wasRunning) this.emitStatus(false, "disconnected");
  }

  /**
   * Sends an encrypted request to a peer host and resolves with the matching
   * reply `result`. Rejects on timeout, offline peer, unknown peer key, or
   * disconnect; never queues while offline.
   */
  request(
    deviceId: string,
    kind: string,
    payload: Readonly<Record<string, unknown>>,
    timeoutMs?: number
  ): Promise<unknown> {
    try {
      return this.startRequest(deviceId, kind, payload, timeoutMs);
    } catch (error) {
      return Promise.reject(toClientError(error, "invalid_request"));
    }
  }

  private startRequest(
    deviceId: string,
    kind: string,
    payload: Readonly<Record<string, unknown>>,
    timeoutMs?: number
  ): Promise<unknown> {
    if (typeof deviceId !== "string" || deviceId.length < 1 || deviceId.length > 100) {
      throw new ControlClientError("invalid_target", "Target device id is invalid.");
    }
    if (deviceId === this.deviceId) {
      throw new ControlClientError("self", "Cannot send a request to this device.");
    }
    if (typeof kind !== "string" || kind.length < 1 || kind.length > 100) {
      throw new ControlClientError("invalid_kind", "Request kind is invalid.");
    }
    if (!isPlainRecord(payload)) {
      throw new ControlClientError("invalid_payload", "Request payload must be an object.");
    }
    let payloadJsonBytes: number;
    for (const key of Object.keys(payload)) {
      if (CONTROL_RESERVED_PAYLOAD_FIELDS.includes(key)) {
        throw new ControlClientError(
          "invalid_payload",
          "Request payload must not override transport fields."
        );
      }
    }
    try {
      const text = JSON.stringify(payload);
      if (text === undefined) {
        throw new Error("not serializable");
      }
      payloadJsonBytes = utf8ByteLength(text);
    } catch {
      throw new ControlClientError("invalid_payload", "Request payload is not JSON serializable.");
    }
    if (payloadJsonBytes > MAX_REQUEST_PAYLOAD_JSON_BYTES) {
      throw new ControlClientError("payload_too_large", "Request payload exceeds the size limit.");
    }
    const timeout = timeoutMs === undefined ? CONTROL_REQUEST_TIMEOUT_MS : timeoutMs;
    if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
      throw new ControlClientError("invalid_timeout", "Request timeout is invalid.");
    }
    if (!this.isOpen()) {
      throw new ControlClientError("disconnected", "Control relay is not connected.");
    }
    const session = this.sessions.get(deviceId);
    const handshake = this.handshakes.get(deviceId);
    const { promise, request } = this.createPendingRequest(deviceId, kind, payload, timeout);
    if (session !== undefined) {
      this.sendRequestOnChannel(request, session.channel);
    } else if (handshake !== undefined) {
      handshake.waiters.push(request);
    } else {
      void this.startInitiatorHandshake(deviceId, request);
    }
    return promise;
  }

  // -------------------------------------------------------------------------
  // Socket lifecycle
  // -------------------------------------------------------------------------

  private async resolveToken(): Promise<string> {
    const source = this.tokenSource;
    const token = typeof source === "function" ? await source() : source;
    if (typeof token !== "string" || token.length === 0) {
      throw new ControlClientError("invalid_token", "Control token source returned no token.");
    }
    return token;
  }

  private async openSocket(): Promise<void> {
    if (!this.active || this.socket !== null) return;
    this.connecting = true;
    const lifecycle = this.lifecycle;
    let token: string;
    try {
      token = await this.resolveToken();
    } catch {
      this.connecting = false;
      if (this.active && lifecycle === this.lifecycle) {
        this.emitStatus(false, "token_unavailable");
        this.handleOpenFailure();
      }
      return;
    }
    if (!this.active || lifecycle !== this.lifecycle) {
      this.connecting = false;
      return;
    }
    const generation = ++this.socketGeneration;
    let ws: ControlWebSocketLike;
    try {
      ws = new this.WebSocketCtor(this.url);
    } catch {
      this.connecting = false;
      if (this.active && lifecycle === this.lifecycle) {
        this.emitStatus(false, "connect_failed");
        this.handleOpenFailure();
      }
      return;
    }
    this.socket = ws;
    let settled = false;
    let settleOpened!: () => void;
    const opened = new Promise<void>((resolve) => {
      settleOpened = resolve;
    });
    const settle = () => {
      if (settled) return;
      settled = true;
      settleOpened();
    };
    ws.onopen = () => {
      if (generation !== this.socketGeneration || this.socket !== ws) {
        settle();
        return;
      }
      this.connecting = false;
      const hello: ControlHelloMessage = {
        type: "hello",
        v: CONTROL_PROTOCOL_VERSION,
        role: "device",
        deviceId: this.deviceId,
        token,
        capabilities: this.capabilities
      };
      try {
        ws.send(serializeHello(hello));
      } catch {
        // The close/error handler will clean up.
      }
      settle();
    };
    ws.onmessage = (event) => {
      if (generation !== this.socketGeneration || this.socket !== ws) return;
      this.handleSocketMessage(event.data);
    };
    ws.onclose = (event) => {
      if (generation !== this.socketGeneration || this.socket !== ws) {
        settle();
        return;
      }
      this.connecting = false;
      this.handleSocketClose(event.code ?? 1006);
      settle();
    };
    ws.onerror = () => {
      if (generation !== this.socketGeneration || this.socket !== ws) {
        settle();
        return;
      }
      if (this.connected) this.emitStatus(false, "network_error");
    };
    await opened;
  }

  private handleOpenFailure(): void {
    if (this.reconnectEnabled) {
      this.scheduleReconnect();
    } else {
      this.active = false;
    }
  }

  private scheduleReconnect(): void {
    if (!this.active || !this.reconnectEnabled) return;
    if (this.reconnectPending) return;
    const attempt = this.reconnectAttempt;
    this.reconnectAttempt = Math.min(attempt + 1, 6);
    const delay = reconnectDelayMs(attempt, this.randomFn);
    this.reconnectPending = true;
    this.reconnectHandle = this.timers.setTimeout(() => {
      this.reconnectPending = false;
      this.reconnectHandle = null;
      if (!this.active) return;
      void this.openSocket();
    }, delay);
  }

  private handleSocketClose(code: number): void {
    this.socket = null;
    this.connecting = false;
    this.connected = false;
    this.rejectAllPending("disconnected", "Connection closed.");
    this.clearHandshakes();
    this.sessions.clear();
    this.frameAcks.clear();
    const hadOnline = this.online.size > 0;
    this.online.clear();
    if (hadOnline) this.emitPresence();
    this.emitStatus(false, closeStatusReason(code));
    if (this.active && this.reconnectEnabled && isReconnectableClose(code)) {
      this.scheduleReconnect();
    } else {
      this.active = false;
    }
  }

  // -------------------------------------------------------------------------
  // Inbound relay messages
  // -------------------------------------------------------------------------

  private handleSocketMessage(data: unknown): void {
    const message = parseRelayServerText(data);
    if (message === null) return;
    switch (message.type) {
      case "welcome": {
        this.handleWelcome(message);
        return;
      }
      case "presence": {
        if (message.deviceId === this.deviceId) return;
        if (message.online) {
          this.online.set(message.deviceId, { ...message.capabilities });
        } else {
          this.online.delete(message.deviceId);
          this.resetPeerSession(message.deviceId, "offline");
        }
        this.emitPresence();
        return;
      }
      case "frame": {
        this.handleFrame(message.from, message.payload);
        return;
      }
      case "frame.ack": {
        const callback = this.frameAcks.get(message.id);
        if (callback !== undefined) {
          this.frameAcks.delete(message.id);
          callback(message);
        }
        return;
      }
      case "error": {
        this.callSafely(
          this.onError,
          new ControlClientError(message.code, "Relay reported an error.")
        );
        return;
      }
    }
  }

  private handleWelcome(message: ControlWelcomeMessage): void {
    if (message.deviceId !== this.deviceId) {
      const ws = this.socket;
      this.active = false;
      if (ws !== null) {
        try {
          ws.close(1008, "welcome_mismatch");
        } catch {
          // Ignore a socket that is already closed.
        }
      }
      this.emitStatus(false, "rejected");
      return;
    }
    this.connected = true;
    this.reconnectAttempt = 0;
    this.online.clear();
    for (const entry of message.online) {
      if (entry.deviceId === this.deviceId) continue;
      this.online.set(entry.deviceId, { ...entry.capabilities });
    }
    this.emitPresence();
    this.emitStatus(true);
  }

  private handleFrame(from: string, payload: string): void {
    let raw: unknown;
    try {
      raw = base64UrlDecodeJson(payload);
    } catch {
      return;
    }
    if (!isPlainRecord(raw)) return;
    if (raw.t === "hs1") {
      const handshake = parseControlHandshake(raw);
      if (
        handshake === null ||
        handshake.t !== "hs1" ||
        handshake.from !== from ||
        handshake.to !== this.deviceId
      ) {
        return;
      }
      void this.handleIncomingHs1(from, handshake);
      return;
    }
    if (raw.t === "hs2") {
      const handshake = parseControlHandshake(raw);
      if (
        handshake === null ||
        handshake.t !== "hs2" ||
        handshake.from !== from ||
        handshake.to !== this.deviceId
      ) {
        return;
      }
      this.handleIncomingHs2(from, handshake);
      return;
    }
    if (raw.t === "msg") {
      this.openFromPeer(from, raw);
    }
  }

  // -------------------------------------------------------------------------
  // Handshake
  // -------------------------------------------------------------------------

  private async startInitiatorHandshake(
    peerDeviceId: string,
    firstRequest: PendingRequest
  ): Promise<void> {
    const generation = this.socketGeneration;
    let peerKeyValue: string | null = null;
    try {
      peerKeyValue = await this.lookupPeerKeyFn(peerDeviceId);
    } catch {
      peerKeyValue = null;
    }
    if (generation !== this.socketGeneration || !this.connected || !this.isOpen()) {
      this.rejectRequest(
        firstRequest.requestId,
        new ControlClientError("disconnected", "Control relay is not connected.")
      );
      return;
    }
    if (this.pendingRequests.get(firstRequest.requestId) !== firstRequest) return;
    const existingSession = this.sessions.get(peerDeviceId);
    if (existingSession !== undefined) {
      this.sendRequestOnChannel(firstRequest, existingSession.channel);
      return;
    }
    const existingHandshake = this.handshakes.get(peerDeviceId);
    if (existingHandshake !== undefined) {
      existingHandshake.waiters.push(firstRequest);
      return;
    }
    const peerStaticPublic = parseControlPublicKey(peerKeyValue);
    if (peerStaticPublic === null) {
      this.rejectRequest(
        firstRequest.requestId,
        new ControlClientError("unknown_peer_key", "Unknown or invalid peer control key.")
      );
      return;
    }
    let ephemeral: { readonly privateKey: Uint8Array; readonly publicKey: Uint8Array };
    try {
      ephemeral = x25519GenerateKeyPair(this.randomBytesFn);
    } catch (error) {
      this.rejectRequest(firstRequest.requestId, toClientError(error, "handshake_failed"));
      return;
    }
    const epoch = ++this.handshakeEpoch;
    const handshake: PendingHandshake = {
      peerDeviceId,
      role: "initiator",
      epoch,
      channel: null,
      ephemeralSecret: ephemeral.privateKey,
      peerStaticPublic,
      waiters: [firstRequest],
      timer: null
    };
    this.handshakes.set(peerDeviceId, handshake);
    handshake.timer = this.timers.setTimeout(
      () => this.handleHandshakeTimeout(peerDeviceId, epoch),
      CONTROL_HANDSHAKE_TIMEOUT_MS
    );
    const hs1 = createControlHandshake("hs1", this.deviceId, peerDeviceId, ephemeral.publicKey);
    const encoded = base64UrlEncode(utf8Encode(serializeControlHandshake(hs1)));
    try {
      const frameId = this.sendFrame(peerDeviceId, encoded);
      this.setFrameAck(frameId, (ack) => {
        if (!ack.ok) this.failHandshake(peerDeviceId, epoch, this.ackFailureCode(ack));
      });
    } catch (error) {
      this.failHandshake(peerDeviceId, epoch, toClientError(error).code);
    }
  }

  private handleIncomingHs2(from: string, hs2: ParsedControlHandshake): void {
    const handshake = this.handshakes.get(from);
    if (
      handshake === undefined ||
      handshake.role !== "initiator" ||
      handshake.channel !== null ||
      handshake.ephemeralSecret === null ||
      handshake.peerStaticPublic === null
    ) {
      return;
    }
    let keys: ControlSessionKeys;
    try {
      keys = deriveInitiatorControlKeys({
        initiatorStaticSecret: this.privateKey,
        initiatorEphemeralSecret: handshake.ephemeralSecret,
        responderStaticPublic: handshake.peerStaticPublic,
        responderEphemeralPublic: hs2.ephemeral,
        initiatorDeviceId: this.deviceId,
        responderDeviceId: from
      });
    } catch {
      this.failHandshake(from, handshake.epoch, "handshake_failed");
      return;
    }
    handshake.ephemeralSecret = null;
    const channel = new ControlSecureChannel({
      role: "initiator",
      localDeviceId: this.deviceId,
      peerDeviceId: from,
      keys
    });
    let ready: ControlSealedPayload;
    try {
      ready = channel.encodeReady();
    } catch {
      this.failHandshake(from, handshake.epoch, "handshake_failed");
      return;
    }
    handshake.channel = channel;
    const epoch = handshake.epoch;
    try {
      const frameId = this.sendFrame(from, base64UrlEncodeJson(ready));
      this.setFrameAck(frameId, (ack) => {
        if (!ack.ok) this.failHandshake(from, epoch, this.ackFailureCode(ack));
      });
    } catch (error) {
      this.failHandshake(from, epoch, toClientError(error).code);
    }
  }

  private async handleIncomingHs1(from: string, hs1: ParsedControlHandshake): Promise<void> {
    if (hs1.t !== "hs1" || hs1.from !== from || hs1.to !== this.deviceId) return;
    const generation = this.socketGeneration;
    const epoch = ++this.handshakeEpoch;
    this.resetPeerSession(from, "session_reset");
    let peerKeyValue: string | null = null;
    try {
      peerKeyValue = await this.lookupPeerKeyFn(from);
    } catch {
      peerKeyValue = null;
    }
    if (generation !== this.socketGeneration || !this.connected || !this.isOpen()) return;
    if (epoch !== this.handshakeEpoch) return;
    const peerStaticPublic = parseControlPublicKey(peerKeyValue);
    if (peerStaticPublic === null) return;
    let ephemeral: { readonly privateKey: Uint8Array; readonly publicKey: Uint8Array };
    try {
      ephemeral = x25519GenerateKeyPair(this.randomBytesFn);
    } catch {
      return;
    }
    let keys: ControlSessionKeys;
    try {
      keys = deriveResponderControlKeys({
        responderStaticSecret: this.privateKey,
        responderEphemeralSecret: ephemeral.privateKey,
        initiatorStaticPublic: peerStaticPublic,
        initiatorEphemeralPublic: hs1.ephemeral,
        initiatorDeviceId: from,
        responderDeviceId: this.deviceId
      });
    } catch {
      return;
    }
    const channel = new ControlSecureChannel({
      role: "responder",
      localDeviceId: this.deviceId,
      peerDeviceId: from,
      keys
    });
    let ready: ControlSealedPayload;
    try {
      ready = channel.encodeReady();
    } catch {
      return;
    }
    const handshake: PendingHandshake = {
      peerDeviceId: from,
      role: "responder",
      epoch,
      channel,
      ephemeralSecret: null,
      peerStaticPublic: null,
      waiters: [],
      timer: null
    };
    this.handshakes.set(from, handshake);
    handshake.timer = this.timers.setTimeout(
      () => this.handleHandshakeTimeout(from, epoch),
      CONTROL_HANDSHAKE_TIMEOUT_MS
    );
    const hs2 = createControlHandshake("hs2", this.deviceId, from, ephemeral.publicKey);
    try {
      const hs2FrameId = this.sendFrame(
        from,
        base64UrlEncode(utf8Encode(serializeControlHandshake(hs2)))
      );
      this.setFrameAck(hs2FrameId, (ack) => {
        if (!ack.ok) this.failHandshake(from, epoch, this.ackFailureCode(ack));
      });
      const readyFrameId = this.sendFrame(from, base64UrlEncodeJson(ready));
      this.setFrameAck(readyFrameId, (ack) => {
        if (!ack.ok) this.failHandshake(from, epoch, this.ackFailureCode(ack));
      });
    } catch (error) {
      this.failHandshake(from, epoch, toClientError(error).code);
    }
  }

  private ackFailureCode(ack: ControlFrameAck): string {
    return ack.reason !== undefined && ack.reason.length > 0 ? ack.reason : "offline";
  }

  private handleHandshakeTimeout(peerDeviceId: string, epoch: number): void {
    const handshake = this.handshakes.get(peerDeviceId);
    if (handshake === undefined || handshake.epoch !== epoch) return;
    this.failHandshake(peerDeviceId, epoch, "handshake_timeout");
  }

  private failHandshake(peerDeviceId: string, epoch: number, code: string): void {
    const handshake = this.handshakes.get(peerDeviceId);
    if (handshake === undefined || handshake.epoch !== epoch) return;
    this.handshakes.delete(peerDeviceId);
    this.timers.clearTimeout(handshake.timer);
    handshake.ephemeralSecret = null;
    const waiters = handshake.waiters;
    handshake.waiters = [];
    const message =
      code === "offline"
        ? "Peer is offline."
        : code === "handshake_timeout"
          ? "Secure handshake timed out."
          : "Secure handshake failed.";
    for (const waiter of waiters) {
      this.rejectRequest(waiter.requestId, new ControlClientError(code, message));
    }
  }

  private resetPeerSession(peerDeviceId: string, code: string): void {
    const handshake = this.handshakes.get(peerDeviceId);
    if (handshake !== undefined) {
      this.handshakes.delete(peerDeviceId);
      this.timers.clearTimeout(handshake.timer);
      handshake.ephemeralSecret = null;
      handshake.waiters = [];
    }
    this.sessions.delete(peerDeviceId);
    const message =
      code === "offline"
        ? "Peer is offline."
        : code === "timeout"
          ? "Request timed out."
          : "Secure session was reset.";
    for (const request of [...this.pendingRequests.values()]) {
      if (request.deviceId === peerDeviceId) {
        this.rejectRequest(request.requestId, new ControlClientError(code, message));
      }
    }
  }

  private finalizeHandshake(handshake: PendingHandshake): void {
    if (this.handshakes.get(handshake.peerDeviceId) !== handshake) return;
    this.handshakes.delete(handshake.peerDeviceId);
    this.timers.clearTimeout(handshake.timer);
    handshake.ephemeralSecret = null;
    const channel = handshake.channel;
    if (channel === null || !channel.isReady) return;
    this.sessions.set(handshake.peerDeviceId, { channel });
    const waiters = handshake.waiters;
    handshake.waiters = [];
    for (const waiter of waiters) {
      if (this.pendingRequests.get(waiter.requestId) !== waiter) continue;
      this.sendRequestOnChannel(waiter, channel);
    }
  }

  // -------------------------------------------------------------------------
  // Secure traffic
  // -------------------------------------------------------------------------

  private openFromPeer(from: string, raw: unknown): void {
    const handshake = this.handshakes.get(from);
    const session = this.sessions.get(from);
    const channel = session?.channel ?? handshake?.channel ?? null;
    if (channel === null) return;
    let inner: ControlInnerMessage;
    try {
      inner = channel.open(raw);
    } catch (error) {
      if (
        error instanceof ControlSessionError &&
        error.code === "unexpected_message" &&
        handshake !== undefined &&
        handshake.channel === channel
      ) {
        this.failHandshake(from, handshake.epoch, "handshake_failed");
      }
      return;
    }
    if (handshake !== undefined && handshake.channel === channel) {
      if (inner.kind === CONTROL_READY_KIND) this.finalizeHandshake(handshake);
      return;
    }
    if (session === undefined || session.channel !== channel) return;
    if (inner.kind === CONTROL_REPLY_KIND) {
      this.handleReply(from, inner as ControlReplyMessage);
      return;
    }
    if (inner.kind === CONTROL_READY_KIND) return;
    const event = { ...inner, deviceId: from } as ControlEventMessage;
    this.callSafely(this.onEvent, event);
  }

  private handleReply(from: string, inner: ControlReplyMessage): void {
    const record = inner as unknown as Record<string, unknown>;
    const requestId = record.requestId;
    if (typeof requestId !== "string") return;
    const request = this.pendingRequests.get(requestId);
    if (request === undefined || request.deviceId !== from) return;
    if (record.ok === true) {
      this.resolveRequest(requestId, record.result);
      return;
    }
    if (record.ok === false) {
      const error = record.error;
      if (
        isPlainRecord(error) &&
        typeof error.code === "string" &&
        typeof error.message === "string"
      ) {
        this.rejectRequest(requestId, new ControlClientError(error.code, error.message));
      } else {
        this.rejectRequest(
          requestId,
          new ControlClientError("malformed_reply", "Reply is missing error details.")
        );
      }
      return;
    }
    this.rejectRequest(
      requestId,
      new ControlClientError("malformed_reply", "Reply ok flag is invalid.")
    );
  }

  private sendRequestOnChannel(request: PendingRequest, channel: ControlSecureChannel): void {
    if (this.pendingRequests.get(request.requestId) !== request) return;
    if (!channel.isReady) {
      this.rejectRequest(
        request.requestId,
        new ControlClientError("not_ready", "Secure session is not ready.")
      );
      return;
    }
    try {
      const sealed = channel.encodeMessage(request.kind, request.payload, request.requestId);
      const payload = base64UrlEncodeJson(sealed);
      request.channel = channel;
      const frameId = this.sendFrame(request.deviceId, payload);
      this.setFrameAck(frameId, (ack) => {
        if (!ack.ok) {
          const code = this.ackFailureCode(ack);
          this.rejectRequest(request.requestId, new ControlClientError(code, "Peer is offline."));
          if (this.sessions.get(request.deviceId)?.channel === channel) {
            this.resetPeerSession(request.deviceId, code);
          }
        }
      });
    } catch (error) {
      const mapped = toClientError(error);
      this.rejectRequest(request.requestId, mapped);
      if (this.sessions.get(request.deviceId)?.channel === channel) {
        this.resetPeerSession(request.deviceId, mapped.code);
      } else {
        const handshake = this.handshakes.get(request.deviceId);
        if (handshake !== undefined && handshake.channel === channel) {
          this.failHandshake(request.deviceId, handshake.epoch, mapped.code);
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Requests, frames and timers
  // -------------------------------------------------------------------------

  private isOpen(): boolean {
    return this.socket !== null && this.connected;
  }

  private sendFrame(to: string, payload: string): string {
    const ws = this.socket;
    if (ws === null || !this.connected) {
      throw new ControlClientError("disconnected", "Control relay is not connected.");
    }
    const id = this.generateFrameId();
    const text = serializeOutboundFrame({ type: "frame", id, to, payload });
    try {
      ws.send(text);
    } catch {
      throw new ControlClientError("send_failed", "Failed to send relay frame.");
    }
    return id;
  }

  private setFrameAck(frameId: string, callback: (ack: ControlFrameAck) => void): void {
    if (this.frameAcks.size >= MAX_PENDING_FRAME_ACKS && !this.frameAcks.has(frameId)) {
      const oldest = this.frameAcks.keys().next().value;
      if (oldest !== undefined) this.frameAcks.delete(oldest);
    }
    this.frameAcks.set(frameId, callback);
  }

  private generateFrameId(): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = hexOf(this.randomBytesFn(12));
      if (id.length >= 1 && id.length <= 100 && !this.frameAcks.has(id)) return id;
    }
    throw new ControlClientError("send_failed", "Failed to generate a frame id.");
  }

  private generateRequestId(): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = hexOf(this.randomBytesFn(16));
      if (id.length >= 1 && id.length <= 100 && !this.pendingRequests.has(id)) return id;
    }
    throw new ControlClientError("send_failed", "Failed to generate a request id.");
  }

  private createPendingRequest(
    deviceId: string,
    kind: string,
    payload: Readonly<Record<string, unknown>>,
    timeoutMs: number
  ): { readonly promise: Promise<unknown>; readonly request: PendingRequest } {
    const requestId = this.generateRequestId();
    let resolveFn!: (value: unknown) => void;
    let rejectFn!: (error: Error) => void;
    const promise = new Promise<unknown>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    const request: PendingRequest = {
      requestId,
      deviceId,
      kind,
      payload,
      resolve: resolveFn,
      reject: rejectFn,
      timer: null,
      channel: null
    };
    this.pendingRequests.set(requestId, request);
    request.timer = this.timers.setTimeout(() => {
      const sentChannel = request.channel;
      this.rejectRequest(requestId, new ControlClientError("timeout", "Request timed out."));
      if (sentChannel !== null) {
        if (this.sessions.get(deviceId)?.channel === sentChannel) {
          this.resetPeerSession(deviceId, "timeout");
        }
      } else if (this.handshakes.has(deviceId)) {
        this.resetPeerSession(deviceId, "timeout");
      }
    }, timeoutMs);
    return { promise, request };
  }

  private resolveRequest(requestId: string, value: unknown): void {
    const request = this.pendingRequests.get(requestId);
    if (request === undefined) return;
    this.pendingRequests.delete(requestId);
    this.timers.clearTimeout(request.timer);
    request.resolve(value);
  }

  private rejectRequest(requestId: string, error: ControlClientError): void {
    const request = this.pendingRequests.get(requestId);
    if (request === undefined) return;
    this.pendingRequests.delete(requestId);
    this.timers.clearTimeout(request.timer);
    request.reject(error);
  }

  private rejectAllPending(code: string, message: string): void {
    for (const request of [...this.pendingRequests.values()]) {
      this.rejectRequest(request.requestId, new ControlClientError(code, message));
    }
  }

  private clearHandshakes(): void {
    for (const handshake of this.handshakes.values()) {
      this.timers.clearTimeout(handshake.timer);
      handshake.ephemeralSecret = null;
      handshake.waiters = [];
    }
    this.handshakes.clear();
  }

  // -------------------------------------------------------------------------
  // Callbacks
  // -------------------------------------------------------------------------

  private onlineList(): readonly PeerPresence[] {
    return [...this.online.entries()]
      .map(([deviceId, capabilities]) => ({ deviceId, capabilities: { ...capabilities } }))
      .sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0));
  }

  private emitPresence(): void {
    this.callSafely(this.onPresence, { online: this.onlineList() });
  }

  private emitStatus(connected: boolean, reason?: string): void {
    const status: ControlClientStatus =
      reason === undefined
        ? { connected, at: this.safeNow() }
        : { connected, reason, at: this.safeNow() };
    this.callSafely(this.onStatus, status);
  }

  private safeNow(): number {
    try {
      const value = this.now();
      return Number.isFinite(value) ? value : 0;
    } catch {
      return 0;
    }
  }

  private callSafely<T>(callback: ((value: T) => void) | undefined, value: T): void {
    if (callback === undefined) return;
    try {
      callback(value);
    } catch {
      // A consumer callback must not break protocol state.
    }
  }
}
