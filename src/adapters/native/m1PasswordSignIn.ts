/**
 * The native email and password sign-in. Rust posts to the native auth
 * endpoints, stores the session token from the response body in the OS
 * credential store, and returns the account id and entitlement it reported.
 * The webview only receives those two fields; the password, the email, and the
 * token never cross IPC in a result.
 */

import type { AuthSession } from "@/ports/auth";
import type { NativeInvoke } from "./m1Session";

export type NativePasswordFailureCode =
  | "invalid"
  | "invalid-credentials"
  | "email-unverified"
  | "email-in-use"
  | "password-too-short"
  | "rate-limited"
  | "cancelled"
  | "storage"
  | "storage-unavailable"
  | "unavailable"
  | "unknown";

export const NATIVE_STORAGE_UNAVAILABLE_MESSAGE =
  "Secure sign-in storage is unavailable on this device.";

const MESSAGES: Record<NativePasswordFailureCode, string> = {
  invalid: "Some details are too long. Shorten them and try again.",
  "invalid-credentials": "Email or password is incorrect.",
  "email-unverified": "Verify your email address before signing in.",
  // A generic line: confirming the address is registered would enumerate accounts.
  "email-in-use": "Account creation didn't complete. Try signing in instead.",
  "password-too-short": "Use a password of at least 12 characters.",
  "rate-limited": "Too many attempts. Wait a moment and try again.",
  cancelled: "Sign-in was cancelled.",
  storage: NATIVE_STORAGE_UNAVAILABLE_MESSAGE,
  "storage-unavailable": NATIVE_STORAGE_UNAVAILABLE_MESSAGE,
  unavailable: "Could not reach the sign-in service. Try again.",
  unknown: "Sign-in failed. Try again."
};

/** Fixed-copy failure for password sign-in; carries no backend text. */
export class NativePasswordFailure extends Error {
  readonly code: NativePasswordFailureCode;

  constructor(code: NativePasswordFailureCode) {
    super(MESSAGES[code]);
    this.name = "NativePasswordFailure";
    this.code = code;
  }
}

/** The native counterpart of `isInvalidCredentials`; one literal, one place. */
export function isInvalidNativeCredentials(failure: unknown): boolean {
  return failure instanceof NativePasswordFailure && failure.code === "invalid-credentials";
}

/**
 * A created account is either signed in or waiting for email verification.
 * The verification outcome stores nothing: there is no session yet.
 */
export type NativePasswordSignUp =
  | { readonly kind: "session"; readonly session: AuthSession }
  | { readonly kind: "verification-required" };

export interface NativePasswordSignIn {
  /**
   * Starts a new attempt and returns its epoch. Rust refuses to store a session
   * whose epoch is no longer the newest, so a late result from an abandoned run
   * cannot persist a token. Callers also invoke this to abandon a run.
   */
  beginAttempt(): Promise<number>;
  /** Signs in and returns the session Rust now holds in the OS store. */
  signIn(email: string, password: string, attempt: number): Promise<AuthSession>;
  /** Creates an account, or reports that the service sent a verification mail. */
  signUp(
    email: string,
    password: string,
    name: string,
    attempt: number
  ): Promise<NativePasswordSignUp>;
  /**
   * Asks the service to mail a reset link for the address. The endpoint never
   * reveals whether the address exists, and the link opens in a browser.
   */
  requestPasswordReset(email: string): Promise<void>;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function failureCode(error: unknown): NativePasswordFailureCode {
  switch (error) {
    case "invalid":
      return "invalid";
    case "invalid-credentials":
      return "invalid-credentials";
    case "email-unverified":
      return "email-unverified";
    case "email-in-use":
      return "email-in-use";
    case "password-too-short":
      return "password-too-short";
    case "rate-limited":
      return "rate-limited";
    case "cancelled":
      return "cancelled";
    case "storage":
      return "storage";
    case "storage-unavailable":
      return "storage-unavailable";
    case "unavailable":
      return "unavailable";
    default:
      return "unknown";
  }
}

function parseSession(value: unknown): AuthSession {
  const body = record(value);
  const userId = body?.userId;
  if (typeof userId !== "string" || userId === "") {
    throw new NativePasswordFailure("unknown");
  }
  return { userId, entitled: body?.entitled === true };
}

function parseSignUp(value: unknown): NativePasswordSignUp {
  const body = record(value);
  if (body?.kind === "verificationRequired") return { kind: "verification-required" };
  if (body?.kind === "session") {
    return { kind: "session", session: parseSession(body.session) };
  }
  throw new NativePasswordFailure("unknown");
}

function parseAttempt(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  throw new NativePasswordFailure("unknown");
}

/** Creates the native password port around the shell's narrow invoke. */
export function createNativePasswordSignIn(invoke: NativeInvoke): NativePasswordSignIn {
  async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    try {
      return await invoke<T>(command, args);
    } catch (error) {
      throw new NativePasswordFailure(failureCode(error));
    }
  }

  return {
    async beginAttempt(): Promise<number> {
      return parseAttempt(await call<unknown>("m1_auth_begin_attempt"));
    },

    async signIn(email: string, password: string, attempt: number): Promise<AuthSession> {
      return parseSession(await call<unknown>("m1_password_sign_in", { email, password, attempt }));
    },

    async signUp(
      email: string,
      password: string,
      name: string,
      attempt: number
    ): Promise<NativePasswordSignUp> {
      return parseSignUp(
        await call<unknown>("m1_password_sign_up", { email, password, name, attempt })
      );
    },

    async requestPasswordReset(email: string): Promise<void> {
      await call<void>("m1_password_request_reset", { email });
    }
  };
}
