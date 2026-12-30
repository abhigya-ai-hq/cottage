/**
 * Shared types for the remote-control UI port.
 *
 * The port is the small seam between chat UI and the two control transports:
 * the Tauri control commands on native shells and the web relay client in a
 * browser. Pure model files import only these types and protocol helpers.
 */

import type { M1Evolu } from "../evoluSchema";
import type {
  ControlClientStatus,
  ControlEventMessage,
  ControlPresence,
  HostCapabilities,
  PeerPresence
} from "../control/protocol";
import { normalizeCapabilities } from "../control/protocol";

export type ControlTokenSource = string | (() => Promise<string> | string);

/** Shell-supplied control transport inputs for the chat device picker. */
export interface M1ChatControl {
  readonly port: ControlPort;
  /** Evolu store read for linked devices, peer keys and execution selection. */
  readonly evolu: M1Evolu;
  /** Device id of this install (owns local identity and execution selection). */
  readonly localDeviceId: string;
  readonly userId: string;
  readonly relayUrl: string;
  readonly token: ControlTokenSource;
  /** Web builds are chat-only on this device and need an online host for runs. */
  readonly isWeb?: boolean;
  readonly pushUrl?: string | null;
  /** The webview's attested inference proxy, forwarded so this device can host turns. */
  readonly proxyUrl?: string | null;
  /** Optional raw wire tap for host shells and future remote-control UI. */
  readonly onEvent?: (message: ControlEventMessage) => void;
}

export type {
  ControlClientStatus,
  ControlEventMessage,
  ControlPresence,
  HostCapabilities,
  PeerPresence
};

/** What `control_configure` needs before a controller can connect. */
export interface ControlConfigureInput {
  readonly relayUrl: string;
  readonly token: string;
  readonly deviceId: string;
  readonly userId: string;
  readonly pushUrl?: string | null;
  readonly proxyUrl?: string | null;
}

/** One peer's synced static X25519 public key (unpadded base64url, 43 chars). */
export interface ControlPeerKey {
  readonly deviceId: string;
  readonly controlKey: string;
}

export interface ControlIdentity {
  readonly publicKey: string;
}

/** Mirrors the Rust `ControlStatus` shape; defaults keep optional fields explicit. */
export interface ControlStatus {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly userId: string | null;
  readonly deviceId: string | null;
  readonly ownPublicKey: string | null;
  readonly online: readonly PeerPresence[];
  readonly reason?: string;
}

export const EMPTY_CONTROL_STATUS: ControlStatus = {
  configured: false,
  connected: false,
  userId: null,
  deviceId: null,
  ownPublicKey: null,
  online: []
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** Parses a `PeerPresence` entry, normalizing missing capability flags to false. */
export function parsePeerPresence(raw: unknown): PeerPresence | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.deviceId !== "string" || raw.deviceId.length < 1 || raw.deviceId.length > 100) {
    return null;
  }
  return { deviceId: raw.deviceId, capabilities: normalizeCapabilities(raw.capabilities) };
}

/** Parses the `{ online: [...] }` payload shared by `control://presence` and welcome. */
export function parseControlPresence(raw: unknown): ControlPresence {
  if (!isRecord(raw) || !Array.isArray(raw.online)) return { online: [] };
  const online: PeerPresence[] = [];
  for (const entry of raw.online) {
    const parsed = parsePeerPresence(entry);
    if (parsed !== null) online.push(parsed);
  }
  return { online };
}

/** Parses a Rust `ControlStatus` reply or a status event payload. */
export function parseControlStatus(raw: unknown): ControlStatus {
  if (!isRecord(raw)) return EMPTY_CONTROL_STATUS;
  const online = Array.isArray(raw.online)
    ? parseControlPresence({ online: raw.online }).online
    : [];
  const reason = optionalString(raw.reason);
  return {
    configured: raw.configured === true,
    connected: raw.connected === true,
    userId: optionalString(raw.userId),
    deviceId: optionalString(raw.deviceId),
    ownPublicKey: optionalString(raw.ownPublicKey),
    online,
    ...(reason === null ? {} : { reason })
  };
}

/** Platform-neutral control relay port consumed by chat UI and prompt routing. */
export interface ControlPort {
  /** Stores relay URL, token, device identity and account for this connection. */
  configure(input: ControlConfigureInput): Promise<ControlStatus | void>;
  /** Replaces the in-memory JWT when the auth session refreshes it. */
  updateToken?(token: string): Promise<void>;
  /** Loads or creates this install's X25519 public key. */
  identity(): Promise<ControlIdentity>;
  /** Supplies synced peer keys used by the peer handshake. */
  setPeerKeys(keys: readonly ControlPeerKey[]): Promise<void>;
  /** Opens the relay connection and enables reconnect. */
  connect(): Promise<ControlStatus | void>;
  /** Closes the relay connection and stops reconnect. */
  disconnect(): Promise<ControlStatus | void>;
  /** Releases transport resources such as native event listeners. */
  dispose?(): void;
  status(): Promise<ControlStatus>;
  /** Sends one encrypted inner request to a peer host and resolves its result. */
  request(
    deviceId: string,
    kind: string,
    payload: Readonly<Record<string, unknown>>,
    timeoutMs?: number
  ): Promise<unknown>;
  subscribePresence(listener: (presence: ControlPresence) => void): () => void;
  subscribeStatus(listener: (status: ControlClientStatus) => void): () => void;
  subscribeEvents(listener: (message: ControlEventMessage) => void): () => void;
}

/** Copies listener sets safely: one bad subscriber never blocks the others. */
export function emitToListeners<T>(listeners: ReadonlySet<(value: T) => void>, value: T): void {
  for (const listener of [...listeners]) {
    try {
      listener(value);
    } catch {
      // UI subscribers are observers; a throw must not stop transport delivery.
    }
  }
}
