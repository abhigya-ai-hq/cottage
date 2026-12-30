import { expect, test } from "bun:test";
import { reconnectDelayMs } from "./client.js";
import { base64UrlEncode } from "./crypto.js";
import {
  CONTROL_MAX_FRAME_BYTES,
  CONTROL_MAX_PAYLOAD_CHARS,
  ControlProtocolError,
  createControlHandshake,
  createControlSealedPayload,
  normalizeCapabilities,
  parseControlHandshake,
  parseControlSealedPayload,
  parseRelayServerText,
  parseServerMessage,
  serializeControlHandshake,
  serializeHello,
  serializeOutboundFrame
} from "./protocol.js";

test("capabilities normalize missing and partial fields to false", () => {
  expect(normalizeCapabilities(undefined)).toEqual({
    host: false,
    agent: false,
    ssh: false,
    push: false
  });
  expect(normalizeCapabilities({ host: true, ssh: 1, agent: false })).toEqual({
    host: true,
    agent: false,
    ssh: false,
    push: false
  });
});

test("relay server messages validate welcome, presence, frame, ack and error", () => {
  expect(
    parseServerMessage({
      type: "welcome",
      v: 1,
      deviceId: "self",
      online: [{ deviceId: "host-1", capabilities: { host: true, agent: true } }]
    })
  ).toEqual({
    type: "welcome",
    v: 1,
    deviceId: "self",
    online: [
      {
        deviceId: "host-1",
        capabilities: { host: true, agent: true, ssh: false, push: false }
      }
    ]
  });
  expect(
    parseServerMessage({
      type: "presence",
      deviceId: "host-1",
      online: false,
      capabilities: { push: true }
    })
  ).toEqual({
    type: "presence",
    deviceId: "host-1",
    online: false,
    capabilities: { host: false, agent: false, ssh: false, push: true }
  });
  expect(parseServerMessage({ type: "frame", from: "peer", id: "f1", payload: "aGVsbG8" })).toEqual(
    {
      type: "frame",
      from: "peer",
      id: "f1",
      payload: "aGVsbG8"
    }
  );
  expect(parseServerMessage({ type: "frame.ack", id: "f1", ok: true })).toEqual({
    type: "frame.ack",
    id: "f1",
    ok: true
  });
  expect(parseServerMessage({ type: "frame.ack", id: "f1", ok: false, reason: "offline" })).toEqual(
    {
      type: "frame.ack",
      id: "f1",
      ok: false,
      reason: "offline"
    }
  );
  expect(parseServerMessage({ type: "error", code: "bad_message" })).toEqual({
    type: "error",
    code: "bad_message"
  });

  const invalid: unknown[] = [
    null,
    {},
    { type: "welcome", v: 2, deviceId: "self", online: [] },
    { type: "welcome", v: 1, deviceId: "", online: [] },
    { type: "welcome", v: 1, deviceId: "self", online: [{ deviceId: "" }] },
    { type: "presence", deviceId: "x", online: "yes", capabilities: {} },
    { type: "frame", from: "peer", id: "", payload: "aGVsbG8" },
    { type: "frame", from: "peer", id: "f1", payload: "not base64url!" },
    { type: "frame", from: "peer", id: "f1", payload: "a".repeat(CONTROL_MAX_PAYLOAD_CHARS + 1) },
    { type: "frame.ack", id: "f1", ok: "true" },
    { type: "error", code: "" },
    { type: "unknown" }
  ];
  for (const raw of invalid) {
    expect(parseServerMessage(raw)).toBeNull();
  }
});

test("relay text parsing enforces the 524288-byte frame limit", () => {
  const ok = JSON.stringify({ type: "error", code: "bad_message" });
  expect(parseRelayServerText(ok)).toEqual({ type: "error", code: "bad_message" });
  expect(parseRelayServerText("not json")).toBeNull();
  expect(parseRelayServerText(123)).toBeNull();
  const padded = JSON.stringify({
    type: "error",
    code: "bad_message",
    extra: "x".repeat(CONTROL_MAX_FRAME_BYTES)
  });
  expect(padded.length > CONTROL_MAX_FRAME_BYTES).toBe(true);
  expect(parseRelayServerText(padded)).toBeNull();
});

