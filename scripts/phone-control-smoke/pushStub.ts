/**
 * Local in-process push service stub for the smoke harness.
 *
 * Harness-owned stand-in for the deployed push service, not backend code. It
 * binds localhost only, verifies EdDSA bearer JWTs against the local JWKS,
 * keeps token registrations in memory scoped by owner, uses the fixed generic
 * notification copy, excludes the sending device, and runs only the `log`
 * provider. The log provider records metadata-only log lines; for assertion
 * purposes the harness also keeps the generic notification payload it would
 * hand to a platform provider in memory. It never contacts APNs or FCM.
 */

import { createHash } from "node:crypto";
import { createJwtVerifier, type JwtVerifierConfig } from "./auth.ts";

export const PUSH_EVENTS = [
  "reply_done",
  "approval_needed",
  "run_failed",
  "device_offline"
] as const;

export type PushEvent = (typeof PUSH_EVENTS)[number];
export type PushPlatform = "ios" | "android";

export const FIXED_PUSH_COPY: Record<PushEvent, { readonly title: string; readonly body: string }> = {
  reply_done: { title: "Cottage", body: "A reply is ready." },
  approval_needed: { title: "Cottage", body: "An agent is waiting for approval." },
  run_failed: { title: "Cottage", body: "A run failed on your device." },
  device_offline: { title: "Cottage", body: "A device went offline." }
};

export interface PushLogEntry {
  readonly event: PushEvent;
  readonly ownerHash: string;
  readonly deviceId: string;
  readonly platform: PushPlatform;
}

export interface SimulatedPushDelivery {
  readonly title: string;
  readonly body: string;
  readonly data: {
    readonly conversationId: string;
    readonly event: PushEvent;
    readonly route: "chat";
  };
}

export interface PushStubOptions extends JwtVerifierConfig {
  readonly driver?: "log";
}

export interface PushStub {
  readonly port: number;
  readonly httpBase: string;
  readonly healthUrl: string;
  readonly tokensUrl: string;
  readonly notifyUrl: string;
  readonly driver: "log";
  readonly logs: readonly PushLogEntry[];
  /** Harness inspection of the generic payload log provider would deliver. */
  readonly simulatedDeliveries: readonly SimulatedPushDelivery[];
  readonly storedTokenCount: () => number;
  stop(): void;
}

interface TokenRecord {
  readonly owner: string;
  readonly deviceId: string;
  readonly platform: PushPlatform;
  readonly token: string;
}

interface NotificationRecord {
  readonly owner: string;
  readonly deviceId: string;
  readonly platform: PushPlatform;
  readonly event: PushEvent;
  readonly conversationId: string;
}

function ownerHash(owner: string): string {
  return createHash("sha256").update(owner).digest("hex").slice(0, 8);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDeviceId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 100;
}

function isConversationId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 200 &&
    /^[A-Za-z0-9._~:+\-=]+$/.test(value)
  );
}

function isPushEvent(value: unknown): value is PushEvent {
  return typeof value === "string" && (PUSH_EVENTS as readonly string[]).includes(value);
}

function isPlatform(value: unknown): value is PushPlatform {
  return value === "ios" || value === "android";
}

function isPushToken(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 4096;
}

function tokenKey(deviceId: string, platform: PushPlatform, token: string): string {
  return `${deviceId}\u0000${platform}\u0000${token}`;
}

const MAX_BODY_BYTES = 64 * 1024;

