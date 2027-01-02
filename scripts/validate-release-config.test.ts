import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import viteConfig from "../vite.config.ts";
import {
  ReleaseConfigError,
  cspAllowsExactOrigin,
  loadProductionCsp,
  parseConnectSrcTokens,
  validateReleaseConfig,
  validateReleaseConfigFromEnv,
  validateReleaseProxyOrigin
} from "./validate-release-config.ts";

const CSP =
  "default-src 'self'; connect-src 'self' ipc: http://ipc.localhost https://app.cottage.abhigya.ai https://cottage.abhigya.ai https://proxy.cottage.ai wss://app.cottage.abhigya.ai; script-src 'self'";

const ORIGINAL_ENV = {
  COTTAGE_RELEASE_BUILD: process.env.COTTAGE_RELEASE_BUILD,
  COTTAGE_PROXY_URL: process.env.COTTAGE_PROXY_URL,
  VITE_PROXY_URL: process.env.VITE_PROXY_URL,
  COTTAGE_TINYASR: process.env.COTTAGE_TINYASR
};

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("parses connect-src as whitespace tokens without substring matching", () => {
  expect(parseConnectSrcTokens(CSP)).toEqual([
    "'self'",
    "ipc:",
    "http://ipc.localhost",
    "https://app.cottage.abhigya.ai",
    "https://cottage.abhigya.ai",
    "https://proxy.cottage.ai",
    "wss://app.cottage.abhigya.ai"
  ]);
  expect(cspAllowsExactOrigin(CSP, "https://proxy.cottage.ai")).toBe(true);
  // Hostname prefixes, paths, and lookalike tokens are not exact origins.
  expect(cspAllowsExactOrigin(CSP, "https://proxy.cottage.ai:443")).toBe(false);
  expect(cspAllowsExactOrigin(CSP, "https://proxy.cottage.ai.evil.example")).toBe(false);
  expect(cspAllowsExactOrigin(CSP, "https://proxy.cottage.ai/path")).toBe(false);
  expect(() => cspAllowsExactOrigin("default-src 'self'", "https://proxy.cottage.ai")).toThrow(
    /no connect-src/
  );
  // A token embedded in another directive never matches connect-src.
  expect(
    cspAllowsExactOrigin("default-src https://proxy.cottage.ai; connect-src 'self'", "https://proxy.cottage.ai")
  ).toBe(false);
});

test("validates release proxy origins strictly", () => {
  expect(validateReleaseProxyOrigin("https://proxy.cottage.ai/", "proxy")).toBe(
    "https://proxy.cottage.ai"
  );
  expect(validateReleaseProxyOrigin("  https://proxy.cottage.ai  ", "proxy")).toBe(
    "https://proxy.cottage.ai"
  );
  for (const rejected of [
    "",
    "http://proxy.cottage.ai/",
    "https://localhost/",
    "https://app.localhost/",
    "https://127.0.0.1/",
    "https://0.0.0.0/",
    "https://[::1]/",
    "https://[::]/",
    "https://[::ffff:127.0.0.1]/",
    "https://[::ffff:7f00:1]/",
    "https://proxy.cottage.ai/path",
    "https://proxy.cottage.ai/v1/",
    "https://user:pass@proxy.cottage.ai/",
    "https://proxy.cottage.ai/?token=x",
    "https://proxy.cottage.ai/#frag",
    "not a url",
    "https://proxy cottage.ai/"
  ]) {
    expect(() => validateReleaseProxyOrigin(rejected, "proxy"), rejected).toThrow(
      ReleaseConfigError
    );
  }
});

