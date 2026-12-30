import { configuredTinfoilProxyUrl, cottageReleaseBuild } from "./attestation";

const env = (import.meta as ImportMeta & { readonly env?: Record<string, string | undefined> }).env;
const PRODUCTION = import.meta.env.PROD === true;
const TEST_BUILD = typeof process !== "undefined" && process.env?.NODE_ENV === "test";
const DEV_BUILD = import.meta.env.DEV === true || TEST_BUILD;

/** The sealed core proxy. It serves both attestation and sealed routes. */
export const M1_PROXY_URL = configuredTinfoilProxyUrl(env?.VITE_PROXY_URL, {
  release: cottageReleaseBuild(),
  production: PRODUCTION,
  dev: DEV_BUILD
});

/**
 * Returns the build-time dev attestation root only for a development build.
 * Production builds ignore `VITE_COTTAGE_DEV_ROOT` completely, so a release
 * bundle can never bring a dev root with it. Absent or malformed roots fail
 * closed during attestation verification.
 */
export function configuredDevRoot(
  raw: string | undefined,
  options: { readonly production?: boolean; readonly dev?: boolean } = {}
): string | null {
  const production = options.production ?? PRODUCTION;
  const dev = options.dev ?? DEV_BUILD;
  if (production || !dev) return null;
  const trimmed = raw?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Build-time dev attestation root (32-byte Ed25519 public key, base64 or
 * base64url), available only in development builds. Never hard-coded; absent,
 * invalid, or production builds fail closed for dev-mode attestation.
 */
export const M1_DEV_ROOT: string | null = configuredDevRoot(
  PRODUCTION || !DEV_BUILD ? undefined : env?.VITE_COTTAGE_DEV_ROOT,
  { production: PRODUCTION, dev: DEV_BUILD }
);

/**
 * The fallback context window, in tokens: OpenAI documents 131,072 for
 * `gpt-oss-120b` (model card, August 2025), the model every build shipped
 * before model choice. A selected model's catalog entry overrides it. This
 * figure is used when a conversation names a model the catalog does not list,
 * or when a send happens before the catalog has been read; it is the published
 * value, not a measured serving limit.
 */
export const M1_CONTEXT_WINDOW_TOKENS = 131_072;

/**
 * The model every build sent before model choice existed. It is the last
 * fallback when a build names no usable model: the catalog, the picker, and a
 * send must still have one reviewed name to use.
 */
export const M1_SHIPPED_MODEL = "gpt-oss-120b";

/** M1's build-time default model; the picker's fallback when it cannot read the catalog. */
export const M1_MODEL = env?.VITE_M1_MODEL?.trim() || env?.VITE_MODEL?.trim() || M1_SHIPPED_MODEL;

const M1_MAX_OUTPUT_TOKENS_DEFAULT = 4096;
const M1_MAX_OUTPUT_TOKENS_MIN = 256;
const M1_MAX_OUTPUT_TOKENS_MAX = 16384;

/**
 * Clamps one output budget into the range the client accepts. Shared by the
 * build cap and the reply budget so there is one range, not two. A non-finite
 * value falls to the minimum rather than reaching `max_tokens` as `NaN`.
 */
export function clampOutputTokens(tokens: number): number {
  const value = Number.isFinite(tokens) ? tokens : M1_MAX_OUTPUT_TOKENS_MIN;
  return Math.min(M1_MAX_OUTPUT_TOKENS_MAX, Math.max(M1_MAX_OUTPUT_TOKENS_MIN, value));
}

/**
 * Applies a build's cap, if it set one, then clamps. A ceiling narrows the
 * reply budget; it never widens it, and it cannot escape the client range.
 */
export function capOutputTokens(tokens: number, ceiling: number | null): number {
  return clampOutputTokens(ceiling === null ? tokens : Math.min(tokens, ceiling));
}

/**
 * The build's output cap. This only bounds the request body: the proxy enforces
 * its own server-side cap, which may be lower than this value.
 * `VITE_M1_MAX_OUTPUT_TOKENS` may override the fallback at build time. Values
 * made only of digits are clamped to the accepted range; anything else,
 * including negatives and unsafe-size integers, falls back to 4096 instead of
 * failing at load. The fallback only applies when the variable is set to a
 * malformed value; with the variable unset there is no ceiling at all.
 */
export function maxOutputTokens(raw: string | undefined): number {
  const value = raw?.trim() ?? "";
  if (!/^\d+$/.test(value)) return M1_MAX_OUTPUT_TOKENS_DEFAULT;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed)) return M1_MAX_OUTPUT_TOKENS_DEFAULT;
  return clampOutputTokens(parsed);
}

