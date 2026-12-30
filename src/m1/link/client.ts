/**
 * Device-linking relay client.
 *
 * Six calls served by the relay that also serves pass registration and sync:
 *
 *   POST /link/sessions  { initiatorPub, code, pairVersion } -> { sessionId, expiresAt, pairVersion }
 *   POST /link/lookup    { code }                        -> { sessionId, initiatorPub, expiresAt, pairVersion }
 *   POST /link/join      { sessionId, joinerPub, scannerMode, joinProof?, keyConfirm? }
 *   POST /link/confirm   { sessionId, presenterConfirm }
 *   POST /link/secret    { sessionId, nonce, ciphertext }
 *   POST /link/status    { sessionId }                   -> { sessionId, status, ... }
 *
 * The presenter creates and polls the session; the scanner joins. Either role
 * may hold the Account Secret: the host seals and sends, the guest opens and
 * stores. The session id travels in request bodies for every call and is never
 * placed in a URL or query string.
 * Codes, public keys, nonces, and ciphertext are never logged, and error
 * messages are fixed strings that contain no payload.
 *
 * v2 adds `pairVersion`, the scanner's mode, the QR join proof, and mutual
 * key-confirmation tags: the scanner posts `keyConfirm` on join, then the
 * presenter posts `presenterConfirm` so the scanner never seals early. A
 * missing or v1 `pairVersion` is a legacy peer; the client returns it unchanged
 * and the caller fails closed. A null scanner mode is never coerced to "code".
 */

import {
  LINK_CIPHERTEXT_BYTES,
  LINK_CODE_DIGITS,
  LINK_JOIN_PROOF_BYTES,
  LINK_KEY_BYTES,
  LINK_KEY_CONFIRM_BYTES,
  LINK_NONCE_BYTES,
  LINK_PRESENTER_CONFIRM_BYTES,
  LINK_SESSION_ID_MAX_BYTES,
  LINK_SESSION_ID_MIN_BYTES,
  type LinkMode
} from "./protocol";

export const LINK_POLL_INTERVAL_MS = 1_000;
export const LINK_WAIT_TIMEOUT_MS = 120_000;
export const LINK_REQUEST_TIMEOUT_MS = 15_000;
export const LINK_MAX_RESPONSE_BYTES = 8_192;

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const CODE_RE = new RegExp(`^\\d{${LINK_CODE_DIGITS}}$`);

export type LinkSessionStatus = "open" | "joined" | "completed" | "expired";

export interface LinkSession {
  readonly sessionId: string;
  /** Milliseconds since the Unix epoch. */
  readonly expiresAt: number;
  /** Relay protocol version; 1 is a legacy peer. */
  readonly pairVersion: number;
}

export interface LinkLookupResult extends LinkSession {
  readonly initiatorPub: Uint8Array;
}

export interface LinkStatusResult {
  readonly sessionId: string;
  readonly status: LinkSessionStatus;
  readonly initiatorPub: Uint8Array;
  readonly joinerPub: Uint8Array | null;
  readonly nonce: Uint8Array | null;
  readonly ciphertext: Uint8Array | null;
  /** Relay protocol version; 1 is a legacy peer. */
  readonly pairVersion: number;
  /** How the scanner joined, or null for a legacy or not-yet-joined session. */
  readonly scannerMode: LinkMode | null;
  /** 32-byte QR join proof, or null for a code join or legacy session. */
  readonly joinProof: Uint8Array | null;
  /** 32-byte key-confirmation tag, or null for a legacy or not-yet-joined session. */
  readonly keyConfirm: Uint8Array | null;
  /**
   * 32-byte presenter confirmation, or null before the presenter posts it. A
   * null mode always has a null value here.
   */
  readonly presenterConfirm: Uint8Array | null;
  /** Milliseconds since the Unix epoch. */
  readonly expiresAt: number;
}

export type LinkClientErrorCode =
  | "invalid-request"
  | "invalid-response"
  | "not-found"
  | "conflict"
  | "rate-limited"
  | "unavailable"
  | "timeout"
  | "aborted"
  | "expired";

const ERROR_MESSAGES: Record<LinkClientErrorCode, string> = {
  "invalid-request": "The link request was rejected.",
  "invalid-response": "The link service returned an invalid response.",
  "not-found": "The link session was not found.",
  conflict: "The link session changed.",
  "rate-limited": "Too many link attempts.",
  unavailable: "The link service is unavailable.",
  timeout: "The link request timed out.",
  aborted: "The link request was cancelled.",
  expired: "The link session expired."
};