export function startPushStub(options: PushStubOptions): PushStub {
  const verifier = createJwtVerifier({
    jwksUrl: options.jwksUrl,
    issuer: options.issuer,
    audience: options.audience,
    leewaySeconds: options.leewaySeconds
  });
  const tokens = new Map<string, TokenRecord>();
  const logs: PushLogEntry[] = [];
  const simulatedDeliveries: SimulatedPushDelivery[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({ ok: true });
      }
      if (url.pathname !== "/push/token" && url.pathname !== "/push/notify") {
        return Response.json({ error: "not_found" }, { status: 404 });
      }
      if (request.method !== "POST" && request.method !== "DELETE") {
        return Response.json({ error: "method_not_allowed" }, { status: 405 });
      }
      if (url.pathname === "/push/notify" && request.method !== "POST") {
        return Response.json({ error: "method_not_allowed" }, { status: 405 });
      }
      if (url.pathname === "/push/token" && request.method !== "POST" && request.method !== "DELETE") {
        return Response.json({ error: "method_not_allowed" }, { status: 405 });
      }

      const authorization = request.headers.get("authorization");
      if (authorization === null || !authorization.startsWith("Bearer ")) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      const auth = await verifier.verify(authorization.slice("Bearer ".length).trim());
      if (!auth.ok) {
        if (auth.code === "auth_unavailable") {
          return Response.json({ error: "auth_unavailable" }, { status: 503 });
        }
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }

      const bodyText = await request.text();
      if (Buffer.byteLength(bodyText, "utf8") > MAX_BODY_BYTES) {
        return Response.json({ error: "invalid_request" }, { status: 400 });
      }
      let rawBody: unknown;
      try {
        rawBody = JSON.parse(bodyText) as unknown;
      } catch {
        return Response.json({ error: "invalid_request" }, { status: 400 });
      }
      if (!isRecord(rawBody)) {
        return Response.json({ error: "invalid_request" }, { status: 400 });
      }

      if (url.pathname === "/push/token") {
        const deviceId = rawBody.deviceId;
        const platform = rawBody.platform;
        const token = rawBody.token;
        if (!isDeviceId(deviceId) || !isPlatform(platform) || !isPushToken(token)) {
          return Response.json({ error: "invalid_request" }, { status: 400 });
        }
        const key = tokenKey(deviceId, platform, token);
        if (request.method === "POST") {
          tokens.set(key, { owner: auth.owner, deviceId, platform, token });
          return Response.json({ ok: true });
        }
        const existing = tokens.get(key);
        if (existing !== undefined && existing.owner === auth.owner) {
          tokens.delete(key);
        }
        return Response.json({ ok: true });
      }

      const event = rawBody.event;
      const conversationId = rawBody.conversationId;
      const senderDeviceId = rawBody.senderDeviceId;
      if (
        !isPushEvent(event) ||
        !isConversationId(conversationId) ||
        !isDeviceId(senderDeviceId)
      ) {
        return Response.json({ error: "invalid_request" }, { status: 400 });
      }
      const recipients: NotificationRecord[] = [];
      for (const record of tokens.values()) {
        if (record.owner !== auth.owner) continue;
        if (record.deviceId === senderDeviceId) continue;
        recipients.push({
          owner: record.owner,
          deviceId: record.deviceId,
          platform: record.platform,
          event,
          conversationId
        });
      }
      const copy = FIXED_PUSH_COPY[event];
      for (const recipient of recipients) {
        logs.push({
          event: recipient.event,
          ownerHash: ownerHash(recipient.owner),
          deviceId: recipient.deviceId,
          platform: recipient.platform
        });
        simulatedDeliveries.push({
          title: copy.title,
          body: copy.body,
          data: { conversationId: recipient.conversationId, event: recipient.event, route: "chat" }
        });
      }
      return Response.json({ ok: true, sent: recipients.length, failed: 0 });
    }
  });

  const httpBase = `http://127.0.0.1:${server.port}`;
  return {
    port: server.port ?? 0,
    httpBase,
    healthUrl: `${httpBase}/health`,
    tokensUrl: `${httpBase}/push/token`,
    notifyUrl: `${httpBase}/push/notify`,
    driver: "log",
    logs,
    simulatedDeliveries,
    storedTokenCount() {
      return tokens.size;
    },
    stop() {
      tokens.clear();
      server.stop(true);
    }
  };
}
