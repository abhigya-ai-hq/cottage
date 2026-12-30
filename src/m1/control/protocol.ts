/**
 * Wire protocol types, validation, and framing bounds for the control relay
 * and the end-to-end inner control protocol.
 *
 * Relay payloads are unpadded base64url of UTF-8 JSON. Handshake objects are
 * UTF-8 JSON bytes (`hs1`/`hs2`); encrypted payloads are `{"t":"msg","v":1,...}`.
 * Inner messages are UTF-8 JSON encrypted inside the secure session.
 */

import { encodeControlPublicKey, base64UrlDecode, base64UrlEncode, utf8Encode } from "./crypto.js";

export const CONTROL_PROTOCOL_VERSION = 1;
export const CONTROL_DEVICE_ID_MAX_LENGTH = 100;
export const CONTROL_FRAME_ID_MAX_LENGTH = 100;
/** Relay payload strings max 262144 chars (256 KiB base64url). */
export const CONTROL_MAX_PAYLOAD_CHARS = 262144;
/** One relay frame JSON max 524288 bytes. */
export const CONTROL_MAX_FRAME_BYTES = 524288;
/** Relay hello message max 8 KiB. */
export const CONTROL_MAX_HELLO_BYTES = 8 * 1024;
export const CONTROL_HANDSHAKE_TIMEOUT_MS = 10_000;
export const CONTROL_REQUEST_TIMEOUT_MS = 30_000;
export const CONTROL_RECONNECT_MIN_DELAY_MS = 1_000;
export const CONTROL_RECONNECT_MAX_DELAY_MS = 30_000;
export const CONTROL_READY_KIND = "ready";
export const CONTROL_REPLY_KIND = "reply";

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export type ControlProtocolErrorCode =
  | "payload_too_large"
  | "frame_too_large"
  | "invalid_message"
  | "invalid_payload";

export class ControlProtocolError extends Error {
  readonly code: ControlProtocolErrorCode;

