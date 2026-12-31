/**
 * Account-envelope client.
 *
 * The service stores one opaque envelope per locator and never parses it. This
 * module only sends the locator and sealed bytes: the recovery key and the
 * Account Secret never leave the device. GET reads every configured relay and
 * the caller chooses the highest version that opens; a 404 means "no envelope
 * at this relay", never "create a new account".
 */

import { parseEnvelope, type AccountSecretErrorCode } from "./accountSecret";

/** The service's default row cap. A v1 envelope is 131 bytes. */
export const ENVELOPE_MAX_RESPONSE_BYTES = 4096;
export const ENVELOPE_REQUEST_TIMEOUT_MS = 10_000;
export const ENVELOPE_REQUEST_ATTEMPTS = 2;

export type EnvelopeFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type EnvelopeClientErrorCode =
  | "not-found"
  | "invalid-request"
  | "payload-too-large"
  | "stale-version"
  | "conflict"
  | "misdirected"
  | "rate-limited"
  | "unavailable"
  | "rollback"
  | "scope-deleted"
  | "bad-response";

export class EnvelopeClientError extends Error {
  readonly code: EnvelopeClientErrorCode;
  readonly status: number | null;

  constructor(code: EnvelopeClientErrorCode, message: string, status: number | null = null) {
    super(message);
    this.name = "EnvelopeClientError";
    this.code = code;
    this.status = status;
  }
}

export interface EnvelopeCandidate {
  readonly base: string;
  readonly bytes: Uint8Array;
  readonly version: number;
}

export interface EnvelopePutResult {
  readonly version: number;
  readonly created: boolean;
  /** Present only when at least one configured service did not accept the write. */
  readonly partial?: boolean;
  readonly failedBases?: readonly string[];
}

export interface EnvelopeClient {
  readonly bases: readonly string[];
  /**
   * Stores the sealed envelope. `scope` ties the write to a workspace scope and
   * is sent as `x-envelope-scope`; a later write without the live scope is
   * rejected with `410 scope_deleted`.
   */
  put(
    locator: string,
    envelope: Uint8Array,
    version: number,
    scope?: string
  ): Promise<EnvelopePutResult>;
  /** Services that failed the last put and will be retried on the next update. */
  readonly pendingBases: readonly string[];
  /** Sorted highest version first. A relay that has no envelope is omitted. */
  getCandidates(locator: string): Promise<EnvelopeCandidate[]>;
  get(locator: string): Promise<EnvelopeCandidate | null>;
  delete(locator: string): Promise<void>;
}

export interface EnvelopeClientOptions {
  /** One or more envelope service origins. Each is tried for reads. */
  readonly urls: readonly string[];
  readonly fetchImpl?: EnvelopeFetch;
  readonly timeoutMs?: number;
  readonly attempts?: number;
  readonly maxResponseBytes?: number;
}

const LOCATOR_RE = /^[A-Za-z0-9_-]{43}$/;
const VERSION_RE = /^(0|[1-9][0-9]*)$/;

export function encodeEnvelopeVersion(version: number): string {
  if (!Number.isSafeInteger(version) || version < 1 || version > 2_147_483_647) {
    throw new EnvelopeClientError("invalid-request", "Invalid envelope version.");
  }
  return String(version);
}

export function parseEnvelopeVersion(value: string | null): number {
  if (value === null || !VERSION_RE.test(value)) {
    throw new EnvelopeClientError("bad-response", "The envelope version header is missing.");
  }
  const version = Number(value);
  if (!Number.isSafeInteger(version) || version < 1 || version > 2_147_483_647) {
    throw new EnvelopeClientError("bad-response", "The envelope version header is invalid.");
  }
  return version;
}

