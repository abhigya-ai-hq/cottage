/**
 * Workspace access port and same-origin transport.
 *
 * One-workspace onboarding asks the backend, before any create or join screen,
 * what already exists for this signed-in account. The client is cookie-
 * authenticated and same-origin (`/api/workspace*`); it never sends the Account
 * Secret, the recovery key, or any derived key material except the owner auth
 * public key, which is public by construction.
 *
 * Every failure is a fixed kind. Backend error text is never returned, so a
 * caller cannot render it.
 */

const WORKSPACE_BASE = "/api/workspace";
const WORKSPACE_REQUEST_TIMEOUT_MS = 10_000;

/** 43-char base64url for a 32-byte key (owner auth pub / locator / device id). */
const BASE64URL_43_RE = /^[A-Za-z0-9_-]{43}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const WORKSPACE_LABEL_MAX_LENGTH = 100;

export type WorkspaceFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** One device row reported by the backend for the `exists` state. */
export interface WorkspaceDevice {
  readonly label: string;
  readonly lastSeenAt: string;
}

/** The backend's answer to "what is this account's workspace state?". */
export type WorkspaceState =
  | { readonly kind: "none" }
  | { readonly kind: "exists"; readonly devices: readonly WorkspaceDevice[] }
  | { readonly kind: "resetting"; readonly retryable: boolean }
  | { readonly kind: "setup_incomplete" };

export type WorkspaceAccessErrorKind =
  | "workspace_exists"
  | "setup_incomplete"
  | "workspace_reset"
  | "quota_reset_limited"
  | "reset_in_progress"
  | "reset_incomplete"
  | "reset_unsupported_legacy"
  | "scope_deleted"
  | "expired"
  | "unavailable"
  | "malformed";

export class WorkspaceAccessError extends Error {
  readonly code: WorkspaceAccessErrorKind;
  /** Server-supplied retry hint for `quota_reset_limited`. */
  retryAt: string | null;

  constructor(code: WorkspaceAccessErrorKind, message: string, retryAt: string | null = null) {
    super(message);
    this.name = "WorkspaceAccessError";
    this.code = code;
    this.retryAt = retryAt;
  }
}

export type WorkspaceStateResult =
  | { readonly kind: "ok"; readonly state: WorkspaceState }
  | { readonly kind: "error"; readonly error: WorkspaceAccessError };

export type WorkspaceClaimResult =
  | { readonly kind: "ok"; readonly workspaceId: string; readonly envelopeScope: string }
  | { readonly kind: "error"; readonly error: WorkspaceAccessError };

export type WorkspaceReportResult =
  | { readonly kind: "active"; readonly workspaceId: string; readonly envelopeScope: string | null }
  | { readonly kind: "workspace_reset" }
  | { readonly kind: "error"; readonly error: WorkspaceAccessError };

export type WorkspaceResetResult =
  | { readonly kind: "ok" }
  | { readonly kind: "error"; readonly error: WorkspaceAccessError };

export interface WorkspaceClaimInput {
  /** Base64url 32-byte owner auth public key; public by construction. */
  readonly ownerAuthPub: string;
  /** Base64url device public key, from `device.ts`. */
  readonly deviceId: string;
  /** Coarse self-label, e.g. "Chrome on macOS". */
  readonly label: string;
}

export interface WorkspaceReportInput {
  readonly ownerAuthPub: string;
  /** Envelope locator, present only when the caller claims it. */
  readonly locator?: string;
  readonly deviceId: string;
  readonly label: string;
}

/**
 * The one-workspace onboarding contract. `claim` provisions a fresh workspace
 * and returns its envelope scope; `reportDevice` transitions it to active and
 * verifies it was not reset in the process.
 */
export interface WorkspaceAccess {
  getState(): Promise<WorkspaceStateResult>;
  claim(input: WorkspaceClaimInput): Promise<WorkspaceClaimResult>;
  reportDevice(input: WorkspaceReportInput): Promise<WorkspaceReportResult>;
  reset(): Promise<WorkspaceResetResult>;
}

export interface WorkspaceAccessClientOptions {
  readonly fetch?: WorkspaceFetch;
  readonly timeoutMs?: number;
}