  constructor(code: ControlProtocolErrorCode, message: string) {
    super(message);
    this.name = "ControlProtocolError";
    this.code = code;
  }
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDeviceId(value: unknown): value is string {
  return (
    typeof value === "string" && value.length >= 1 && value.length <= CONTROL_DEVICE_ID_MAX_LENGTH
  );
}

function isMessageId(value: unknown): value is string {
  return (
    typeof value === "string" && value.length >= 1 && value.length <= CONTROL_FRAME_ID_MAX_LENGTH
  );
}

export function utf8ByteLength(value: string): number {
  return utf8Encode(value).byteLength;
}

// ---------------------------------------------------------------------------
// Capabilities, presence and status
// ---------------------------------------------------------------------------

export interface HostCapabilities {
  readonly host: boolean;
  readonly agent: boolean;
  readonly ssh: boolean;
  readonly push: boolean;
}

/** Normalizes partial/missing capability fields to false. */
export function normalizeCapabilities(input: unknown): HostCapabilities {
  const record = isPlainRecord(input) ? input : {};
  return {
    host: record.host === true,
    agent: record.agent === true,
    ssh: record.ssh === true,
    push: record.push === true
  };
}

export interface PeerPresence {
  readonly deviceId: string;
  readonly capabilities: HostCapabilities;
}

/** Snapshot of currently online peer devices, mirroring `control://presence`. */
export interface ControlPresence {
  readonly online: readonly PeerPresence[];
}

export interface ControlClientStatus {
  readonly connected: boolean;
  readonly reason?: string;
  readonly at: number;
}

// ---------------------------------------------------------------------------
// Relay wire messages
// ---------------------------------------------------------------------------

export interface ControlHelloMessage {
  readonly type: "hello";
  readonly v: 1;
  readonly role: "device";
  readonly deviceId: string;
  readonly token: string;
  readonly capabilities: HostCapabilities;
}

export interface ControlOutboundFrame {
  readonly type: "frame";
  readonly id: string;
  readonly to: string;
  readonly payload: string;
}

export interface ControlInboundFrame {
  readonly type: "frame";
  readonly from: string;
  readonly id: string;
  readonly payload: string;
}

export interface ControlFrameAck {
  readonly type: "frame.ack";
  readonly id: string;
  readonly ok: boolean;
  readonly reason?: string;
}

export interface ControlRelayError {
  readonly type: "error";
  readonly code: string;
}

export interface ControlWelcomeMessage {
  readonly type: "welcome";
  readonly v: 1;
  readonly deviceId: string;
  readonly online: readonly PeerPresence[];
}

export interface ControlPresenceMessage {
  readonly type: "presence";
  readonly deviceId: string;
  readonly online: boolean;
  readonly capabilities: HostCapabilities;
}

export type ControlServerMessage =
  | ControlWelcomeMessage
  | ControlPresenceMessage
  | ControlInboundFrame
  | ControlFrameAck
  | ControlRelayError;

function parsePeerPresence(raw: unknown): PeerPresence | null {
  if (!isPlainRecord(raw) || !isDeviceId(raw.deviceId)) return null;
  return { deviceId: raw.deviceId, capabilities: normalizeCapabilities(raw.capabilities) };
}

/** Validates a decoded relay server message; returns null when malformed. */
export function parseServerMessage(raw: unknown): ControlServerMessage | null {
  if (!isPlainRecord(raw) || typeof raw.type !== "string") return null;
  switch (raw.type) {
    case "welcome": {
      if (raw.v !== CONTROL_PROTOCOL_VERSION || !isDeviceId(raw.deviceId)) return null;
      if (!Array.isArray(raw.online)) return null;
      const online: PeerPresence[] = [];
      for (const entry of raw.online) {
        const parsed = parsePeerPresence(entry);
        if (parsed === null) return null;
        online.push(parsed);
      }
      return { type: "welcome", v: 1, deviceId: raw.deviceId, online };
    }
    case "presence": {
      if (!isDeviceId(raw.deviceId) || typeof raw.online !== "boolean") return null;
      return {
        type: "presence",
        deviceId: raw.deviceId,
        online: raw.online,
        capabilities: normalizeCapabilities(raw.capabilities)
      };
    }
    case "frame": {
      if (!isDeviceId(raw.from) || !isMessageId(raw.id)) return null;
      if (
        typeof raw.payload !== "string" ||
        raw.payload.length < 1 ||
        raw.payload.length > CONTROL_MAX_PAYLOAD_CHARS ||
        !BASE64URL_RE.test(raw.payload)
      ) {
        return null;
      }
      return { type: "frame", from: raw.from, id: raw.id, payload: raw.payload };
    }
    case "frame.ack": {
      if (!isMessageId(raw.id) || typeof raw.ok !== "boolean") return null;
      if (raw.reason !== undefined && (typeof raw.reason !== "string" || raw.reason.length > 100)) {
        return null;
      }
      return raw.reason === undefined
        ? { type: "frame.ack", id: raw.id, ok: raw.ok }
        : { type: "frame.ack", id: raw.id, ok: raw.ok, reason: raw.reason };
    }
    case "error": {
      if (typeof raw.code !== "string" || raw.code.length < 1 || raw.code.length > 100) {
        return null;
      }
      return { type: "error", code: raw.code };
    }
    default:
      return null;
  }
}

/** Parses one relay frame text, enforcing the 524288-byte frame bound. */
export function parseRelayServerText(text: unknown): ControlServerMessage | null {
  if (typeof text !== "string") return null;
  if (utf8ByteLength(text) > CONTROL_MAX_FRAME_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  return parseServerMessage(raw);
}

/** Serializes an outbound relay frame, enforcing payload and frame bounds. */
export function serializeOutboundFrame(frame: ControlOutboundFrame): string {
  if (frame.payload.length > CONTROL_MAX_PAYLOAD_CHARS) {
    throw new ControlProtocolError("payload_too_large", "Relay payload exceeds the size limit.");
  }
  let text: string;
  try {
    text = JSON.stringify({
      type: "frame",
      id: frame.id,
      to: frame.to,
      payload: frame.payload
    });
  } catch {
    throw new ControlProtocolError("invalid_message", "Relay frame is not serializable.");
  }
  if (utf8ByteLength(text) > CONTROL_MAX_FRAME_BYTES) {
    throw new ControlProtocolError("frame_too_large", "Relay frame exceeds the size limit.");
  }
  return text;
}

/** Serializes the hello message; the result contains the bearer token and must never be logged. */
export function serializeHello(message: ControlHelloMessage): string {
  const text = JSON.stringify({
    type: "hello",
    v: 1,
    role: "device",
    deviceId: message.deviceId,
    token: message.token,
    capabilities: normalizeCapabilities(message.capabilities)
  });
  if (utf8ByteLength(text) > CONTROL_MAX_HELLO_BYTES) {
    throw new ControlProtocolError("frame_too_large", "Hello message exceeds the size limit.");
  }
  return text;
}

// ---------------------------------------------------------------------------
// Handshake messages (JSON inside relay frames)
// ---------------------------------------------------------------------------

export interface ControlHandshakeMessage {
  readonly t: "hs1" | "hs2";
  readonly v: 1;
  readonly from: string;
  readonly to: string;
  readonly ephemeral: string;
}

export interface ParsedControlHandshake {
  readonly t: "hs1" | "hs2";
  readonly v: 1;
  readonly from: string;
  readonly to: string;
  readonly ephemeral: Uint8Array;
}

export function createControlHandshake(
  t: "hs1" | "hs2",
  from: string,
  to: string,
  ephemeralPublicKey: Uint8Array
): ControlHandshakeMessage {
  return {
    t,
    v: 1,
    from,
    to,
    ephemeral: encodeControlPublicKey(ephemeralPublicKey)
  };
}

/** Validates an hs1/hs2 object and decodes its ephemeral public key. */
export function parseControlHandshake(raw: unknown): ParsedControlHandshake | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.t !== "hs1" && raw.t !== "hs2") return null;
  if (raw.v !== CONTROL_PROTOCOL_VERSION) return null;
  if (!isDeviceId(raw.from) || !isDeviceId(raw.to)) return null;
  if (typeof raw.ephemeral !== "string" || raw.ephemeral.length !== 43) return null;
  let ephemeral: Uint8Array;
  try {
    ephemeral = base64UrlDecode(raw.ephemeral, 32);
  } catch {
    return null;
  }
  return { t: raw.t, v: 1, from: raw.from, to: raw.to, ephemeral };
}

