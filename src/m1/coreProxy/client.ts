/**
 * Sealed core-proxy client. Every request fetches and verifies a fresh
 * attestation, establishes a fresh HPKE session, seals exactly one envelope,
 * and decrypts response frames in order.
 */
import {
  base64urlEncode,
  bytesToArrayBuffer,
  concatBytes,
  randomBytes,
  randomUuid,
  readU32be,
  utf8
} from "./bytes";
import {
  buildReleaseFailureReport,
  verifyAttestationResponse,
  verifyAttestationQuote,
  NONCE_LENGTH,
  type ReleasePolicyContext
} from "./attestation";
import {
  AttestationError,
  ConfigurationError,
  NetworkError,
  PayloadTooLargeError,
  ProtocolError,
  ReleaseTrustError,
  SEALED_ERROR_CODES,
  SealedCoreError,
  type SealedErrorCode
} from "./errors";
import {
  deriveSessionKeys,
  openResponseFrame,
  sealRequest,
  sessionSecretFromExporter,
  setupBaseS
} from "./hpke";
import type { VerificationReport, VerifiedAttestation } from "./types";
import type { DigestStorage } from "../attestation";
import { DigestPinError, digestPinFailure, type DigestCheck } from "../trustPin";
import { admitReleaseForConnection } from "../releaseTrust/admissionOwner";
import { RELEASE_ADMISSION_MAX_RETRIES } from "../releaseTrust/admissionShared";
import type { AdmittedSessionRelease } from "../releaseTrust/admissionShared";
import { TRUST_ROOTS, TRUST_ROOTS_RELEASE_BUILD } from "../releaseTrust/trustRoots.generated";
import type { Invoke } from "../../platform/invoke";
import type { ReleaseQuote } from "../releaseTrust/verify";

export type ProxyFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type DigestAssertion = (report: VerificationReport) => DigestCheck;

export type CoreProxyClientOptions = {
  readonly proxyUrl: string;
  readonly devRoot?: string | null;
  /** @deprecated Unsigned overrides are rejected; production verifies the signed release policy. */
  readonly nitroManifest?: unknown;
  readonly assertDigest?: DigestAssertion;
  /** Injectable clock for tests. */
  readonly now?: () => number;
  /** Injectable fetch for tests. */
  readonly fetchImpl?: ProxyFetch;
  /** Injectable random source for request nonce/session; defaults to crypto. */
  readonly signal?: AbortSignal;
  /** Native command bridge for Tauri-owned admission; defaults to Tauri invoke. */
  readonly invoke?: Invoke;
  /** Injectable IndexedDB factory for browser-owned admission tests. */
  readonly indexedDB?: IDBFactory | null;
  /** Injectable browser legacy pin store for migration tests. */
  readonly legacyStorage?: import("../trustPin").TrustPinStore | null;
};

export type CoreProxyConnection = {
  readonly client: CoreProxyClient;
  readonly host: string;
  readonly baseURL: string;
  readonly proxyUrl: string | null;
  readonly report: VerificationReport;
};

export type CoreRoute = "chat" | "models";

export const MAX_SEALED_REQUEST_BYTES = 4 * 1024 * 1024;
export const MAX_BODY_BYTES = MAX_SEALED_REQUEST_BYTES - 4096;
const MAX_TOKEN_BYTES = 4096;
const MAX_FRAME_CIPHERTEXT = 65536;
const MAX_FRAME_BODY = 12 + MAX_FRAME_CIPHERTEXT;
const ALLOWED_HEADERS = new Set(["content-type", "retry-after", "x-tinfoil-usage-metrics"]);

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") throw new ConfigurationError("the core proxy URL is not configured");
  let url: URL;
  try {
    if (trimmed.startsWith("/")) {
      const origin =
        typeof globalThis.location?.href === "string"
          ? globalThis.location.href
          : "http://localhost/";
      url = new URL(trimmed, origin);
    } else {
      url = new URL(trimmed);
    }
  } catch {
    throw new ConfigurationError("the core proxy URL is invalid");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ConfigurationError(
      "the core proxy URL must not carry credentials, query, or fragment"
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ConfigurationError("the core proxy URL must use http or https");
  }
  url.pathname = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  return url.toString();
}

