import {
  AttestationError,
  ConfigurationError,
  NetworkError,
  PayloadTooLargeError,
  ProtocolError,
  ReleaseTrustError,
  SealedCoreError,
  MAX_BODY_BYTES,
  connectCoreProxy,
  type CoreProxyConnection,
  type DigestAssertion,
  type ReleaseErrorCode,
  type VerificationReport,
  type VerificationReportJSON
} from "./coreProxy";
import {
  M1_CONTEXT_WINDOW_TOKENS,
  M1_DEV_ROOT,
  M1_MAX_SEND_OUTPUT_TOKENS,
  M1_PROXY_URL,
  sendTimeoutMs
} from "./config";
import { parseModelList, type M1Model, type M1ReasoningEffort } from "./models";
import { SseDecoder, SseProtocolError, type SseEvent } from "./sse";
import { budgetContext, type ContextMessage } from "./session";
import type { TokenProvider } from "@/ports/auth";
import {
  DigestPinError,
  digestPinFailure,
  type DigestCheck,
  type DigestPinFailure
} from "./trustPin";

/** The derived Tinfoil cache namespace is always 64 lowercase hex characters. */
const CACHE_SECRET_RE = /^[0-9a-f]{64}$/;

/** The parts of a sealed core-proxy client the chat uses. */
export type AttestedFetch = (
  ...args: Parameters<typeof globalThis.fetch>
) => ReturnType<typeof globalThis.fetch>;

export interface AttestedClient {
  readonly baseURL: string;
  readonly fetch: AttestedFetch;
  ensureVerified(options?: { signal?: AbortSignal }): Promise<VerificationReport>;
  /** The verification that currently seals requests, when the client exposes it. */
  currentVerification?(): VerificationReport | undefined;
}

export type M1ConnectOptions = {
  proxyUrl?: string | null;
  signal?: AbortSignal;
  /** The digest check the transport applies to every sealed request. */
  assertDigest?: DigestAssertion;
};

export type M1Connection = CoreProxyConnection & { readonly client: AttestedClient };

/**
 * Discovers a router, verifies it in this page, and binds the client to the
 * proxy. The caller owns the returned client and must close it. The proxy is
 * never contacted during this call.
 */
export function connectM1(options: M1ConnectOptions = {}): Promise<M1Connection> {
  return connectCoreProxy({
    ...options,
    proxyUrl: options.proxyUrl?.trim() || M1_PROXY_URL,
    devRoot: M1_DEV_ROOT
  });
}

export type ChatFailureCategory =
  | "network"
  | "attestation"
  | "configuration"
  | "http"
  | "busy"
  | "protocol"
  | "unauthenticated"
  | "entitlement"
  | "usage"
  | "auth_unavailable"
  | "digest"
  | "aborted"
  | "timeout"
  | "unknown";

/** A failed call, reduced to a category and, when there was one, the HTTP status. */
export class ChatFailure extends Error {
  readonly category: ChatFailureCategory;
  readonly status?: number;
  /** For a `digest` failure: the observed digest and the accepted one. */
  readonly digest?: DigestPinFailure;
  /** For a release-trust failure: the shared code also written to reports. */
  readonly releaseError?: ReleaseErrorCode;
  /** Verification failure report carrying `verified_facts.release_error`. */
  readonly releaseReport?: VerificationReportJSON;
  /** Sealed protocol code when the core proxy rejected the request. */
  readonly code?: string;

  constructor(
    category: ChatFailureCategory,
    message: string,
    status?: number,
    digest?: DigestPinFailure,
    releaseError?: ReleaseErrorCode,
    releaseReport?: VerificationReportJSON,
    code?: string
  ) {
    super(message);
    this.name = "ChatFailure";
    this.category = category;
    if (status !== undefined) this.status = status;
    if (digest !== undefined) this.digest = digest;
    if (releaseError !== undefined) this.releaseError = releaseError;
    if (releaseReport !== undefined) this.releaseReport = releaseReport;
    if (code !== undefined) this.code = code;
  }
}

