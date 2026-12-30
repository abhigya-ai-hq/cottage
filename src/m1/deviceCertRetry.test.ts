import { expect, test } from "bun:test";
import { RelayUrl } from "@evolu/common";
import { DeviceCertError } from "@/ports/deviceCert";
import { createDeviceCertStore, ensureDeviceCert, type DeviceCertValueStore } from "./deviceCert";
import { buildRelayUrl } from "./deviceCertUrl";
import { deviceCertTransportDecision } from "./useDeviceCert";
import { fakeDeviceCert } from "./fixtures/deviceCert";

const SECRET = new Uint8Array(32).fill(7);
const OWNER = "AQEBAQEBAQEBAQEBAQEBAQ";
const AT = new Date(1767225600 * 1000);
const wire = ["ws://127.0.0.1:4400/"];
const values = (): DeviceCertValueStore => {
  const map = new Map<string, unknown>();
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value);
    }
  };
};

test("clock skew retries once with server time and does not loop", async () => {
  const seen: number[] = [];
  let code = "none";
  try {
    await ensureDeviceCert({
      userId: "user-a",
      ownerId: OWNER,
      accountSecret: SECRET,
      values: values(),
      now: () => AT,
      port: {
        async mint(request) {
          seen.push(request.issuedAt);
          throw new DeviceCertError("clock-skew", 400, 1767225900);
        }
      }
    });
  } catch (error) {
    code = (error as DeviceCertError).code;
  }
  expect(seen).toEqual([1767225600, 1767225900]);
  expect(code).toBe("clock-skew");
});

test("a clock-skew retry anchors the certificate to the server's clock", async () => {
  const store = values();
  const localSeconds = Math.floor(AT.getTime() / 1000);
  const serverSeconds = localSeconds + 3_600;
  const notAfter = serverSeconds + 86_400;
  let calls = 0;
  const record = await ensureDeviceCert({
    userId: "user-a",
    ownerId: OWNER,
    accountSecret: SECRET,
    values: store,
    now: () => AT,
    port: {
      async mint(request) {
        calls += 1;
        if (calls === 1) throw new DeviceCertError("clock-skew", 400, serverSeconds);
        return {
          cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
          notAfter,
          enforced: true
        };
      }
    }
  });
  expect(calls).toBe(2);
  // `notAfter` is the service's clock; the record carries the same instant on
  // this device's clock so a wrong local clock cannot schedule the refresh.
  expect(record.notAfter).toBe(notAfter);
  expect(record.expiresAtMs).toBe(notAfter * 1000 - (serverSeconds - localSeconds) * 1000);
  const cached = await createDeviceCertStore(store, "user-a").load();
  expect(cached?.expiresAtMs).toBe(record.expiresAtMs);
});

test("a mint that never answers times out instead of holding history closed", async () => {
  let settled = false;
  const started = Date.now();
  let code = "none";
  try {
    await ensureDeviceCert({
      userId: "user-a",
      ownerId: OWNER,
      accountSecret: SECRET,
      values: values(),
      now: () => AT,
      mintTimeoutMs: 25,
      port: {
        mint: () => {
          settled = true;
          return new Promise(() => {});
        }
      }
    });
  } catch (error) {
    code = (error as DeviceCertError).code;
  }
  expect(settled).toBe(true);
  expect(code).toBe("timeout");
  expect(Date.now() - started).toBeLessThan(2_000);
  // Pre-enforcement keeps local history usable on the configured transport;
  // enforced builds withhold until a certificate exists.
  expect(
    deviceCertTransportDecision({
      error: new DeviceCertError("timeout"),
      relayWsUrls: wire,
      enforced: false
    })
  ).toEqual({ relayUrls: [...wire], withheld: false, reason: "" });
  expect(
    deviceCertTransportDecision({
      error: new DeviceCertError("timeout"),
      relayWsUrls: wire,
      enforced: true
    }).withheld
  ).toBe(true);
});

test("appends the cert as one URL segment with no query", () => {
  const cert = "dc1.cGF5bG9hZA.c2ln";
  const prod = buildRelayUrl("wss://relay.example/relay-ws/", cert);
  expect(prod).toBe(`wss://relay.example/relay-ws/${cert}`);
  expect(`${RelayUrl.orThrow(prod)}`).toBe(prod);
  expect(buildRelayUrl("ws://127.0.0.1:4400", cert)).toBe(`ws://127.0.0.1:4400/${cert}`);
  expect(() => buildRelayUrl("ws://127.0.0.1:4400/?ownerId=x", cert)).toThrow(DeviceCertError);
});