const NON_MALFORMED_ERRORS: ReadonlySet<string> = new Set<string>([
  "workspace_exists",
  "setup_incomplete",
  "workspace_reset",
  "quota_reset_limited",
  "reset_in_progress",
  "reset_incomplete",
  "reset_unsupported_legacy",
  "scope_deleted",
  "unavailable"
]);

function errorField(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const value = (body as { readonly error?: unknown }).error;
  return typeof value === "string" ? value : null;
}

function retryAtField(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const value = (body as { readonly retryAt?: unknown }).retryAt;
  if (typeof value !== "string") return null;
  return Number.isNaN(new Date(value).getTime()) ? null : value;
}

function errorMessage(code: string): string {
  switch (code) {
    case "workspace_exists":
      return "This account already has a workspace.";
    case "setup_incomplete":
      return "This account's workspace setup did not finish.";
    case "workspace_reset":
      return "This workspace was reset.";
    case "scope_deleted":
      return "This workspace's envelope scope was deleted.";
    case "quota_reset_limited":
      return "Workspace resets are rate limited.";
    case "reset_in_progress":
      return "A workspace reset is still in progress.";
    case "reset_incomplete":
      return "The workspace reset did not finish.";
    case "reset_unsupported_legacy":
      return "This workspace is too old to reset.";
    case "unavailable":
      return "The workspace service could not be reached.";
    case "expired":
      return "Your session expired. Sign in again.";
    default:
      return "The workspace service returned an error.";
  }
}

function errorKind(status: number, code: string | null): WorkspaceAccessError {
  // An auth failure is an expired session, not a connection problem, and it
  // wins over any body code the server might also attach.
  if (status === 401 || status === 403) {
    return new WorkspaceAccessError("expired", errorMessage("expired"));
  }
  if (code !== null && NON_MALFORMED_ERRORS.has(code)) {
    return new WorkspaceAccessError(code as WorkspaceAccessErrorKind, errorMessage(code));
  }
  if (status >= 500 || status === 0 || status === 408) {
    return new WorkspaceAccessError("unavailable", "The workspace service could not be reached.");
  }
  return new WorkspaceAccessError(
    "malformed",
    "The workspace service returned an invalid response."
  );
}

