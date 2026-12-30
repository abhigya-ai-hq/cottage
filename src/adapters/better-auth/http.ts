/**
 * A thin same-origin client for the auth service. The surface is six session
 * calls plus the password-reset pair, and the shapes are stable, so there is
 * no better-auth SDK dependency.
 *
 * Every call sends the HttpOnly session cookie and asks for no-store. The page
 * never reads that cookie. Error bodies are parsed only for a small allowlist
 * of codes; backend message text is discarded.
 */

import {
  AuthFailure,
  safeAuthMessage,
  type AuthErrorCode,
  type AuthPort,
  type AuthSession,
  type SignInInput,
  type SignUpInput,
  type SignUpResult
} from "@/ports/auth";

const env = (import.meta as ImportMeta & { readonly env?: Record<string, string | undefined> }).env;

export const DEFAULT_AUTH_BASE_URL = "/api/auth";

function pageOrigin(): string | null {
  if (typeof window === "undefined") return null;
  const origin = window.location?.origin;
  return typeof origin === "string" && origin !== "" && origin !== "null" ? origin : null;
}

/**
 * The configured auth base, with a trailing slash removed. Only a root-relative
 * path or an absolute URL whose origin is the current page origin is accepted;
 * a cross-origin value falls back to the same-origin default.
 */
export function configuredAuthBaseUrl(
  raw: string | undefined = env?.VITE_AUTH_BASE_URL,
  currentOrigin: string | null = pageOrigin()
): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_AUTH_BASE_URL;

  const candidate = trimmed.replace(/\/+$/, "");
  if (candidate === "") return DEFAULT_AUTH_BASE_URL;

  if (candidate.startsWith("/")) {
    // Root-relative only. `//host` would be scheme-relative and cross-origin.
    if (candidate.startsWith("//")) return DEFAULT_AUTH_BASE_URL;
    try {
      const url = new URL(candidate, "https://same-origin.invalid");
      if (url.origin !== "https://same-origin.invalid" || url.search || url.hash) {
        return DEFAULT_AUTH_BASE_URL;
      }
      return candidate;
    } catch {
      return DEFAULT_AUTH_BASE_URL;
    }
  }

  if (currentOrigin === null) return DEFAULT_AUTH_BASE_URL;

  try {
    const url = new URL(candidate);
    if (url.origin !== currentOrigin || url.username || url.password || url.search || url.hash) {
      return DEFAULT_AUTH_BASE_URL;
    }
    return candidate;
  } catch {
    return DEFAULT_AUTH_BASE_URL;
  }
}

const KNOWN_CODES: Record<string, AuthErrorCode> = {
  INVALID_EMAIL_OR_PASSWORD: "INVALID_EMAIL_OR_PASSWORD",
  USER_ALREADY_EXISTS: "USER_ALREADY_EXISTS",
  PASSWORD_TOO_SHORT: "PASSWORD_TOO_SHORT",
  EMAIL_NOT_VERIFIED: "EMAIL_NOT_VERIFIED",
  RATE_LIMITED: "RATE_LIMITED",
  TOO_MANY_REQUESTS: "RATE_LIMITED"
};

function normalizeCode(value: unknown): AuthErrorCode | null {
  if (typeof value !== "string") return null;
  if (!Object.prototype.hasOwnProperty.call(KNOWN_CODES, value)) return null;
  return KNOWN_CODES[value] ?? null;
}

export type AuthFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface BetterAuthClientOptions {
  /** Defaults to `VITE_AUTH_BASE_URL` or `/api/auth`. */
  readonly baseUrl?: string;
  /** Injection point for tests; defaults to the page's fetch. */
  readonly fetch?: AuthFetch;
}

/**
 * Reads only the error `code`; the message text is discarded. A status-derived
 * fallback covers a body that is missing, unreadable, or not JSON.
 */
async function failure(response: Response, fallback: AuthErrorCode): Promise<AuthFailure> {
  let code = response.status === 429 ? "RATE_LIMITED" : fallback;
  try {
    const body: unknown = await response.json();
    if (body !== null && typeof body === "object" && "code" in body) {
      const mapped = normalizeCode((body as { readonly code?: unknown }).code);
      if (mapped !== null) code = mapped;
    }
  } catch {
    // The fallback already covers this.
  }
  return new AuthFailure(code, response.status);
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

function postInit(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  };
}

