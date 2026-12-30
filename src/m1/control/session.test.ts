import { expect, test } from "bun:test";
import {
  base64UrlDecode,
  base64UrlEncode,
  controlAad,
  deriveInitiatorControlKeys,
  deriveResponderControlKeys,
  sealControlPayload,
  utf8Encode,
  x25519PublicKey
} from "./crypto.js";
import { createControlSealedPayload, type ControlSealedPayload } from "./protocol.js";
import { ControlSecureChannel, ControlSessionError } from "./session.js";

const INITIATOR = "controller-device";
const RESPONDER = "host-device";

function nonceSource(): () => Uint8Array {
  let counter = 0;
  return () => {
    counter += 1;
    const nonce = new Uint8Array(12);
    nonce[10] = (counter >> 8) & 0xff;
    nonce[11] = counter & 0xff;
    return nonce;
  };
}

function pairedChannels(): {
  initiator: ControlSecureChannel;
  responder: ControlSecureChannel;
} {
  const initiatorStaticSecret = new Uint8Array(32).fill(0x11);
  const initiatorEphemeralSecret = new Uint8Array(32).fill(0x12);
  const responderStaticSecret = new Uint8Array(32).fill(0x21);
  const responderEphemeralSecret = new Uint8Array(32).fill(0x22);
  const initiatorStaticPublic = x25519PublicKey(initiatorStaticSecret);
  const initiatorEphemeralPublic = x25519PublicKey(initiatorEphemeralSecret);
  const responderStaticPublic = x25519PublicKey(responderStaticSecret);
  const responderEphemeralPublic = x25519PublicKey(responderEphemeralSecret);
  const keys = deriveInitiatorControlKeys({
    initiatorStaticSecret,
    initiatorEphemeralSecret,
    responderStaticPublic,
    responderEphemeralPublic,
    initiatorDeviceId: INITIATOR,
    responderDeviceId: RESPONDER
  });
  const responderKeys = deriveResponderControlKeys({
    responderStaticSecret,
    responderEphemeralSecret,
    initiatorStaticPublic,
    initiatorEphemeralPublic,
    initiatorDeviceId: INITIATOR,
    responderDeviceId: RESPONDER
  });
  expect(keys.keyI2R).toEqual(responderKeys.keyI2R);
  expect(keys.keyR2I).toEqual(responderKeys.keyR2I);
  return {
    initiator: new ControlSecureChannel({
      role: "initiator",
      localDeviceId: INITIATOR,
      peerDeviceId: RESPONDER,
      keys,
      nonce: nonceSource()
    }),
    responder: new ControlSecureChannel({
      role: "responder",
      localDeviceId: RESPONDER,
      peerDeviceId: INITIATOR,
      keys: responderKeys,
      nonce: nonceSource()
    })
  };
}

function exchangeReady(): {
  initiator: ControlSecureChannel;
  responder: ControlSecureChannel;
} {
  const { initiator, responder } = pairedChannels();
  const initReady = initiator.encodeReady();
  const readyAtResponder = responder.open(initReady);
  expect(readyAtResponder).toEqual({ v: 1, seq: 1, kind: "ready" });
  const respReady = responder.encodeReady();
  const readyAtInitiator = initiator.open(respReady);
  expect(readyAtInitiator).toEqual({ v: 1, seq: 1, kind: "ready" });
  expect(initiator.isReady).toBe(true);
  expect(responder.isReady).toBe(true);
  expect(initiator.lastAcceptedSeq).toBe(1);
  expect(responder.lastAcceptedSeq).toBe(1);
  expect(initiator.nextSendSeq).toBe(2);
  expect(responder.nextSendSeq).toBe(2);
  return { initiator, responder };
}

test("ready is seq 1 in each direction and normal traffic waits for both ready", () => {
  const { initiator, responder } = pairedChannels();
  expect(initiator.isReady).toBe(false);
  expect(() => initiator.encodeMessage("sessions.list", {})).toThrow(ControlSessionError);
  expect(initiator.lastAcceptedSeq).toBe(0);

  const initReady = initiator.encodeReady();
  expect(initReady.t).toBe("msg");
  expect(initReady.v).toBe(1);

  // Responder has sent its ready but has not yet seen the initiator's ready.
  const respReady = responder.encodeReady();
  expect(() => responder.encodeMessage("session.event", {})).toThrow(ControlSessionError);

  expect(responder.open(initReady)).toEqual({ v: 1, seq: 1, kind: "ready" });
  expect(initiator.open(respReady)).toEqual({ v: 1, seq: 1, kind: "ready" });
  expect(initiator.isReady).toBe(true);
  expect(responder.isReady).toBe(true);
  expect(() => initiator.encodeReady()).toThrow(ControlSessionError);
  expect(() => responder.encodeReady()).toThrow(ControlSessionError);
});

