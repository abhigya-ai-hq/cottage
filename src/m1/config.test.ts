import { expect, test } from "bun:test";
import {
  M1_CHAT_TIMEOUT_MS,
  M1_CHAT_TIMEOUT_OVERRIDE_MS,
  M1_DEV_ROOT,
  M1_MAX_OUTPUT_TOKENS,
  M1_MAX_SEND_OUTPUT_TOKENS,
  M1_OUTPUT_TOKENS_CEILING,
  M1_REPLY_OUTPUT_TOKENS,
  M1_RELAY_CONFIG_ERROR,
  M1_RELAY_TARGETS,
  M1_RELAY_WS_URL,
  M1_TIMEOUT_FLOOR_MS,
  M1_TIMEOUT_TOKENS_PER_SECOND,
  capOutputTokens,
  chatTimeoutMs,
  chatTimeoutOverride,
  clampOutputTokens,
  configuredDevRoot,
  envelopeUrls,
  maxOutputTokens,
  m1EnvelopeReady,
  m1Enabled,
  m1ProxyReady,
  m1RelayReady,
  m1RelaysReady,
  relayTargets,
  sendTimeoutMs
} from "./config";

test("the build's output cap defaults to 4096 and accepts a build-time override", () => {
  // The exported constant reads the build-time env; assert the fallback only
  // when the shell running the tests has not set an override.
  if (!import.meta.env.VITE_M1_MAX_OUTPUT_TOKENS) {
    expect(M1_MAX_OUTPUT_TOKENS).toBe(4096);
  }
  expect(M1_REPLY_OUTPUT_TOKENS).toBe(8192);
  expect(maxOutputTokens(undefined)).toBe(4096);
  expect(maxOutputTokens("")).toBe(4096);
  expect(maxOutputTokens(" 8192 ")).toBe(8192);
});

test("the dev attestation root is gated to development builds and ignored in production", () => {
  const root = "JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0";
  expect(configuredDevRoot(root, { production: true, dev: false })).toBeNull();
  // A production build ignores the env even if a dev flag was somehow set.
  expect(configuredDevRoot(root, { production: true, dev: true })).toBeNull();
  expect(configuredDevRoot(root, { production: false, dev: true })).toBe(root);
  expect(configuredDevRoot(`  ${root}  `, { production: false, dev: true })).toBe(root);
  expect(configuredDevRoot(root, { production: false, dev: false })).toBeNull();
  expect(configuredDevRoot(undefined, { production: false, dev: true })).toBeNull();
  expect(configuredDevRoot("   ", { production: false, dev: true })).toBeNull();
  // The bun test harness is not a Vite dev build, so the exported root is null.
  expect(M1_DEV_ROOT).toBeNull();
});

test("the output token budget clamps digit-only values and falls back otherwise", () => {
  expect(maxOutputTokens("1")).toBe(256);
  expect(maxOutputTokens("256")).toBe(256);
  expect(maxOutputTokens("4096")).toBe(4096);
  expect(maxOutputTokens("16384")).toBe(16384);
  expect(maxOutputTokens("20000")).toBe(16384);
  expect(maxOutputTokens("4096.5")).toBe(4096);
  expect(maxOutputTokens("-1")).toBe(4096);
  expect(maxOutputTokens("lots")).toBe(4096);
});

test("one clamp and one cap serve both the build cap and the reply budget", () => {
  // The range the client accepts, shared by `maxOutputTokens` and the reply
  // budget so neither can escape it.
  expect(clampOutputTokens(0)).toBe(256);
  expect(clampOutputTokens(255)).toBe(256);
  expect(clampOutputTokens(256)).toBe(256);
  expect(clampOutputTokens(8192)).toBe(8192);
  expect(clampOutputTokens(16384)).toBe(16384);
  expect(clampOutputTokens(16385)).toBe(16384);
  expect(clampOutputTokens(Number.NaN)).toBe(256);

  // A build cap narrows a per-send budget, never widens it, and is itself
  // clamped: this is the branch a configured build takes on every send.
  expect(capOutputTokens(8192, null)).toBe(8192);
  expect(capOutputTokens(8192, 2048)).toBe(2048);
  expect(capOutputTokens(1024, 2048)).toBe(1024);
  expect(capOutputTokens(8192, 1)).toBe(256);
  expect(capOutputTokens(8192, 1_000_000)).toBe(8192);
  expect(capOutputTokens(100, null)).toBe(256);
});

test("the output ceiling is null unless the build names one", () => {
  // The test shell sets no build cap, so the ceiling branch is the null one.
  // A configured build is covered by `capOutputTokens` above.
  const configured = (import.meta.env.VITE_M1_MAX_OUTPUT_TOKENS ?? "").trim() !== "";
  expect(M1_OUTPUT_TOKENS_CEILING).toBe(configured ? M1_MAX_OUTPUT_TOKENS : null);
});

