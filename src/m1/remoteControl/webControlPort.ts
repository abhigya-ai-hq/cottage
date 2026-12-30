/**
 * Web control port over the framework-free `ControlRelayClient`.
 *
 * Uses the web X25519 identity store and fans the client's single callbacks out
 * to any number of UI subscribers. Peer keys come from synced Evolu helpers
 * pushed through `setPeerKeys`, or from an injected lookup callback.
 */

import {
  ControlClientError,
  ControlRelayClient,
  type ControlRelayClientOptions,
  type ControlWebSocketConstructor
} from "../control/client";
import {
  loadOrCreateWebControlIdentity,
  type ControlIdentityValueStore,
  type WebControlIdentity
} from "../control/identity";
import type {
  ControlEventMessage,
  ControlPresence,
  HostCapabilities,
  PeerPresence
} from "../control/protocol";
import type {
  ControlClientStatus,
  ControlConfigureInput,
  ControlPeerKey,
  ControlPort,
  ControlStatus,
  ControlTokenSource
} from "./types";
import { emitToListeners, parseControlPresence } from "./types";

export interface WebControlClientLike {
  readonly isConnected: boolean;
  readonly onlineDevices: readonly PeerPresence[];
  connect(): Promise<void>;
  disconnect(): void;
  request(
    deviceId: string,
    kind: string,
    payload: Readonly<Record<string, unknown>>,
    timeoutMs?: number
  ): Promise<unknown>;
}

export interface WebControlPortOptions {
  readonly userId: string;
  readonly deviceId: string;
  readonly relayUrl: string;
  readonly token: ControlTokenSource;
  readonly valueStore: ControlIdentityValueStore;
  /** Resolves fresh peer keys from Evolu each time a handshake needs one. */
  readonly lookupPeerKeys?: () => Promise<ReadonlyMap<string, string>>;
  /** Optional direct lookup used by tests or a shell-owned key cache. */
  readonly lookupPeerKey?: (deviceId: string) => Promise<string | null>;
  readonly clientFactory?: (options: ControlRelayClientOptions) => WebControlClientLike;
  readonly capabilities?: Partial<HostCapabilities>;
  readonly reconnect?: boolean;
  readonly WebSocket?: ControlWebSocketConstructor;
  readonly now?: () => number;
}

function defaultClientFactory(options: ControlRelayClientOptions): WebControlClientLike {
  return new ControlRelayClient(options);
}

/**
 * Creates a browser control port. `configure` updates the connection inputs;
 * changing any of them reconnects cleanly instead of reusing a stale socket.
 */