function isRetryable(status: number): boolean {
  return status === 429 || status === 503;
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      throw new EnvelopeClientError(
        "payload-too-large",
        "The envelope response is too large.",
        response.status
      );
    }
  }

  if (response.body === null) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > maxBytes) {
      throw new EnvelopeClientError(
        "payload-too-large",
        "The envelope response is too large.",
        response.status
      );
    }
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new EnvelopeClientError(
          "payload-too-large",
          "The envelope response is too large.",
          response.status
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

async function readErrorCode(response: Response): Promise<string | null> {
  try {
    const text = await response.text();
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) {
      const error = (parsed as { readonly error?: unknown }).error;
      return typeof error === "string" ? error : null;
    }
  } catch {
    // An error body is advisory; the status is authoritative.
  }
  return null;
}

function errorForStatus(status: number, code: string | null): EnvelopeClientError {
  if (status === 404) {
    return new EnvelopeClientError(
      "not-found",
      "No envelope exists for this recovery key.",
      status
    );
  }
  if (status === 400) {
    return new EnvelopeClientError("invalid-request", "The envelope request was rejected.", status);
  }
  if (status === 409) {
    return code === "stale_version"
      ? new EnvelopeClientError(
          "stale-version",
          "A newer envelope version already exists at this locator.",
          status
        )
      : new EnvelopeClientError(
          "conflict",
          "The envelope version conflicts with the stored envelope.",
          status
        );
  }
  if (status === 413) {
    return new EnvelopeClientError("payload-too-large", "The envelope is too large.", status);
  }
  if (status === 421) {
    return new EnvelopeClientError("misdirected", "The envelope service is misdirected.", status);
  }
  if (status === 429) {
    return new EnvelopeClientError(
      "rate-limited",
      "The envelope service is rate limiting.",
      status
    );
  }
  if (status === 503) {
    return new EnvelopeClientError("unavailable", "The envelope service is unavailable.", status);
  }
  if (status === 410) {
    return new EnvelopeClientError(
      "scope-deleted",
      "This workspace's envelope scope was deleted.",
      status
    );
  }
  return new EnvelopeClientError("bad-response", "The envelope service returned an error.", status);
}