export interface ChatReply {
  readonly text: string;
  readonly model: string;
}

export interface ChatStreamOptions {
  /** Aborts the verification, token mint, request, and body read. */
  readonly signal?: AbortSignal;
  /**
   * The model's context window in tokens. The reviewed default's window is the
   * fallback, so a caller that does not know the model keeps the previous
   * budget rather than sending an unbounded prompt.
   */
  readonly contextWindow?: number;
  /**
   * Replaces the deadline derived from this send's reply budget. The chat panel
   * never sets it: the shipped path always sizes the timer from the budget the
   * request asks for. Tests use it to exercise the timer without waiting
   * minutes.
   */
  readonly deadlineMs?: number;
  /** Called once per assistant content delta, in order. */
  readonly onDelta?: (delta: string) => void;
  /**
   * Called once per reasoning delta, in order, before the content it explains.
   * Providers spell the field `reasoning_content` or `reasoning`; either is
   * accepted. The text is display-only and never becomes part of the reply.
   */
  readonly onReasoningDelta?: (delta: string) => void;
  /** Called after verification passes and immediately before the request starts. */
  readonly onRequestStarted?: () => void;
  /** The session token provider. A send without one never sends a sealed request. */
  readonly getToken?: TokenProvider;
  /**
   * The Tinfoil prompt-cache namespace, 64 lowercase hex characters. It is sent
   * as `user_cache_secret` only when non-empty; absent, the SDK uses its
   * page-lifetime fallback.
   */
  readonly cacheSecret?: string;
  /**
   * Checked against the report this send's own verification returns, before
   * the body is built. The client's transport applies the same check again on
   * the send boundary, where the SDK can have verified again.
   */
  readonly digestGuard?: DigestAssertion;
  /**
   * The effort the enclave should reason at. Absent, the body carries no
   * `reasoning_effort` field, which preserves the request the client sent
   * before the thinking control existed and lets the model use its own default.
   */
  readonly reasoningEffort?: M1ReasoningEffort;
}

/** The shape this client reads from a non-streaming chat completion. */
interface ChatCompletion {
  readonly model?: unknown;
  readonly choices?: ReadonlyArray<{
    readonly message?: { readonly content?: unknown };
  }>;
}

function chatEndpoint(client: AttestedClient): string {
  // Relative so a path-mounted proxy keeps its mount point.
  return new URL("v1/chat/completions", client.baseURL).toString();
}

function chatHeaders(streaming: boolean, token: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    ...(streaming ? { Accept: "text/event-stream" } : {}),
    // The sealed client moves this token into the encrypted envelope.
    Authorization: `Bearer ${token}`
  };
}

/**
 * Room reserved for chat-template framing and for the gap between the token
 * estimate and the real count. The estimate is an upper bound for English and
 * charges at least one token per non-ASCII code point, but it is not a
 * tokenizer: dense ASCII such as base64 or minified JSON can still need more
 * tokens than it charges. The margin absorbs framing overhead; it does not
 * turn the estimate into a guarantee.
 */
const M1_CONTEXT_SAFETY_TOKENS = 4096;

/**
 * Input tokens available to one request: the model's context window less the
 * output budget that request asks for and the safety margin. `max_tokens` is
 * reserved for the reply, so it cannot also be spent on the prompt. The
 * window comes from the selected model's catalog entry; a caller that has no
 * entry falls back to the reviewed default's published window.
 */
export function contextBudgetTokens(
  outputTokens: number,
  contextWindow: number = M1_CONTEXT_WINDOW_TOKENS
): number {
  const window =
    Number.isFinite(contextWindow) && contextWindow > 0
      ? Math.floor(contextWindow)
      : M1_CONTEXT_WINDOW_TOKENS;
  return Math.max(0, window - outputTokens - M1_CONTEXT_SAFETY_TOKENS);
}

/** The input budget for a send at the reply budget every send asks for. */
export const M1_CONTEXT_BUDGET_TOKENS = contextBudgetTokens(M1_MAX_SEND_OUTPUT_TOKENS);