test("the send timeout scales with the output budget instead of a fixed minute", () => {
  // The formula is floor + ceil(tokens / rate) seconds, both documented in
  // config.ts. Pin the parts so the comment and the code cannot drift apart.
  expect(M1_TIMEOUT_FLOOR_MS).toBe(45_000);
  expect(M1_TIMEOUT_TOKENS_PER_SECOND).toBe(20);
  expect(chatTimeoutMs(4096)).toBe(45_000 + 204_800);
  expect(chatTimeoutMs(0)).toBe(45_000);

  // A healthy 4,096-token reply is no longer aborted: the budget is minutes,
  // not the old 60 seconds, and it rises with the allowance.
  expect(chatTimeoutMs(4096)).toBeGreaterThan(60_000);
  expect(chatTimeoutMs(1024)).toBeLessThan(chatTimeoutMs(4096));
  expect(chatTimeoutMs(4096)).toBeLessThan(chatTimeoutMs(8192));
  expect(chatTimeoutMs(16384)).toBeGreaterThan(chatTimeoutMs(8192));

  // Junk never produces a negative or non-finite budget.
  expect(chatTimeoutMs(Number.NaN)).toBe(45_000);
  expect(chatTimeoutMs(-4096)).toBe(45_000);
  expect(chatTimeoutMs(4096.5)).toBe(chatTimeoutMs(4097));
});

test("the send deadline is derived from the reply budget", () => {
  // Every send asks for the same budget; a build cap narrows it, and the
  // deadline follows the narrowed value rather than the uncapped constant.
  expect(M1_MAX_SEND_OUTPUT_TOKENS).toBe(
    capOutputTokens(M1_REPLY_OUTPUT_TOKENS, M1_OUTPUT_TOKENS_CEILING)
  );

  if (import.meta.env.VITE_M1_CHAT_TIMEOUT_MS) {
    // An override replaces the computed value.
    expect(sendTimeoutMs(1024)).toBe(sendTimeoutMs(8192));
  } else {
    expect(sendTimeoutMs(M1_MAX_SEND_OUTPUT_TOKENS)).toBe(chatTimeoutMs(M1_MAX_SEND_OUTPUT_TOKENS));
    expect(sendTimeoutMs(8192)).toBeGreaterThan(sendTimeoutMs(4096));
    expect(sendTimeoutMs(8192) - sendTimeoutMs(4096)).toBe(204_800);
  }

  // The panel's backstop is the same deadline the send applies.
  expect(M1_CHAT_TIMEOUT_MS).toBe(sendTimeoutMs(M1_MAX_SEND_OUTPUT_TOKENS));
});

test("the send deadline defaults to the formula and allows a build-time override", () => {
  if (!import.meta.env.VITE_M1_CHAT_TIMEOUT_MS) {
    expect(M1_CHAT_TIMEOUT_OVERRIDE_MS).toBeNull();
    expect(sendTimeoutMs(4096)).toBe(chatTimeoutMs(4096));
  } else {
    expect(M1_CHAT_TIMEOUT_OVERRIDE_MS).toBe(M1_CHAT_TIMEOUT_MS);
  }
  expect(M1_CHAT_TIMEOUT_MS).toBeGreaterThanOrEqual(1_000);
});

test("the send timeout override clamps digits and falls back otherwise", () => {
  expect(chatTimeoutOverride(undefined)).toBeNull();
  expect(chatTimeoutOverride("")).toBeNull();
  expect(chatTimeoutOverride("  ")).toBeNull();
  expect(chatTimeoutOverride("250000")).toBe(250_000);
  expect(chatTimeoutOverride(" 300000 ")).toBe(300_000);

  // Clamped into 1-1800 seconds rather than rejecting the build.
  expect(chatTimeoutOverride("1")).toBe(1_000);
  expect(chatTimeoutOverride("0")).toBe(1_000);
  expect(chatTimeoutOverride("9000000")).toBe(1_800_000);

  // Anything that is not digits falls back to the computed budget.
  expect(chatTimeoutOverride("-1")).toBeNull();
  expect(chatTimeoutOverride("250000.5")).toBeNull();
  expect(chatTimeoutOverride("2.5e5")).toBeNull();
  expect(chatTimeoutOverride("soon")).toBeNull();
});

test("M1 is on unless the build sets the flag to something other than true", () => {
  expect(m1Enabled(undefined)).toBe(true);
  expect(m1Enabled("")).toBe(true);
  expect(m1Enabled("true")).toBe(true);
  expect(m1Enabled("TRUE")).toBe(true);
  expect(m1Enabled("1")).toBe(true);
  expect(m1Enabled("false")).toBe(false);
  expect(m1Enabled("0")).toBe(false);
  expect(m1Enabled("on")).toBe(false);
  expect(m1Enabled("yes")).toBe(false);
  expect(m1Enabled("False")).toBe(false);
});