test("messages encrypt with directional keys, incrementing seq, and AAD", () => {
  const { initiator, responder } = exchangeReady();
  const request = initiator.encodeMessage(
    "session.prompt",
    { conversationId: "conv-1", text: "hello" },
    "req-1"
  );
  const openedRequest = responder.open(request);
  expect(openedRequest).toEqual({
    v: 1,
    seq: 2,
    kind: "session.prompt",
    requestId: "req-1",
    conversationId: "conv-1",
    text: "hello"
  });
  expect(responder.lastAcceptedSeq).toBe(2);
  expect(initiator.nextSendSeq).toBe(3);

  const reply = responder.encodeMessage("reply", { ok: true, result: { accepted: true } }, "req-1");
  expect(initiator.open(reply)).toEqual({
    v: 1,
    seq: 2,
    kind: "reply",
    requestId: "req-1",
    ok: true,
    result: { accepted: true }
  });
  expect(initiator.lastAcceptedSeq).toBe(2);
  expect(responder.nextSendSeq).toBe(3);
});

test("reserved payload fields are rejected and never override transport fields", () => {
  const { initiator } = exchangeReady();
  for (const key of ["v", "seq", "kind", "requestId"]) {
    expect(() => initiator.encodeMessage("session.event", { [key]: "x" })).toThrow(
      ControlSessionError
    );
  }
});

test("reply message and unsolicited event round-trip with sequential seq", () => {
  const { initiator, responder } = exchangeReady();
  const request = initiator.encodeMessage(
    "session.prompt",
    { conversationId: "conv-1", text: "hi" },
    "req-1"
  );
  expect(responder.open(request).seq).toBe(2);

  const reply = responder.encodeMessage("reply", { ok: true, result: { accepted: true } }, "req-1");
  expect(initiator.open(reply)).toEqual({
    v: 1,
    seq: 2,
    kind: "reply",
    requestId: "req-1",
    ok: true,
    result: { accepted: true }
  });

  const event = responder.encodeMessage("session.event", {
    conversationId: "conv-1",
    event: { type: "text_delta", text: "hi" }
  });
  expect(initiator.open(event) as unknown).toEqual({
    v: 1,
    seq: 3,
    kind: "session.event",
    conversationId: "conv-1",
    event: { type: "text_delta", text: "hi" }
  });
  expect(responder.nextSendSeq).toBe(4);
  expect(initiator.lastAcceptedSeq).toBe(3);
});

test("replayed messages are rejected without advancing state", () => {
  const { initiator, responder } = exchangeReady();
  const first = initiator.encodeMessage("session.event", { n: 1 });
  expect(responder.open(first).seq).toBe(2);
  expect(() => responder.open(first)).toThrow(ControlSessionError);
  expect(responder.lastAcceptedSeq).toBe(2);

  const second = initiator.encodeMessage("session.event", { n: 2 });
  expect(responder.open(second).seq).toBe(3);
  expect(() => responder.open(first)).toThrow(ControlSessionError);
  expect(() => responder.open(second)).toThrow(ControlSessionError);
  expect(responder.lastAcceptedSeq).toBe(3);
});

test("tampered ciphertext or nonce fails authentication without advancing state", () => {
  const { initiator, responder } = exchangeReady();
  const sealed = initiator.encodeMessage("session.event", { n: 1 });

  const ciphertextBytes = base64UrlDecode(sealed.c);
  ciphertextBytes[ciphertextBytes.length - 1] ^= 0xff;
  const tamperedC = base64UrlEncode(ciphertextBytes);
  expect(() => responder.open({ ...sealed, c: tamperedC } satisfies ControlSealedPayload)).toThrow(
    ControlSessionError
  );
  expect(responder.lastAcceptedSeq).toBe(1);

  const nonceBytes = base64UrlDecode(sealed.n);
  nonceBytes[0] ^= 0x01;
  expect(() =>
    responder.open({ ...sealed, n: base64UrlEncode(nonceBytes) } satisfies ControlSealedPayload)
  ).toThrow(ControlSessionError);
  expect(responder.lastAcceptedSeq).toBe(1);

  // The genuine message still opens after rejected tampering.
  expect(responder.open(sealed).seq).toBe(2);
});