/** The parsed value of `VITE_M1_MAX_OUTPUT_TOKENS`; see `maxOutputTokens`. */
export const M1_MAX_OUTPUT_TOKENS = maxOutputTokens(env?.VITE_M1_MAX_OUTPUT_TOKENS);

/**
 * The reply budget every send asks for, before a build cap narrows it. 8,192
 * leaves room for a document, an explanation, or code; `max_tokens` is an
 * upper bound, so a model that finishes sooner stops sooner. There is no
 * smaller choice: a one-line question and a document both get the same room,
 * and the prompt budget gives way instead.
 */
export const M1_REPLY_OUTPUT_TOKENS = 8192;

/**
 * The cap a build puts on the reply budget, or null when the build names none.
 * `VITE_M1_MAX_OUTPUT_TOKENS` caps the 8,192 budget; it cannot raise it.
 */
export const M1_OUTPUT_TOKENS_CEILING: number | null =
  (env?.VITE_M1_MAX_OUTPUT_TOKENS?.trim() ?? "") === "" ? null : M1_MAX_OUTPUT_TOKENS;

const DEV_RELAY_WS_DEFAULTS = ["ws://127.0.0.1:4400/", "ws://127.0.0.1:4410/"];
const DEV_RELAY_HTTP_DEFAULTS = ["/relay", "/relay-b"];
const DEV_ENVELOPE_DEFAULTS = ["http://127.0.0.1:4402", "http://127.0.0.1:4412"];
const PROD_ENVELOPE_DEFAULT = "/envelope";

function splitList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