export function serializeControlHandshake(message: ControlHandshakeMessage): string {
  return JSON.stringify({
    t: message.t,
    v: 1,
    from: message.from,
    to: message.to,
    ephemeral: message.ephemeral
  });
}

// ---------------------------------------------------------------------------
// Encrypted relay payload envelope
// ---------------------------------------------------------------------------

export interface ControlSealedPayload {
  readonly t: "msg";
  readonly v: 1;
  readonly n: string;
  readonly c: string;
}

export interface ParsedControlSealedPayload {
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
}

export function createControlSealedPayload(
  nonce: Uint8Array,
  ciphertext: Uint8Array
): ControlSealedPayload {
  if (!(nonce instanceof Uint8Array) || nonce.byteLength !== 12) {
    throw new ControlProtocolError("invalid_message", "Control nonce must be 12 bytes.");
  }
  if (!(ciphertext instanceof Uint8Array) || ciphertext.byteLength < 16) {
    throw new ControlProtocolError("invalid_message", "Control ciphertext is too short.");
  }
  return {
    t: "msg",
    v: 1,
    n: base64UrlEncode(nonce),
    c: base64UrlEncode(ciphertext)
  };
}

/** Validates `{"t":"msg","v":1,"n","c"}` and decodes nonce/ciphertext. */
export function parseControlSealedPayload(raw: unknown): ParsedControlSealedPayload | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.t !== "msg" || raw.v !== CONTROL_PROTOCOL_VERSION) return null;
  if (typeof raw.n !== "string" || typeof raw.c !== "string") return null;
  let nonce: Uint8Array;
  let ciphertext: Uint8Array;
  try {
    nonce = base64UrlDecode(raw.n, 12);
    ciphertext = base64UrlDecode(raw.c);
  } catch {
    return null;
  }
  if (ciphertext.byteLength < 16) return null;
  return { nonce, ciphertext };
}

