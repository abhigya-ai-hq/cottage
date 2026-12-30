/**
 * The browser's only copy of the inference entitlement token. It lives in this
 * module for the life of the page: never `localStorage`, `sessionStorage`, or
 * IndexedDB. A reload re-mints from the HttpOnly session cookie.
 *
 * The token is `base64url(payload).base64url(signature)` per the core-proxy
 * protocol. The payload is decoded only to read `sub`, `exp`, and `scope`.
 * Nothing here verifies the Ed25519 signature: the core is the only party that
 * has to.
 */

/** Mint a token while `exp` is more than this far away. */
const FRESH_WINDOW_MS = 60_000;

export interface TokenClaims {
  /** Expiry, in seconds since the Unix epoch. */
  readonly exp: number;
  /** Issued-at, in seconds since the Unix epoch, when present. */
  readonly iat?: number;
  /** The opaque user id; never an email. */
  readonly sub: string;
  /** The required scope; only `chat` is accepted by the core. */
  readonly scope: "chat";
  /** A valid scoped token means the account is entitled for inference. */
  readonly entitled: boolean;
}

/** The auth service returned something that is not a readable entitlement token. */
export class TokenError extends Error {
  constructor() {
    super("the auth service returned an unreadable token");
    this.name = "TokenError";
  }
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

function decodeSegment(segment: string): Uint8Array | null {
  if (!BASE64URL.test(segment)) return null;
  const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  try {
    const binary = atob(padded);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * Reads the claims this page needs from a two-part entitlement token, or
 * `null` when the token is malformed or lacks a required claim. No signature
 * check happens here.
 */
export function parseToken(token: string): TokenClaims | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;

  const payloadBytes = decodeSegment(parts[0] ?? "");
  const signatureBytes = decodeSegment(parts[1] ?? "");
  if (payloadBytes === null || signatureBytes === null || signatureBytes.byteLength === 0) {
    return null;
  }

  let payloadText: string;
  try {
    payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
  } catch {
    return null;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(payloadText);
  } catch {
    return null;
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;

  const record = payload as Record<string, unknown>;
  const exp = record.exp;
  if (typeof exp !== "number" || !Number.isFinite(exp)) return null;

  const sub = record.sub;
  if (typeof sub !== "string" || sub === "") return null;

  if (record.scope !== "chat") return null;

  const iat =
    typeof record.iat === "number" && Number.isFinite(record.iat) ? record.iat : undefined;

  return { exp, iat, sub, scope: "chat", entitled: true };
}

/** True while the token has more than one minute of life left. */
export function tokenIsFresh(claims: TokenClaims, now: number = Date.now()): boolean {
  return claims.exp * 1000 - now > FRESH_WINDOW_MS;
}

export type TokenMint = () => Promise<string>;

interface CachedToken {
  readonly token: string;
  readonly claims: TokenClaims;
}

let cached: CachedToken | null = null;
let inflight: Promise<CachedToken> | null = null;
/** Bumped by `clearToken` so a late mint cannot repopulate a signed-out page. */
let generation = 0;

/** Drops the token and fences any mint that was in flight. */
export function clearToken(): void {
  cached = null;
  inflight = null;
  generation += 1;
}

/** The cached token's entitlement, or `null` when nothing is cached. */
export function cachedEntitled(): boolean | null {
  return cached === null ? null : cached.claims.entitled;
}

/** The cached token's subject (the opaque user id), or `null` when uncached. */
export function cachedSubject(): string | null {
  return cached === null ? null : cached.claims.sub;
}

async function mintAndCache(mint: TokenMint, startedAt: number): Promise<CachedToken> {
  const token = await mint();
  const claims = parseToken(token);
  if (claims === null) throw new TokenError();

  const entry = { token, claims };
  if (startedAt === generation) cached = entry;
  return entry;
}

/**
 * Returns a usable token, minting when the cache is empty, stale, or `force` is
 * set. Concurrent callers share one mint. A forced call while a mint is already
 * in flight waits for that mint rather than starting a second.
 */
export async function getToken(mint: TokenMint, force: boolean = false): Promise<string> {
  if (!force && cached !== null && tokenIsFresh(cached.claims)) return cached.token;
  if (inflight !== null) return (await inflight).token;

  const startedAt = generation;
  const pending = mintAndCache(mint, startedAt);
  inflight = pending;
  try {
    return (await pending).token;
  } finally {
    if (inflight === pending) inflight = null;
  }
}