async function fetchWithTimeout(
  fetchImpl: WorkspaceFetch,
  input: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    return await fetchImpl(input, { ...init, signal: controller.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseDevices(body: unknown): WorkspaceDevice[] | null {
  const record = asRecord(body);
  if (record === null) return null;
  const raw = record.devices;
  if (raw !== undefined && !Array.isArray(raw)) return null;
  const devices: WorkspaceDevice[] = [];
  for (const entry of (raw ?? []) as unknown[]) {
    const device = asRecord(entry);
    if (device === null) continue;
    const label = typeof device.label === "string" ? device.label.trim() : "";
    const lastSeenAt = typeof device.lastSeenAt === "string" ? device.lastSeenAt : "";
    if (label === "" && lastSeenAt === "") continue;
    devices.push({ label, lastSeenAt });
  }
  return devices;
}

function parseState(body: unknown): WorkspaceState | null {
  const record = asRecord(body);
  if (record === null || typeof record.state !== "string") return null;
  switch (record.state) {
    case "none":
      return { kind: "none" };
    case "exists": {
      const devices = parseDevices(body);
      if (devices === null) return null;
      return { kind: "exists", devices };
    }
    case "resetting":
      return { kind: "resetting", retryable: record.retryable === true };
    case "setup_incomplete":
      return { kind: "setup_incomplete" };
    default:
      return null;
  }
}

function validateLabel(label: string): boolean {
  const trimmed = label.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= WORKSPACE_LABEL_MAX_LENGTH &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(trimmed)
  );
}

function claimBody(input: WorkspaceClaimInput): string | null {
  if (!BASE64URL_43_RE.test(input.ownerAuthPub)) return null;
  if (!DEVICE_ID_RE.test(input.deviceId)) return null;
  if (!validateLabel(input.label)) return null;
  return JSON.stringify({
    ownerAuthPub: input.ownerAuthPub,
    deviceId: input.deviceId,
    label: input.label.trim()
  });
}

function reportBody(input: WorkspaceReportInput): string | null {
  if (!BASE64URL_43_RE.test(input.ownerAuthPub)) return null;
  if (!DEVICE_ID_RE.test(input.deviceId)) return null;
  if (!validateLabel(input.label)) return null;
  if (input.locator !== undefined && !BASE64URL_43_RE.test(input.locator)) return null;
  return JSON.stringify({
    ownerAuthPub: input.ownerAuthPub,
    ...(input.locator === undefined ? {} : { locator: input.locator }),
    deviceId: input.deviceId,
    label: input.label.trim()
  });
}

/**
 * The production transport: same-origin `/api/workspace*`, session cookies, a
 * 10-second timeout, and strict response parsing. A failed or non-JSON response
 * is surfaced as `unavailable` or `malformed`, never as backend text.
 */
export function createWorkspaceAccessClient(
  options: WorkspaceAccessClientOptions = {}
): WorkspaceAccess {
  const fetchImpl: WorkspaceFetch =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs = options.timeoutMs ?? WORKSPACE_REQUEST_TIMEOUT_MS;

  async function send(
    path: string,
    init: RequestInit = {}
  ): Promise<{ response: Response; body: unknown } | null> {
    const response = await fetchWithTimeout(
      fetchImpl,
      `${WORKSPACE_BASE}${path}`,
      {
        ...init,
        credentials: "include",
        cache: "no-store",
        mode: "same-origin",
        redirect: "error",
        referrerPolicy: "no-referrer"
      },
      timeoutMs
    );
    if (response === null) return null;
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { response, body };
  }

  return {
    async getState(): Promise<WorkspaceStateResult> {
      const result = await send("");
      if (result === null) {
        return {
          kind: "error",
          error: new WorkspaceAccessError(
            "unavailable",
            "The workspace service could not be reached."
          )
        };
      }
      if (!result.response.ok) {
        return { kind: "error", error: errorKind(result.response.status, errorField(result.body)) };
      }
      const state = parseState(result.body);
      return state === null
        ? {
            kind: "error",
            error: new WorkspaceAccessError(
              "malformed",
              "The workspace service returned an invalid response."
            )
          }
        : { kind: "ok", state };
    },

    async claim(input: WorkspaceClaimInput): Promise<WorkspaceClaimResult> {
      const body = claimBody(input);
      if (body === null) {
        return {
          kind: "error",
          error: new WorkspaceAccessError("malformed", "The workspace claim is invalid.")
        };
      }
      const result = await send("/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body
      });
      if (result === null) {
        return {
          kind: "error",
          error: new WorkspaceAccessError(
            "unavailable",
            "The workspace service could not be reached."
          )
        };
      }
      if (!result.response.ok) {
        return { kind: "error", error: errorKind(result.response.status, errorField(result.body)) };
      }
      const record = asRecord(result.body);
      const workspaceId = record?.workspaceId;
      const envelopeScope = record?.envelopeScope;
      if (typeof workspaceId !== "string" || typeof envelopeScope !== "string") {
        return {
          kind: "error",
          error: new WorkspaceAccessError(
            "malformed",
            "The workspace service returned an invalid response."
          )
        };
      }
      return { kind: "ok", workspaceId, envelopeScope };
    },

    async reportDevice(input: WorkspaceReportInput): Promise<WorkspaceReportResult> {
      const body = reportBody(input);
      if (body === null) {
        return {
          kind: "error",
          error: new WorkspaceAccessError("malformed", "The workspace report is invalid.")
        };
      }
      const result = await send("/device", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body
      });
      if (result === null) {
        return {
          kind: "error",
          error: new WorkspaceAccessError(
            "unavailable",
            "The workspace service could not be reached."
          )
        };
      }
      if (!result.response.ok) {
        const code = errorField(result.body);
        // `410 scope_deleted` and an explicit `workspace_reset` code both mean the
        // old workspace went away: the caller discards its pending record and
        // re-checks instead of revealing a recovery key.
        if (
          result.response.status === 410 ||
          code === "workspace_reset" ||
          code === "scope_deleted"
        ) {
          return { kind: "workspace_reset" };
        }
        const error = errorKind(result.response.status, code);
        // `quota_reset_limited` is the only error that carries a retry hint.
        if (error.code === "quota_reset_limited") {
          error.retryAt = retryAtField(result.body);
        }
        return { kind: "error", error };
      }
      const record = asRecord(result.body);
      if (record === null || record.status !== "active" || typeof record.workspaceId !== "string") {
        return {
          kind: "error",
          error: new WorkspaceAccessError(
            "malformed",
            "The workspace service returned an invalid response."
          )
        };
      }
      const envelopeScope =
        record.envelopeScope === undefined || record.envelopeScope === null
          ? null
          : typeof record.envelopeScope === "string"
            ? record.envelopeScope
            : null;
      return { kind: "active", workspaceId: record.workspaceId, envelopeScope };
    },

    async reset(): Promise<WorkspaceResetResult> {
      const result = await send("/reset", { method: "POST" });
      if (result === null) {
        return {
          kind: "error",
          error: new WorkspaceAccessError(
            "unavailable",
            "The workspace service could not be reached."
          )
        };
      }
      if (!result.response.ok) {
        const code = errorField(result.body);
        const error = errorKind(result.response.status, code);
        if (error.code === "quota_reset_limited") {
          error.retryAt = retryAtField(result.body);
        }
        return { kind: "error", error };
      }
      return { kind: "ok" };
    }
  };
}