function defaultLegacyStorage(): import("../trustPin").TrustPinStore | null {
  try {
    return typeof globalThis.localStorage === "undefined" ? null : globalThis.localStorage;
  } catch {
    throw new ReleaseTrustError("legacy trust pin storage is unreadable", "release-storage");
  }
}

function routeForUrl(url: URL): CoreRoute | null {
  const path = url.pathname;
  if (path.endsWith("/v1/chat/completions")) return "chat";
  if (path.endsWith("/v1/models")) return "models";
  return null;
}

function headerValue(headers: HeadersInit | undefined, name: string): string | null {
  if (headers === undefined) return null;
  const normalized = new Headers(headers);
  return normalized.get(name);
}

function isTokenSafe(token: string): boolean {
  return token.length > 0 && token.length <= MAX_TOKEN_BYTES && /^[A-Za-z0-9._-]+$/.test(token);
}

function bodyBytesOf(body: BodyInit | null | undefined): Uint8Array {
  if (typeof body === "string") return utf8(body);
  if (body instanceof Uint8Array) return new Uint8Array(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  throw new ProtocolError("sealed request body must be bytes or text");
}

/** Trims trailing spaces, tabs, CR, and LF as the protocol requires. */
function trimTrailingJsonWhitespace(bytes: Uint8Array): Uint8Array {
  let end = bytes.byteLength;
  while (end > 0) {
    const byte = bytes[end - 1];
    if (byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a) end -= 1;
    else break;
  }
  return bytes.subarray(0, end);
}

export function buildRequestEnvelope(input: {
  readonly requestId: string;
  readonly issuedAt: number;
  readonly token: string;
  readonly route: CoreRoute;
  readonly body: Uint8Array;
}): Uint8Array {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.requestId)
  ) {
    throw new ProtocolError("request id is not a canonical UUID v4");
  }
  if (!isTokenSafe(input.token)) throw new ProtocolError("entitlement token is not safe");
  if (input.body.byteLength === 0 || input.body[0] !== 0x7b) {
    throw new ProtocolError("request body must be a JSON object");
  }
  if (input.body.byteLength > MAX_BODY_BYTES) {
    throw new PayloadTooLargeError("request body exceeds the core's 4 MiB minus 4096 byte limit");
  }
  const head = utf8(
    `{"version":1,"request_id":"${input.requestId}","issued_at":${Math.floor(input.issuedAt)},"token":"${input.token}","route":"${input.route}","body":`
  );
  const envelope = concatBytes(head, input.body, utf8("}"));
  if (envelope.byteLength > MAX_SEALED_REQUEST_BYTES) {
    throw new PayloadTooLargeError("sealed request envelope exceeds the core's 4 MiB limit");
  }
  return envelope;
}

type ResponseHead = {
  readonly version: 1;
  readonly status: number;
  readonly headers: Record<string, string>;
};

const ALLOWED_SEALED_ERROR_CODES = new Set<string>(SEALED_ERROR_CODES);

function parseSealedError(
  text: string
): { readonly code: SealedErrorCode; readonly status: number } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) return null;
  const error = record.error;
  if (error === null || typeof error !== "object" || Array.isArray(error)) return null;
  const body = error as Record<string, unknown>;
  if (
    typeof body.code !== "string" ||
    !ALLOWED_SEALED_ERROR_CODES.has(body.code) ||
    typeof body.message !== "string" ||
    typeof body.status !== "number" ||
    !Number.isInteger(body.status) ||
    body.status < 200 ||
    body.status > 599
  ) {
    return null;
  }
  return { code: body.code as SealedErrorCode, status: body.status };
}

