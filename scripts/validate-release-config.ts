/**
 * Release-build configuration validation shared by `vite.config.ts` and the
 * unit tests.
 *
 * A release build (`COTTAGE_RELEASE_BUILD=1`) must name one sealed core proxy
 * origin through both `COTTAGE_PROXY_URL` and `VITE_PROXY_URL`. The two values
 * must be equal, must be a bare HTTPS origin (no credentials, query, fragment,
 * or path beyond `/`, and not a loopback host), and the normalized origin must
 * appear as an exact token in the production CSP `connect-src` directive in
 * `src-tauri/tauri.conf.json`. Substring matches are not accepted.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export class ReleaseConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseConfigError";
  }
}

export interface ReleaseConfigInput {
  readonly release: boolean;
  readonly proxyUrl?: string;
  readonly viteProxyUrl?: string;
  readonly productionCsp: string;
}

export interface ValidatedReleaseConfig {
  readonly release: boolean;
  /** The validated proxy origin for a release build, or undefined otherwise. */
  readonly proxyOrigin?: string;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "::" ||
    host.startsWith("127.") ||
    host.startsWith("::ffff:127.") ||
    host.startsWith("::ffff:7f")
  );
}

/**
 * Parse a release proxy URL into an exact HTTPS origin. Trailing `/` is
 * accepted; any other path, credentials, query, fragment, non-HTTPS scheme, or
 * loopback host is rejected.
 */
export function validateReleaseProxyOrigin(raw: string, label = "proxy URL"): string {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new ReleaseConfigError(`${label} is empty`);
  }
  if (/\s/.test(trimmed)) {
    throw new ReleaseConfigError(`${label} must not contain whitespace`);
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ReleaseConfigError(`${label} is not a valid URL`);
  }
  if (url.protocol !== "https:") {
    throw new ReleaseConfigError(`${label} must use https`);
  }
  if (url.username || url.password) {
    throw new ReleaseConfigError(`${label} must not contain credentials`);
  }
  if (url.search) {
    throw new ReleaseConfigError(`${label} must not contain a query`);
  }
  if (url.hash) {
    throw new ReleaseConfigError(`${label} must not contain a fragment`);
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new ReleaseConfigError(`${label} must be an origin without a path`);
  }
  if (isLoopbackHost(url.hostname)) {
    throw new ReleaseConfigError(`${label} must not point at localhost or a loopback address`);
  }
  return url.origin;
}

/** Split a CSP string into directive name -> whitespace tokens. */
export function parseCspDirectives(csp: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const chunk of csp.split(";")) {
    const tokens = chunk.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const name = tokens[0].toLowerCase();
    const values = directives.get(name) ?? [];
    values.push(...tokens.slice(1));
    directives.set(name, values);
  }
  return directives;
}

/** The exact whitespace tokens of the production CSP `connect-src` directive. */
export function parseConnectSrcTokens(csp: string): string[] {
  return parseCspDirectives(csp).get("connect-src") ?? [];
}

/** Whether the production CSP `connect-src` contains an exact origin token. */
export function cspAllowsExactOrigin(csp: string, origin: string): boolean {
  const tokens = parseConnectSrcTokens(csp);
  if (tokens.length === 0) {
    throw new ReleaseConfigError("production CSP has no connect-src directive");
  }
  return tokens.includes(origin);
}

/** Read the production CSP string from `src-tauri/tauri.conf.json`. */
export function loadProductionCsp(root = process.cwd()): string {
  const configPath = resolve(root, "src-tauri", "tauri.conf.json");
  let parsed: { app?: { security?: { csp?: unknown } } };
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8")) as typeof parsed;
  } catch (error) {
    throw new ReleaseConfigError(
      `cannot read production CSP from ${configPath}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const csp = parsed.app?.security?.csp;
  if (typeof csp !== "string" || csp.trim() === "") {
    throw new ReleaseConfigError(`production CSP is missing in ${configPath}`);
  }
  return csp;
}

/**
 * Validate release-build proxy configuration. Non-release builds do not
 * require either proxy variable.
 */
export function validateReleaseConfig(input: ReleaseConfigInput): ValidatedReleaseConfig {
  if (!input.release) {
    return { release: false };
  }
  const proxyUrl = input.proxyUrl?.trim() ?? "";
  const viteProxyUrl = input.viteProxyUrl?.trim() ?? "";
  if (proxyUrl === "") {
    throw new ReleaseConfigError(
      "COTTAGE_RELEASE_BUILD=1 requires COTTAGE_PROXY_URL to be set"
    );
  }
  if (viteProxyUrl === "") {
    throw new ReleaseConfigError(
      "COTTAGE_RELEASE_BUILD=1 requires VITE_PROXY_URL to be set"
    );
  }
  if (proxyUrl !== viteProxyUrl) {
    throw new ReleaseConfigError(
      "COTTAGE_RELEASE_BUILD=1 requires COTTAGE_PROXY_URL and VITE_PROXY_URL to be equal"
    );
  }
  const origin = validateReleaseProxyOrigin(proxyUrl, "COTTAGE_PROXY_URL/VITE_PROXY_URL");
  if (!cspAllowsExactOrigin(input.productionCsp, origin)) {
    throw new ReleaseConfigError(
      `proxy origin ${origin} is not an exact token in the production CSP connect-src directive`
    );
  }
  return { release: true, proxyOrigin: origin };
}

/** Read and validate the release environment used by `vite.config.ts`. */
export function validateReleaseConfigFromEnv(
  env: Record<string, string | undefined>,
  root = process.cwd()
): ValidatedReleaseConfig {
  const release = env.COTTAGE_RELEASE_BUILD === "1";
  if (!release) return { release: false };
  return validateReleaseConfig({
    release,
    proxyUrl: env.COTTAGE_PROXY_URL,
    viteProxyUrl: env.VITE_PROXY_URL,
    productionCsp: loadProductionCsp(root)
  });
}