function parseSession(body: unknown): AuthSession | null {
  if (body === null || typeof body !== "object") return null;
  const user = (body as { readonly user?: unknown }).user;
  if (user === null || typeof user !== "object") return null;
  const id = (user as { readonly id?: unknown }).id;
  if (typeof id !== "string" || id === "") return null;

  // Email and avatar are display-only and optional: an older response shape
  // without them still restores the session.
  const rawEmail = (user as { readonly email?: unknown }).email;
  const email =
    typeof rawEmail === "string" && rawEmail.trim() !== "" && rawEmail.length <= 320
      ? rawEmail.trim()
      : undefined;

  // Only an HTTPS URL may become an image source, and only within a length a
  // session body could plausibly carry. Anything else keeps the monogram.
  const rawImage = (user as { readonly image?: unknown }).image;
  const image =
    typeof rawImage === "string" &&
    rawImage.trim().startsWith("https://") &&
    rawImage.length <= 2048
      ? rawImage.trim()
      : undefined;

  return {
    userId: id,
    entitled: (user as { readonly entitled?: unknown }).entitled === true,
    ...(email === undefined ? {} : { email }),
    ...(image === undefined ? {} : { image })
  };
}

/**
 * The one request shape every auth call shares: the configured base, the
 * HttpOnly cookie, and no-store. A thrown fetch is a transport failure
 * (offline, DNS, or a refused socket) and becomes the caller's network code.
 */
function cookieRequest(
  fetchImpl: AuthFetch,
  baseUrl: string,
  networkFailure: () => Error
): (path: string, init: RequestInit) => Promise<Response> {
  return async (path, init) => {
    try {
      return await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        credentials: "include",
        cache: "no-store"
      });
    } catch {
      throw networkFailure();
    }
  };
}

/**
 * Creates the auth client. The base URL is fixed at construction, so every
 * request goes to the configured same-origin path and nowhere else.
 */
export function createBetterAuthClient(options: BetterAuthClientOptions = {}): AuthPort {
  const baseUrl = configuredAuthBaseUrl(options.baseUrl);
  const fetchImpl: AuthFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const request = cookieRequest(fetchImpl, baseUrl, () => new AuthFailure("network"));

  return {
    async signUp(input: SignUpInput): Promise<SignUpResult> {
      const origin = pageOrigin();
      const callbackURL = origin === null ? undefined : `${origin}/?email-verified=1`;
      const response = await request(
        "/sign-up/email",
        postInit(callbackURL === undefined ? input : { ...input, callbackURL })
      );
      if (!response.ok) throw await failure(response, "unknown");

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new AuthFailure("unknown", response.status);
      }
      // better-auth returns `{ token: null }` when email verification is
      // required, and a session token otherwise.
      const token =
        body !== null && typeof body === "object"
          ? (body as { readonly token?: unknown }).token
          : undefined;
      return { sessionCreated: typeof token === "string" && token !== "" };
    },

    async sendVerificationEmail(input: { readonly email: string }): Promise<void> {
      const origin = pageOrigin();
      const callbackURL = origin === null ? undefined : `${origin}/?email-verified=1`;
      const response = await request(
        "/send-verification-email",
        postInit(
          callbackURL === undefined ? { email: input.email } : { email: input.email, callbackURL }
        )
      );
      if (!response.ok) throw await failure(response, "unknown");
      await discard(response);
    },

    async signIn(input: SignInInput): Promise<void> {
      const response = await request("/sign-in/email", postInit(input));
      if (!response.ok) {
        const fallback = response.status === 401 ? "INVALID_EMAIL_OR_PASSWORD" : "unknown";
        throw await failure(response, fallback);
      }
      await discard(response);
    },

    /** Deletes the server session. Local state is cleared by the caller either way. */
    async signOut(): Promise<void> {
      const response = await request("/sign-out", {
        method: "POST",
        headers: { "Content-Type": "application/json" }
      });
      if (!response.ok) throw await failure(response, "unknown");
      await discard(response);
    },

    async getSession(): Promise<AuthSession | null> {
      const response = await request("/get-session", { method: "GET" });
      if (response.status === 401) {
        await discard(response);
        return null;
      }
      if (!response.ok) throw await failure(response, "unknown");

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new AuthFailure("unknown", response.status);
      }
      return parseSession(body);
    },

    mintToken(): Promise<string> {
      return mintTokenAt("/entitlement-token");
    },

    mintControlToken(): Promise<string> {
      return mintTokenAt("/token");
    }
  };

  async function mintTokenAt(path: string): Promise<string> {
    const response = await request(path, { method: "GET" });
    if (!response.ok) {
      await discard(response);
      if (response.status === 401) throw new AuthFailure("unknown", 401);
      if (response.status === 402) throw new AuthFailure("entitlement", 402);
      if (response.status === 503) throw new AuthFailure("auth_unavailable", 503);
      throw new AuthFailure("unknown", response.status);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new AuthFailure("unknown", response.status);
    }

    const token =
      body !== null && typeof body === "object"
        ? (body as { readonly token?: unknown }).token
        : undefined;
    if (typeof token !== "string" || token === "") {
      throw new AuthFailure("unknown", response.status);
    }
    return token;
  }
}

/** The app's shared client. It always targets the configured auth base. */
export const betterAuthClient: AuthPort = createBetterAuthClient();

/**
 * Password reset failures. The two shared codes reuse the sign-in copy, so a
 * 429 reads exactly like every other rate-limited call and a short password
 * reads like sign-up's rule. Backend message text never becomes a code.
 */