function parseResponseHead(
  text: string,
  allowSealedError: boolean
): ResponseHead | { readonly sealed: { readonly code: SealedErrorCode; readonly status: number } } {
  if (allowSealedError) {
    const error = parseSealedError(text);
    if (error !== null) return { sealed: error };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ProtocolError("response head is not JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ProtocolError("response head is not an object");
  }
  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "version" && key !== "status" && key !== "headers") {
      throw new ProtocolError("response head has an unknown field");
    }
  }
  if (record.version !== 1) throw new ProtocolError("response head version is unsupported");
  const status = record.status;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 599) {
    throw new ProtocolError("response head status is invalid");
  }
  const headers: Record<string, string> = {};
  if (record.headers !== undefined) {
    if (
      record.headers === null ||
      typeof record.headers !== "object" ||
      Array.isArray(record.headers)
    ) {
      throw new ProtocolError("response head headers are invalid");
    }
    for (const [name, value] of Object.entries(record.headers as Record<string, unknown>)) {
      if (!ALLOWED_HEADERS.has(name) || name !== name.toLowerCase()) {
        throw new ProtocolError("response head has a header outside the allowlist");
      }
      if (typeof value !== "string" || new TextEncoder().encode(value).byteLength > 8192) {
        throw new ProtocolError("response head header value is invalid");
      }
      for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code < 0x20 || code > 0x7e) {
          throw new ProtocolError("response head header value is not printable ASCII");
        }
      }
      headers[name] = value;
    }
  }
  return { version: 1, status, headers };
}

class FrameDecoder {
  private buffer: Uint8Array = new Uint8Array(0);
  private pending: Uint8Array[] = [];

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.pending.push(chunk);
  }

  hasPartial(): boolean {
    return this.buffer.byteLength > 0 || this.pending.length > 0;
  }

  /** Copies only as many pending bytes as the next frame needs. */
  private fill(needed: number): void {
    const limit = MAX_FRAME_BODY + 4;
    while (this.buffer.byteLength < needed && this.pending.length > 0) {
      const head = this.pending[0]!;
      const room = limit - this.buffer.byteLength;
      const take = Math.min(head.byteLength, needed - this.buffer.byteLength, room);
      if (take <= 0) throw new ProtocolError("response frame buffer exceeded its limit");
      const piece = head.subarray(0, take);
      const next = new Uint8Array(this.buffer.byteLength + take);
      next.set(this.buffer, 0);
      next.set(piece, this.buffer.byteLength);
      this.buffer = next;
      if (take === head.byteLength) this.pending.shift();
      else this.pending[0] = head.subarray(take);
    }
  }

  nextFrame(): Uint8Array | null {
    this.fill(4);
    if (this.buffer.byteLength < 4) return null;
    const length = readU32be(this.buffer, 0);
    if (length < 1 || length > MAX_FRAME_BODY) {
      throw new ProtocolError("response frame length is invalid");
    }
    this.fill(4 + length);
    if (this.buffer.byteLength < 4 + length) return null;
    const body = this.buffer.slice(4, 4 + length);
    this.buffer = this.buffer.subarray(4 + length);
    return body;
  }
}

class FrameReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder: FrameDecoder;
  private readonly s2cKey: Uint8Array;
  private readonly sessionId: Uint8Array;
  private sequence: number;
  private finished = false;

  constructor(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    decoder: FrameDecoder,
    s2cKey: Uint8Array,
    sessionId: Uint8Array,
    initialSequence = 0
  ) {
    this.reader = reader;
    this.decoder = decoder;
    this.s2cKey = s2cKey;
    this.sessionId = sessionId;
    this.sequence = initialSequence;
  }

  private open(body: Uint8Array): Uint8Array {
    if (body.byteLength < 12 + 16) {
      throw new ProtocolError("response frame is shorter than a nonce and tag");
    }
    const nonce = body.subarray(0, 12);
    const ciphertext = body.subarray(12);
    let plaintext: Uint8Array;
    try {
      plaintext = openResponseFrame(this.s2cKey, this.sessionId, this.sequence, nonce, ciphertext);
    } catch {
      throw new ProtocolError("response frame did not authenticate");
    }
    this.sequence += 1;
    return plaintext;
  }

  /** Returns the next decrypted frame plaintext, or null at a clean end. */
  async next(): Promise<Uint8Array | null> {
    for (;;) {
      const frame = this.decoder.nextFrame();
      if (frame !== null) return this.open(frame);
      if (this.finished) {
        if (this.decoder.hasPartial()) {
          throw new ProtocolError("response frame was truncated");
        }
        return null;
      }
      const result = await this.reader.read();
      if (result.done) {
        this.finished = true;
        continue;
      }
      this.decoder.push(result.value);
    }
  }

  async cancel(): Promise<void> {
    this.finished = true;
    await this.reader.cancel().catch(() => {});
  }
}