export function createWebControlPort(options: WebControlPortOptions): ControlPort {
  let userId = options.userId.trim();
  let deviceId = options.deviceId.trim();
  let relayUrl = options.relayUrl.trim();
  let token: ControlTokenSource = options.token;
  let client: WebControlClientLike | null = null;
  let identity: WebControlIdentity | null = null;
  let presence: ControlPresence = { online: [] };
  let lastStatus: ControlClientStatus = {
    connected: false,
    reason: "disconnected",
    at: Date.now()
  };
  let connecting = false;
  const peerKeys = new Map<string, string>();
  const presenceListeners = new Set<(next: ControlPresence) => void>();
  const statusListeners = new Set<(next: ControlClientStatus) => void>();
  const eventListeners = new Set<(message: ControlEventMessage) => void>();
  const factory = options.clientFactory ?? defaultClientFactory;

  function setPresence(next: ControlPresence): void {
    presence = { online: next.online.map((peer) => ({ ...peer })) };
    emitToListeners(presenceListeners, presence);
  }

  function setStatus(next: ControlClientStatus): void {
    lastStatus = next;
    emitToListeners(statusListeners, next);
  }

  async function loadIdentity(): Promise<WebControlIdentity> {
    if (identity !== null && identity.publicKey !== undefined) return identity;
    identity = await loadOrCreateWebControlIdentity(userId, options.valueStore);
    return identity;
  }

  function currentOnline(): readonly PeerPresence[] {
    if (client !== null) {
      try {
        return client.onlineDevices;
      } catch {
        return presence.online;
      }
    }
    return presence.online;
  }

  async function lookupPeerKey(targetDeviceId: string): Promise<string | null> {
    const cached = peerKeys.get(targetDeviceId);
    if (cached !== undefined) return cached;
    if (options.lookupPeerKeys !== undefined) {
      try {
        const fresh = await options.lookupPeerKeys();
        for (const [id, key] of fresh) peerKeys.set(id, key);
        const found = peerKeys.get(targetDeviceId);
        if (found !== undefined) return found;
      } catch {
        // Fall through to a direct lookup, if one was injected.
      }
    }
    if (options.lookupPeerKey !== undefined) return options.lookupPeerKey(targetDeviceId);
    return null;
  }

  function requireClient(): WebControlClientLike {
    if (client === null) {
      const error = new ControlClientError("disconnected", "Control relay is not connected.");
      throw error;
    }
    return client;
  }

  function buildClient(loaded: WebControlIdentity): WebControlClientLike {
    return factory({
      url: relayUrl,
      token,
      deviceId,
      identityPrivateKey: loaded.privateKey,
      lookupPeerKey,
      onPresence: (next) => {
        setPresence(parseControlPresence(next));
      },
      onEvent: (message) => {
        emitToListeners(eventListeners, message);
      },
      onStatus: (status) => {
        setStatus(status);
      },
      ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
      ...(options.reconnect === undefined ? {} : { reconnect: options.reconnect }),
      ...(options.WebSocket === undefined ? {} : { WebSocket: options.WebSocket }),
      ...(options.now === undefined ? {} : { now: options.now })
    });
  }

  const port: ControlPort = {
    async configure(input: ControlConfigureInput): Promise<ControlStatus> {
      const nextUserId = input.userId.trim();
      const nextDeviceId = input.deviceId.trim();
      const nextUrl = input.relayUrl.trim();
      if (nextUserId === "" || nextDeviceId === "" || nextUrl === "" || input.token.trim() === "") {
        throw new ControlClientError("invalid_options", "Control configuration is incomplete.");
      }
      const changed = nextUserId !== userId || nextDeviceId !== deviceId || nextUrl !== relayUrl;
      const tokenChanged = typeof token !== "function" && input.token !== token;
      if (client !== null && (changed || tokenChanged)) {
        client.disconnect();
        client = null;
        setPresence({ online: [] });
      }
      if (nextUserId !== userId) identity = null;
      userId = nextUserId;
      deviceId = nextDeviceId;
      relayUrl = nextUrl;
      if (typeof token !== "function") token = input.token;
      try {
        const loaded = await loadIdentity();
        setStatus({
          connected: client?.isConnected ?? false,
          reason: "configured",
          at: Date.now()
        });
        return {
          configured: true,
          connected: client?.isConnected ?? false,
          userId,
          deviceId,
          ownPublicKey: loaded.publicKey,
          online: currentOnline()
        };
      } catch (error) {
        throw error instanceof ControlClientError
          ? error
          : new ControlClientError("configure_failed", "Control configuration failed.");
      }
    },

    async updateToken(nextToken: string): Promise<void> {
      if (typeof nextToken !== "string" || nextToken.trim() === "") {
        throw new ControlClientError("invalid_token", "Control token is invalid.");
      }
      const wasConnected = client !== null;
      if (wasConnected) {
        client?.disconnect();
        client = null;
        setPresence({ online: [] });
      }
      token = typeof options.token === "function" ? options.token : nextToken;
      if (wasConnected) await port.connect();
    },

    async identity(): Promise<{ publicKey: string }> {
      const loaded = await loadIdentity();
      return { publicKey: loaded.publicKey };
    },

    async setPeerKeys(keys: readonly ControlPeerKey[]): Promise<void> {
      peerKeys.clear();
      for (const key of keys) {
        const id = typeof key.deviceId === "string" ? key.deviceId.trim() : "";
        const value = typeof key.controlKey === "string" ? key.controlKey.trim() : "";
        if (id !== "" && value !== "") peerKeys.set(id, value);
      }
    },

    async connect(): Promise<ControlStatus> {
      if (relayUrl === "" || deviceId === "" || userId === "") {
        throw new ControlClientError("invalid_options", "Control configuration is incomplete.");
      }
      if (client !== null && client.isConnected) {
        return port.status();
      }
      if (connecting) return port.status();
      connecting = true;
      try {
        const loaded = await loadIdentity();
        if (client === null) client = buildClient(loaded);
        await client.connect();
        return await port.status();
      } catch (error) {
        setStatus({ connected: false, reason: "connect_failed", at: Date.now() });
        throw error instanceof ControlClientError
          ? error
          : new ControlClientError(
              "connect_failed",
              typeof error === "object" && error !== null && "message" in error
                ? String((error as { message: unknown }).message)
                : "Control connection failed."
            );
      } finally {
        connecting = false;
      }
    },

    async disconnect(): Promise<ControlStatus> {
      client?.disconnect();
      setPresence({ online: [] });
      setStatus({ connected: false, reason: "disconnected", at: Date.now() });
      return port.status();
    },

    async status(): Promise<ControlStatus> {
      const ownPublicKey: string | null = identity?.publicKey ?? null;
      const online = currentOnline();
      return {
        configured: userId !== "" && deviceId !== "" && relayUrl !== "",
        connected: client?.isConnected ?? false,
        userId: userId === "" ? null : userId,
        deviceId: deviceId === "" ? null : deviceId,
        ownPublicKey,
        online,
        ...(lastStatus.reason === undefined ? {} : { reason: lastStatus.reason })
      };
    },

    request(
      targetDeviceId: string,
      kind: string,
      payload: Readonly<Record<string, unknown>>,
      timeoutMs?: number
    ): Promise<unknown> {
      let active: WebControlClientLike;
      try {
        active = requireClient();
      } catch (error) {
        return Promise.reject(error);
      }
      if (!active.isConnected) {
        return Promise.reject(
          new ControlClientError("disconnected", "Control relay is not connected.")
        );
      }
      try {
        return active.request(targetDeviceId, kind, payload, timeoutMs);
      } catch (error) {
        return Promise.reject(
          error instanceof Error
            ? error
            : new ControlClientError("request_failed", "Request failed.")
        );
      }
    },

    subscribePresence(listener) {
      presenceListeners.add(listener);
      return () => {
        presenceListeners.delete(listener);
      };
    },
    subscribeStatus(listener) {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },
    subscribeEvents(listener) {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    }
  };

  return port;
}