test("release builds require equal proxy variables matching an exact CSP token", () => {
  expect(
    validateReleaseConfig({
      release: false,
      productionCsp: CSP
    })
  ).toEqual({ release: false });

  expect(
    validateReleaseConfig({
      release: true,
      proxyUrl: "https://proxy.cottage.ai/",
      viteProxyUrl: " https://proxy.cottage.ai/ ",
      productionCsp: CSP
    })
  ).toEqual({ release: true, proxyOrigin: "https://proxy.cottage.ai" });

  const cases: Array<[string, Record<string, string | undefined>, RegExp]> = [
    ["missing both", {}, /COTTAGE_PROXY_URL/],
    ["missing COTTAGE_PROXY_URL", { VITE_PROXY_URL: "https://proxy.cottage.ai" }, /COTTAGE_PROXY_URL/],
    ["missing VITE_PROXY_URL", { COTTAGE_PROXY_URL: "https://proxy.cottage.ai" }, /VITE_PROXY_URL/],
    [
      "unequal values",
      {
        COTTAGE_PROXY_URL: "https://proxy.cottage.ai",
        VITE_PROXY_URL: "https://other.cottage.ai"
      },
      /equal/
    ],
    [
      "http URL",
      { COTTAGE_PROXY_URL: "http://proxy.cottage.ai", VITE_PROXY_URL: "http://proxy.cottage.ai" },
      /https/
    ],
    [
      "localhost URL",
      { COTTAGE_PROXY_URL: "https://localhost:8443", VITE_PROXY_URL: "https://localhost:8443" },
      /localhost|loopback/
    ],
    [
      "path URL",
      {
        COTTAGE_PROXY_URL: "https://proxy.cottage.ai/v1",
        VITE_PROXY_URL: "https://proxy.cottage.ai/v1"
      },
      /path/
    ],
    [
      "unlisted CSP origin",
      {
        COTTAGE_PROXY_URL: "https://other.cottage.ai",
        VITE_PROXY_URL: "https://other.cottage.ai"
      },
      /connect-src/
    ]
  ];
  for (const [label, env, message] of cases) {
    expect(
      () =>
        validateReleaseConfig({
          release: true,
          proxyUrl: env.COTTAGE_PROXY_URL,
          viteProxyUrl: env.VITE_PROXY_URL,
          productionCsp: CSP
        }),
      label
    ).toThrow(message);
  }
});

test("readProductionCsp reads the shipped production config and requires exact token", () => {
  const csp = loadProductionCsp();
  expect(parseConnectSrcTokens(csp)).toContain("'self'");
  // The shipped production CSP remains parseable; a fake lookalike is rejected.
  expect(() =>
    validateReleaseConfig({
      release: true,
      proxyUrl: "https://not-in-production-csp.cottage.ai",
      viteProxyUrl: "https://not-in-production-csp.cottage.ai",
      productionCsp: csp
    })
  ).toThrow(/connect-src/);
});