// ---------------------------------------------------------------------------
// Inner control protocol (E2E plaintext JSON)
// ---------------------------------------------------------------------------

export type SessionStatus = "idle" | "running" | "needs_approval" | "failed" | "stopped";
export type HostKind = "local" | "ssh";

export interface HostSessionSummary {
  readonly conversationId: string;
  readonly title: string;
  readonly status: SessionStatus;
  readonly hostKind: HostKind;
  readonly hostAlias: string | null;
  readonly projectId: string | null;
}

export interface PendingApproval {
  readonly approvalRequestId: string;
  readonly tool: string;
  readonly summary: string;
  readonly options: readonly string[];
}

export interface SessionSnapshot {
  readonly conversationId: string;
  readonly status: SessionStatus;
  readonly hostKind: HostKind;
  readonly hostAlias: string | null;
  readonly events: readonly unknown[];
  readonly pendingApprovals: readonly PendingApproval[];
  readonly seq: number;
  readonly truncated: boolean;
}

export interface ControlReplyError {
  readonly code: string;
  readonly message: string;
}

export interface ControlRequestPayloads {
  "sessions.list": Readonly<Record<string, never>>;
  "session.snapshot": { readonly conversationId: string };
  "session.prompt": {
    readonly conversationId: string;
    readonly text: string;
    readonly images?: readonly unknown[];
  };
  "session.cancel": { readonly conversationId: string };
  "session.approval_reply": {
    readonly conversationId: string;
    readonly approvalRequestId: string;
    readonly confirmed: boolean;
    readonly remember: boolean;
  };
  "session.start": {
    readonly conversationId: string;
    readonly workspaceRoot?: string;
    readonly sshAlias?: string;
    readonly instructions?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly permissionMode?: "ask" | "auto" | "full";
    readonly webSearchEnabled?: boolean;
  };
  "session.configure": {
    readonly conversationId: string;
    readonly permissionMode?: "ask" | "auto" | "full";
    readonly webSearchEnabled?: boolean;
  };
}

export type ControlUnsolicitedKind =
  | "session.event"
  | "session.approval_request"
  | "session.approval_resolved"
  | "session.state";

export interface ControlReadyMessage {
  readonly v: 1;
  readonly seq: number;
  readonly kind: "ready";
}

export interface ControlRequestMessage {
  readonly v: 1;
  readonly seq: number;
  readonly kind: string;
  readonly requestId: string;
  readonly [key: string]: unknown;
}

export interface ControlReplySuccessMessage {
  readonly v: 1;
  readonly seq: number;
  readonly kind: "reply";
  readonly requestId: string;
  readonly ok: true;
  readonly result: unknown;
}

export interface ControlReplyFailureMessage {
  readonly v: 1;
  readonly seq: number;
  readonly kind: "reply";
  readonly requestId: string;
  readonly ok: false;
  readonly error: ControlReplyError;
}

export type ControlReplyMessage = ControlReplySuccessMessage | ControlReplyFailureMessage;

/**
 * Unsolicited host -> controller message forwarded to `onEvent` with the
 * sending device id. The transport owns the top-level `seq`; per-conversation
 * event sequence numbers must live inside the event payload.
 */
export interface ControlEventMessage {
  readonly deviceId: string;
  readonly v: 1;
  readonly seq: number;
  readonly kind: string;
  readonly [key: string]: unknown;
}

export type ControlInnerMessage =
  | ControlReadyMessage
  | ControlRequestMessage
  | ControlReplyMessage
  | ControlEventMessage;

/** Logical payload field names owned by the secure transport and never caller-supplied. */
export const CONTROL_RESERVED_PAYLOAD_FIELDS: readonly string[] = ["v", "seq", "kind", "requestId"];