export class LinkClientError extends Error {
  readonly code: LinkClientErrorCode;
  readonly status: number | null;

  constructor(code: LinkClientErrorCode, status: number | null = null) {
    super(ERROR_MESSAGES[code]);
    this.name = "LinkClientError";
    this.code = code;
    this.status = status;
  }
}

export interface CreateLinkSessionInput {
  readonly initiatorPub: Uint8Array;
  readonly code: string;
}

export type JoinLinkSessionInput =
  | {
      readonly mode: "qr";
      /** 32-byte HMAC over the session, scanner key, and QR token. */
      readonly proof: Uint8Array;
      /** 32-byte key-confirmation tag derived from the link key. */
      readonly keyConfirm: Uint8Array;
    }
  | {
      readonly mode: "code";
      /** 32-byte key-confirmation tag derived from the link key. */
      readonly keyConfirm: Uint8Array;
    };

export interface LinkRequestOptions {
  readonly signal?: AbortSignal;
}

export interface LinkClient {
  createSession(input: CreateLinkSessionInput): Promise<LinkSession>;
  lookup(code: string, options?: LinkRequestOptions): Promise<LinkLookupResult>;
  /**
   * `input` is optional only for legacy callers; a v2 caller always names the
   * mode and sends a key confirmation so the relay can enforce the qr proof.
   */
  join(sessionId: string, scannerPub: Uint8Array, input?: JoinLinkSessionInput): Promise<void>;
  /**
   * The presenter's half of the mutual check. Post it after deriving the same
   * key; the scanner refuses to seal until the relay reports it.
   */
  confirmPresenter(sessionId: string, presenterConfirm: Uint8Array): Promise<void>;
  sendSecret(sessionId: string, nonce: Uint8Array, ciphertext: Uint8Array): Promise<void>;
  getStatus(sessionId: string, options?: LinkRequestOptions): Promise<LinkStatusResult>;
  waitForStatus(input: {
    readonly sessionId: string;
    readonly until: (status: LinkStatusResult) => boolean;
    readonly signal?: AbortSignal;
  }): Promise<LinkStatusResult>;
}

export interface LinkClientOptions {
  /** Relay HTTP base, for example `/relay` or `https://relay.example`. */
  readonly baseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly requestTimeoutMs?: number;
  /** Test seam; production uses a real timer. */
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || value.length === 0 || !BASE64URL_RE.test(value)) return null;
  if (value.length % 4 === 1) return null;
  let binary: string;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  } catch {
    return null;
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return encodeBase64Url(bytes) === value ? bytes : null;
}

function decodeFixed(value: unknown, length: number): Uint8Array | null {
  const bytes = decodeBase64Url(value);
  return bytes !== null && bytes.length === length ? bytes : null;
}

function canonicalSessionId(value: unknown): string | null {
  if (typeof value !== "string" || !BASE64URL_RE.test(value)) return null;
  const bytes = decodeBase64Url(value);
  if (
    bytes === null ||
    bytes.length < LINK_SESSION_ID_MIN_BYTES ||
    bytes.length > LINK_SESSION_ID_MAX_BYTES
  ) {
    return null;
  }
  return value;
}

function assertCode(code: string): void {
  if (typeof code !== "string" || !CODE_RE.test(code)) {
    throw new LinkClientError("invalid-request");
  }
}

function assertSessionId(sessionId: string): void {
  if (canonicalSessionId(sessionId) === null) throw new LinkClientError("invalid-request");
}

function assertBytes(value: Uint8Array, length: number): void {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new LinkClientError("invalid-request");
  }
}

/**
 * ISO-8601 strings are the relay contract. A numeric value is also accepted so
 * a JSON serializer that emits epoch milliseconds does not break the client;
 * values below 1e12 are treated as epoch seconds.
 */
function readExpiresAt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1_000_000_000_000 ? Math.round(value * 1_000) : Math.round(value);
  }
  if (typeof value === "string" && value.length > 0 && value.length <= 64) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Absent means a v1 peer. A present value must be a positive safe integer. */
function readPairVersion(value: unknown): number {
  if (value === undefined) return 1;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new LinkClientError("invalid-response");
  }
  return value;
}