/**
 * In-memory fake for tests. State and outcomes are configurable, and every
 * call is recorded so a test can assert the claim -> report order.
 */
export interface FakeWorkspaceAccess extends WorkspaceAccess {
  state: WorkspaceState;
  /** When set, `getState()` returns this error instead of `state`. */
  stateError: WorkspaceAccessError | null;
  claimError: WorkspaceAccessError | null;
  reportOutcome: "active" | "workspace_reset" | "error";
  reportError: WorkspaceAccessError | null;
  reportEnvelopeScope: string | null;
  resetError: WorkspaceAccessError | null;
  readonly claimCalls: WorkspaceClaimInput[];
  readonly reportCalls: WorkspaceReportInput[];
  resetCalls: number;
}

export function createFakeWorkspaceAccess(options?: {
  state?: WorkspaceState;
  stateError?: WorkspaceAccessError | null;
  claimError?: WorkspaceAccessError | null;
  reportOutcome?: FakeWorkspaceAccess["reportOutcome"];
  reportError?: WorkspaceAccessError | null;
  reportEnvelopeScope?: string | null;
  resetError?: WorkspaceAccessError | null;
}): FakeWorkspaceAccess {
  const fake: FakeWorkspaceAccess = {
    state: options?.state ?? { kind: "none" },
    stateError: options?.stateError ?? null,
    claimError: options?.claimError ?? null,
    reportOutcome: options?.reportOutcome ?? "active",
    reportError: options?.reportError ?? null,
    reportEnvelopeScope: options?.reportEnvelopeScope ?? "scope-test",
    resetError: options?.resetError ?? null,
    claimCalls: [],
    reportCalls: [],
    resetCalls: 0,
    async getState() {
      if (fake.stateError !== null) return { kind: "error", error: fake.stateError };
      return { kind: "ok", state: fake.state };
    },
    async claim(input) {
      fake.claimCalls.push(input);
      if (fake.claimError !== null) return { kind: "error", error: fake.claimError };
      return { kind: "ok", workspaceId: "ws-test", envelopeScope: "scope-test" };
    },
    async reportDevice(input) {
      fake.reportCalls.push(input);
      if (fake.reportOutcome === "workspace_reset") return { kind: "workspace_reset" };
      if (fake.reportOutcome === "error" && fake.reportError !== null) {
        return { kind: "error", error: fake.reportError };
      }
      return {
        kind: "active",
        workspaceId: "ws-test",
        envelopeScope: fake.reportEnvelopeScope
      };
    },
    async reset() {
      fake.resetCalls += 1;
      if (fake.resetError !== null) return { kind: "error", error: fake.resetError };
      return { kind: "ok" };
    }
  };
  return fake;
}