/** Same-origin path proxied by Vite in development, or an explicit service. */
export function normalizeEnvelopeBase(raw: string | undefined): string {
  const value = raw?.trim() ?? "";
  if (value === "" || value === "/") return "";
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

/** Comma-separated envelope service URLs. Reads try every entry. */
export function envelopeUrls(raw: string | undefined, production: boolean = PRODUCTION): string[] {
  const entries = splitList(raw);
  const values =
    entries.length > 0 ? entries : production ? [PROD_ENVELOPE_DEFAULT] : DEV_ENVELOPE_DEFAULTS;
  return values.map((entry) => normalizeEnvelopeBase(entry)).filter((entry) => entry !== "");
}

/**
 * Production envelope access must be same-origin or HTTPS, without credentials,
 * query, fragment or loopback. Development may use the direct loopback service.
 */
export function m1EnvelopeReady(
  raw: string | undefined = env?.VITE_PROXY_URLS?.trim()
    ? env.VITE_PROXY_URLS
    : env?.VITE_ENVELOPE_URLS?.trim()
      ? env.VITE_ENVELOPE_URLS
      : env?.VITE_ENVELOPE_URL,
  production: boolean = PRODUCTION
): boolean {
  const urls = envelopeUrls(raw, production);
  if (urls.length === 0) return false;

  for (const value of urls) {
    try {
      if (value.startsWith("/")) {
        if (value.startsWith("//")) return false;
        continue;
      }
      const url = new URL(value);
      if (url.username || url.password || url.search || url.hash) return false;
      if (url.protocol === "https:") {
        if (production && isLoopbackRelayHost(url.hostname)) return false;
        continue;
      }
      if (!production && url.protocol === "http:") continue;
      return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** The configured envelope service list. */
const ENVELOPE_RAW = env?.VITE_PROXY_URLS?.trim()
  ? env.VITE_PROXY_URLS
  : env?.VITE_ENVELOPE_URLS?.trim()
    ? env.VITE_ENVELOPE_URLS
    : env?.VITE_ENVELOPE_URL;
export const M1_ENVELOPE_URLS = envelopeUrls(ENVELOPE_RAW);

/** A visible configuration failure; null means the envelope client is usable. */
export const M1_ENVELOPE_CONFIG_ERROR =
  M1_ENVELOPE_URLS.length === 0
    ? "No envelope service is configured. Set VITE_PROXY_URLS (or VITE_ENVELOPE_URL)."
    : !m1EnvelopeReady(ENVELOPE_RAW)
      ? "The envelope service configuration is invalid. Use same-origin or HTTPS URLs without credentials."
      : null;

export interface RelayTarget {
  /** WebSocket transport URL, including the trailing slash. */
  readonly wsUrl: string;
  /** HTTP base for status/challenge/register on the same relay. */
  readonly httpUrl: string;
  /** Stable local label for UI and test evidence. */
  readonly label: string;
}

export function normalizeRelayWsUrl(raw: string | undefined, fallback = ""): string {
  const value = raw?.trim() || fallback;
  if (value === "") return "";
  return value.endsWith("/") ? value : `${value}/`;
}

export function normalizeRelayHttpBase(raw: string | undefined): string {
  const value = raw?.trim() || "/relay";
  if (value === "/") return "";
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

/** Explicit list, then the single-value fallback, then the dev defaults. */
export function relayWsUrls(
  rawList: string | undefined,
  rawSingle: string | undefined,
  production: boolean = PRODUCTION
): string[] {
  const entries = splitList(rawList);
  if (entries.length > 0) {
    return entries.map((entry) => normalizeRelayWsUrl(entry)).filter((entry) => entry !== "");
  }
  const single = rawSingle?.trim();
  if (single) return [normalizeRelayWsUrl(single)];
  return production ? [] : DEV_RELAY_WS_DEFAULTS.map((entry) => normalizeRelayWsUrl(entry));
}

/** Explicit list, then the single-value fallback, then the dev defaults. */
export function relayHttpUrls(
  rawList: string | undefined,
  rawSingle: string | undefined,
  production: boolean = PRODUCTION
): string[] {
  const entries = splitList(rawList);
  if (entries.length > 0) {
    return entries.map((entry) => normalizeRelayHttpBase(entry)).filter((entry) => entry !== "");
  }
  const single = rawSingle?.trim();
  if (single) return [normalizeRelayHttpBase(single)];
  return production
    ? ["/relay"]
    : DEV_RELAY_HTTP_DEFAULTS.map((entry) => normalizeRelayHttpBase(entry));
}

/**
 * Pairs each WebSocket relay with its HTTP sidecar. A single WebSocket URL
 * keeps the existing one-relay fallback; a list must have a matching HTTP list
 * (or the dev two-entry defaults) so registration never targets the wrong relay.
 */
export function relayTargets(
  wsList: string | undefined,
  wsSingle: string | undefined,
  httpList: string | undefined,
  httpSingle: string | undefined,
  production: boolean = PRODUCTION
): RelayTarget[] {
  const wsUrls = relayWsUrls(wsList, wsSingle, production);
  const httpUrls = relayHttpUrls(httpList, httpSingle, production);
  if (wsUrls.length === 0 || httpUrls.length === 0) return [];
  if (wsUrls.length === 1) {
    return [{ wsUrl: wsUrls[0]!, httpUrl: httpUrls[0]!, label: "relay-a" }];
  }
  if (httpUrls.length !== wsUrls.length) return [];
  return wsUrls.map((wsUrl, index) => ({
    wsUrl,
    httpUrl: httpUrls[index]!,
    label: `relay-${String.fromCharCode(97 + index)}`
  }));
}

export const M1_RELAY_TARGETS = relayTargets(
  env?.VITE_RELAY_WS_URLS,
  env?.VITE_RELAY_WS_URL,
  env?.VITE_RELAY_HTTP_URLS,
  env?.VITE_RELAY_HTTP_URL,
  PRODUCTION
);
export const M1_RELAY_WS_URLS = M1_RELAY_TARGETS.map((target) => target.wsUrl);
export const M1_RELAY_HTTP_URLS = M1_RELAY_TARGETS.map((target) => target.httpUrl);
/** Backwards-compatible first values for callers that only need one. */
export const M1_RELAY_WS_URL = M1_RELAY_WS_URLS[0] ?? "";
export const M1_RELAY_HTTP_URL = M1_RELAY_HTTP_URLS[0] ?? "/relay";

/**
 * Time a send spends before its first visible token: attestation
 * verification, one entitlement-token mint, the TLS round trip through the proxy, prompt
 * prefill, and the reasoning tokens a reasoning model emits before it writes
 * anything the reader sees. Reasoning tokens are counted against `max_tokens`
 * but produce no delta, so they belong in the fixed part of the budget.
 */
export const M1_TIMEOUT_FLOOR_MS = 45_000;

/**
 * The slowest sustained generation this client still calls healthy, in tokens
 * per second. gpt-oss-120b runs far faster than this on an H100-class enclave;
 * 20/s is deliberately pessimistic, so the timer fails a stream that has
 * genuinely stalled rather than one that is merely slow.
 */
export const M1_TIMEOUT_TOKENS_PER_SECOND = 20;

const M1_CHAT_TIMEOUT_MS_MIN = 1_000;
const M1_CHAT_TIMEOUT_MS_MAX = 1_800_000;

/**
 * The wall clock one streaming send gets, measured from the request, scaled to
 * the reply it may produce:
 *
 *     floor + ceil(outputTokens / tokensPerSecond) * 1000
 *
 * The previous fixed 60 seconds was shorter than a healthy reply. Reasoning
 * tokens arrive before any visible text and count against the output budget,
 * so an 8,192-token answer could spend most of a minute thinking and then be
 * aborted mid-answer and reported as a timeout — a claim about the network that
 * was really a fact about the size of the reply. Scaling the deadline to the
 * budget removes that false failure.
 *
 * The value bounds a healthy but slow send; it is not a liveness probe. A
 * stalled stream is stopped by the user's Stop control, and this timer only
 * decides how long a reply that keeps making progress may take.
 */
export function chatTimeoutMs(outputTokens: number): number {
  const tokens = Number.isFinite(outputTokens) ? Math.max(0, Math.ceil(outputTokens)) : 0;
  return M1_TIMEOUT_FLOOR_MS + Math.ceil((tokens / M1_TIMEOUT_TOKENS_PER_SECOND) * 1000);
}

/**
 * A build-time override of {@link chatTimeoutMs}, or null when the build does
 * not set one. `VITE_M1_CHAT_TIMEOUT_MS` follows the same rule as the output
 * budget: digits only, clamped to 1-1800 seconds; anything else, including a
 * negative or unsafe-size integer, falls back to the computed value instead of
 * failing at load.
 */
export function chatTimeoutOverride(raw: string | undefined): number | null {
  const value = raw?.trim() ?? "";
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed)) return null;
  return Math.min(M1_CHAT_TIMEOUT_MS_MAX, Math.max(M1_CHAT_TIMEOUT_MS_MIN, parsed));
}

/**
 * The budget one send asks for: the fixed reply budget, narrowed by a build cap
 * when one is set. The send deadline is derived from this value.
 */
export const M1_MAX_SEND_OUTPUT_TOKENS = capOutputTokens(
  M1_REPLY_OUTPUT_TOKENS,
  M1_OUTPUT_TOKENS_CEILING
);

/**
 * The build-time override of the send deadline, or null when the build sets
 * none. An override replaces the computed value rather than seeding it, so a
 * build that pins one keeps the same deadline whatever reply budget it sends.
 * It is clamped to 1-1800 seconds.
 */
export const M1_CHAT_TIMEOUT_OVERRIDE_MS = chatTimeoutOverride(env?.VITE_M1_CHAT_TIMEOUT_MS);

/**
 * The deadline a send gets: the wall clock measured from the request, scaled to
 * the reply it may produce.
 *
 * The send path passes the reply budget it puts in the request body. At the
 * shipped budget that is 45 s + 8192 / 20 s = 455 s, or the formula for a build
 * cap when one is set. A send that finishes early never sees the timer; it
 * costs patience only on a reply that has stopped making progress, where Stop
 * is the exit.
 *
 * The `VITE_M1_CHAT_TIMEOUT_MS` override, when the build sets one, replaces
 * this value.
 */
export function sendTimeoutMs(outputTokens: number = M1_MAX_SEND_OUTPUT_TOKENS): number {
  return M1_CHAT_TIMEOUT_OVERRIDE_MS ?? chatTimeoutMs(outputTokens);
}

/**
 * The widest deadline any send may get: the override when the build sets one,
 * else the deadline for the largest budget a send may ask for. The chat panel
 * arms this around a send as an upper bound; the send applies its own
 * {@link sendTimeoutMs} from the budget it actually asks for, so this value is
 * never tighter than that one and cannot cut a reply off first.
 */
export const M1_CHAT_TIMEOUT_MS = sendTimeoutMs(M1_MAX_SEND_OUTPUT_TOKENS);

/**
 * Production must name an explicit WSS relay and a same-origin HTTPS (or
 * relative) HTTP base. Development may use the loopback defaults.
 */
export function m1RelayReady(
  wsRaw: string | undefined = env?.VITE_RELAY_WS_URLS?.split(",")[0] ?? env?.VITE_RELAY_WS_URL,
  httpRaw: string | undefined = env?.VITE_RELAY_HTTP_URLS?.split(",")[0] ??
    env?.VITE_RELAY_HTTP_URL,
  production: boolean = PRODUCTION
): boolean {
  const http = normalizeRelayHttpBase(httpRaw);
  if (http === "") return false;

  const raw = wsRaw?.trim() ?? "";
  if (raw === "") return !production;

  try {
    const url = new URL(normalizeRelayWsUrl(raw));
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.protocol !== "ws:" && url.protocol !== "wss:") return false;

    if (!production) return true;
    if (url.protocol !== "wss:") return false;
    if (isLoopbackRelayHost(url.hostname)) return false;
    if (http.startsWith("/")) return true;
    return new URL(http).protocol === "https:";
  } catch {
    return false;
  }
}

/** Every configured relay pair must pass the production rule. */
export function m1RelaysReady(
  targets: readonly RelayTarget[],
  production: boolean = PRODUCTION
): boolean {
  return (
    targets.length > 0 &&
    targets.every((target) => m1RelayReady(target.wsUrl, target.httpUrl, production))
  );
}

/** A visible configuration failure; null means the relay list is usable. */
export const M1_RELAY_CONFIG_ERROR = !m1RelaysReady(M1_RELAY_TARGETS)
  ? PRODUCTION
    ? "M1 requires every configured relay to use an explicit wss:// URL and a same-origin or HTTPS HTTP base. Loopback and ws:// are refused in production."
    : "The relay configuration is invalid. Check VITE_RELAY_WS_URLS and VITE_RELAY_HTTP_URLS."
  : null;

/**
 * Dev-only registration token. Production builds must never contain it: the
 * direct `import.meta.env.DEV` guard lets Vite and Rollup eliminate the token
 * reference. A build sentinel verifies that no token literal reaches `dist`.
 */
export function m1DevRegisterToken(): string {
  if (import.meta.env.DEV !== true) return "";
  return import.meta.env.VITE_RELAY_DEV_TOKEN?.trim() ?? "";
}

/** Loopback and unspecified hosts a production build must never dial. */
function isLoopbackRelayHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1" ||
    hostname === "0.0.0.0"
  );
}

/**
 * Production must name an explicit HTTPS proxy. Development may use the
 * documented loopback default.
 */
export function m1ProxyReady(
  raw: string | undefined = env?.VITE_PROXY_URL,
  production: boolean = PRODUCTION
): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) return !production;

  try {
    const url = new URL(trimmed);
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.protocol === "https:") return true;
    const loopback =
      url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    return url.protocol === "http:" && loopback && !production;
  } catch {
    return false;
  }
}

/**
 * Whether this build ships the M1 chat. M1 is the only product path, so a build
 * that sets `VITE_M1_ENABLED` to anything other than `true` or `1` renders the
 * fail-closed screen instead.
 */
export function m1Enabled(requested: string | undefined = env?.VITE_M1_ENABLED): boolean {
  const flag = requested?.trim().toLowerCase() ?? "";
  return flag === "" || flag === "true" || flag === "1";
}
