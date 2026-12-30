/**
 * Native control port over the Tauri `control_*` commands and events.
 *
 * Tauri APIs are imported lazily by the default bridge; tests inject a fake
 * bridge with `invoke`/`listen` doubles and never load the Tauri package.
 */

import {
  parseControlPresence,
  parseControlStatus,
  parsePeerPresence,
  type ControlClientStatus,
  type ControlConfigureInput,
  type ControlEventMessage,
  type ControlPeerKey,
  type ControlPort,
  type ControlPresence,
  type ControlStatus,
  EMPTY_CONTROL_STATUS,
  emitToListeners
} from "./types";
import { parseControlKey } from "../controlTargets";

export const CONTROL_PRESENCE_EVENT = "control://presence";
export const CONTROL_STATUS_EVENT = "control://status";
export const CONTROL_EVENT_EVENT = "control://event";

export interface NativeControlBridge {
  invoke(command: string, args: Record<string, unknown>): Promise<unknown>;
  listen(event: string, handler: (payload: unknown) => void): Promise<() => void>;
}

/** Loads `@tauri-apps/api` only when a native shell actually subscribes. */
export function createDefaultNativeControlBridge(): NativeControlBridge {
  return {
    async invoke(command, args) {
      const api = await import("@tauri-apps/api/core");
      return api.invoke(command, args);
    },
    async listen(event, handler) {
      const api = await import("@tauri-apps/api/event");
      return api.listen<unknown>(event, (message) => handler(message.payload));
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string | null {
  if (isRecord(error) && typeof error.code === "string" && error.code !== "") return error.code;
  return null;
}

function wrapNativeError(error: unknown, fallbackCode: string): Error {
  const code = errorCode(error);
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : isRecord(error) && typeof error.message === "string"
          ? error.message
          : "Control operation failed.";
  const wrapped = new Error(message) as Error & { code?: string };
  wrapped.name = "ControlPortError";
  wrapped.code = code ?? fallbackCode;
  return wrapped;
}

function parseEventMessage(payload: unknown): ControlEventMessage | null {
  if (!isRecord(payload)) return null;
  if (typeof payload.deviceId !== "string" || payload.deviceId === "") return null;
  if (typeof payload.kind !== "string" || payload.kind === "") return null;
  const seq = typeof payload.seq === "number" && Number.isFinite(payload.seq) ? payload.seq : 0;
  return { ...payload, deviceId: payload.deviceId, kind: payload.kind, v: 1, seq };
}

function parseStatusEvent(payload: unknown): ControlStatus | ControlClientStatus | null {
  if (!isRecord(payload)) return null;
  if (typeof payload.connected === "boolean") {
    const status: ControlClientStatus = {
      connected: payload.connected,
      ...(typeof payload.reason === "string" && payload.reason !== ""
        ? { reason: payload.reason }
        : {}),
      at: Date.now()
    };
    return status;
  }
  return parseControlStatus(payload);
}

export function createNativeControlPort(bridge: Partial<NativeControlBridge> = {}): ControlPort {
  const resolved: NativeControlBridge = {
    invoke: bridge.invoke ?? createDefaultNativeControlBridge().invoke,
    listen: bridge.listen ?? createDefaultNativeControlBridge().listen
  };
  const presenceListeners = new Set<(presence: ControlPresence) => void>();
  const statusListeners = new Set<(status: ControlClientStatus) => void>();
  const eventListeners = new Set<(message: ControlEventMessage) => void>();
  const unlisteners: Array<() => void> = [];
  let listening: Promise<void> | null = null;
  let disposed = false;

  function unlisten(listeners: readonly (() => void)[]): void {
    for (const off of listeners) {
      try {
        off();
      } catch {
        // An already-removed listener must not stop the rest from cleaning up.
      }
    }
  }

  async function installListeners(): Promise<void> {
    const offs: Array<() => void> = [];
    const add = async (event: string, handler: (payload: unknown) => void): Promise<void> => {
      if (disposed) return;
      const off = await resolved.listen(event, (payload) => {
        if (!disposed) handler(payload);
      });
      offs.push(off);
    };
    try {
      await add(CONTROL_PRESENCE_EVENT, (payload) => {
        const presence = parseControlPresence(payload);
        emitToListeners(presenceListeners, presence);
      });
      await add(CONTROL_STATUS_EVENT, (payload) => {
        const parsed = parseStatusEvent(payload);
        if (parsed === null) return;
        if ("at" in parsed) emitToListeners(statusListeners, parsed);
        else {
          const status: ControlClientStatus = {
            connected: parsed.connected,
            ...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
            at: Date.now()
          };
          emitToListeners(statusListeners, status);
        }
      });
      await add(CONTROL_EVENT_EVENT, (payload) => {
        const message = parseEventMessage(payload);
        if (message !== null) emitToListeners(eventListeners, message);
      });
    } catch (error) {
      unlisten(offs);
      throw error;
    }
    if (disposed) {
      unlisten(offs);
      return;
    }
    unlisteners.push(...offs);
  }

  async function ensureListening(): Promise<void> {
    if (disposed) return;
    if (listening === null) {
      listening = installListeners().catch((error) => {
        listening = null;
        throw error;
      });
    }
    await listening;
  }

  function subscribe<T>(set: Set<(value: T) => void>, listener: (value: T) => void): () => void {
    if (disposed) return () => {};
    set.add(listener);
    void ensureListening().catch(() => {});
    return () => {
      set.delete(listener);
    };
  }

  return {
    async configure(input: ControlConfigureInput): Promise<ControlStatus | void> {
      try {
        const result = await resolved.invoke("control_configure", { input });
        if (isRecord(result) && typeof result.configured === "boolean") {
          return parseControlStatus(result);
        }
        return undefined;
      } catch (error) {
        throw wrapNativeError(error, "configure_failed");
      }
    },

    async updateToken(token: string): Promise<void> {
      try {
        await resolved.invoke("control_update_token", { token });
      } catch (error) {
        throw wrapNativeError(error, "update_token_failed");
      }
    },

    async identity(): Promise<{ publicKey: string }> {
      try {
        const result = await resolved.invoke("control_identity", {});
        const publicKey =
          isRecord(result) && typeof result.publicKey === "string" ? result.publicKey : null;
        if (publicKey === null || parseControlKey(publicKey) === null) {
          throw wrapNativeError(
            new Error("The control identity did not contain a valid key."),
            "invalid_identity"
          );
        }
        return { publicKey };
      } catch (error) {
        throw wrapNativeError(error, "identity_failed");
      }
    },

    async setPeerKeys(keys: readonly ControlPeerKey[]): Promise<void> {
      try {
        await resolved.invoke("control_set_peer_keys", {
          keys: keys.map((key) => ({ deviceId: key.deviceId, controlKey: key.controlKey }))
        });
      } catch (error) {
        throw wrapNativeError(error, "peer_keys_failed");
      }
    },

    async connect(): Promise<ControlStatus | void> {
      try {
        const result = await resolved.invoke("control_connect", {});
        if (isRecord(result) && typeof result.connected === "boolean") {
          return parseControlStatus(result);
        }
        return undefined;
      } catch (error) {
        throw wrapNativeError(error, "connect_failed");
      }
    },

    async disconnect(): Promise<ControlStatus | void> {
      try {
        const result = await resolved.invoke("control_disconnect", {});
        if (isRecord(result) && typeof result.connected === "boolean") {
          return parseControlStatus(result);
        }
        return undefined;
      } catch (error) {
        throw wrapNativeError(error, "disconnect_failed");
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      listening = null;
      presenceListeners.clear();
      statusListeners.clear();
      eventListeners.clear();
      unlisten(unlisteners.splice(0));
    },

    async status(): Promise<ControlStatus> {
      try {
        const result = await resolved.invoke("control_status", {});
        return parseControlStatus(result);
      } catch (error) {
        throw wrapNativeError(error, "status_failed");
      }
    },

    async request(
      deviceId: string,
      kind: string,
      payload: Readonly<Record<string, unknown>>,
      timeoutMs?: number
    ): Promise<unknown> {
      try {
        return await resolved.invoke("control_request", {
          deviceId,
          kind,
          payload,
          ...(timeoutMs === undefined ? {} : { timeoutMs })
        });
      } catch (error) {
        throw wrapNativeError(error, "request_failed");
      }
    },

    subscribePresence(listener) {
      return subscribe(presenceListeners, listener);
    },
    subscribeStatus(listener) {
      return subscribe(statusListeners, listener);
    },
    subscribeEvents(listener) {
      return subscribe(eventListeners, listener);
    }
  };
}

export function nativeControlStatusFrom(
  raw: unknown,
  fallback: ControlStatus = EMPTY_CONTROL_STATUS
): ControlStatus {
  if (!isRecord(raw)) return fallback;
  const online = Array.isArray(raw.online)
    ? raw.online
        .map(parsePeerPresence)
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    : fallback.online;
  const status = parseControlStatus({ ...raw, online });
  return status;
}
