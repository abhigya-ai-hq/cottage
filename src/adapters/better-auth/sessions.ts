/**
 * Same-origin client for the cookie-session management endpoints.
 *
 * The list response is metadata only: the backend deliberately never returns a
 * session token. Parsing still allowlists the fields this page renders, so a
 * token accidentally added to the body cannot reach component state. Every
 * call sends the HttpOnly same-origin cookie, asks for no-store, and reduces
 * failures to fixed kinds rather than backend message text.
 */

import { configuredAuthBaseUrl } from "./http";

export type SessionSummary = {
  readonly id: string;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly expiresAt: string | null;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  readonly current: boolean;
};

export type SessionsErrorKind =
  | "unauthenticated"
  | "forbidden"
  | "rate-limited"
  | "network"
  | "server"
  | "unknown";

export type SessionsResult =
  | { readonly kind: "ok"; readonly sessions: readonly SessionSummary[] }
  | { readonly kind: "revoked" }
  /** The row was already gone; the desired end state is still true. */
  | { readonly kind: "gone" }
  | { readonly kind: SessionsErrorKind };

export interface SessionsPort {
  /** Lists the signed-in account's sessions. Never returns a token. */
  list(): Promise<SessionsResult>;
  /** Revokes one of the signed-in account's sessions. */
  revoke(sessionId: string): Promise<SessionsResult>;
}

export type SessionsFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface SessionsClientOptions {
  /** Defaults to `VITE_AUTH_BASE_URL` or the same-origin `/api/auth`. */
  readonly baseUrl?: string;
  /** Injection point for tests; defaults to the page's fetch. */
  readonly fetch?: SessionsFetch;
}

function textField(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function dateField(value: unknown): string | null {
  const raw = textField(value);
  if (raw === null) return null;
  return Number.isNaN(new Date(raw).getTime()) ? null : raw;
}

function parseSessions(body: unknown): readonly SessionSummary[] | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const rawSessions = (body as { readonly sessions?: unknown }).sessions;
  if (!Array.isArray(rawSessions)) return null;

  const sessions: SessionSummary[] = [];
  for (const raw of rawSessions) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    const id = textField(record.id);
    if (id === null) continue;
    sessions.push({
      id,
      createdAt: dateField(record.createdAt),
      updatedAt: dateField(record.updatedAt),
      expiresAt: dateField(record.expiresAt),
      ipAddress: textField(record.ipAddress),
      userAgent: textField(record.userAgent),
      current: record.current === true
    });
  }
  return sessions;
}

function errorKind(status: number): SessionsErrorKind {
  if (status === 401) return "unauthenticated";
  if (status === 403) return "forbidden";
  if (status === 429) return "rate-limited";
  if (status >= 500) return "server";
  return "unknown";
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

export function createSessionsClient(options: SessionsClientOptions = {}): SessionsPort {
  const baseUrl = configuredAuthBaseUrl(options.baseUrl);
  const fetchImpl: SessionsFetch =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function request(path: string, init: RequestInit): Promise<Response | null> {
    try {
      return await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        credentials: "include",
        cache: "no-store",
        mode: "same-origin",
        redirect: "error",
        referrerPolicy: "no-referrer"
      });
    } catch {
      return null;
    }
  }

  return {
    async list(): Promise<SessionsResult> {
      const response = await request("/sessions", { method: "GET" });
      if (response === null) return { kind: "network" };
      if (!response.ok) {
        await discard(response);
        return { kind: errorKind(response.status) };
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return { kind: "unknown" };
      }
      const sessions = parseSessions(body);
      return sessions === null ? { kind: "unknown" } : { kind: "ok", sessions };
    },

    async revoke(sessionId: string): Promise<SessionsResult> {
      if (sessionId === "") return { kind: "unknown" };
      const response = await request("/sessions/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId })
      });
      if (response === null) return { kind: "network" };
      if (response.status === 404) {
        await discard(response);
        return { kind: "gone" };
      }
      if (!response.ok) {
        await discard(response);
        return { kind: errorKind(response.status) };
      }
      await discard(response);
      return { kind: "revoked" };
    }
  };
}

/** The page's shared client. It always targets the configured auth base. */
export const sessionsClient: SessionsPort = createSessionsClient();
