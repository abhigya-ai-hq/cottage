/**
 * Phone remote-control E2E smoke harness.
 *
 * Runs entirely on localhost with ephemeral keys and no production credentials:
 * - a local JWKS endpoint and minimal relay stub matching the control contract;
 * - a local push stub using only the `log` provider;
 * - a real `ControlRelayClient` (controller) and a raw protocol host peer over
 *   real WebSockets;
 * - real HTTP calls through the push token API client and notify endpoint.
 *
 * The stubs are harness-owned stand-ins, not backend code, and this does not
 * prove a live deployment, APNs/FCM delivery, or platform notification wiring.
 */

import { randomBytes } from "node:crypto";
import {
  ControlRelayClient,
  ControlClientError
} from "../../src/m1/control/client.ts";
import { encodeControlPublicKey, x25519GenerateKeyPair } from "../../src/m1/control/crypto.ts";
import type { ControlPresence, HostCapabilities } from "../../src/m1/control/protocol.ts";
import { startSmokeAuth, DEFAULT_AUDIENCE, DEFAULT_ISSUER } from "./auth.ts";
import { startPushStub, FIXED_PUSH_COPY } from "./pushStub.ts";
import { invalidSmokeToken, startRelayStub } from "./relayStub.ts";
import { SmokeHost } from "./smokeHost.ts";

export interface SmokeCheck {
  readonly name: string;
  readonly detail: string;
}

export interface SmokeResult {
  readonly checks: readonly SmokeCheck[];
}

const SECRET_PROMPT = "SMOKE_PROMPT_PLAINTEXT_7f3a";
const SECRET_PHONE_TOKEN = "apns-device-token-PHONE-9a2";
const SECRET_DESKTOP_TOKEN = "fcm-device-token-DESKTOP-4b1";
const SECRET_OTHER_TOKEN = "apns-device-token-OTHER-5c8";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 5000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  if (!predicate()) throw new Error(`Timed out waiting for ${label}`);
}

function relayCloseAfterHello(
  wsUrl: string,
  hello: { readonly deviceId: string; readonly token: string }
): Promise<{ readonly code: number; readonly reason: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // Ignore.
      }
      reject(new Error("relay did not close the rejected socket"));
    }, 5000);
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: "hello",
          v: 1,
          role: "device",
          deviceId: hello.deviceId,
          token: hello.token,
          capabilities: { host: true, agent: true, ssh: true, push: false }
        })
      );
    };
    ws.onclose = (event) => {
      clearTimeout(timer);
      resolve({ code: event.code, reason: event.reason });
    };
    ws.onerror = () => {
      // The close event carries the outcome.
    };
  });
}

function relayWelcomeThenClose(
  wsUrl: string,
  hello: { readonly deviceId: string; readonly token: string }
): Promise<{ readonly welcomed: boolean; readonly code: number; readonly reason: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let welcomed = false;
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // Ignore.
      }
      reject(new Error("relay did not close the expiring socket"));
    }, 6000);
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: "hello",
          v: 1,
          role: "device",
          deviceId: hello.deviceId,
          token: hello.token,
          capabilities: { host: true, agent: true, ssh: true, push: false }
        })
      );
    };
    ws.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      try {
        const message = JSON.parse(event.data) as { type?: unknown };
        if (message.type === "welcome") welcomed = true;
      } catch {
        // Ignore malformed server text.
      }
    };
    ws.onclose = (event) => {
      clearTimeout(timer);
      resolve({ welcomed, code: event.code, reason: event.reason });
    };
    ws.onerror = () => {
      // The close event carries the outcome.
    };
  });
}

function decodeOuterPayload(payload: string): Record<string, unknown> {
  const text = Buffer.from(payload, "base64url").toString("utf8");
  const raw: unknown = JSON.parse(text);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("relay payload was not a JSON object");
  }
  return raw as Record<string, unknown>;
}

function sortedKeys(record: Record<string, unknown>): string[] {
  return Object.keys(record).sort();
}

