import { expect, test } from "bun:test";
import { resolveControlRelayUrl } from "./controlUrl";

test("production web and native origins resolve to the wss control endpoint", () => {
  expect(resolveControlRelayUrl({ appOrigin: "https://app.cottage.abhigya.ai" })).toBe(
    "wss://app.cottage.abhigya.ai/control/v1"
  );
  expect(
    resolveControlRelayUrl({ appOrigin: "https://app.cottage.abhigya.ai", native: true })
  ).toBe("wss://app.cottage.abhigya.ai/control/v1");
  expect(resolveControlRelayUrl({ appOrigin: "https://app.cottage.abhigya.ai/" })).toBe(
    "wss://app.cottage.abhigya.ai/control/v1"
  );
});

test("loopback http origins resolve to ws and never to a remote insecure host", () => {
  for (const origin of ["http://localhost:3001", "http://127.0.0.1:5173", "http://[::1]:3001"]) {
    expect(resolveControlRelayUrl({ appOrigin: origin })).toBe(
      `${origin.replace(/^http:/, "ws:")}/control/v1`
    );
  }
  expect(resolveControlRelayUrl({ appOrigin: "http://app.cottage.abhigya.ai" })).toBeNull();
});

test("VITE_CONTROL_URL override accepts origin or exact control path and rejects unsafe input", () => {
  expect(
    resolveControlRelayUrl({
      appOrigin: "https://app.cottage.abhigya.ai",
      override: "wss://relay.example.test/control/v1"
    })
  ).toBe("wss://relay.example.test/control/v1");
  expect(
    resolveControlRelayUrl({
      appOrigin: "https://app.cottage.abhigya.ai",
      override: "ws://localhost:4000"
    })
  ).toBe("ws://localhost:4000/control/v1");
  expect(
    resolveControlRelayUrl({
      appOrigin: "https://app.cottage.abhigya.ai",
      override: "ws://127.0.0.1:4000/control/v1"
    })
  ).toBe("ws://127.0.0.1:4000/control/v1");
  expect(
    resolveControlRelayUrl({
      appOrigin: "https://app.cottage.abhigya.ai",
      override: "http://[::1]:4000"
    })
  ).toBe("ws://[::1]:4000/control/v1");
  expect(
    resolveControlRelayUrl({
      appOrigin: "https://app.cottage.abhigya.ai",
      override: "https://relay.example.test"
    })
  ).toBe("wss://relay.example.test/control/v1");

  for (const override of [
    "not a url",
    "ftp://relay.example.test/control/v1",
    "wss://user:pass@relay.example.test/control/v1",
    "wss://relay.example.test/control/v1?token=secret",
    "wss://relay.example.test/control/v1#fragment",
    "wss://relay.example.test/other",
    "wss://relay.example.test/control/v1/",
    "ws://relay.example.test/control/v1",
    "http://relay.example.test/control/v1",
    "ws://localhost.evil.test/control/v1",
    "http://127.0.0.1.evil.test/control/v1"
  ]) {
    expect(
      resolveControlRelayUrl({ appOrigin: "https://app.cottage.abhigya.ai", override })
    ).toBeNull();
  }
});

test("invalid origins are rejected and web may fall back to a same-origin location", () => {
  for (const appOrigin of [
    "",
    "not a url",
    "https://app.cottage.abhigya.ai/path",
    "https://user:pass@app.cottage.abhigya.ai",
    "https://app.cottage.abhigya.ai?x=1",
    "https://app.cottage.abhigya.ai#frag",
    "javascript:alert(1)",
    "wss://app.cottage.abhigya.ai"
  ]) {
    expect(resolveControlRelayUrl({ appOrigin })).toBeNull();
  }

  expect(
    resolveControlRelayUrl({
      appOrigin: "bad origin",
      locationOrigin: "https://app.cottage.abhigya.ai"
    })
  ).toBe("wss://app.cottage.abhigya.ai/control/v1");
  expect(
    resolveControlRelayUrl({
      appOrigin: "bad origin",
      native: true,
      locationOrigin: "https://app.cottage.abhigya.ai"
    })
  ).toBeNull();
});