export type ParsedAttestation = {
  readonly verified: VerifiedAttestation;
};

const SEALED_FRAME_CONTENT_TYPE = "application/x-confide-frames";

async function readFirstFrameText(
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<{ decoder: FrameDecoder; first: Uint8Array }> {
  const decoder = new FrameDecoder();
  for (;;) {
    const next = decoder.nextFrame();
    if (next !== null) return { decoder, first: next };
    const result = await reader.read();
    if (result.done) {
      if (decoder.hasPartial()) throw new ProtocolError("response frame was truncated");
      throw new ProtocolError("response had no head frame");
    }
    decoder.push(result.value);
  }
}

export class CoreProxyClient {
  readonly baseURL: string;
  readonly host: string;
  readonly proxyUrl: string | null;
  private readonly devRoot: string | null;
  private readonly nitroManifest: unknown;
  private readonly assertDigest: DigestAssertion | undefined;
  private readonly now: () => number;
  private readonly fetchImpl: ProxyFetch;
  private readonly invoke: Invoke;
  private readonly indexedDB: IDBFactory | null | undefined;
  private readonly legacyStorage: import("../trustPin").TrustPinStore | null | undefined;
  private lastReport: VerificationReport | undefined;
  private sessionRelease: AdmittedSessionRelease | undefined;

  constructor(options: CoreProxyClientOptions) {
    this.baseURL = normalizeBaseUrl(options.proxyUrl);
    const parsed = new URL(this.baseURL);
    this.host = parsed.host;
    this.proxyUrl = options.proxyUrl.trim() === "" ? null : options.proxyUrl.trim();
    this.devRoot = options.devRoot?.trim() || null;
    this.nitroManifest = options.nitroManifest;
    this.assertDigest = options.assertDigest;
    this.now = options.now ?? (() => Date.now());
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.invoke =
      options.invoke ??
      (async (command, args) => {
        const api = await import("../../platform/invoke");
        return api.defaultInvoke(command, args);
      });
    this.indexedDB = options.indexedDB;
    this.legacyStorage = options.legacyStorage;
  }

  async close(): Promise<void> {
    // Sessions are per request; nothing is held open across calls.
  }

  currentVerification(): VerificationReport | undefined {
    return this.lastReport;
  }

  private releaseOrigin(): string {
    return new URL(this.baseURL).origin;
  }

  private async fetchAttestationRaw(
    signal?: AbortSignal
  ): Promise<{ readonly text: string; readonly nonce: Uint8Array }> {
    const nonce = randomBytes(NONCE_LENGTH);
    const url = new URL(`attestation?nonce=${base64urlEncode(nonce)}`, this.baseURL).toString();
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        cache: "no-store",
        ...(signal ? { signal } : {})
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new NetworkError("the attestation endpoint could not be reached");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new AttestationError(
        `attestation answered HTTP ${response.status}`,
        "envelope",
        response.status >= 500 ? "unavailable" : "rejected"
      );
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new NetworkError("the attestation response was interrupted");
    }
    return { text, nonce };
  }

  private async fetchQuoteForAdmission(
    origin: string,
    signal?: AbortSignal
  ): Promise<ReleaseQuote> {
    const raw = await this.fetchAttestationRaw(signal);
    const quote = await verifyAttestationQuote(raw.text, {
      expectedNonce: raw.nonce,
      nowMs: this.now(),
      devRoot: this.devRoot
    });
    if (quote.mode !== "nitro") {
      throw new ReleaseTrustError(
        "dev attestation does not carry a release quote",
        "release-missing"
      );
    }
    return { origin, pcrs: quote.pcrs };
  }

  private async admitRelease(signal?: AbortSignal): Promise<AdmittedSessionRelease> {
    const origin = this.releaseOrigin();
    return admitReleaseForConnection({
      origin,
      invoke: this.invoke,
      roots: TRUST_ROOTS,
      releaseBuild: TRUST_ROOTS_RELEASE_BUILD,
      fetchImpl: this.fetchImpl,
      fetchQuote: (target, innerSignal) => this.fetchQuoteForAdmission(target, innerSignal),
      ...(this.indexedDB === undefined ? {} : { indexedDB: this.indexedDB }),
      legacyStorage: this.legacyStorage !== undefined ? this.legacyStorage : defaultLegacyStorage(),
      ...(signal ? { signal } : {})
    });
  }

  private policyContextOf(admitted: AdmittedSessionRelease): ReleasePolicyContext {
    return {
      origin: admitted.origin,
      sequence: admitted.sequence,
      policy_sha256: admitted.policy_sha256,
      release: admitted.release,
      entries: admitted.entries
    };
  }

  private async classifyQuote(
    raw: { readonly text: string; readonly nonce: Uint8Array },
    signal?: AbortSignal
  ): Promise<"dev" | "nitro"> {
    const kind = await verifyAttestationQuote(raw.text, {
      expectedNonce: raw.nonce,
      nowMs: this.now(),
      devRoot: this.devRoot
    }).catch((error) => {
      if (error instanceof AttestationError || error instanceof ConfigurationError) throw error;
      throw new AttestationError("attestation verification failed", "policy");
    });
    if (signal?.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError");
    return kind.mode;
  }

  private async verifyRaw(
    raw: { readonly text: string; readonly nonce: Uint8Array },
    releasePolicy?: ReleasePolicyContext,
    signal?: AbortSignal
  ): Promise<VerifiedAttestation> {
    let verified: VerifiedAttestation;
    try {
      verified = await verifyAttestationResponse(raw.text, {
        expectedNonce: raw.nonce,
        nowMs: this.now(),
        devRoot: this.devRoot,
        ...(this.nitroManifest === undefined ? {} : { nitroManifest: this.nitroManifest }),
        host: this.host,
        ...(releasePolicy === undefined ? {} : { releasePolicy })
      });
    } catch (error) {
      if (error instanceof AttestationError || error instanceof ConfigurationError) throw error;
      throw new AttestationError("attestation verification failed", "policy");
    }
    if (signal?.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError");
    this.lastReport = verified.report;
    return verified;
  }

  /**
   * Verifies a fresh attestation under the session's exact admitted policy.
   * A quote mismatch asks the owner for fresh admission and verifies the same
   * fresh quote against that new exact policy, bounded to fail closed.
   */
  private async fetchAttestation(
    signal?: AbortSignal,
    admissionAttempt = 0
  ): Promise<VerifiedAttestation> {
    try {
      return await this.fetchAttestationInner(signal, admissionAttempt);
    } catch (error) {
      if (error instanceof ReleaseTrustError) {
        const report = buildReleaseFailureReport(error.code, {
          host: this.host,
          nowMs: this.now()
        });
        error.report = report;
        this.lastReport = report;
      }
      throw error;
    }
  }

  private async fetchAttestationInner(
    signal?: AbortSignal,
    admissionAttempt = 0
  ): Promise<VerifiedAttestation> {
    const raw = await this.fetchAttestationRaw(signal);
    if (this.sessionRelease === undefined) {
      const mode = await this.classifyQuote(raw, signal);
      if (mode === "dev") {
        return this.verifyRaw(raw, undefined, signal);
      }
      try {
        const admitted = await this.admitRelease(signal);
        this.sessionRelease = admitted;
        return await this.verifyRaw(raw, this.policyContextOf(admitted), signal);
      } catch (error) {
        if (
          error instanceof ReleaseTrustError &&
          error.code === "release-mismatch" &&
          admissionAttempt < RELEASE_ADMISSION_MAX_RETRIES &&
          !signal?.aborted
        ) {
          return this.fetchAttestation(signal, admissionAttempt + 1);
        }
        throw error;
      }
    }

    try {
      return await this.verifyRaw(raw, this.policyContextOf(this.sessionRelease), signal);
    } catch (error) {
      if (!(error instanceof ReleaseTrustError) || error.code !== "release-mismatch") throw error;
      // The session's policy no longer matches this fresh quote: ask the owner
      // once more and verify the SAME fresh quote against the new exact policy.
      let reattempt = 0;
      for (;;) {
        try {
          const admitted = await this.admitRelease(signal);
          const verified = await this.verifyRaw(raw, this.policyContextOf(admitted), signal);
          this.sessionRelease = admitted;
          return verified;
        } catch (reError) {
          if (
            reError instanceof ReleaseTrustError &&
            reError.code === "release-mismatch" &&
            reattempt < RELEASE_ADMISSION_MAX_RETRIES &&
            !signal?.aborted
          ) {
            reattempt += 1;
            continue;
          }
          throw reError;
        }
      }
    }
  }

  async ensureVerified(options?: { signal?: AbortSignal }): Promise<VerificationReport> {
    const verified = await this.fetchAttestation(options?.signal);
    return verified.report;
  }

  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url =
      typeof input === "string"
        ? new URL(input, this.baseURL)
        : input instanceof URL
          ? input
          : new URL(input.url, this.baseURL);
    const route = routeForUrl(url);
    if (route === null) throw new ProtocolError("request path is not an active sealed route");
    const method = (init?.method ?? "POST").toUpperCase();
    if (method !== "POST") throw new ProtocolError("sealed routes accept POST only");
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("aborted", "AbortError");
    }

    const authorization = headerValue(init?.headers, "authorization");
    if (authorization === null || !authorization.startsWith("Bearer ")) {
      throw new ProtocolError("sealed request is missing its bearer token");
    }
    const token = authorization.slice("Bearer ".length);
    if (!isTokenSafe(token)) throw new ProtocolError("entitlement token is malformed");

    const originalBody = bodyBytesOf(init?.body);
    const trimmedBody = trimTrailingJsonWhitespace(originalBody);
    if (trimmedBody.byteLength === 0 || trimmedBody[0] !== 0x7b) {
      throw new ProtocolError("request body must be a JSON object");
    }
    // Build and validate the full envelope before the transport's own
    // attestation fetch or sealed POST so the core's body and sealed-envelope
    // limits fail closed locally.
    const envelope = buildRequestEnvelope({
      requestId: randomUuid(),
      issuedAt: Math.floor(this.now() / 1000),
      token,
      route,
      body: trimmedBody
    });

    const attested = await this.fetchAttestation(signal);
    if (this.assertDigest) {
      const check = this.assertDigest(attested.report);
      if (!check.ok) {
        throw new DigestPinError(digestPinFailure(attested.report, check));
      }
    }

    const serverPublicKey = attested.sessionPublicKey;
    const setup = setupBaseS(serverPublicKey);
    const sessionSecret = sessionSecretFromExporter(setup.exporterSecret);
    const { c2sKey, s2cKey } = deriveSessionKeys(sessionSecret, attested.sessionId);
    const sealedBody = sealRequest(c2sKey, attested.sessionId, envelope);

    const wireHeaders = {
      "Content-Type": "application/x-confide-envelope",
      "X-Confide-Session": base64urlEncode(attested.sessionId),
      "X-Confide-Enc": base64urlEncode(setup.enc)
    };

    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: "POST",
        headers: wireHeaders,
        body: bytesToArrayBuffer(sealedBody),
        ...(signal ? { signal } : {})
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new NetworkError("the sealed route could not be reached");
    }

    if (response.status !== 200) {
      // Plaintext protocol error before a session existed.
      await response.body?.cancel().catch(() => {});
      return new Response(null, { status: response.status });
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith(SEALED_FRAME_CONTENT_TYPE)) {
      await response.body?.cancel().catch(() => {});
      throw new ProtocolError("sealed response did not carry the frame content type");
    }
    if (response.body === null) throw new ProtocolError("sealed response had no body");
    const reader = response.body.getReader();
    let first: { decoder: FrameDecoder; first: Uint8Array };
    try {
      first = await readFirstFrameText(reader);
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    }

    const frameReader = new FrameReader(reader, first.decoder, s2cKey, attested.sessionId, 1);
    let firstPlaintext: Uint8Array;
    try {
      firstPlaintext = openResponseFrame(
        s2cKey,
        attested.sessionId,
        0,
        first.first.subarray(0, 12),
        first.first.subarray(12)
      );
    } catch {
      await reader.cancel().catch(() => {});
      throw new ProtocolError("response head frame did not authenticate");
    }
    let parsed: ReturnType<typeof parseResponseHead>;
    try {
      const firstText = new TextDecoder("utf-8", { fatal: true }).decode(firstPlaintext);
      parsed = parseResponseHead(firstText, true);
    } catch (error) {
      await frameReader.cancel();
      if (error instanceof ProtocolError) throw error;
      throw new ProtocolError("response head frame is not valid UTF-8");
    }
    if ("sealed" in parsed) {
      await frameReader.cancel();
      // Pre-upstream sealed errors keep both the protocol status and code on a
      // typed error so callers can map usage denials apart from auth failures.
      throw new SealedCoreError(parsed.sealed.code, parsed.sealed.status);
    }

    if (parsed.status === 204 || parsed.status === 205 || parsed.status === 304) {
      await frameReader.cancel();
      return new Response(null, { status: parsed.status, headers: parsed.headers });
    }

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          for (;;) {
            const chunk = await frameReader.next();
            if (chunk === null) {
              controller.close();
              return;
            }
            if (chunk.byteLength > 0) {
              controller.enqueue(chunk);
              return;
            }
          }
        } catch (error) {
          await frameReader.cancel();
          controller.error(error);
        }
      },
      async cancel() {
        await frameReader.cancel();
      }
    });

    return new Response(stream, { status: parsed.status, headers: parsed.headers });
  }
}

