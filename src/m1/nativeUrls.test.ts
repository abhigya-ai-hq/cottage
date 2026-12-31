import { expect, test } from "bun:test";
import {
  isAbsoluteServiceUrl,
  isNativeWebview,
  joinOriginPath,
  resolveRelayTargets,
  resolveRelayWsUrl,
  resolveServiceUrl,
  resolveServiceUrls
} from "./nativeUrls";
import type { RelayTarget } from "./config";
import { loadProductionCsp, parseConnectSrcTokens } from "../../scripts/validate-release-config";

const ORIGIN = "https://app.cottage.abhigya.ai";

test("web keeps relative M1 service paths relative", () => {
  expect(resolveServiceUrl("/envelope", ORIGIN, false)).toBe("/envelope");
  expect(resolveServiceUrl("/relay", ORIGIN, false)).toBe("/relay");
  expect(resolveServiceUrl("envelope", ORIGIN, false)).toBe("envelope");
  expect(resolveServiceUrls(["/envelope", "/relay-b"], ORIGIN, false)).toEqual([
    "/envelope",
    "/relay-b"
  ]);
});

test("native resolves relative M1 service paths against the app origin", () => {
  expect(resolveServiceUrl("/envelope", ORIGIN, true)).toBe(
    "https://app.cottage.abhigya.ai/envelope"
  );
  expect(resolveServiceUrl("/relay", ORIGIN, true)).toBe("https://app.cottage.abhigya.ai/relay");
  expect(resolveServiceUrl("envelope", ORIGIN, true)).toBe(
    "https://app.cottage.abhigya.ai/envelope"
  );
  expect(resolveServiceUrls(["/envelope", "/env-b"], ORIGIN, true)).toEqual([
    "https://app.cottage.abhigya.ai/envelope",
    "https://app.cottage.abhigya.ai/env-b"
  ]);
});

test("absolute service URLs stay absolute on both platforms", () => {
  for (const native of [false, true]) {
    expect(resolveServiceUrl("https://envelope.example/base", ORIGIN, native)).toBe(
      "https://envelope.example/base"
    );
    expect(resolveServiceUrl("wss://relay.example/relay-ws/", ORIGIN, native)).toBe(
      "wss://relay.example/relay-ws/"
    );
    expect(resolveServiceUrl("http://127.0.0.1:4402", ORIGIN, native)).toBe(
      "http://127.0.0.1:4402"
    );
  }
});

test("joining never produces a double slash", () => {
  expect(joinOriginPath("https://app.cottage.abhigya.ai/", "/envelope")).toBe(
    "https://app.cottage.abhigya.ai/envelope"
  );
  expect(joinOriginPath("https://app.cottage.abhigya.ai", "envelope")).toBe(
    "https://app.cottage.abhigya.ai/envelope"
  );
  expect(joinOriginPath("https://app.cottage.abhigya.ai///", "///envelope/")).toBe(
    "https://app.cottage.abhigya.ai/envelope/"
  );
  expect(resolveServiceUrl("/envelope/", "https://app.cottage.abhigya.ai/", true)).toBe(
    "https://app.cottage.abhigya.ai/envelope/"
  );
  expect(resolveServiceUrl("/envelope", ORIGIN, true)).not.toContain("//envelope");
});

test("relative relay WebSocket paths adopt the WS scheme", () => {
  expect(resolveRelayWsUrl("/relay-ws/", ORIGIN, true)).toBe(
    "wss://app.cottage.abhigya.ai/relay-ws/"
  );
  expect(resolveRelayWsUrl("/relay-ws/", "http://localhost:5173", true)).toBe(
    "ws://localhost:5173/relay-ws/"
  );
  expect(resolveRelayWsUrl("/relay-ws/", ORIGIN, false)).toBe("/relay-ws/");
  expect(resolveRelayWsUrl("wss://relay.example/", ORIGIN, true)).toBe("wss://relay.example/");
});

test("relay targets resolve the HTTP sidecar and keep labels", () => {
  const targets: RelayTarget[] = [
    { wsUrl: "wss://app.cottage.abhigya.ai/relay-ws/", httpUrl: "/relay", label: "relay-a" },
    { wsUrl: "wss://app.cottage.abhigya.ai/relay-ws-b/", httpUrl: "/relay-b", label: "relay-b" }
  ];
  expect(resolveRelayTargets(targets, ORIGIN, true)).toEqual([
    {
      wsUrl: "wss://app.cottage.abhigya.ai/relay-ws/",
      httpUrl: "https://app.cottage.abhigya.ai/relay",
      label: "relay-a"
    },
    {
      wsUrl: "wss://app.cottage.abhigya.ai/relay-ws-b/",
      httpUrl: "https://app.cottage.abhigya.ai/relay-b",
      label: "relay-b"
    }
  ]);
  // The web is unchanged and the input array is not mutated.
  expect(resolveRelayTargets(targets, ORIGIN, false)).toEqual(targets);
  expect(targets[0]!.httpUrl).toBe("/relay");
});

test("service URL detection distinguishes schemes from paths", () => {
  expect(isAbsoluteServiceUrl("https://app.cottage.abhigya.ai/envelope")).toBe(true);
  expect(isAbsoluteServiceUrl("wss://app.cottage.abhigya.ai/relay-ws/")).toBe(true);
  expect(isAbsoluteServiceUrl("ipc://localhost/ping")).toBe(true);
  expect(isAbsoluteServiceUrl("/envelope")).toBe(false);
  expect(isAbsoluteServiceUrl("envelope")).toBe(false);
  expect(isAbsoluteServiceUrl("//app.cottage.abhigya.ai/envelope")).toBe(false);
  expect(resolveServiceUrl("//app.cottage.abhigya.ai/envelope", ORIGIN, true)).toBe(
    "//app.cottage.abhigya.ai/envelope"
  );
});

test("native detection uses Tauri markers and webview origins only", () => {
  expect(isNativeWebview(undefined)).toBe(false);
  expect(isNativeWebview({})).toBe(false);
  expect(
    isNativeWebview({ location: { protocol: "https:", hostname: "app.cottage.abhigya.ai" } })
  ).toBe(false);
  expect(isNativeWebview({ isTauri: true })).toBe(true);
  expect(isNativeWebview({ __TAURI_INTERNALS__: {} })).toBe(true);
  expect(isNativeWebview({ location: { protocol: "tauri:", hostname: "localhost" } })).toBe(true);
  expect(isNativeWebview({ location: { protocol: "http:", hostname: "tauri.localhost" } })).toBe(
    true
  );
});

test("native brand origins resolve to exact production CSP connect tokens", () => {
  const tokens = parseConnectSrcTokens(loadProductionCsp());
  const httpOrigin = new URL(resolveServiceUrl("/relay", ORIGIN, true)).origin;
  const wsOrigin = new URL(resolveRelayWsUrl("/relay-ws/", ORIGIN, true)).origin;
  expect(tokens).toContain(httpOrigin);
  expect(tokens).toContain(wsOrigin);
  expect(tokens).toContain("https://cottage.abhigya.ai");
  for (const token of tokens) {
    expect(token).not.toContain("*");
    expect(token).not.toContain("tinfoil");
  }
});