function statusFrom(value: unknown, expectedSessionId: string): LinkStatusResult {
  if (!isRecord(value)) throw new LinkClientError("invalid-response");
  const sessionId = canonicalSessionId(value.sessionId);
  if (sessionId === null || sessionId !== expectedSessionId) {
    throw new LinkClientError("invalid-response");
  }
  const status = value.status;
  if (status !== "open" && status !== "joined" && status !== "completed" && status !== "expired") {
    throw new LinkClientError("invalid-response");
  }
  const initiatorPub = decodeFixed(value.initiatorPub, LINK_KEY_BYTES);
  if (initiatorPub === null) throw new LinkClientError("invalid-response");
  const joinerPub =
    value.joinerPub === undefined || value.joinerPub === null
      ? null
      : decodeFixed(value.joinerPub, LINK_KEY_BYTES);
  if (value.joinerPub !== undefined && value.joinerPub !== null && joinerPub === null) {
    throw new LinkClientError("invalid-response");
  }
  const nonce =
    value.nonce === undefined || value.nonce === null
      ? null
      : decodeFixed(value.nonce, LINK_NONCE_BYTES);
  if (value.nonce !== undefined && value.nonce !== null && nonce === null) {
    throw new LinkClientError("invalid-response");
  }
  const ciphertext =
    value.ciphertext === undefined || value.ciphertext === null
      ? null
      : decodeFixed(value.ciphertext, LINK_CIPHERTEXT_BYTES);
  if (value.ciphertext !== undefined && value.ciphertext !== null && ciphertext === null) {
    throw new LinkClientError("invalid-response");
  }
  const expiresAt = readExpiresAt(value.expiresAt);
  if (expiresAt === null) throw new LinkClientError("invalid-response");
  const pairVersion = readPairVersion(value.pairVersion);

  const rawMode = value.scannerMode;
  let scannerMode: LinkMode | null = null;
  if (rawMode !== undefined && rawMode !== null) {
    if (rawMode !== "qr" && rawMode !== "code") throw new LinkClientError("invalid-response");
    scannerMode = rawMode;
  }
  const joinProof =
    value.joinProof === undefined || value.joinProof === null
      ? null
      : decodeFixed(value.joinProof, LINK_JOIN_PROOF_BYTES);
  if (value.joinProof !== undefined && value.joinProof !== null && joinProof === null) {
    throw new LinkClientError("invalid-response");
  }
  const keyConfirm =
    value.keyConfirm === undefined || value.keyConfirm === null
      ? null
      : decodeFixed(value.keyConfirm, LINK_KEY_CONFIRM_BYTES);
  if (value.keyConfirm !== undefined && value.keyConfirm !== null && keyConfirm === null) {
    throw new LinkClientError("invalid-response");
  }
  const presenterConfirm =
    value.presenterConfirm === undefined || value.presenterConfirm === null
      ? null
      : decodeFixed(value.presenterConfirm, LINK_PRESENTER_CONFIRM_BYTES);
  if (
    value.presenterConfirm !== undefined &&
    value.presenterConfirm !== null &&
    presenterConfirm === null
  ) {
    throw new LinkClientError("invalid-response");
  }

  // The relay records a mode only when a scanner joins. qr requires the
  // 32-byte proof; code forbids it. A joined v2 mode always carries a
  // key-confirmation tag and may carry the presenter confirmation once the
  // presenter posts it. A null mode is a legacy or not-yet-joined session and
  // is returned as null so the caller can fail closed: it is never silently
  // treated as code, and it cannot carry a presenter confirmation.
  if (scannerMode === "qr" && joinProof === null) {
    throw new LinkClientError("invalid-response");
  }
  if (scannerMode === "code" && joinProof !== null) {
    throw new LinkClientError("invalid-response");
  }
  if (scannerMode === null && joinProof !== null) {
    throw new LinkClientError("invalid-response");
  }
  if (scannerMode !== null && keyConfirm === null) {
    throw new LinkClientError("invalid-response");
  }
  if (scannerMode === null && keyConfirm !== null) {
    throw new LinkClientError("invalid-response");
  }
  if (scannerMode === null && presenterConfirm !== null) {
    throw new LinkClientError("invalid-response");
  }
  if ((status === "open" || status === "expired") && scannerMode !== null) {
    throw new LinkClientError("invalid-response");
  }

  // Payload fields are only meaningful in the state that produced them. A
  // relay cannot advance the initiator to open/confirm from a malformed state.
  if (status !== "completed" && (nonce !== null || ciphertext !== null)) {
    throw new LinkClientError("invalid-response");
  }
  if ((status === "open" || status === "expired") && joinerPub !== null) {
    throw new LinkClientError("invalid-response");
  }
  if ((status === "joined" || status === "completed") && joinerPub === null) {
    throw new LinkClientError("invalid-response");
  }
  if (status === "completed" && (nonce === null || ciphertext === null)) {
    throw new LinkClientError("invalid-response");
  }

  return {
    sessionId,
    status,
    initiatorPub,
    joinerPub,
    nonce,
    ciphertext,
    pairVersion,
    scannerMode,
    joinProof,
    keyConfirm,
    presenterConfirm,
    expiresAt
  };
}

