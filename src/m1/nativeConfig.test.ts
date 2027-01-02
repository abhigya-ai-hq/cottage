/**
 * Regression guard for the native shell configuration.
 *
 * The Tauri CSP and opener allowlist are static JSON, so a typo or an
 * over-broad entry does not fail the client build. These tests pin the two
 * remote origins the native app needs and the exact script-src policy the
 * WebAssembly runtime requires.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { loadProductionCsp, validateReleaseConfig } from "../../scripts/validate-release-config";

const ROOT = new URL("../../src-tauri/", import.meta.url);

function readJson<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(name, ROOT), "utf8")) as T;
}

interface TauriConfig {
  app: {
    security: {
      csp?: string;
      devCsp?: string;
      headers?: Record<string, unknown>;
    };
  };
}

interface Capability {
  permissions: Array<
    | string
    | {
        identifier: string;
        allow?: Array<{ url?: string; path?: string }>;
      }
  >;
}

function directives(csp: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const part of csp.split(";")) {
    const tokens = part
      .trim()
      .split(/\s+/)
      .filter((token) => token !== "");
    const name = tokens.shift();
    if (name !== undefined) map.set(name, tokens);
  }
  return map;
}

function connectSources(csp: string): string[] {
  return directives(csp).get("connect-src") ?? [];
}

const config = readJson<TauriConfig>("tauri.conf.json");
const prodCsp = config.app.security.csp ?? "";
const devCsp = config.app.security.devCsp ?? "";

test("the production CSP has the exact native M1 HTTP and WebSocket origins", () => {
  const connect = connectSources(prodCsp);
  expect(connect).toEqual([
    "'self'",
    "ipc:",
    "http://ipc.localhost",
    "https://app.cottage.abhigya.ai",
    "https://cottage.abhigya.ai",
    "wss://app.cottage.abhigya.ai"
  ]);
  // No wildcard or retired Tinfoil origins remain in the production shell.
  for (const token of connect) {
    expect(token).not.toContain("*");
    expect(token).not.toContain("tinfoil");
  }
});

test("the dev CSP drops Tinfoil and external wildcards but keeps local servers", () => {
  const connect = connectSources(devCsp);
  for (const token of connect) {
    expect(token).not.toContain("tinfoil");
    if (token.includes("*")) {
      expect(/^(https?|wss?):\/\/(localhost|127\.0\.0\.1):\*$/.test(token)).toBe(true);
    }
  }
  expect(connect).toContain("https://cottage.abhigya.ai");
});

test("the dev CSP keeps the native origins and adds only local dev servers", () => {
  const connect = connectSources(devCsp);
  for (const origin of [
    "https://app.cottage.abhigya.ai",
    "https://cottage.abhigya.ai",
    "wss://app.cottage.abhigya.ai",
    "ipc:",
    "http://ipc.localhost",
    "http://localhost:*",
    "ws://localhost:*",
    "http://127.0.0.1:*",
    "ws://127.0.0.1:*"
  ]) {
    expect(connect).toContain(origin);
  }
  expect(connect).not.toContain("https://*.cottage.ai");
  expect(connect).not.toContain("wss://*.cottage.ai");
});

test("script-src is not loosened beyond the verified WebAssembly allowance", () => {
  const prodScript = directives(prodCsp).get("script-src");
  const devScript = directives(devCsp).get("script-src");
  // The inline theme bootstrap moved into the bundled entry, so production
  // script-src no longer needs `'unsafe-inline'`.
  expect(prodScript).toContain("'self'");
  expect(prodScript).toContain("'wasm-unsafe-eval'");
  expect(prodScript).not.toContain("'unsafe-inline'");
  expect(devScript).toContain("'self'");
  expect(devScript).toContain("'wasm-unsafe-eval'");
  // `'unsafe-eval'` would be a real bypass; only the WASM allowance is proven.
  expect(prodCsp).not.toContain("'unsafe-eval'");
  expect(devCsp).not.toContain("'unsafe-eval'");
  // No bare wildcard or scheme-wide script source.
  expect(prodScript).not.toContain("*");
  expect(prodScript).not.toContain("https:");
  expect(devScript).not.toContain("*");
  expect(devScript).not.toContain("https:");
});

test("COOP and COEP are not configured: the spike does not require them", () => {
  const headers = config.app.security.headers ?? {};
  expect(headers["Cross-Origin-Opener-Policy"]).toBeUndefined();
  expect(headers["Cross-Origin-Embedder-Policy"]).toBeUndefined();
  expect(prodCsp.toLowerCase()).not.toContain("cross-origin-opener-policy");
  expect(prodCsp.toLowerCase()).not.toContain("cross-origin-embedder-policy");
});

test("the hidden window keeps its WebKit renderer awake", () => {
  // WebKit suspends a hidden WKWebView after a few minutes. On reveal, a chat
  // can stay blank until a scroll invalidates the transcript layer. The base
  // window covers iOS; the macOS overlay carries its own window list.
  type WindowConfig = { label?: string; backgroundThrottling?: string };
  const base = readJson<{ app: { windows: WindowConfig[] } }>("tauri.conf.json");
  const macos = readJson<{ app: { windows: WindowConfig[] } }>("tauri.macos.conf.json");
  expect(base.app.windows).toHaveLength(1);
  expect(macos.app.windows).toHaveLength(1);
  expect(base.app.windows[0]?.backgroundThrottling).toBe("disabled");
  expect(macos.app.windows[0]?.backgroundThrottling).toBe("disabled");
});

test("every capability allows opening the deployed app and legal origins", () => {
  for (const name of ["default.json", "mobile-ios.json", "mobile-android.json"]) {
    const capability = readJson<Capability>(`capabilities/${name}`);
    const opener = capability.permissions.find(
      (permission) =>
        typeof permission === "object" && permission.identifier === "opener:allow-open-url"
    );
    expect(opener).toBeDefined();
    const urls =
      typeof opener === "object" && opener !== null
        ? (opener.allow ?? []).map((entry) => entry.url)
        : [];
    expect(urls).toContain("https://app.cottage.abhigya.ai/*");
    expect(urls).toContain("https://cottage.abhigya.ai/*");
    expect(urls).not.toContain("https://*.cottage.ai/*");
    expect(urls).not.toContain("https://*/*");
    expect(urls).not.toContain("*");
  }
});