export async function runPhoneControlSmoke(
  onCheck?: (check: SmokeCheck) => void
): Promise<SmokeResult> {
  const checks: SmokeCheck[] = [];
  function check(name: string, detail: string): void {
    const entry = { name, detail };
    checks.push(entry);
    onCheck?.(entry);
  }

  const auth = startSmokeAuth();
  const verifierConfig = {
    jwksUrl: auth.jwksUrl,
    issuer: DEFAULT_ISSUER,
    audience: DEFAULT_AUDIENCE,
    leewaySeconds: 60
  };
  const relay = startRelayStub(verifierConfig);
  const push = startPushStub(verifierConfig);
  const nowSeconds = Math.floor(Date.now() / 1000);

  const ownerA = "smoke-owner-a";
  const ownerB = "smoke-owner-b";
  const controllerId = "smoke-phone-1";
  const hostId = "smoke-desktop-1";
  const otherHostId = "smoke-other-desktop";
  const tokenA = auth.mintToken({ sub: ownerA, expSeconds: nowSeconds + 900 });
  const tokenB = auth.mintToken({ sub: ownerB, expSeconds: nowSeconds + 900 });
  const expiredToken = auth.mintToken({ sub: ownerA, expSeconds: nowSeconds - 3600 });

  const controllerKeys = x25519GenerateKeyPair(() => randomBytes(32));
  const hostKeys = x25519GenerateKeyPair(() => randomBytes(32));
  const otherKeys = x25519GenerateKeyPair(() => randomBytes(32));
  const peerKeys = new Map<string, string>([
    [controllerId, encodeControlPublicKey(controllerKeys.publicKey)],
    [hostId, encodeControlPublicKey(hostKeys.publicKey)],
    [otherHostId, encodeControlPublicKey(otherKeys.publicKey)]
  ]);
  const lookupPeerKey = (deviceId: string): string | null => peerKeys.get(deviceId) ?? null;

  const host = new SmokeHost({
    wsUrl: relay.wsUrl,
    deviceId: hostId,
    token: tokenA,
    privateKey: hostKeys.privateKey,
    lookupPeerKey,
    capabilities: { host: true, agent: true, ssh: true, push: false }
  });
  const otherHost = new SmokeHost({
    wsUrl: relay.wsUrl,
    deviceId: otherHostId,
    token: tokenB,
    privateKey: otherKeys.privateKey,
    lookupPeerKey,
    capabilities: { host: true, agent: true, ssh: false, push: false }
  });

  const presenceUpdates: ControlPresence[] = [];
  const statusUpdates: Array<{ readonly connected: boolean; readonly reason?: string }> = [];
  const client = new ControlRelayClient({
    url: relay.wsUrl,
    token: tokenA,
    deviceId: controllerId,
    identityPrivateKey: controllerKeys.privateKey,
    lookupPeerKey: async (deviceId) => lookupPeerKey(deviceId),
    capabilities: { host: false, agent: false, ssh: false, push: false },
    reconnect: false,
    onPresence: (presence) => presenceUpdates.push(presence),
    onStatus: (status) => statusUpdates.push({ connected: status.connected, reason: status.reason })
  });

  try {
    const relayHealth = await fetch(relay.healthUrl);
    const relayHealthBody = (await relayHealth.json()) as { ok?: boolean };
    const pushHealth = await fetch(push.healthUrl);
    const pushHealthBody = (await pushHealth.json()) as { ok?: boolean };
    if (relayHealth.status !== 200 || relayHealthBody.ok !== true) {
      throw new Error("relay stub health check failed");
    }
    if (pushHealth.status !== 200 || pushHealthBody.ok !== true) {
      throw new Error("push stub health check failed");
    }
    check("health", "relay and push stubs answer GET /health with 200 {ok:true}");

    const badToken = invalidSmokeToken();
    const rejected = await relayCloseAfterHello(relay.wsUrl, {
      deviceId: controllerId,
      token: badToken
    });
    if (rejected.code !== 4001 || rejected.reason !== "token_invalid") {
      throw new Error(`invalid token closed with ${rejected.code} ${rejected.reason}`);
    }
    if (rejected.reason.includes(badToken)) {
      throw new Error("relay close reason echoed the token");
    }
    const expired = await relayCloseAfterHello(relay.wsUrl, {
      deviceId: controllerId,
      token: expiredToken
    });
    if (expired.code !== 4001 || expired.reason !== "token_invalid") {
      throw new Error(`expired-at-connect token closed with ${expired.code} ${expired.reason}`);
    }
    check(
      "relay.auth",
      "invalid and expired-at-connect tokens close 4001 token_invalid without echo"
    );

    const activeNow = Math.floor(Date.now() / 1000);
    const shortLivedToken = auth.mintToken({ sub: ownerA, expSeconds: activeNow + 1 });
    const activeExpiry = await relayWelcomeThenClose(relay.wsUrl, {
      deviceId: controllerId,
      token: shortLivedToken
    });
    if (!activeExpiry.welcomed || activeExpiry.code !== 4001 || activeExpiry.reason !== "token_expired") {
      throw new Error(
        `active socket expiry gave welcomed=${activeExpiry.welcomed} close=${activeExpiry.code} ${activeExpiry.reason}`
      );
    }
    check(
      "relay.active_expiry",
      "a token that expires after welcome closes the active socket 4001 token_expired"
    );

    await host.connect();
    await otherHost.connect();
    await client.connect();
    await waitFor(
      () =>
        client.isConnected &&
        client.onlineDevices.some((peer) => peer.deviceId === hostId) &&
        host.presenceEvents.some((event) => event.deviceId === controllerId && event.online),
      "welcome and presence"
    );
    const onlineIds = client.onlineDevices.map((peer) => peer.deviceId);
    if (!onlineIds.includes(hostId)) throw new Error("controller did not see host online");
    if (onlineIds.includes(otherHostId)) {
      throw new Error("controller saw a device from another owner");
    }
    const hostCapabilities: HostCapabilities | undefined = client.onlineDevices.find(
      (peer) => peer.deviceId === hostId
    )?.capabilities;
    if (hostCapabilities?.host !== true || hostCapabilities.agent !== true || hostCapabilities.ssh !== true) {
      throw new Error("host capabilities were not advertised through welcome/presence");
    }
    const otherWelcomeIds = otherHost.welcomeOnline.map((entry) =>
      entry !== null && typeof entry === "object"
        ? (entry as { deviceId?: unknown }).deviceId
        : undefined
    );
    if (otherWelcomeIds.length !== 0) {
      throw new Error("other-owner welcome leaked a device from another account");
    }
    check(
      "relay.hello_presence",
      "controller and both hosts authenticate; same-owner presence is exchanged; other-owner device is invisible"
    );

    const listResult = (await client.request(hostId, "sessions.list", {}, 5000)) as {
      sessions?: Array<{ conversationId?: string }>;
    };
    if (listResult.sessions?.[0]?.conversationId !== "conv-smoke-1") {
      throw new Error("sessions.list result did not match the host reply");
    }
    const promptResult = (await client.request(
      hostId,
      "session.prompt",
      { conversationId: "conv-smoke-1", text: SECRET_PROMPT },
      5000
    )) as { accepted?: boolean };
    if (promptResult.accepted !== true) {
      throw new Error("session.prompt was not accepted");
    }
    const hostKinds = host.requests.map((request) => request.kind);
    if (!hostKinds.includes("sessions.list") || !hostKinds.includes("session.prompt")) {
      throw new Error("host peer did not receive the encrypted requests");
    }
    if (host.requests.find((request) => request.kind === "session.prompt")?.payload.text !== SECRET_PROMPT) {
      throw new Error("host peer did not decrypt the prompt plaintext");
    }
    check(
      "e2e.handshake_rpc",
      "real ControlRelayClient completes hs1/hs2, ready exchange, sessions.list and session.prompt over WebSocket"
    );

    const outerTypes = new Set<string>();
    for (const frame of relay.observedFrames) {
      const outer = decodeOuterPayload(frame.payload);
      const outerType = typeof outer.t === "string" ? outer.t : "unknown";
      outerTypes.add(outerType);
      if (outerType === "msg") {
        const keys = sortedKeys(outer);
        if (keys.join(",") !== "c,n,t,v") {
          throw new Error(`sealed envelope exposed unexpected fields: ${keys.join(",")}`);
        }
      } else if (outerType === "hs1" || outerType === "hs2") {
        const keys = sortedKeys(outer);
        if (keys.join(",") !== "ephemeral,from,t,to,v") {
          throw new Error(`handshake envelope exposed unexpected fields: ${keys.join(",")}`);
        }
      } else {
        throw new Error(`unexpected relay payload envelope type: ${outerType}`);
      }
      const raw = Buffer.from(frame.payload, "base64url").toString("utf8");
      if (
        raw.includes(SECRET_PROMPT) ||
        raw.includes("sessions.list") ||
        raw.includes("session.prompt") ||
        raw.includes("accepted")
      ) {
        throw new Error("plaintext application data reached the relay payload");
      }
    }
    if (!outerTypes.has("hs1") || !outerTypes.has("hs2") || !outerTypes.has("msg")) {
      throw new Error(`relay wire capture was missing envelope types: ${[...outerTypes].join(",")}`);
    }
    check(
      "relay.opacity",
      "relay only sees hs1/hs2 and sealed msg envelopes; plaintext prompt and request kinds never appear on the wire"
    );

    let crossOwnerError: unknown = null;
    try {
      await client.request(otherHostId, "sessions.list", {}, 3000);
    } catch (error) {
      crossOwnerError = error;
    }
    if (!(crossOwnerError instanceof ControlClientError) || crossOwnerError.code !== "offline") {
      throw new Error("cross-owner request did not fail with offline");
    }
    if (otherHost.requests.length !== 0) {
      throw new Error("other-owner host received an application request");
    }
    check(
      "relay.cross_owner",
      "request to another owner's device is acked offline and never delivered"
    );

    const unauthorizedNotify = await fetch(push.notifyUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "reply_done",
        conversationId: "conv-smoke-1",
        senderDeviceId: hostId
      })
    });
    const unauthorizedBody = (await unauthorizedNotify.json()) as { error?: string };
    if (unauthorizedNotify.status !== 401 || unauthorizedBody.error !== "unauthorized") {
      throw new Error("push notify without a bearer token was not rejected");
    }

    async function postPushToken(
      bearer: string,
      registration: { deviceId: string; platform: "ios" | "android"; token: string }
    ): Promise<void> {
      const response = await fetch(push.tokensUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
        body: JSON.stringify(registration)
      });
      if (response.status !== 200) throw new Error("push token registration failed");
    }
    await postPushToken(tokenA, { deviceId: controllerId, platform: "ios", token: SECRET_PHONE_TOKEN });
    await postPushToken(tokenA, { deviceId: hostId, platform: "android", token: SECRET_DESKTOP_TOKEN });
    await postPushToken(tokenB, { deviceId: otherHostId, platform: "ios", token: SECRET_OTHER_TOKEN });
    if (push.storedTokenCount() !== 3) throw new Error("push token rows were not stored");

    for (const event of ["reply_done", "approval_needed", "run_failed"] as const) {
      const response = await fetch(push.notifyUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenA}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          event,
          conversationId: "conv-smoke-1",
          senderDeviceId: hostId
        })
      });
      const body = (await response.json()) as { ok?: boolean; sent?: number; failed?: number };
      if (response.status !== 200 || body.ok !== true || body.sent !== 1 || body.failed !== 0) {
        throw new Error(`push notify for ${event} returned unexpected counts`);
      }
      const delivery = push.simulatedDeliveries[push.simulatedDeliveries.length - 1];
      if (delivery === undefined) throw new Error("push notify recorded no delivery");
      if (delivery.title !== FIXED_PUSH_COPY[event].title || delivery.body !== FIXED_PUSH_COPY[event].body) {
        throw new Error(`push copy for ${event} was not generic`);
      }
      if (
        delivery.data.conversationId !== "conv-smoke-1" ||
        delivery.data.event !== event ||
        delivery.data.route !== "chat"
      ) {
        throw new Error(`push data for ${event} was not chat-routed`);
      }
    }
    if (push.logs.length !== 3) throw new Error("push log provider did not log one line per recipient");
    for (const entry of push.logs) {
      const keys = sortedKeys(entry as unknown as Record<string, unknown>);
      if (keys.join(",") !== "deviceId,event,ownerHash,platform") {
        throw new Error(`push log entry had unexpected fields: ${keys.join(",")}`);
      }
      if (entry.deviceId !== controllerId || entry.platform !== "ios") {
        throw new Error("push notify did not exclude sender or leaked another owner");
      }
      if (!/^[0-9a-f]{8}$/.test(entry.ownerHash)) {
        throw new Error("push log owner hash was not an 8-char hex prefix");
      }
    }
    const pushLogText = JSON.stringify(push.logs);
    const pushDeliveriesText = JSON.stringify(push.simulatedDeliveries);
    for (const forbidden of [
      SECRET_PHONE_TOKEN,
      SECRET_DESKTOP_TOKEN,
      SECRET_OTHER_TOKEN,
      tokenA,
      tokenB,
      SECRET_PROMPT,
      "conv-smoke-1",
      "Cottage",
      "A reply is ready."
    ]) {
      if (pushLogText.includes(forbidden)) {
        throw new Error("push log provider leaked a token, conversation id, copy, or chat text");
      }
    }
    for (const forbidden of [SECRET_PROMPT, SECRET_PHONE_TOKEN, SECRET_DESKTOP_TOKEN, tokenA, tokenB]) {
      if (pushDeliveriesText.includes(forbidden)) {
        throw new Error("push notification payload leaked chat text or a token");
      }
    }
    check(
      "push.notify",
      "bearer auth enforced; sender excluded; fixed generic copy and chat route data used; owner-scoped; log provider records metadata only"
    );

    const deleteResponse = await fetch(push.tokensUrl, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenA}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceId: controllerId,
        platform: "ios",
        token: SECRET_PHONE_TOKEN
      })
    });
    if (deleteResponse.status !== 200) throw new Error("push token deletion failed");
    const afterDelete = await fetch(push.notifyUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        event: "reply_done",
        conversationId: "conv-smoke-1",
        senderDeviceId: hostId
      })
    });
    const afterDeleteBody = (await afterDelete.json()) as { sent?: number };
    if (afterDeleteBody.sent !== 0) {
      throw new Error("deleted push token still received a notification");
    }
    check("push.delete", "deleting a registration through POST/DELETE /push/token stops delivery");

    const relayLogText = relay.logs.join("\n");
    for (const forbidden of [
      SECRET_PROMPT,
      SECRET_PHONE_TOKEN,
      SECRET_DESKTOP_TOKEN,
      SECRET_OTHER_TOKEN,
      tokenA,
      tokenB,
      badToken,
      expiredToken,
      shortLivedToken
    ]) {
      if (relayLogText.includes(forbidden)) {
        throw new Error("relay logs leaked a token or chat plaintext");
      }
    }
    const relayWireText = relay.observedFrames.map((frame) => frame.payload).join("\n");
    if (relayWireText.includes(SECRET_PROMPT)) {
      throw new Error("relay observed prompt plaintext on the wire");
    }
    check(
      "logs.privacy",
      "relay logs exclude JWTs and chat plaintext; wire payloads exclude prompt plaintext"
    );

    return { checks };
  } finally {
    client.disconnect();
    host.close();
    otherHost.close();
    relay.stop();
    push.stop();
    auth.stop();
  }
}

if (import.meta.main) {
  runPhoneControlSmoke((entry) => {
    console.log(`PASS ${entry.name}: ${entry.detail}`);
  })
    .then((result) => {
      console.log(`Phone-control smoke harness passed (${result.checks.length} checks).`);
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "unknown error";
      console.error(`Phone-control smoke harness failed: ${message}`);
      process.exit(1);
    });
}