/**
 * Builds the one request body both send paths use. The context is trimmed to
 * the model budget first, newest messages first, against the reply budget:
 * `max_tokens` reserves that room, so the prompt gets the rest. `stream` is
 * present only for streams. The cache namespace is added only when a 64-hex
 * secret is supplied, so callers that do not opt in keep the exact previous
 * body.
 */
function chatBody(
  model: string,
  context: readonly ContextMessage[],
  streaming: boolean,
  cacheSecret: string | undefined,
  outputTokens: number,
  contextWindow: number,
  reasoningEffort?: M1ReasoningEffort
): string {
  const body: Record<string, unknown> = {
    model,
    messages: budgetContext(context, contextBudgetTokens(outputTokens, contextWindow)).messages,
    max_tokens: outputTokens
  };
  if (streaming) body.stream = true;
  if (cacheSecret !== undefined && cacheSecret !== "") {
    if (!CACHE_SECRET_RE.test(cacheSecret)) {
      throw new ChatFailure("configuration", "invalid prompt-cache secret");
    }
    body.user_cache_secret = cacheSecret;
  }
  if (reasoningEffort !== undefined) body.reasoning_effort = reasoningEffort;
  const serialized = JSON.stringify(body);
  if (new TextEncoder().encode(serialized).byteLength > MAX_BODY_BYTES) {
    throw new ChatFailure(
      "http",
      "request body exceeds the core's 4 MiB minus 4096 byte limit",
      413
    );
  }
  return serialized;
}

/** Reads the HTTP status an auth failure carries, without importing the class. */
function errorStatus(error: unknown): number | undefined {
  if (error !== null && typeof error === "object" && "status" in error) {
    const status = (error as { readonly status?: unknown }).status;
    return typeof status === "number" ? status : undefined;
  }
  return undefined;
}

/**
 * Turns a mint failure into the categories the UI uses. Only a 401 from
 * `/api/auth/entitlement-token` means the cookie session is gone; a 402 means
 * the account is not entitled, and a 429, 5xx, network failure, or unreadable
 * token is an auth-service problem, not an expired session.
 */
async function obtainToken(getToken: TokenProvider | undefined, force: boolean): Promise<string> {
  if (getToken === undefined) {
    throw new ChatFailure("unauthenticated", "no authenticated session is available", 401);
  }

  try {
    const token = await getToken(force);
    if (typeof token !== "string" || token === "") {
      throw new ChatFailure("auth_unavailable", "authentication is unavailable");
    }
    return token;
  } catch (error) {
    if (error instanceof ChatFailure) throw error;
    const status = errorStatus(error);
    if (status === 401) {
      throw new ChatFailure("unauthenticated", "the session is not authenticated", 401);
    }
    if (status === 402) {
      throw new ChatFailure("entitlement", "the account is not entitled", 402);
    }
    throw new ChatFailure("auth_unavailable", "authentication is unavailable", status);
  }
}

/** Proxy auth outcomes get their own categories; everything else is `http`. */
function httpFailure(status: number): ChatFailure {
  if (status === 401) {
    return new ChatFailure("unauthenticated", "the session is not authenticated", 401);
  }
  if (status === 402) return new ChatFailure("entitlement", "the account is not entitled", 402);
  // The model service is reachable and busy. It is not a lost connection, and
  // the chat surface says so.
  if (status === 429) return new ChatFailure("busy", "the model service is busy", 429);
  if (status === 503) {
    return new ChatFailure("auth_unavailable", "authentication is unavailable", 503);
  }
  return new ChatFailure("http", `chat completion answered HTTP ${status}`, status);
}

/** The same categories for the model catalog, with a message that names it. */
function modelListFailure(status: number): ChatFailure {
  if (status === 401) {
    return new ChatFailure("unauthenticated", "the session is not authenticated", 401);
  }
  if (status === 402) return new ChatFailure("entitlement", "the account is not entitled", 402);
  if (status === 503) {
    return new ChatFailure("auth_unavailable", "authentication is unavailable", 503);
  }
  return new ChatFailure("http", `model list answered HTTP ${status}`, status);
}