test("dev may use the loopback relay; production requires WSS", () => {
  expect(m1RelayReady(undefined, undefined, false)).toBe(true);
  expect(m1RelayReady("ws://127.0.0.1:4400/", "/relay", false)).toBe(true);
  expect(m1RelayReady("", "", true)).toBe(false);
  expect(m1RelayReady("ws://127.0.0.1:4400/", "/relay", true)).toBe(false);
  expect(m1RelayReady("wss://127.0.0.1:4400/", "/relay", true)).toBe(false);
  expect(m1RelayReady("wss://localhost:4400/", "/relay", true)).toBe(false);
  expect(m1RelayReady("wss://relay.example/", "/relay", true)).toBe(true);
  expect(m1RelayReady("wss://relay.example/", "https://relay.example/", true)).toBe(true);
  expect(m1RelayReady("wss://relay.example/", "http://relay.example/", true)).toBe(false);
  expect(m1RelayReady("wss://relay.example/?token=x", "/relay", true)).toBe(false);
  expect(m1RelayReady("https://relay.example/", "/relay", true)).toBe(false);
});

test("dev builds resolve absent relay lists to relay A + relay B", () => {
  expect(M1_RELAY_WS_URL).toBe("ws://127.0.0.1:4400/");
  expect(M1_RELAY_TARGETS.map((target) => target.wsUrl)).toEqual([
    "ws://127.0.0.1:4400/",
    "ws://127.0.0.1:4410/"
  ]);
  expect(M1_RELAY_TARGETS.map((target) => target.httpUrl)).toEqual(["/relay", "/relay-b"]);
  expect(M1_RELAY_CONFIG_ERROR).toBeNull();
  expect(m1RelayReady(undefined, undefined, false)).toBe(true);
});

test("single relay fallbacks still work", () => {
  expect(relayTargets(undefined, "ws://127.0.0.1:4400/", undefined, "/relay", false)).toEqual([
    { wsUrl: "ws://127.0.0.1:4400/", httpUrl: "/relay", label: "relay-a" }
  ]);
  expect(relayTargets("wss://a.example/", undefined, undefined, "/relay", true)).toEqual([
    { wsUrl: "wss://a.example/", httpUrl: "/relay", label: "relay-a" }
  ]);
});

test("production rejects any loopback or non-wss relay in the list", () => {
  expect(
    m1RelaysReady(
      [
        { wsUrl: "wss://a.example/", httpUrl: "/relay", label: "relay-a" },
        { wsUrl: "wss://b.example/", httpUrl: "/relay-b", label: "relay-b" }
      ],
      true
    )
  ).toBe(true);
  expect(
    m1RelaysReady(
      [
        { wsUrl: "wss://a.example/", httpUrl: "/relay", label: "relay-a" },
        { wsUrl: "ws://b.example/", httpUrl: "/relay-b", label: "relay-b" }
      ],
      true
    )
  ).toBe(false);
  expect(
    m1RelaysReady(
      [
        { wsUrl: "wss://a.example/", httpUrl: "/relay", label: "relay-a" },
        { wsUrl: "wss://127.0.0.1/", httpUrl: "/relay-b", label: "relay-b" }
      ],
      true
    )
  ).toBe(false);
});

test("the envelope defaults to two dev services and accepts the list variable", () => {
  expect(envelopeUrls(undefined, true)).toEqual(["/envelope"]);
  expect(envelopeUrls(undefined, false)).toEqual([
    "http://127.0.0.1:4402",
    "http://127.0.0.1:4412"
  ]);
  expect(envelopeUrls("/envelope, https://envelope.example/", true)).toEqual([
    "/envelope",
    "https://envelope.example"
  ]);
  expect(envelopeUrls("", false)).toEqual(["http://127.0.0.1:4402", "http://127.0.0.1:4412"]);
  expect(envelopeUrls("http://127.0.0.1:4402,http://127.0.0.1:4412", false)).toHaveLength(2);
});

test("production envelope access rejects loopback, credentials and plain HTTP", () => {
  expect(m1EnvelopeReady(undefined, true)).toBe(true);
  expect(m1EnvelopeReady("/envelope", true)).toBe(true);
  expect(m1EnvelopeReady("https://envelope.example", true)).toBe(true);
  expect(m1EnvelopeReady("http://envelope.example", true)).toBe(false);
  expect(m1EnvelopeReady("https://127.0.0.1:4402", true)).toBe(false);
  expect(m1EnvelopeReady("https://user:pass@envelope.example", true)).toBe(false);
  expect(m1EnvelopeReady("https://envelope.example/?token=x", true)).toBe(false);
  expect(m1EnvelopeReady("http://127.0.0.1:4402", false)).toBe(true);
});

test("production requires an explicit usable proxy", () => {
  expect(m1ProxyReady(undefined, true)).toBe(false);
  expect(m1ProxyReady("http://localhost:8080/", true)).toBe(false);
  expect(m1ProxyReady("https://api.example.com/", true)).toBe(true);
  expect(m1ProxyReady("https://user:pass@api.example.com/", true)).toBe(false);
  expect(m1ProxyReady("https://api.example.com/?token=secret", true)).toBe(false);
  expect(m1ProxyReady("not a url", true)).toBe(false);
  expect(m1ProxyReady(undefined, false)).toBe(true);
  expect(m1ProxyReady("http://localhost:8080/", false)).toBe(true);
});