test("every capability drops broad opener path and reveal scopes", () => {
  for (const name of ["default.json", "mobile-ios.json", "mobile-android.json"]) {
    const capability = readJson<Capability>(`capabilities/${name}`);
    const identifiers = capability.permissions.map((permission) =>
      typeof permission === "string" ? permission : permission.identifier
    );
    expect(identifiers).not.toContain("opener:allow-open-path");
    expect(identifiers).not.toContain("opener:allow-reveal-item-in-dir");
    const serialized = JSON.stringify(capability);
    for (const broad of ["$HOME/**", "$DOCUMENT/**", "$APPLOCALDATA/**", "/Volumes/**"]) {
      expect(serialized).not.toContain(broad);
    }
  }
});

test("Android shared storage is absent from every capability scope", () => {
  const android = readJson<Capability>("capabilities/mobile-android.json");
  expect(JSON.stringify(android)).not.toContain("$DOCUMENT");
  const ios = readJson<Capability>("capabilities/mobile-ios.json");
  expect(JSON.stringify(ios)).not.toContain("$DOCUMENT");
});

test("release config validates exact CSP tokens from the shipped production config", () => {
  const csp = loadProductionCsp();
  for (const origin of ["https://app.cottage.abhigya.ai", "https://cottage.abhigya.ai"]) {
    expect(
      validateReleaseConfig({
        release: true,
        proxyUrl: origin,
        viteProxyUrl: origin,
        productionCsp: csp
      })
    ).toEqual({ release: true, proxyOrigin: origin });
  }
  expect(() =>
    validateReleaseConfig({
      release: true,
      proxyUrl: "https://app.cottage.abhigya.ai.evil.example",
      viteProxyUrl: "https://app.cottage.abhigya.ai.evil.example",
      productionCsp: csp
    })
  ).toThrow(/connect-src/);
  expect(() =>
    validateReleaseConfig({
      release: true,
      proxyUrl: "https://app." + "cottage.ai",
      viteProxyUrl: "https://app." + "cottage.ai",
      productionCsp: csp
    })
  ).toThrow(/connect-src/);
});
