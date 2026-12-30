import { expect, test } from "bun:test";
import { DeviceCertError, type DeviceCertRequest } from "@/ports/deviceCert";
import { createWebDeviceCertClient } from "./deviceCert";

const CERT = `dc1.${btoa("payload").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}.c2ln`;
const REQUEST: DeviceCertRequest = {
  ownerId: "owner",
  deviceId: "device",
  devicePublicKey: "device",
  ownerAuthPub: "owner-auth",
  issuedAt: 1767225600,
  ownerProof: "proof",
  deviceProof: "proof"
};

function client(status: number, body: unknown) {
  return createWebDeviceCertClient({
    fetch: async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" }
      })
  });
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "none";
  } catch (error) {
    return (error as DeviceCertError).code;
  }
}

test("maps every body code the contract names", async () => {
  expect(await codeOf(() => client(403, { error: "device_revoked" }).mint(REQUEST))).toBe(
    "device_revoked"
  );
  expect(await codeOf(() => client(403, { error: "owner_not_registered" }).mint(REQUEST))).toBe(
    "owner-not-registered"
  );
  expect(await codeOf(() => client(409, { error: "device_owner_mismatch" }).mint(REQUEST))).toBe(
    "device-owner-mismatch"
  );
  expect(await codeOf(() => client(409, { error: "device_limit" }).mint(REQUEST))).toBe(
    "device-limit"
  );
  expect(await codeOf(() => client(401, {}).mint(REQUEST))).toBe("unauthorized");
  expect(await codeOf(() => client(503, {}).mint(REQUEST))).toBe("server-error");
  const unreadable = createWebDeviceCertClient({
    fetch: async () => new Response("not-json", { status: 403 })
  });
  expect(await codeOf(() => unreadable.mint(REQUEST))).toBe("unavailable");

  let skew: DeviceCertError | null = null;
  try {
    await client(400, { error: "clock_skew", serverTime: 1767225999 }).mint(REQUEST);
  } catch (error) {
    skew = error as DeviceCertError;
  }
  expect(skew?.code).toBe("clock-skew");
  expect(skew?.serverTime).toBe(1767225999);
});

test("returns a validated certificate response", async () => {
  const port = client(200, { cert: CERT, notAfter: 1767312000, enforced: true });
  expect(await port.mint(REQUEST)).toEqual({
    cert: CERT,
    notAfter: 1767312000,
    enforced: true
  });
});