async function fetchWithTimeout(
  fetchImpl: EnvelopeFetch,
  input: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => {
        controller.abort();
        reject(new EnvelopeClientError("unavailable", "The envelope request timed out."));
      },
      Math.max(1, timeoutMs)
    );
  });

  try {
    return await Promise.race([fetchImpl(input, { ...init, signal: controller.signal }), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createEnvelopeClient(options: EnvelopeClientOptions): EnvelopeClient {
  const bases = options.urls.map((url) => url.replace(/\/+$/, "")).filter((url) => url !== "");
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? ENVELOPE_REQUEST_TIMEOUT_MS;
  const attempts = Math.max(1, options.attempts ?? ENVELOPE_REQUEST_ATTEMPTS);
  const maxResponseBytes = options.maxResponseBytes ?? ENVELOPE_MAX_RESPONSE_BYTES;
  const failedBases = new Set<string>();
  let lastVersion: number | null = null;

  async function request(
    base: string,
    path: string,
    init: RequestInit
  ): Promise<{ response: Response; body: string | null }> {
    let lastError: EnvelopeClientError | null = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      let response: Response;
      try {
        response = await fetchWithTimeout(fetchImpl, `${base}${path}`, init, timeoutMs);
      } catch (error) {
        lastError =
          error instanceof EnvelopeClientError
            ? error
            : new EnvelopeClientError("unavailable", "The envelope service could not be reached.");
        if (attempt + 1 < attempts) continue;
        throw lastError;
      }

      if (isRetryable(response.status) && attempt + 1 < attempts) continue;
      const body = response.ok ? null : await readErrorCode(response);
      return { response, body };
    }
    throw (
      lastError ??
      new EnvelopeClientError("unavailable", "The envelope service could not be reached.")
    );
  }

  async function put(
    locator: string,
    envelope: Uint8Array,
    version: number,
    scope?: string
  ): Promise<EnvelopePutResult> {
    if (!LOCATOR_RE.test(locator)) {
      throw new EnvelopeClientError("invalid-request", "Invalid envelope locator.");
    }
    const versionText = encodeEnvelopeVersion(version);
    if (envelope.length === 0 || envelope.length > maxResponseBytes) {
      throw new EnvelopeClientError("invalid-request", "Invalid envelope size.");
    }
    // Validate the local layout before spending a request; the service stays
    // opaque and never sees this parse.
    parseEnvelope(envelope);

    if (bases.length === 0) {
      throw new EnvelopeClientError("unavailable", "No envelope service is configured.");
    }

    // Retrying the same version targets only the services that failed last
    // time; a new version is sent to every service so healthy replicas catch up.
    const retryOnly = lastVersion === version && failedBases.size > 0;
    const targets = retryOnly ? bases.filter((base) => failedBases.has(base)) : bases;
    if (targets.length === 0) {
      throw new EnvelopeClientError("unavailable", "No envelope service is configured.");
    }

    const results = await Promise.allSettled(
      targets.map(async (base) => {
        const { response, body } = await request(base, `/envelopes/${locator}`, {
          method: "PUT",
          headers: {
            "content-type": "application/octet-stream",
            "x-envelope-version": versionText,
            ...(scope === undefined ? {} : { "x-envelope-scope": scope })
          },
          body: new Uint8Array(envelope).buffer
        });
        if (response.status === 200 || response.status === 201) {
          return {
            base,
            version: parseEnvelopeVersion(response.headers.get("x-envelope-version")),
            created: response.status === 201
          };
        }
        throw errorForStatus(response.status, body);
      })
    );

    const successful: Array<{ base: string; version: number; created: boolean }> = [];
    let firstError: EnvelopeClientError | null = null;
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index]!;
      const base = targets[index]!;
      if (result.status === "fulfilled") {
        failedBases.delete(base);
        successful.push(result.value);
        continue;
      }
      failedBases.add(base);
      const reason: unknown = result.reason;
      firstError ??=
        reason instanceof EnvelopeClientError
          ? reason
          : new EnvelopeClientError("unavailable", "The envelope could not be stored.");
    }

    if (successful.length === 0) {
      throw (
        firstError ?? new EnvelopeClientError("unavailable", "The envelope could not be stored.")
      );
    }

    lastVersion = version;
    const versionStored = successful.reduce(
      (maximum, result) => Math.max(maximum, result.version),
      0
    );
    const created = successful.some((result) => result.created);
    if (failedBases.size === 0) return { version: versionStored, created };
    return {
      version: versionStored,
      created,
      partial: true,
      failedBases: [...failedBases]
    };
  }

  async function getCandidates(locator: string): Promise<EnvelopeCandidate[]> {
    if (!LOCATOR_RE.test(locator)) {
      throw new EnvelopeClientError("invalid-request", "Invalid envelope locator.");
    }
    if (bases.length === 0) {
      throw new EnvelopeClientError("unavailable", "No envelope service is configured.");
    }

    const results = await Promise.allSettled(
      bases.map(async (base): Promise<EnvelopeCandidate> => {
        const { response, body } = await request(base, `/envelopes/${locator}`, {
          method: "GET",
          headers: { accept: "application/octet-stream" }
        });
        if (response.status !== 200) throw errorForStatus(response.status, body);
        const version = parseEnvelopeVersion(response.headers.get("x-envelope-version"));
        const bytes = await readCapped(response, maxResponseBytes);
        if (bytes.length === 0) {
          throw new EnvelopeClientError("bad-response", "The envelope response was empty.", 200);
        }
        return { base, bytes, version };
      })
    );

    const candidates: EnvelopeCandidate[] = [];
    let firstError: EnvelopeClientError | null = null;
    let sawNotFound = false;
    for (const result of results) {
      if (result.status === "fulfilled") {
        candidates.push(result.value);
        continue;
      }
      const reason: unknown = result.reason;
      const error =
        reason instanceof EnvelopeClientError
          ? reason
          : new EnvelopeClientError("unavailable", "The envelope could not be read.");
      if (error.code === "not-found") {
        sawNotFound = true;
        continue;
      }
      firstError ??= error;
    }

    if (candidates.length === 0) {
      if (firstError !== null) throw firstError;
      if (sawNotFound) return [];
      throw new EnvelopeClientError("not-found", "No envelope exists for this recovery key.");
    }

    return candidates.sort((left, right) => right.version - left.version);
  }

  return {
    bases,
    get pendingBases() {
      return [...failedBases];
    },
    put,
    getCandidates,
    async get(locator) {
      const candidates = await getCandidates(locator);
      return candidates[0] ?? null;
    },
    async delete(locator) {
      if (!LOCATOR_RE.test(locator)) {
        throw new EnvelopeClientError("invalid-request", "Invalid envelope locator.");
      }
      const results = await Promise.allSettled(
        bases.map(async (base) => {
          const { response, body } = await request(base, `/envelopes/${locator}`, {
            method: "DELETE"
          });
          if (response.status === 204 || response.status === 404) return;
          throw errorForStatus(response.status, body);
        })
      );
      const failure = results.find((result) => result.status === "rejected");
      if (failure !== undefined && failure.status === "rejected") {
        const reason: unknown = failure.reason;
        throw reason instanceof EnvelopeClientError
          ? reason
          : new EnvelopeClientError("unavailable", "The envelope could not be deleted.");
      }
    }
  };
}

