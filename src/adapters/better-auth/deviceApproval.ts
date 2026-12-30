/**
 * Same-origin client for the device sign-in approval endpoints.
 *
 * The page never owns a device code beyond the request: `check` sends it as a
 * query parameter because that is the backend contract, and `approve`/`deny`
 * send it in a JSON body. Every call is same-origin, cookie-authenticated, and
 * uncached. Response bodies are consulted only for a small allowlist of status
 * words; backend message text is discarded.
 */

import { configuredAuthBaseUrl } from "./http";

/** The only client allowed to redeem a code on this page. */
export const DEVICE_APPROVAL_CLIENT_ID = "cottage-app";
/** Fixed, user-facing name; the backend contract has one client. */
export const DEVICE_APPROVAL_CLIENT_NAME = "Cottage app";

export type DeviceApprovalErrorKind =
  | "invalid"
  | "expired"
  | "decided"
  | "unauthenticated"
  | "rate-limited"
  | "network"
  | "unknown";

export type DeviceApprovalResult =
  | { readonly kind: "pending"; readonly clientName: string }
  | { readonly kind: "approved" }
  | { readonly kind: "denied" }
  | { readonly kind: DeviceApprovalErrorKind };

export interface DeviceApprovalPort {
  /** Confirms the code exists, is unexpired, and is still waiting for a decision. */
  check(userCode: string): Promise<DeviceApprovalResult>;
  approve(userCode: string): Promise<DeviceApprovalResult>;
  deny(userCode: string): Promise<DeviceApprovalResult>;
}

export type DeviceApprovalFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface DeviceApprovalClientOptions {
  /** Defaults to `VITE_AUTH_BASE_URL` or the same-origin `/api/auth`. */
  readonly baseUrl?: string;
  /** Injection point for tests; defaults to the page's fetch. */
  readonly fetch?: DeviceApprovalFetch;
}

type Action = "check" | "approve" | "deny";

const PENDING_STATES = new Set(["pending", "waiting", "authorization_pending", "slow_down"]);
const APPROVED_STATES = new Set(["approved", "authorized", "success", "ok"]);
const DENIED_STATES = new Set(["denied", "cancelled", "canceled", "rejected", "access_denied"]);
const DECIDED_STATES = new Set([
  "used",
  "consumed",
  "decided",
  "claimed",
  "already_used",
  "device_code_already_processed",
  "invalid_grant"
]);
const EXPIRED_STATES = new Set([
  "expired",
  "timeout",
  "timed_out",
  "expired_token",
  "expired_user_code"
]);
const INVALID_STATES = new Set([
  "invalid",
  "not_found",
  "unknown_code",
  "invalid_request",
  "invalid_user_code",
  "invalid_client"
]);
const RATE_STATES = new Set(["rate_limited", "too_many_requests"]);

function textField(body: unknown, ...names: string[]): string | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  for (const name of names) {
    const value = record[name];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

function statusWord(body: unknown): string | null {
  const value = textField(body, "status", "state");
  if (value === null) return null;
  const normalized = value.toLowerCase();
  return normalized === "" ? null : normalized;
}

function pending(): DeviceApprovalResult {
  return { kind: "pending", clientName: DEVICE_APPROVAL_CLIENT_NAME };
}

/**
 * Maps a body-level status word to a result. An absent status is a plain
 * success for the action; an unrecognized status is never treated as success.
 */
function interpretStatus(status: string, action: Action): DeviceApprovalResult {
  if (PENDING_STATES.has(status)) {
    return action === "check" ? pending() : { kind: "unknown" };
  }
  if (INVALID_STATES.has(status)) return { kind: "invalid" };
  if (EXPIRED_STATES.has(status)) return { kind: "expired" };
  if (RATE_STATES.has(status)) return { kind: "rate-limited" };

  const approved = APPROVED_STATES.has(status);
  const denied = DENIED_STATES.has(status);
  const decided = DECIDED_STATES.has(status);

  if (action === "check") {
    return approved || denied || decided ? { kind: "decided" } : { kind: "unknown" };
  }
  if (action === "approve") {
    if (approved) return { kind: "approved" };
    return denied || decided ? { kind: "decided" } : { kind: "unknown" };
  }
  if (denied) return { kind: "denied" };
  return approved || decided ? { kind: "decided" } : { kind: "unknown" };
}

function interpret(response: Response, body: unknown, action: Action): DeviceApprovalResult {
  // better-auth reports device errors as `{ error: "expired_token" }` with HTTP
  // 400, not as a body `status`. Read the error code before the status
  // fallback, or an expired/used code is misreported as "invalid".
  const error = textField(body, "error", "code");
  if (error !== null) {
    const mapped = interpretStatus(error.toLowerCase(), action);
    if (mapped.kind !== "unknown") return mapped;
  }

  if (response.status === 401) return { kind: "unauthenticated" };
  if (response.status === 429) return { kind: "rate-limited" };
  if (response.status === 410) return { kind: "expired" };
  if (response.status === 409) return { kind: "decided" };
  if (response.status === 400 || response.status === 404) return { kind: "invalid" };
  if (!response.ok) return { kind: "unknown" };

  const status = statusWord(body);
  if (status !== null) {
    // A code minted for another client must not be approved here, even while
    // it is still pending.
    if (action === "check") {
      const clientId = textField(body, "clientId", "client_id");
      if (clientId !== null && clientId !== DEVICE_APPROVAL_CLIENT_ID) return { kind: "unknown" };
    }
    return interpretStatus(status, action);
  }

  if (action === "check") {
    const clientId = textField(body, "clientId", "client_id");
    if (clientId !== null && clientId !== DEVICE_APPROVAL_CLIENT_ID) return { kind: "unknown" };
    return pending();
  }
  if (action === "approve") return { kind: "approved" };
  return { kind: "denied" };
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function jsonInit(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  };
}

/**
 * Builds the client. The base URL is resolved once and restricted to the page
 * origin, so a misconfigured environment cannot point this page elsewhere.
 */
export function createDeviceApprovalClient(
  options: DeviceApprovalClientOptions = {}
): DeviceApprovalPort {
  const baseUrl = configuredAuthBaseUrl(options.baseUrl);
  const fetchImpl: DeviceApprovalFetch =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function send(
    path: string,
    init: RequestInit,
    action: Action
  ): Promise<DeviceApprovalResult> {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        mode: "same-origin"
      });
    } catch {
      return { kind: "network" };
    }

    const body = await readJson(response);
    return interpret(response, body, action);
  }

  return {
    check(userCode: string): Promise<DeviceApprovalResult> {
      const query = new URLSearchParams({ user_code: userCode }).toString();
      return send(`/device?${query}`, { method: "GET" }, "check");
    },

    approve(userCode: string): Promise<DeviceApprovalResult> {
      return send("/device/approve", jsonInit({ userCode }), "approve");
    },

    deny(userCode: string): Promise<DeviceApprovalResult> {
      return send("/device/deny", jsonInit({ userCode }), "deny");
    }
  };
}

/** The page's shared client. */
export const deviceApprovalClient: DeviceApprovalPort = createDeviceApprovalClient();