function errorForStatus(status: number): LinkClientError {
  if (status === 400 || status === 422) return new LinkClientError("invalid-request", status);
  if (status === 404 || status === 410) return new LinkClientError("not-found", status);
  if (status === 409) return new LinkClientError("conflict", status);
  if (status === 429) return new LinkClientError("rate-limited", status);
  if (status >= 500) return new LinkClientError("unavailable", status);
  return new LinkClientError("invalid-request", status);
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed === "" || trimmed === "/") return "";
  const withoutTrailing = trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
  if (withoutTrailing.includes("?") || withoutTrailing.includes("#")) {
    throw new LinkClientError("invalid-request");
  }
  return withoutTrailing;
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function createLinkClient(options: LinkClientOptions): LinkClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? LINK_POLL_INTERVAL_MS);
  const timeoutMs = Math.max(1, options.timeoutMs ?? LINK_WAIT_TIMEOUT_MS);
  const requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? LINK_REQUEST_TIMEOUT_MS);
  const sleep = options.sleep ?? defaultSleep;
  const baseUrl = normalizeBaseUrl(options.baseUrl);

  async function readBoundedText(response: Response): Promise<string> {
    const lengthHeader = response.headers.get("content-length");
    if (lengthHeader !== null) {
      const length = Number(lengthHeader);
      if (!Number.isSafeInteger(length) || length < 0 || length > LINK_MAX_RESPONSE_BYTES) {
        throw new LinkClientError("invalid-response");
      }
    }
    if (response.body === null) return "";
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        total += value.byteLength;
        if (total > LINK_MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new LinkClientError("invalid-response");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
  }

  async function request(
    path: string,
    body: Record<string, unknown>,
    expectJson: boolean,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (signal?.aborted) throw new LinkClientError("aborted");
    const controller = new AbortController();
    let timedOut = false;
    const abort = (): void => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, requestTimeoutMs);

    try {
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json"
          },
          body: JSON.stringify(body),
          cache: "no-store",
          credentials: "omit",
          redirect: "error",
          referrerPolicy: "no-referrer",
          signal: controller.signal
        });
      } catch (error) {
        if (error instanceof LinkClientError) throw error;
        if (timedOut) throw new LinkClientError("timeout");
        if (signal?.aborted) throw new LinkClientError("aborted");
        throw new LinkClientError("unavailable");
      }

      if (!response.ok) throw errorForStatus(response.status);
      if (!expectJson) {
        // Do not buffer a response we never inspect.
        await response.body?.cancel().catch(() => {});
        return null;
      }

      let text: string;
      try {
        text = await readBoundedText(response);
      } catch {
        throw new LinkClientError("invalid-response");
      }
      if (text.length === 0 || text.length > LINK_MAX_RESPONSE_BYTES) {
        throw new LinkClientError("invalid-response");
      }
      try {
        return JSON.parse(text);
      } catch {
        throw new LinkClientError("invalid-response");
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  function parseSession(value: unknown): LinkSession {
    if (!isRecord(value)) throw new LinkClientError("invalid-response");
    const sessionId = canonicalSessionId(value.sessionId);
    const expiresAt = readExpiresAt(value.expiresAt);
    if (sessionId === null || expiresAt === null) {
      throw new LinkClientError("invalid-response");
    }
    return { sessionId, expiresAt, pairVersion: readPairVersion(value.pairVersion) };
  }

  async function getStatus(
    sessionId: string,
    requestOptions: LinkRequestOptions = {}
  ): Promise<LinkStatusResult> {
    assertSessionId(sessionId);
    const value = await request("/link/status", { sessionId }, true, requestOptions.signal);
    return statusFrom(value, sessionId);
  }

  return {
    async createSession(input) {
      assertBytes(input.initiatorPub, LINK_KEY_BYTES);
      assertCode(input.code);
      const value = await request(
        "/link/sessions",
        {
          initiatorPub: encodeBase64Url(input.initiatorPub),
          code: input.code,
          pairVersion: 2
        },
        true
      );
      return parseSession(value);
    },

    async lookup(code, requestOptions = {}) {
      assertCode(code);
      const value = await request("/link/lookup", { code }, true, requestOptions.signal);
      if (!isRecord(value)) throw new LinkClientError("invalid-response");
      const session = parseSession(value);
      const initiatorPub = decodeFixed(value.initiatorPub, LINK_KEY_BYTES);
      if (initiatorPub === null) throw new LinkClientError("invalid-response");
      return { ...session, initiatorPub };
    },

    async join(sessionId, joinerPub, input) {
      assertSessionId(sessionId);
      assertBytes(joinerPub, LINK_KEY_BYTES);
      const body: Record<string, unknown> = {
        sessionId,
        joinerPub: encodeBase64Url(joinerPub)
      };
      if (input !== undefined) {
        const keyConfirm: unknown = input.keyConfirm;
        if (!(keyConfirm instanceof Uint8Array) || keyConfirm.length !== LINK_KEY_CONFIRM_BYTES) {
          throw new LinkClientError("invalid-request");
        }
        const proof: unknown = "proof" in input ? input.proof : undefined;
        if (input.mode === "qr") {
          if (!(proof instanceof Uint8Array) || proof.length !== LINK_JOIN_PROOF_BYTES) {
            throw new LinkClientError("invalid-request");
          }
          body.scannerMode = "qr";
          body.joinProof = encodeBase64Url(proof);
        } else if (input.mode === "code") {
          if (proof !== undefined) throw new LinkClientError("invalid-request");
          body.scannerMode = "code";
        } else {
          throw new LinkClientError("invalid-request");
        }
        body.keyConfirm = encodeBase64Url(keyConfirm);
      }
      await request("/link/join", body, false);
    },

    async confirmPresenter(sessionId, presenterConfirm) {
      assertSessionId(sessionId);
      assertBytes(presenterConfirm, LINK_PRESENTER_CONFIRM_BYTES);
      await request(
        "/link/confirm",
        {
          sessionId,
          presenterConfirm: encodeBase64Url(presenterConfirm)
        },
        false
      );
    },

    async sendSecret(sessionId, nonce, ciphertext) {
      assertSessionId(sessionId);
      assertBytes(nonce, LINK_NONCE_BYTES);
      assertBytes(ciphertext, LINK_CIPHERTEXT_BYTES);
      await request(
        "/link/secret",
        {
          sessionId,
          nonce: encodeBase64Url(nonce),
          ciphertext: encodeBase64Url(ciphertext)
        },
        false
      );
    },

    getStatus,

    async waitForStatus(input) {
      assertSessionId(input.sessionId);
      const deadline = now() + timeoutMs;
      for (;;) {
        if (input.signal?.aborted) throw new LinkClientError("aborted");
        const status = await getStatus(input.sessionId, {
          ...(input.signal === undefined ? {} : { signal: input.signal })
        });
        if (status.status === "expired") {
          throw new LinkClientError("expired");
        }
        const pastTtl = status.expiresAt <= now();
        if (input.until(status)) {
          // A completed row is retained briefly after the session TTL so the
          // initiator can still fetch the sealed secret. Anything short of the
          // completed payload is refused once the TTL has passed.
          if (!pastTtl || status.status === "completed") return status;
        }
        if (pastTtl) throw new LinkClientError("expired");
        if (status.status === "completed") {
          // Completed sessions are deleted by the relay; seeing one without the
          // expected payload means this device lost the race.
          throw new LinkClientError("expired");
        }
        const remaining = deadline - now();
        if (remaining <= 0) throw new LinkClientError("timeout");
        await sleep(Math.min(pollIntervalMs, remaining));
        if (input.signal?.aborted) throw new LinkClientError("aborted");
      }
    }
  };
}
