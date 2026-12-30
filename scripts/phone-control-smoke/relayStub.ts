/**
 * Local in-process control relay stub for the smoke harness.
 *
 * This is a harness-owned stand-in for the deployed relay, not the backend
 * service. It binds localhost only, verifies EdDSA JWTs against a local JWKS
 * endpoint, implements the hello/welcome/presence/frame/frame.ack subset of the
 * control relay contract the smoke test exercises, and records safe metadata
 * plus the opaque frame payloads it forwards so the test can prove the relay
 * never receives plaintext application messages. It is single-instance and
 * keeps all state in memory.
 */

import { createHash } from "node:crypto";
import type { ServerWebSocket } from "bun";
import {
  CONTROL_MAX_FRAME_BYTES,
  CONTROL_MAX_HELLO_BYTES,
  CONTROL_MAX_PAYLOAD_CHARS,
  normalizeCapabilities,
  serializeHello,
  type ControlHelloMessage,
  type HostCapabilities
} from "../../src/m1/control/protocol.ts";
import { createJwtVerifier, type JwtVerifierConfig } from "./auth.ts";

export interface RelayStubOptions extends Omit<JwtVerifierConfig, "jwksUrl"> {
  readonly jwksUrl: string;
  readonly maxFrameBytes?: number;
  readonly maxPayloadChars?: number;
}

export interface ObservedRelayFrame {
  readonly from: string;
  readonly to: string;
  readonly payload: string;
}

export interface RelayStub {
  readonly port: number;
  readonly httpBase: string;
  readonly wsUrl: string;
  readonly healthUrl: string;
  readonly logs: readonly string[];
  /** Opaque payloads exactly as the relay received them from clients. */
  readonly observedFrames: readonly ObservedRelayFrame[];
  readonly connectedDevices: () => readonly string[];
  stop(): void;
}

interface ConnState {
  phase: "new" | "authenticating" | "ready" | "closed";
  deviceId: string;
  owner: string;
  capabilities: HostCapabilities;
  helloToken: string | null;
  helloTimer: ReturnType<typeof setTimeout> | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
}

function ownerHash(owner: string): string {
  return createHash("sha256").update(owner).digest("hex").slice(0, 8);
}

function sendJson(ws: ServerWebSocket<ConnState>, value: Record<string, unknown>): void {
  try {
    ws.send(JSON.stringify(value));
  } catch {
    // The close path cleans up a socket that is already gone.
  }
}

function parseHello(
  text: string,
  maxHelloBytes: number
): ControlHelloMessage | null {
  if (Buffer.byteLength(text, "utf8") > maxHelloBytes) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    record.type !== "hello" ||
    record.v !== 1 ||
    record.role !== "device" ||
    typeof record.deviceId !== "string" ||
    record.deviceId.length < 1 ||
    record.deviceId.length > 100 ||
    typeof record.token !== "string" ||
    record.token.length < 1
  ) {
    return null;
  }
  return {
    type: "hello",
    v: 1,
    role: "device",
    deviceId: record.deviceId,
    token: record.token,
    capabilities: normalizeCapabilities(record.capabilities)
  };
}