export function createCoreProxyConnection(
  client: CoreProxyClient,
  report: VerificationReport
): CoreProxyConnection {
  return {
    client,
    host: client.host,
    baseURL: client.baseURL,
    proxyUrl: client.proxyUrl,
    report
  };
}

export async function connectCoreProxy(options: {
  readonly proxyUrl: string;
  readonly devRoot?: string | null;
  /** @deprecated Unsigned overrides are rejected; production verifies the signed release policy. */
  readonly nitroManifest?: unknown;
  readonly assertDigest?: DigestAssertion;
  readonly invoke?: Invoke;
  readonly indexedDB?: IDBFactory | null;
  readonly legacyStorage?: DigestStorage | null;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly fetchImpl?: ProxyFetch;
}): Promise<CoreProxyConnection> {
  const client = new CoreProxyClient({
    proxyUrl: options.proxyUrl,
    ...(options.devRoot === undefined ? {} : { devRoot: options.devRoot }),
    ...(options.nitroManifest === undefined ? {} : { nitroManifest: options.nitroManifest }),
    ...(options.assertDigest === undefined ? {} : { assertDigest: options.assertDigest }),
    ...(options.invoke === undefined ? {} : { invoke: options.invoke }),
    ...(options.indexedDB === undefined ? {} : { indexedDB: options.indexedDB }),
    ...(options.legacyStorage === undefined ? {} : { legacyStorage: options.legacyStorage }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.signal === undefined ? {} : { signal: options.signal })
  });
  const report = await client.ensureVerified(
    options.signal ? { signal: options.signal } : undefined
  );
  return createCoreProxyConnection(client, report);
}

export { AttestationError, ConfigurationError, NetworkError, ProtocolError };
/** Transport-level digest guard applied after verification and before sealing. */
export function digestGuardedFetch(
  reportOf: () => VerificationReport | undefined,
  assertDigest: DigestAssertion,
  send?: ProxyFetch
): ProxyFetch {
  const forward: ProxyFetch = send ?? ((input, init) => globalThis.fetch(input, init));
  return async (input, init) => {
    const report = reportOf();
    if (report === undefined) {
      throw new DigestPinError({
        trust: "unreadable",
        previousDigest: null,
        observedDigest: null
      });
    }
    const decision = assertDigest(report);
    if (!decision.ok) throw new DigestPinError(digestPinFailure(report, decision));
    return forward(input, init);
  };
}

export { base64urlEncode };