/**
 * Maps a sealed core-proxy error into the UI's chat categories. Usage denials
 * keep their own category so they never look like a lost account; a missing
 * usage sink is a retryable service-unavailable state, not an auth failure.
 */
function sealedFailure(error: SealedCoreError): ChatFailure {
  const code = error.code;
  switch (code) {
    case "usage_denied":
      return new ChatFailure(
        "usage",
        "usage is not allowed",
        402,
        undefined,
        undefined,
        undefined,
        code
      );
    case "usage_sink_unavailable":
      return new ChatFailure(
        "busy",
        "the service is temporarily unavailable",
        503,
        undefined,
        undefined,
        undefined,
        code
      );
    case "entitlement_required":
      return new ChatFailure(
        "entitlement",
        "the account is not entitled",
        402,
        undefined,
        undefined,
        undefined,
        code
      );
    case "unauthorized":
      return new ChatFailure(
        "unauthenticated",
        "the session is not authenticated",
        401,
        undefined,
        undefined,
        undefined,
        code
      );
    case "overloaded":
      return new ChatFailure(
        "auth_unavailable",
        "authentication is unavailable",
        503,
        undefined,
        undefined,
        undefined,
        code
      );
    default: {
      const status = error.status;
      if (status === 401) {
        return new ChatFailure(
          "unauthenticated",
          "the session is not authenticated",
          401,
          undefined,
          undefined,
          undefined,
          code
        );
      }
      if (status === 402) {
        return new ChatFailure(
          "entitlement",
          "the account is not entitled",
          402,
          undefined,
          undefined,
          undefined,
          code
        );
      }
      if (status === 429) {
        return new ChatFailure(
          "busy",
          "the model service is busy",
          429,
          undefined,
          undefined,
          undefined,
          code
        );
      }
      if (status === 503) {
        return new ChatFailure(
          "busy",
          "the service is temporarily unavailable",
          503,
          undefined,
          undefined,
          undefined,
          code
        );
      }
      return new ChatFailure(
        "http",
        `chat completion answered HTTP ${status}`,
        status,
        undefined,
        undefined,
        undefined,
        code
      );
    }
  }
}

function isUnauthorizedFailure(error: unknown): boolean {
  return (
    error instanceof ChatFailure && error.category === "unauthenticated" && error.status === 401
  );
}

function abortFailure(signal: AbortSignal | undefined): ChatFailure | null {
  if (!signal?.aborted) return null;

  const reason = signal.reason as { name?: unknown } | undefined;
  if (reason?.name === "TimeoutError") {
    return new ChatFailure("timeout", "chat completion timed out");
  }

  return new ChatFailure("aborted", "chat completion was stopped");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  const failure = abortFailure(signal);
  if (failure) throw failure;
}

function chatFailureFrom(error: unknown, signal?: AbortSignal): ChatFailure {
  const aborted = abortFailure(signal);
  if (aborted) return aborted;
  if (error instanceof DigestPinError) {
    return new ChatFailure("digest", error.message, undefined, error.digest);
  }
  if (error instanceof ChatFailure) return error;
  if (error instanceof SealedCoreError) return sealedFailure(error);
  if (error instanceof SseProtocolError) return new ChatFailure("protocol", error.message);

  if (error instanceof ReleaseTrustError) {
    return new ChatFailure(
      "attestation",
      error.message,
      undefined,
      undefined,
      error.code,
      error.report?.toJSON()
    );
  }
  if (error instanceof AttestationError) return new ChatFailure("attestation", error.message);
  if (error instanceof ConfigurationError) return new ChatFailure("configuration", error.message);
  if (error instanceof NetworkError) return new ChatFailure("network", error.message);
  if (error instanceof PayloadTooLargeError) return new ChatFailure("http", error.message, 413);
  if (error instanceof ProtocolError) return new ChatFailure("protocol", error.message);
  return new ChatFailure("unknown", error instanceof Error ? error.message : String(error));
}