test("wrong direction key and wrong AAD peer are rejected", () => {
  const { initiator, responder } = exchangeReady();
  // Opening our own outbound payload on the same channel uses the wrong key and AAD.
  const outbound = initiator.encodeMessage("session.event", { n: 1 });
  expect(() => initiator.open(outbound)).toThrow(ControlSessionError);
  expect(initiator.lastAcceptedSeq).toBe(1);

  // A message sealed with initiator->responder key but wrong AAD sender fails.
  const keys = deriveInitiatorControlKeys({
    initiatorStaticSecret: new Uint8Array(32).fill(0x11),
    initiatorEphemeralSecret: new Uint8Array(32).fill(0x12),
    responderStaticPublic: x25519PublicKey(new Uint8Array(32).fill(0x21)),
    responderEphemeralPublic: x25519PublicKey(new Uint8Array(32).fill(0x22)),
    initiatorDeviceId: INITIATOR,
    responderDeviceId: RESPONDER
  });
  const inner = new TextEncoder().encode('{"v":1,"seq":2,"kind":"session.event"}');
  const nonce = new Uint8Array(12).fill(3);
  const ciphertext = sealControlPayload({
    key: keys.keyI2R,
    nonce,
    senderDeviceId: "someone-else",
    receiverDeviceId: RESPONDER,
    seq: 2,
    plaintext: inner
  });
  expect(() => responder.open(createControlSealedPayload(nonce, ciphertext))).toThrow(
    ControlSessionError
  );
  expect(responder.lastAcceptedSeq).toBe(1);
  expect(new TextDecoder().decode(controlAad(INITIATOR, RESPONDER, 2))).toContain("|2");
});

test("out-of-order messages are rejected until the expected seq arrives", () => {
  const { initiator, responder } = exchangeReady();
  const seq2 = initiator.encodeMessage("session.event", { n: 2 });
  const seq3 = initiator.encodeMessage("session.event", { n: 3 });
  const seq4 = initiator.encodeMessage("session.event", { n: 4 });

  // seq3 and seq4 skip seq2; both fail, and seq2 still opens afterwards.
  expect(() => responder.open(seq3)).toThrow(ControlSessionError);
  expect(() => responder.open(seq4)).toThrow(ControlSessionError);
  expect(responder.lastAcceptedSeq).toBe(1);
  expect(responder.open(seq2).seq).toBe(2);
  expect(responder.open(seq3).seq).toBe(3);
  expect(responder.open(seq4).seq).toBe(4);
});

test("first message must be ready and duplicate ready is rejected", () => {
  const { initiator, responder } = pairedChannels();
  const keys = deriveInitiatorControlKeys({
    initiatorStaticSecret: new Uint8Array(32).fill(0x11),
    initiatorEphemeralSecret: new Uint8Array(32).fill(0x12),
    responderStaticPublic: x25519PublicKey(new Uint8Array(32).fill(0x21)),
    responderEphemeralPublic: x25519PublicKey(new Uint8Array(32).fill(0x22)),
    initiatorDeviceId: INITIATOR,
    responderDeviceId: RESPONDER
  });

  // Craft a valid ciphertext whose plaintext is a non-ready first message at seq 1.
  const inner = utf8Encode('{"v":1,"seq":1,"kind":"session.event"}');
  const nonce = new Uint8Array(12).fill(9);
  const ciphertext = sealControlPayload({
    key: keys.keyI2R,
    nonce,
    senderDeviceId: INITIATOR,
    receiverDeviceId: RESPONDER,
    seq: 1,
    plaintext: inner
  });
  expect(() => responder.open(createControlSealedPayload(nonce, ciphertext))).toThrow(
    ControlSessionError
  );
  expect(responder.lastAcceptedSeq).toBe(0);
  expect(responder.readyReceived).toBe(false);

  // Genuine exchange still succeeds afterwards.
  const initReady = initiator.encodeReady();
  expect(responder.open(initReady).kind).toBe("ready");
  const respReady = responder.encodeReady();
  expect(initiator.open(respReady).kind).toBe("ready");

  // A ready message with seq 2 is a protocol violation and does not advance seq.
  const dupNonce = new Uint8Array(12).fill(10);
  const dupInner = utf8Encode('{"v":1,"seq":2,"kind":"ready"}');
  const dupCipher = sealControlPayload({
    key: keys.keyI2R,
    nonce: dupNonce,
    senderDeviceId: INITIATOR,
    receiverDeviceId: RESPONDER,
    seq: 2,
    plaintext: dupInner
  });
  expect(() => responder.open(createControlSealedPayload(dupNonce, dupCipher))).toThrow(
    ControlSessionError
  );
  expect(responder.lastAcceptedSeq).toBe(1);
});

test("malformed sealed envelopes are rejected", () => {
  const { responder } = pairedChannels();
  expect(() => responder.open(null)).toThrow(ControlSessionError);
  expect(() => responder.open({ t: "msg", v: 2, n: "x", c: "y" })).toThrow(ControlSessionError);
  expect(() => responder.open({ t: "msg", v: 1, n: "AAAA", c: "AAAA" })).toThrow(
    ControlSessionError
  );
  expect(() => responder.open({ t: "msg", v: 1, n: "AAAAAAAAAAAAAAAA", c: "AA" })).toThrow(
    ControlSessionError
  );
  expect(responder.lastAcceptedSeq).toBe(0);
});