export function startRelayStub(options: RelayStubOptions): RelayStub {
  const maxFrameBytes = options.maxFrameBytes ?? CONTROL_MAX_FRAME_BYTES;
  const maxPayloadChars = options.maxPayloadChars ?? CONTROL_MAX_PAYLOAD_CHARS;
  const maxHelloBytes = CONTROL_MAX_HELLO_BYTES;
  const verifier = createJwtVerifier({
    jwksUrl: options.jwksUrl,
    issuer: options.issuer,
    audience: options.audience,
    leewaySeconds: options.leewaySeconds
  });
  const logs: string[] = [];
  const observedFrames: ObservedRelayFrame[] = [];
  const sockets = new Set<ServerWebSocket<ConnState>>();
  const byOwner = new Map<string, Map<string, Set<ServerWebSocket<ConnState>>>>();

  function log(owner: string, deviceId: string, outcome: string): void {
    logs.push(`relay owner=${ownerHash(owner)} device=${deviceId} outcome=${outcome}`);
  }

  function ownerMap(owner: string): Map<string, Set<ServerWebSocket<ConnState>>> {
    let map = byOwner.get(owner);
    if (map === undefined) {
      map = new Map();
      byOwner.set(owner, map);
    }
    return map;
  }

  function peerList(owner: string, excludeDeviceId: string): Array<Record<string, unknown>> {
    const peers: Array<Record<string, unknown>> = [];
    const devices = byOwner.get(owner);
    if (devices === undefined) return peers;
    for (const [deviceId, deviceSockets] of devices) {
      if (deviceId === excludeDeviceId || deviceSockets.size === 0) continue;
      const capabilities = deviceSockets.values().next().value?.data.capabilities;
      if (capabilities !== undefined) {
        peers.push({ deviceId, capabilities });
      }
    }
    return peers;
  }

  function broadcastPresence(ws: ServerWebSocket<ConnState>, online: boolean): void {
    const devices = byOwner.get(ws.data.owner);
    if (devices === undefined) return;
    for (const [deviceId, deviceSockets] of devices) {
      if (deviceId === ws.data.deviceId) continue;
      for (const target of deviceSockets) {
        if (target.data.phase !== "ready") continue;
        sendJson(target, {
          type: "presence",
          deviceId: ws.data.deviceId,
          online,
          capabilities: ws.data.capabilities
        });
      }
    }
  }

  function cleanup(ws: ServerWebSocket<ConnState>, outcome: string): void {
    const data = ws.data;
    if (data.helloTimer !== null) {
      clearTimeout(data.helloTimer);
      data.helloTimer = null;
    }
    if (data.expiryTimer !== null) {
      clearTimeout(data.expiryTimer);
      data.expiryTimer = null;
    }
    if (data.helloToken !== null) data.helloToken = null;
    const wasReady = data.phase === "ready";
    data.phase = "closed";
    sockets.delete(ws);
    if (!wasReady) return;
    const devices = byOwner.get(data.owner);
    const deviceSockets = devices?.get(data.deviceId);
    if (deviceSockets === undefined) return;
    deviceSockets.delete(ws);
    if (deviceSockets.size === 0) {
      devices?.delete(data.deviceId);
      log(data.owner, data.deviceId, outcome);
      broadcastPresence(ws, false);
    }
  }

  const server = Bun.serve<ConnState>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, bunServer) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({ ok: true });
      }
      if (url.pathname === "/control/v1") {
        const upgraded = bunServer.upgrade(request, {
          data: {
            phase: "new",
            deviceId: "",
            owner: "",
            capabilities: normalizeCapabilities({}),
            helloToken: null,
            helloTimer: null,
            expiryTimer: null
          } satisfies ConnState
        });
        if (upgraded) return undefined;
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        ws.data.helloTimer = setTimeout(() => {
          if (ws.data.phase !== "ready") {
            try {
              ws.close(1008, "hello_timeout");
            } catch {
              // Socket already closed.
            }
          }
        }, 10_000);
      },
      async message(ws, raw) {
        const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
        const data = ws.data;
        if (data.phase === "closed") return;

        if (data.phase !== "ready") {
          if (data.phase === "authenticating") return;
          const hello = parseHello(text, maxHelloBytes);
          if (hello === null) {
            cleanup(ws, "bad_hello");
            try {
              ws.close(1008, "bad_hello");
            } catch {
              // Ignore.
            }
            return;
          }
          data.phase = "authenticating";
          data.helloToken = hello.token;
          data.deviceId = hello.deviceId;
          data.capabilities = hello.capabilities;
          if (data.helloTimer !== null) {
            clearTimeout(data.helloTimer);
            data.helloTimer = null;
          }
          const result = await verifier.verify(hello.token);
          data.helloToken = null;
          if (!sockets.has(ws)) return;
          if (!result.ok) {
            cleanup(ws, result.code);
            try {
              ws.close(result.code === "auth_unavailable" ? 1013 : 4001, result.code);
            } catch {
              // Ignore.
            }
            return;
          }
          data.owner = result.owner;
          data.phase = "ready";
          const ownerDevices = ownerMap(result.owner);
          let deviceSockets = ownerDevices.get(hello.deviceId);
          const wasOffline = deviceSockets === undefined || deviceSockets.size === 0;
          if (deviceSockets === undefined) {
            deviceSockets = new Set();
            ownerDevices.set(hello.deviceId, deviceSockets);
          }
          deviceSockets.add(ws);
          log(result.owner, hello.deviceId, "connected");
          sendJson(ws, {
            type: "welcome",
            v: 1,
            deviceId: hello.deviceId,
            online: peerList(result.owner, hello.deviceId)
          });
          if (wasOffline) broadcastPresence(ws, true);
          const expiresAtMs = result.expiresAt * 1000;
          data.expiryTimer = setTimeout(
            () => {
              if (data.phase !== "ready") return;
              cleanup(ws, "token_expired");
              try {
                ws.close(4001, "token_expired");
              } catch {
                // Socket already closed.
              }
            },
            Math.max(0, expiresAtMs - Date.now())
          );
          return;
        }

        if (Buffer.byteLength(text, "utf8") > maxFrameBytes) {
          cleanup(ws, "frame_too_large");
          try {
            ws.close(1008, "frame_too_large");
          } catch {
            // Ignore.
          }
          return;
        }
        let rawMessage: unknown;
        try {
          rawMessage = JSON.parse(text) as unknown;
        } catch {
          sendJson(ws, { type: "error", code: "bad_message" });
          return;
        }
        if (rawMessage === null || typeof rawMessage !== "object" || Array.isArray(rawMessage)) {
          sendJson(ws, { type: "error", code: "bad_message" });
          return;
        }
        const message = rawMessage as Record<string, unknown>;
        if (
          message.type !== "frame" ||
          typeof message.id !== "string" ||
          message.id.length < 1 ||
          message.id.length > 100 ||
          typeof message.to !== "string" ||
          message.to.length < 1 ||
          message.to.length > 100 ||
          typeof message.payload !== "string" ||
          message.payload.length < 1 ||
          !/^[A-Za-z0-9_-]+$/.test(message.payload)
        ) {
          sendJson(ws, { type: "error", code: "bad_message" });
          return;
        }
        if (message.payload.length > maxPayloadChars) {
          cleanup(ws, "payload_too_large");
          try {
            ws.close(1008, "payload_too_large");
          } catch {
            // Ignore.
          }
          return;
        }
        const frameId = message.id;
        const to = message.to;
        const payload = message.payload;
        observedFrames.push({ from: data.deviceId, to, payload });
        const targets = byOwner.get(data.owner)?.get(to);
        if (targets === undefined || targets.size === 0) {
          sendJson(ws, { type: "frame.ack", id: frameId, ok: false, reason: "offline" });
          return;
        }
        let delivered = 0;
        for (const target of targets) {
          if (target.data.phase !== "ready") continue;
          sendJson(target, { type: "frame", from: data.deviceId, id: frameId, payload });
          delivered += 1;
        }
        if (delivered === 0) {
          sendJson(ws, { type: "frame.ack", id: frameId, ok: false, reason: "offline" });
          return;
        }
        sendJson(ws, { type: "frame.ack", id: frameId, ok: true });
      },
      close(ws) {
        cleanup(ws, "disconnected");
      }
    }
  });

  const httpBase = `http://127.0.0.1:${server.port}`;
  return {
    port: server.port ?? 0,
    httpBase,
    wsUrl: `ws://127.0.0.1:${server.port}/control/v1`,
    healthUrl: `${httpBase}/health`,
    logs,
    observedFrames,
    connectedDevices() {
      const ids: string[] = [];
      for (const devices of byOwner.values()) {
        for (const [deviceId, deviceSockets] of devices) {
          if (deviceSockets.size > 0) ids.push(deviceId);
        }
      }
      return ids;
    },
    stop() {
      for (const ws of sockets) {
        if (ws.data.helloTimer !== null) clearTimeout(ws.data.helloTimer);
        if (ws.data.expiryTimer !== null) clearTimeout(ws.data.expiryTimer);
        try {
          ws.close(1001, "relay_stopped");
        } catch {
          // Ignore.
        }
      }
      sockets.clear();
      byOwner.clear();
      server.stop(true);
    }
  };
}

/** Test token helper: a JWT-shaped string that is syntactically valid enough to send. */
export function invalidSmokeToken(): string {
  return "not-a-real-jwt";
}

/** Serializes a hello for raw smoke clients without ever logging the token. */
export function serializeSmokeHello(hello: ControlHelloMessage): string {
  return serializeHello(hello);
}