/** The failure a rejected digest check becomes, so the UI can show the blocked screen. */
function digestFailure(
  report: VerificationReport,
  check: Extract<DigestCheck, { ok: false }>
): ChatFailure {
  return new ChatFailure(
    "digest",
    check.trust === "changed"
      ? "the router's attested code digest does not match the accepted one"
      : "the router's attested code digest could not be checked against the accepted one",
    undefined,
    digestPinFailure(report, check)
  );
}

/**
 * Verifies and returns the report this send will use. A request must never use
 * an expired or rejected verification, and must never use one whose digest is
 * not the accepted one: the report is checked before the body is built.
 */
async function verifiedReport(
  client: AttestedClient,
  signal?: AbortSignal,
  digestGuard?: DigestAssertion
): Promise<VerificationReport> {
  throwIfAborted(signal);

  let report: VerificationReport;
  try {
    report = await client.ensureVerified(signal ? { signal } : undefined);
  } catch (error) {
    throw chatFailureFrom(error, signal);
  }

  throwIfAborted(signal);

  if (digestGuard) {
    const check = digestGuard(report);
    if (!check.ok) throw digestFailure(report, check);
  }

  return report;
}

interface SendDeadline {
  readonly signal: AbortSignal;
  stop(): void;
}

/**
 * Starts the one deadline a send gets and relays the caller's abort onto it, so
 * verification, the token mint, the request, and the body read all watch the
 * same signal. The timer aborts with a `TimeoutError`; a caller keeps its own
 * reason, so Stop is still reported as a stop rather than a timeout.
 */
function startSendDeadline(timeoutMs: number, callerSignal?: AbortSignal): SendDeadline {
  const controller = new AbortController();
  const relay = () => controller.abort(callerSignal?.reason);

  if (callerSignal?.aborted) {
    relay();
  } else {
    callerSignal?.addEventListener("abort", relay, { once: true });
  }

  const timer = setTimeout(
    () => {
      controller.abort(new DOMException("chat completion timed out", "TimeoutError"));
    },
    Math.max(1, timeoutMs)
  );

  return {
    signal: controller.signal,
    stop: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", relay);
    }
  };
}

/**
 * Sends the assembled conversation through the attested client. The caller
 * decides what the context contains; this function trims it to the model
 * budget and sends the result once. The core verifies the entitlement token
 * inside the sealed envelope, after the body is sealed to the attested key.
 * `digestGuard`, when given, must accept the report this send verifies under:
 * a changed code digest fails the send before the body is built.
 *
 * Every send asks for the same reply budget, which becomes both `max_tokens`
 * and the deadline this call runs under.
 *
 * A `401` re-mints the token (forcing past the cache) and retries the identical
 * body once. A send with no token provider never sends a sealed request; it
 * may still fetch and verify attestation first.
 *
 * `getToken` is the session token provider; `cacheSecret`, when non-empty, is
 * the prompt-cache namespace sent as `user_cache_secret` (the UI only streams).
 * `contextWindow` is the selected model's window; omitted, the reviewed
 * default's published window keeps the previous budget.
 */