test("outbound frame serialization enforces payload and frame limits", () => {
  const ok = serializeOutboundFrame({
    type: "frame",
    id: "frame-1",
    to: "host-1",
    payload: "aGVsbG8"
  });
  expect(JSON.parse(ok)).toEqual({
    type: "frame",
    id: "frame-1",
    to: "host-1",
    payload: "aGVsbG8"
  });

  expect(() =>
    serializeOutboundFrame({
      type: "frame",
      id: "frame-1",
      to: "host-1",
      payload: "a".repeat(CONTROL_MAX_PAYLOAD_CHARS + 1)
    })
  ).toThrow(ControlProtocolError);
  try {
    serializeOutboundFrame({
      type: "frame",
      id: "frame-1",
      to: "host-1",
      payload: "a".repeat(CONTROL_MAX_PAYLOAD_CHARS + 1)
    });
  } catch (error) {
    expect((error as ControlProtocolError).code).toBe("payload_too_large");
  }

  const hello = serializeHello({
    type: "hello",
    v: 1,
    role: "device",
    deviceId: "web-1",
    token: "jwt-token",
    capabilities: { host: false, agent: false, ssh: false, push: false }
  });
  expect(JSON.parse(hello)).toEqual({
    type: "hello",
    v: 1,
    role: "device",
    deviceId: "web-1",
    token: "jwt-token",
    capabilities: { host: false, agent: false, ssh: false, push: false }
  });

  expect(() =>
    serializeHello({
      type: "hello",
      v: 1,
      role: "device",
      deviceId: "web-1",
      token: "x".repeat(8192),
      capabilities: { host: false, agent: false, ssh: false, push: false }
    })
  ).toThrow(ControlProtocolError);
});

test("handshake serialization matches the exact wire fields and order", () => {
  const ephemeralPublicKey = new Uint8Array(32).fill(1);
  const message = createControlHandshake("hs1", "controller", "host", ephemeralPublicKey);
  const expectedEphemeral = base64UrlEncode(ephemeralPublicKey);
  expect(expectedEphemeral).toHaveLength(43);
  expect(message).toEqual({
    t: "hs1",
    v: 1,
    from: "controller",
    to: "host",
    ephemeral: expectedEphemeral
  });
  expect(serializeControlHandshake(message)).toBe(
    `{"t":"hs1","v":1,"from":"controller","to":"host","ephemeral":"${expectedEphemeral}"}`
  );
  const parsed = parseControlHandshake(message);
  expect(parsed).not.toBeNull();
  expect(parsed?.t).toBe("hs1");
  expect(parsed?.from).toBe("controller");
  expect(parsed?.to).toBe("host");
  expect(parsed?.ephemeral).toEqual(ephemeralPublicKey);

  const hs2 = createControlHandshake("hs2", "host", "controller", ephemeralPublicKey);
  expect(serializeControlHandshake(hs2)).toStartWith(
    '{"t":"hs2","v":1,"from":"host","to":"controller","ephemeral":"'
  );

  const invalid: unknown[] = [
    null,
    { ...message, v: 2 },
    { ...message, t: "hs3" },
    { ...message, from: "" },
    { ...message, to: "x".repeat(101) },
    { ...message, ephemeral: "short" },
    { ...message, ephemeral: "A".repeat(42) },
    { ...message, ephemeral: `${"A".repeat(42)}B` }
  ];
  for (const raw of invalid) {
    expect(parseControlHandshake(raw)).toBeNull();
  }
});

test("sealed payload envelope validates nonce and ciphertext lengths", () => {
  const nonce = new Uint8Array(12).fill(0xaa);
  const ciphertext = new Uint8Array(16 + 5).fill(0xbb);
  const payload = createControlSealedPayload(nonce, ciphertext);
  expect(payload).toEqual({
    t: "msg",
    v: 1,
    n: base64UrlEncode(nonce),
    c: base64UrlEncode(ciphertext)
  });
  const parsed = parseControlSealedPayload(payload);
  expect(parsed?.nonce).toEqual(nonce);
  expect(parsed?.ciphertext).toEqual(ciphertext);

  expect(() => createControlSealedPayload(new Uint8Array(11), ciphertext)).toThrow(
    ControlProtocolError
  );
  expect(() => createControlSealedPayload(nonce, new Uint8Array(15))).toThrow(ControlProtocolError);
  expect(parseControlSealedPayload({ t: "msg", v: 2, n: payload.n, c: payload.c })).toBeNull();
  expect(parseControlSealedPayload({ t: "msg", v: 1, n: "bad", c: payload.c })).toBeNull();
  expect(parseControlSealedPayload({ t: "msg", v: 1, n: payload.n, c: "AAAA" })).toBeNull();
});

test("reconnect backoff stays jittered within 1s..30s", () => {
  for (let attempt = 0; attempt <= 8; attempt += 1) {
    for (const sample of [0, 0.25, 0.5, 0.75, 1]) {
      const delay = reconnectDelayMs(attempt, () => sample);
      expect(delay).toBeGreaterThanOrEqual(1000);
      expect(delay).toBeLessThanOrEqual(30000);
    }
  }
  expect(reconnectDelayMs(0, () => 0)).toBe(1000);
  expect(reconnectDelayMs(0, () => 1)).toBe(1000);
  expect(reconnectDelayMs(1, () => 0)).toBe(1000);
  expect(reconnectDelayMs(1, () => 1)).toBe(2000);
  expect(reconnectDelayMs(2, () => 0)).toBe(2000);
  expect(reconnectDelayMs(2, () => 1)).toBe(4000);
  expect(reconnectDelayMs(5, () => 1)).toBe(30000);
  expect(reconnectDelayMs(6, () => 1)).toBe(30000);
  expect(reconnectDelayMs(6, () => 0)).toBe(15000);
  expect(reconnectDelayMs(-3, () => 1)).toBe(1000);
});
