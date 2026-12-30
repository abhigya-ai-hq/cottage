import { expect, test } from "bun:test";
import {
  DeviceCertError,
  type DeviceCertErrorCode,
  type DeviceCertRequest,
  type DeviceStatusRequest
} from "@/ports/deviceCert";
import { createNativeDeviceCertClient } from "./m1DeviceCert";
import type { NativeInvoke } from "./m1Session";

const CERT = `dc1.${btoa("payload").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}.c2ln`;
const MINT: DeviceCertRequest = {
  ownerId: "owner",
  deviceId: "device",
  devicePublicKey: "device-key",
  ownerAuthPub: "owner-auth",
  issuedAt: 1767225600,
  ownerProof: "owner-proof",
  deviceProof: "device-proof"
};
const STATUS: DeviceStatusRequest = {
  ownerId: "owner",
  deviceId: "device",
  timestamp: 1767225600,
  signature: "signature"
};

function client(outcome: { reply: unknown } | { error: unknown }) {
  const calls: Array<{ command: string; args: unknown }> = [];
  const invoke = (async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
    if ("error" in outcome) throw outcome.error;
    return outcome.reply;
  }) as unknown as NativeInvoke;
  return { calls, port: createNativeDeviceCertClient(invoke) };
}

async function failureOf(run: () => Promise<unknown>): Promise<DeviceCertError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof DeviceCertError) return error;
  }
  throw new Error("expected a DeviceCertError");
}

test("forwards both bodies and validates the replies", async () => {
  const minted = client({ reply: { cert: CERT, notAfter: 1767312000, enforced: true } });
  expect(await minted.port.mint(MINT)).toEqual({
    cert: CERT,
    notAfter: 1767312000,
    enforced: true
  });
  expect(minted.calls).toEqual([{ command: "m1_device_cert", args: { request: MINT } }]);

  const revoked = client({ reply: { revoked: true, revokedAt: "2026-01-01T00:00:00.000Z" } });
  expect(await revoked.port.status(STATUS)).toEqual({
    revoked: true,
    revokedAt: "2026-01-01T00:00:00.000Z"
  });
  expect(revoked.calls).toEqual([{ command: "m1_device_status", args: { request: STATUS } }]);
});

test("maps codes and fails closed on malformed replies", async () => {
  const cases: Array<[unknown, DeviceCertErrorCode, number | undefined]> = [
    ["device_revoked", "device_revoked", 403],
    ["owner-not-registered", "owner-not-registered", 403],
    ["device-owner-mismatch", "device-owner-mismatch", 409],
    ["device-limit", "device-limit", 409],
    ["device_limit", "device-limit", 409],
    ["signed-out", "unauthorized", 401],
    ["rate-limited", "rate-limited", 429],
    ["network", "network", undefined],
    ["invalid-response", "invalid", undefined],
    [new Error("invoke failed"), "unavailable", undefined]
  ];
  for (const [error, code, status] of cases) {
    const failure = await failureOf(() => client({ error }).port.mint(MINT));
    expect([failure.code, failure.status]).toEqual([code, status]);
  }
  const skew = await failureOf(() =>
    client({ error: { code: "clock-skew", serverTime: 1767225601 } }).port.mint(MINT)
  );
  expect([skew.code, skew.status, skew.serverTime]).toEqual(["clock-skew", 400, 1767225601]);

  const statusError = await failureOf(() =>
    client({ error: "device_revoked" }).port.status(STATUS)
  );
  expect([statusError.code, statusError.status]).toEqual(["device_revoked", 403]);
  for (const reply of [
    null,
    { cert: "not-a-cert", notAfter: 1, enforced: true },
    { cert: CERT, notAfter: 0, enforced: true }
  ]) {
    expect((await failureOf(() => client({ reply }).port.mint(MINT))).code).toBe("invalid");
  }
  for (const reply of [null, { revoked: "yes", revokedAt: null }, { revoked: true }]) {
    expect((await failureOf(() => client({ reply }).port.status(STATUS))).code).toBe("invalid");
  }
});