export async function sendM1Chat(
  client: AttestedClient,
  context: readonly ContextMessage[],
  model: string,
  getToken?: TokenProvider,
  cacheSecret?: string,
  digestGuard?: DigestAssertion,
  contextWindow: number = M1_CONTEXT_WINDOW_TOKENS
): Promise<ChatReply> {
  const outputTokens = M1_MAX_SEND_OUTPUT_TOKENS;
  const deadline = startSendDeadline(sendTimeoutMs(outputTokens));

  try {
    // Validate the body before verification or token minting so an oversized
    // request makes no network call and maps to HTTP 413.
    const body = chatBody(model, context, false, cacheSecret, outputTokens, contextWindow);

    // A request must never use an expired, rejected, or unaccepted verification.
    // `fetch` would verify again itself, but doing it here gives the UI one clear
    // failure point before the prompt leaves the page.
    await verifiedReport(client, deadline.signal, digestGuard);

    const endpoint = chatEndpoint(client);

    const attempt = async (token: string): Promise<Response> => {
      try {
        return await client.fetch(endpoint, {
          method: "POST",
          headers: chatHeaders(false, token),
          body,
          signal: deadline.signal
        });
      } catch (error) {
        throw chatFailureFrom(error, deadline.signal);
      }
    };

    let retried = false;
    let response: Response;
    try {
      response = await attempt(await obtainToken(getToken, false));
    } catch (error) {
      if (!isUnauthorizedFailure(error)) throw error;
      retried = true;
      response = await attempt(await obtainToken(getToken, true));
    }

    if (!retried && response.status === 401) {
      // Drop the rejected response body, then re-mint and retry the same body.
      await response.body?.cancel().catch(() => {});
      response = await attempt(await obtainToken(getToken, true));
    }

    if (!response.ok) {
      // An error response from the proxy or the enclave is not decrypted; drop
      // the body rather than reading or logging it.
      await response.body?.cancel().catch(() => {});
      throw httpFailure(response.status);
    }

    let completion: ChatCompletion;
    try {
      completion = (await response.json()) as ChatCompletion;
    } catch {
      throw new ChatFailure("protocol", "chat completion response was not JSON");
    }

    const content = completion.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      throw new ChatFailure("protocol", "chat completion response had no message content");
    }

    return {
      text: content,
      model: typeof completion.model === "string" ? completion.model : model
    };
  } finally {
    deadline.stop();
  }
}

interface StreamState {
  text: string;
  model: string;
  sawContent: boolean;
  done: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Applies one SSE event to the accumulated reply. Any frame that is not a
 * valid chat-completion delta is a protocol failure, so a partial or malformed
 * stream can never be presented as an assistant message.
 */
function reasoningText(delta: Record<string, unknown>): string | null {
  for (const key of ["reasoning_content", "reasoning"] as const) {
    const value = delta[key];
    // A provider that does not reason omits the field; some send null or an
    // empty string. Only a non-empty string is a reasoning delta, and a
    // non-string value is ignored rather than failing the whole reply.
    if (typeof value === "string" && value !== "") return value;
  }
  return null;
}

function applyStreamEvent(
  event: SseEvent,
  state: StreamState,
  onDelta: ((delta: string) => void) | undefined,
  onReasoningDelta: ((delta: string) => void) | undefined
): void {
  const data = event.data.trim();
  if (data === "[DONE]") {
    state.done = true;
    return;
  }
  if (data === "") throw new SseProtocolError("chat completion stream had an empty frame");

  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new SseProtocolError("chat completion stream had a frame that was not JSON");
  }

  if (!isRecord(parsed)) {
    throw new SseProtocolError("chat completion stream frame was not an object");
  }
  if ("error" in parsed) {
    throw new SseProtocolError("chat completion stream reported an error");
  }

  const choices = parsed.choices;
  if (choices !== undefined && !Array.isArray(choices)) {
    throw new SseProtocolError("chat completion stream frame had invalid choices");
  }

  for (const choice of choices ?? []) {
    if (!isRecord(choice)) {
      throw new SseProtocolError("chat completion stream frame had an invalid choice");
    }

    const delta = choice.delta;
    if (delta !== undefined && !isRecord(delta)) {
      throw new SseProtocolError("chat completion stream frame had an invalid delta");
    }

    if (delta !== undefined) {
      const reasoning = reasoningText(delta);
      if (reasoning !== null) onReasoningDelta?.(reasoning);
    }

    const content = delta?.content;
    if (content === undefined || content === null) continue;
    if (typeof content !== "string") {
      throw new SseProtocolError("chat completion stream delta content was not text");
    }
    if (content === "") continue;

    state.text += content;
    state.sawContent = true;
    onDelta?.(content);
  }