/**
 * Opens the highest version that unwraps. A higher envelope that does not open
 * is surfaced as `tampered: true`; the caller may warn but must never create a
 * new owner from a failed restore. When a pinned version is supplied, a
 * candidate below it is never opened: if only lower versions exist, the restore
 * fails closed as a rollback instead of silently restoring an older envelope.
 */
export interface OpenedAccountSecret {
  readonly accountSecret: Uint8Array;
  readonly candidate: EnvelopeCandidate;
  /** A higher version was present but failed to open. */
  readonly tampered: boolean;
  /** The highest version that failed above the opened one, if any. */
  readonly failedVersion: number | null;
}

/**
 * Fails closed when the highest available version is below the pinned version.
 * Exported so callers can distinguish a rollback before doing any AEAD work.
 */
export function assertEnvelopePin(
  candidates: readonly EnvelopeCandidate[],
  pinnedVersion: number | null
): void {
  if (pinnedVersion === null || candidates.length === 0) return;
  const highest = candidates.reduce(
    (maximum, candidate) => Math.max(maximum, candidate.version),
    0
  );
  if (highest < pinnedVersion) {
    throw new EnvelopeClientError(
      "rollback",
      `The highest available envelope version (${highest}) is lower than the pinned version (${pinnedVersion}).`,
      null
    );
  }
}

export function openHighestEnvelope(
  candidates: readonly EnvelopeCandidate[],
  open: (bytes: Uint8Array) => Uint8Array,
  pinnedVersion: number | null = null
): OpenedAccountSecret {
  const ordered = [...candidates].sort((left, right) => right.version - left.version);
  if (ordered.length === 0) {
    throw new EnvelopeClientError("not-found", "No envelope exists for this recovery key.");
  }
  assertEnvelopePin(ordered, pinnedVersion);

  let failed: EnvelopeCandidate | null = null;
  let failedError: unknown = null;
  for (const candidate of ordered) {
    // Never fall back below a pin. Lower candidates after a failed higher one
    // are not a valid restore path.
    if (pinnedVersion !== null && candidate.version < pinnedVersion) continue;
    try {
      const accountSecret = open(candidate.bytes);
      return {
        accountSecret,
        candidate,
        tampered: failed !== null,
        failedVersion: failed?.version ?? null
      };
    } catch (error) {
      if (failed === null) {
        failed = candidate;
        failedError = error;
      }
    }
  }
  if (failedError !== null) throw failedError;
  throw new EnvelopeClientError("not-found", "No envelope exists for this recovery key.");
}

/** Maps an envelope open failure to the UI's fail-closed reason. */
export function envelopeOpenReason(error: unknown): AccountSecretErrorCode | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (
      code === "checksum" ||
      code === "invalid-recovery-key" ||
      code === "invalid-envelope" ||
      code === "unsupported-version" ||
      code === "unsupported-kdf" ||
      code === "wrong-key" ||
      code === "tampered-header"
    ) {
      return code;
    }
  }
  return null;
}