export type PasswordResetErrorCode =
  | "INVALID_TOKEN"
  | "PASSWORD_TOO_SHORT"
  | "RESET_PASSWORD_DISABLED"
  | "RATE_LIMITED"
  | "network"
  | "unknown";

const RESET_MESSAGES: Record<PasswordResetErrorCode, string> = {
  INVALID_TOKEN: "This reset link is invalid or has expired. Request a new one.",
  PASSWORD_TOO_SHORT: safeAuthMessage("PASSWORD_TOO_SHORT"),
  RESET_PASSWORD_DISABLED: "Password reset isn't available right now.",
  RATE_LIMITED: safeAuthMessage("RATE_LIMITED"),
  network: safeAuthMessage("network"),
  unknown: "Could not reset the password. Try again."
};

/** Fixed, safe copy for a reset failure code. */
export function safePasswordResetMessage(code: string | null | undefined): string {
  if (
    code !== null &&
    code !== undefined &&
    Object.prototype.hasOwnProperty.call(RESET_MESSAGES, code)
  ) {
    return RESET_MESSAGES[code as PasswordResetErrorCode];
  }
  return RESET_MESSAGES.unknown;
}

/** A failed reset call, carrying only a code safe to map to fixed copy. */
export class PasswordResetFailure extends Error {
  readonly code: PasswordResetErrorCode;
  /** The HTTP status when the failure came from a response. */
  readonly status?: number;

  constructor(code: PasswordResetErrorCode, status?: number) {
    super(safePasswordResetMessage(code));
    this.name = "PasswordResetFailure";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

const RESET_CODES: Record<string, PasswordResetErrorCode> = {
  INVALID_TOKEN: "INVALID_TOKEN",
  PASSWORD_TOO_SHORT: "PASSWORD_TOO_SHORT",
  RESET_PASSWORD_DISABLED: "RESET_PASSWORD_DISABLED",
  RATE_LIMITED: "RATE_LIMITED",
  TOO_MANY_REQUESTS: "RATE_LIMITED"
};

/**
 * Reads only the error `code`. A `429` is the rate limit even when the body is
 * absent, unreadable, or not JSON; everything else unknown stays generic.
 */
async function resetFailure(response: Response): Promise<PasswordResetFailure> {
  let code: PasswordResetErrorCode = response.status === 429 ? "RATE_LIMITED" : "unknown";
  try {
    const body: unknown = await response.json();
    if (body !== null && typeof body === "object" && "code" in body) {
      const raw = (body as { readonly code?: unknown }).code;
      if (typeof raw === "string" && Object.prototype.hasOwnProperty.call(RESET_CODES, raw)) {
        code = RESET_CODES[raw] ?? code;
      }
    }
  } catch {
    // The status fallback already covers this.
  }
  return new PasswordResetFailure(code, response.status);
}

/** The two reset calls the gate makes. Neither returns account information. */
export interface PasswordResetPort {
  /**
   * Asks the service to mail a reset link. A known and an unknown address get
   * the same response, so callers must not vary the confirmation by outcome.
   */
  requestPasswordReset(input: { readonly email: string }): Promise<void>;
  /** Sets a new password for the token from the emailed link. */
  resetPassword(input: { readonly token: string; readonly newPassword: string }): Promise<void>;
}

/**
 * The reset token stays in the address bar while the flow is open so a reload
 * can retry. That would otherwise put it in the Referer of the same-origin POST,
 * so the reset calls opt out of sending one.
 */
function withNoReferrer(init: RequestInit): RequestInit {
  return { ...init, referrerPolicy: "no-referrer" };
}

/**
 * Creates the reset client. `requestPasswordReset` deliberately omits
 * `redirectTo`: the service builds the link itself on its own web origin, so
 * the token never has to travel through a caller-supplied URL.
 */
export function createPasswordResetClient(
  options: BetterAuthClientOptions = {}
): PasswordResetPort {
  const baseUrl = configuredAuthBaseUrl(options.baseUrl);
  const fetchImpl: AuthFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const request = cookieRequest(fetchImpl, baseUrl, () => new PasswordResetFailure("network"));

  return {
    async requestPasswordReset(input: { readonly email: string }): Promise<void> {
      const response = await request(
        "/request-password-reset",
        withNoReferrer(postInit({ email: input.email }))
      );
      if (!response.ok) throw await resetFailure(response);
      await discard(response);
    },

    async resetPassword(input: {
      readonly token: string;
      readonly newPassword: string;
    }): Promise<void> {
      const response = await request(
        "/reset-password",
        withNoReferrer(postInit({ newPassword: input.newPassword, token: input.token }))
      );
      if (!response.ok) throw await resetFailure(response);
      await discard(response);
    }
  };
}

/** The app's shared reset client. It targets the same auth base as sign-in. */
export const passwordResetClient: PasswordResetPort = createPasswordResetClient();