  if (typeof parsed.model === "string") state.model = parsed.model;
}

type StreamReadResult =
  | { readonly done: false; readonly value: Uint8Array }
  | { readonly done: true; readonly value?: undefined };

function readWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined
): Promise<StreamReadResult> {
  if (!signal) return reader.read();
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("aborted", "AbortError"));
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException("aborted", "AbortError"));
    };

    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

/**
 * Streams one chat completion through the attested client and returns the
 * assembled assistant text. SSE frames are parsed across chunk boundaries;
 * `[DONE]` ends the stream. Any malformed frame, non-2xx response, failed
 * verification, timeout, or abort rejects the whole call, so the caller never
 * receives a partial reply.
 *
 * The reply budget sizes both `max_tokens` and the deadline. The deadline is
 * released on every exit, including a failure before the request starts.
 */
export function streamM1Chat(
  client: AttestedClient,
  context: readonly ContextMessage[],
  model: string,
  options: ChatStreamOptions = {}
): Promise<ChatReply> {
  const outputTokens = M1_MAX_SEND_OUTPUT_TOKENS;
  const deadline = startSendDeadline(
    options.deadlineMs ?? sendTimeoutMs(outputTokens),
    options.signal
  );

  return streamUnderDeadline(
    client,
    context,
    model,
    options,
    outputTokens,
    options.contextWindow ?? M1_CONTEXT_WINDOW_TOKENS,
    deadline.signal
  ).finally(deadline.stop);
}

/** The stream itself, under one signal that covers verification through the last frame. */
async function streamUnderDeadline(
  client: AttestedClient,
  context: readonly ContextMessage[],
  model: string,
  options: ChatStreamOptions,
  outputTokens: number,
  contextWindow: number,
  live: AbortSignal
): Promise<ChatReply> {
  const {
    onDelta,
    onReasoningDelta,
    onRequestStarted,
    getToken,
    cacheSecret,
    digestGuard,
    reasoningEffort
  } = options;

  // Validate the body before verification or token minting so an oversized
  // request makes no network call and maps to HTTP 413.
  const body = chatBody(
    model,
    context,
    true,
    cacheSecret,
    outputTokens,
    contextWindow,
    reasoningEffort
  );

  await verifiedReport(client, live, digestGuard);

  const endpoint = chatEndpoint(client);

  const firstToken = await obtainToken(getToken, false);
  throwIfAborted(live);

  const attempt = async (token: string): Promise<Response> => {
    try {
      return await client.fetch(endpoint, {
        method: "POST",
        headers: chatHeaders(true, token),
        body,
        signal: live
      });
    } catch (error) {
      throw chatFailureFrom(error, live);
    }
  };

  onRequestStarted?.();

  let retried = false;
  let response: Response;
  try {
    response = await attempt(firstToken);
  } catch (error) {
    if (!isUnauthorizedFailure(error)) throw error;
    throwIfAborted(live);
    retried = true;
    const forcedToken = await obtainToken(getToken, true);
    throwIfAborted(live);
    response = await attempt(forcedToken);
  }

  if (!retried && response.status === 401) {
    // Drop the rejected response body, then re-mint and retry the same body.
    await response.body?.cancel().catch(() => {});
    throwIfAborted(live);

    const forcedToken = await obtainToken(getToken, true);
    throwIfAborted(live);
    response = await attempt(forcedToken);
  }

  throwIfAborted(live);

  if (!response.ok) {
    // An error response from the proxy or the enclave is not decrypted; drop
    // the body rather than reading or logging it.
    await response.body?.cancel().catch(() => {});
    throw httpFailure(response.status);
  }

  if (!response.body) {
    throw new ChatFailure("protocol", "chat completion stream had no body");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const sse = new SseDecoder();
  const state: StreamState = {
    text: "",
    model,
    sawContent: false,
    done: false
  };

  const consume = (events: SseEvent[]): void => {
    for (const event of events) {
      applyStreamEvent(event, state, onDelta, onReasoningDelta);
      if (state.done) return;
    }
  };

  try {
    while (!state.done) {
      throwIfAborted(live);

      let result: StreamReadResult;
      try {
        result = await readWithAbort(reader, live);
      } catch (error) {
        throw chatFailureFrom(error, live);
      }

      if (result.done) {
        const tail = decoder.decode();
        if (tail !== "") consume(sse.push(tail));
        if (!state.done) sse.finish();
        break;
      }

      consume(sse.push(decoder.decode(result.value, { stream: true })));
    }
  } catch (error) {
    throw chatFailureFrom(error, live);
  } finally {
    await reader.cancel().catch(() => {});
  }

  if (!state.done) {
    throw new ChatFailure("protocol", "chat completion stream ended without [DONE]");
  }
  if (!state.sawContent) {
    throw new ChatFailure("protocol", "chat completion stream had no assistant content");
  }

  return { text: state.text, model: state.model };
}

/** The catalog is small; a response past this cap is not one this client reads. */
const M1_MODEL_LIST_MAX_BYTES = 512_000;

/** A fetch that answers in seconds, not one held to a reply's deadline. */
const M1_MODEL_LIST_TIMEOUT_MS = 15_000;

/**
 * Reads at most `maxBytes` from a response body. `content-length` is advisory
 * and absent on a chunked answer, so the cap is enforced while the bytes
 * arrive, not after the whole body has already been buffered.
 */
async function readBoundedModelList(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) return "";

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;

      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ChatFailure("protocol", "the model list was larger than this client reads");
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // A cancelled or errored reader can already be released.
    }
  }
}