test("loadProductionCsp fails closed when the config or CSP is missing", () => {
  const root = mkdtempSync(join(tmpdir(), "cottage-release-config-"));
  try {
    mkdirSync(join(root, "src-tauri"), { recursive: true });
    writeFileSync(join(root, "src-tauri", "tauri.conf.json"), JSON.stringify({ app: {} }));
    expect(() => loadProductionCsp(root)).toThrow(/CSP is missing/);
    writeFileSync(join(root, "src-tauri", "tauri.conf.json"), "{not json");
    expect(() => loadProductionCsp(root)).toThrow(/cannot read production CSP/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("from-env validation treats non-release builds as unconstrained", () => {
  expect(validateReleaseConfigFromEnv({})).toEqual({ release: false });
  expect(validateReleaseConfigFromEnv({ COTTAGE_RELEASE_BUILD: "0" })).toEqual({
    release: false
  });
  expect(() =>
    validateReleaseConfigFromEnv({
      COTTAGE_RELEASE_BUILD: "1",
      COTTAGE_PROXY_URL: "https://proxy.cottage.ai",
      VITE_PROXY_URL: "https://proxy.cottage.ai"
    })
  ).toThrow(/connect-src/);
});

test("vite.config.ts defines the guarded release flag and validates release env", async () => {
  delete process.env.COTTAGE_RELEASE_BUILD;
  delete process.env.COTTAGE_PROXY_URL;
  delete process.env.VITE_PROXY_URL;
  const config = await (viteConfig as (env: { mode: string; command: string }) => unknown)({
    mode: "production",
    command: "build"
  });
  expect((config as { define: Record<string, unknown> }).define.__COTTAGE_RELEASE_BUILD__).toBe(
    "false"
  );

  process.env.COTTAGE_RELEASE_BUILD = "1";
  expect(() =>
    (viteConfig as (env: { mode: string; command: string }) => unknown)({
      mode: "production",
      command: "build"
    })
  ).toThrow(/COTTAGE_PROXY_URL/);

  process.env.COTTAGE_PROXY_URL = "https://not-in-csp.example";
  process.env.VITE_PROXY_URL = "https://not-in-csp.example";
  expect(() =>
    (viteConfig as (env: { mode: string; command: string }) => unknown)({
      mode: "production",
      command: "build"
    })
  ).toThrow(/connect-src/);

  process.env.COTTAGE_PROXY_URL = "https://app.cottage.abhigya.ai";
  process.env.VITE_PROXY_URL = "https://app.cottage.abhigya.ai";
  const releaseConfig = await (viteConfig as (env: { mode: string; command: string }) => unknown)({
    mode: "production",
    command: "build"
  });
  expect(
    (releaseConfig as { define: Record<string, unknown> }).define.__COTTAGE_RELEASE_BUILD__
  ).toBe("true");
});

test("vite.config.ts defines the guarded TinyASR rollback flag from COTTAGE_TINYASR", async () => {
  delete process.env.COTTAGE_TINYASR;
  const off = await (viteConfig as (env: { mode: string; command: string }) => unknown)({
    mode: "production",
    command: "build"
  });
  expect((off as { define: Record<string, unknown> }).define.__COTTAGE_TINYASR__).toBe(
    "false"
  );

  process.env.COTTAGE_TINYASR = "0";
  const zero = await (viteConfig as (env: { mode: string; command: string }) => unknown)({
    mode: "production",
    command: "build"
  });
  expect((zero as { define: Record<string, unknown> }).define.__COTTAGE_TINYASR__).toBe(
    "false"
  );

  process.env.COTTAGE_TINYASR = "1";
  const on = await (viteConfig as (env: { mode: string; command: string }) => unknown)({
    mode: "production",
    command: "build"
  });
  expect((on as { define: Record<string, unknown> }).define.__COTTAGE_TINYASR__).toBe("true");
});

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function loadViteConfigWithNode(extraEnv: Record<string, string>): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.COTTAGE_RELEASE_BUILD;
  delete env.COTTAGE_PROXY_URL;
  delete env.VITE_PROXY_URL;
  Object.assign(env, extraEnv);
  const script = `
    import { loadConfigFromFile } from "vite";
    const loaded = await loadConfigFromFile(
      { command: "build", mode: "production" },
      "vite.config.ts",
      process.cwd()
    );
    console.log(JSON.stringify({ define: loaded?.config?.define ?? null }));
  `;
  const result = spawnSync("node", ["--input-type=module", "-e", script], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8"
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? ""
  };
}

test("the real Node/Vite config loader accepts valid release env", () => {
  const result = loadViteConfigWithNode({
    COTTAGE_RELEASE_BUILD: "1",
    COTTAGE_PROXY_URL: "https://app.cottage.abhigya.ai/",
    VITE_PROXY_URL: "https://app.cottage.abhigya.ai/"
  });
  expect(result.stderr).not.toContain("ERR_INVALID_ARG_TYPE");
  expect(result.stderr).not.toContain("import.meta.dir");
  expect(result.status, result.stderr).toBe(0);
  const line = result.stdout
    .trim()
    .split("\n")
    .reverse()
    .find((entry) => entry.startsWith("{\"define\""));
  expect(line).toBeDefined();
  expect(JSON.parse(line ?? "{}").define?.__COTTAGE_RELEASE_BUILD__).toBe("true");
});

test("the real Node/Vite config loader fails closed with release errors", () => {
  const missing = loadViteConfigWithNode({ COTTAGE_RELEASE_BUILD: "1" });
  expect(missing.status).not.toBe(0);
  expect(missing.stderr).not.toContain("ERR_INVALID_ARG_TYPE");
  expect(missing.stderr).not.toContain("import.meta.dir");
  expect(missing.stderr).toMatch(/COTTAGE_RELEASE_BUILD=1 requires COTTAGE_PROXY_URL/);

  const unlisted = loadViteConfigWithNode({
    COTTAGE_RELEASE_BUILD: "1",
    COTTAGE_PROXY_URL: "https://not-in-csp.example/",
    VITE_PROXY_URL: "https://not-in-csp.example/"
  });
  expect(unlisted.status).not.toBe(0);
  expect(unlisted.stderr).toContain("connect-src");

  const unequal = loadViteConfigWithNode({
    COTTAGE_RELEASE_BUILD: "1",
    COTTAGE_PROXY_URL: "https://app.cottage.abhigya.ai/",
    VITE_PROXY_URL: "https://cottage.abhigya.ai/"
  });
  expect(unequal.status).not.toBe(0);
  expect(unequal.stderr).toContain("to be equal");
});

test("loadProductionCsp resolves from the process working directory by default", () => {
  const original = process.cwd();
  try {
    process.chdir(REPO_ROOT);
    expect(parseConnectSrcTokens(loadProductionCsp())).toContain("'self'");
  } finally {
    process.chdir(original);
  }
});
