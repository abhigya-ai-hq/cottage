/**
 * The web M1 auth surface. It mirrors the same-origin better-auth calls the
 * page is allowed to make, without importing a better-auth SDK.
 *
 * Backend error text is never surfaced. A failure carries a code from this
 * module's allowlist, and the fixed copy in `safeAuthMessage` is the only text
 * that reaches the DOM.
 */

export type AuthErrorCode =
  | "INVALID_EMAIL_OR_PASSWORD"
  | "USER_ALREADY_EXISTS"
  | "PASSWORD_TOO_SHORT"
  | "EMAIL_NOT_VERIFIED"
  | "RATE_LIMITED"
  | "SECURE_STORAGE_UNAVAILABLE"
  | "SEND_VERIFICATION_UNAVAILABLE"
  | "SEND_VERIFICATION_FAILED"
  | "entitlement"
  | "auth_unavailable"
  | "network"
  | "unknown";

const MESSAGES: Record<AuthErrorCode, string> = {
  INVALID_EMAIL_OR_PASSWORD: "Email or password is incorrect.",
  USER_ALREADY_EXISTS: "An account with that email already exists.",
  PASSWORD_TOO_SHORT: "Use a password of at least 12 characters.",
  EMAIL_NOT_VERIFIED: "Verify your email address before signing in.",
  RATE_LIMITED: "Too many attempts. Wait a moment and try again.",
  SECURE_STORAGE_UNAVAILABLE: "Secure sign-in storage is unavailable on this device.",
  // The inbox card resends mail; it must never fall back to sign-in copy.
  SEND_VERIFICATION_UNAVAILABLE: "Could not send the email. Check your connection and try again.",
  SEND_VERIFICATION_FAILED: "We couldn't send that email. Try again.",
  entitlement: "This account is not entitled to run inference yet.",
  auth_unavailable: "Inference sign-in is unavailable right now. Try again.",
  network: "Could not reach the sign-in service. Try again.",
  unknown: "Sign-in failed. Try again."
};

/**
 * Fixed, safe copy for an auth error code. Unknown and backend-invented codes
 * collapse to the generic message; `TOO_MANY_REQUESTS` is the other spelling
 * of the rate-limit code, so both map to the same copy.
 */
export function safeAuthMessage(code: string | null | undefined): string {
  if (code === "TOO_MANY_REQUESTS") return MESSAGES.RATE_LIMITED;
  if (code !== null && code !== undefined && Object.prototype.hasOwnProperty.call(MESSAGES, code)) {
    return MESSAGES[code as AuthErrorCode];
  }
  return MESSAGES.unknown;
}

/** A failed auth call, carrying only a code safe to map to fixed copy. */
export class AuthFailure extends Error {
  readonly code: AuthErrorCode;
  /** The HTTP status when the failure came from a response, absent on transport errors. */
  readonly status?: number;

  constructor(code: AuthErrorCode, status?: number) {
    super(safeAuthMessage(code));
    this.name = "AuthFailure";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/**
 * The one failure a sign-in may treat as "this address has no account here".
 * It is a code check, not a message check, so a copy change cannot open the
 * create path by accident.
 */
export function isInvalidCredentials(failure: unknown): boolean {
  return failure instanceof AuthFailure && failure.code === "INVALID_EMAIL_OR_PASSWORD";
}

export interface AuthSession {
  /** The opaque user id; never an email. */
  readonly userId: string;
  /** The session record's entitlement; a minted scoped token is authoritative later. */
  readonly entitled: boolean;
  /**
   * The signed-in address when the session body includes one. Account-scoped
   * screens use it to confirm which account an action applies to; callers
   * must still treat it as optional.
   */
  readonly email?: string;
  /**
   * The account's avatar URL when the provider supplies one, as a Google
   * sign-in does. Display-only: an absent or unloadable URL leaves the
   * monogram in its place.
   */
  readonly image?: string;
}

export interface SignUpInput {
  readonly email: string;
  readonly password: string;
  readonly name: string;
}

export interface SignInInput {
  readonly email: string;
  readonly password: string;
}

/** The token provider inference uses; `force` skips the cache once. */
export type TokenProvider = (force?: boolean) => Promise<string>;

/**
 * The six auth calls M1 needs. The adapter keeps HTTP details behind this
 * interface so the gate and inference tests can use a deterministic double.
 */
export interface AuthPort {
  /** Creates the account; `sessionCreated` is false when verification is required. */
  signUp(input: SignUpInput): Promise<SignUpResult>;
  /** Re-sends the verification link for an address that is already registered. */
  sendVerificationEmail(input: { readonly email: string }): Promise<void>;
  signIn(input: SignInInput): Promise<void>;
  signOut(): Promise<void>;
  /** Restores the cookie session; `null` means signed out, not unreachable. */
  getSession(): Promise<AuthSession | null>;
  /** Mints the short-lived entitlement token the core proxy verifies. */
  mintToken(): Promise<string>;
  /** Mints the short-lived control JWT the phone relay verifies. */
  mintControlToken?(): Promise<string>;
}

export interface SignUpResult {
  /**
   * True when sign-up also created a session. False means the account exists
   * but a verification link was sent; the user must verify and then sign in.
   */
  readonly sessionCreated: boolean;
}