function modelListEndpoint(client: AttestedClient): string {
  // Relative so a path-mounted proxy keeps its mount point.
  return new URL("v1/models", client.baseURL).toString();
}

/**
 * Reads the router's model catalog through the attested client.
 *
 * The proxy accepts only `POST /v1/*`, and the router answers its catalog to
 * either method, so this is a POST with an empty JSON object; the router
 * ignores the body. The response is the router's own list, already narrowed to
 * the models that router serves. `parseModelList` keeps only the chat entries.
 *
 * A 401 re-mints the token and retries once, exactly like a chat send. Every
 * other failure rejects with a `ChatFailure`; the caller keeps the build's
 * default model and does not block the composer. The list is read data, not a
 * reason to stop a chat.
 */
export async function fetchM1Models(
  client: AttestedClient,
  getToken: TokenProvider,
  signal?: AbortSignal
): Promise<M1Model[]> {
  const deadline = startSendDeadline(M1_MODEL_LIST_TIMEOUT_MS, signal);

  try {
    const endpoint = modelListEndpoint(client);
    const attempt = async (token: string): Promise<Response> => {
      try {
        return await client.fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${token}`
          },
          body: "{}",
          signal: deadline.signal
        });
      } catch (error) {
        throw chatFailureFrom(error, deadline.signal);
      }
    };

    let retried = false;
    let response: Response;
    try {
      response = await attempt(await obtainToken(getToken, false));
    } catch (error) {
      if (!isUnauthorizedFailure(error)) throw error;
      retried = true;
      response = await attempt(await obtainToken(getToken, true));
    }

    if (!retried && response.status === 401) {
      // Drop the rejected response body, then re-mint and retry the same body.
      await response.body?.cancel().catch(() => {});
      response = await attempt(await obtainToken(getToken, true));
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw modelListFailure(response.status);
    }

    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > M1_MODEL_LIST_MAX_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw new ChatFailure("protocol", "the model list was larger than this client reads");
    }

    let text: string;
    try {
      text = await readBoundedModelList(response, M1_MODEL_LIST_MAX_BYTES);
    } catch (error) {
      throw chatFailureFrom(error, deadline.signal);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new ChatFailure("protocol", "the model list was not JSON");
    }

    const models = parseModelList(payload);
    if (models.length === 0) {
      throw new ChatFailure("protocol", "the model list had no chat models");
    }
    return models;
  } finally {
    deadline.stop();
  }
}
