/**
 * Native M1 authentication backed by the Tauri shell.
 *
 * Rust owns the device flow, the OS keychain, and the session token. This
 * adapter forwards `m1_session`, `m1_token`, `m1_control_token`, and
 * `m1_sign_out` across IPC, and the verification resend for an address that
 * already has an account. The session token is never part of a command
 * result: `m1_token` yields the short-lived entitlement token and
 * `m1_control_token` yields the short-lived control JWT, and nothing else.
 */

import { AuthFailure, type AuthPort, type AuthSession, type SignUpResult } from "@/ports/auth";

/** The narrow invoke shape the native ports need; tests pass a double. */
export type NativeInvoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

const SIGNED_OUT = "signed-out";

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nativeErrorCode(error: unknown): string {
  return typeof error === "string" ? error : "";
}

/**
 * Maps a Rust error code to the existing auth failure surface. Backend and
 * transport details are deliberately discarded; error bodies never reach the
 * DOM and the invoke rejection text is never re-thrown.
 */
export function nativeAuthFailure(error: unknown): AuthFailure {
  const code = nativeErrorCode(error);
  if (code === SIGNED_OUT) return new AuthFailure("unknown", 401);
  if (code === "entitlement" || code === "not-entitled" || code === "not_entitled") {
    return new AuthFailure("entitlement", 402);
  }
  if (code === "auth-unavailable" || code === "auth_unavailable" || code === "unavailable") {
    return new AuthFailure("auth_unavailable", 503);
  }
  // Only a transport failure or timeout may fall back to a cached identity.
  // `invalid-response` is a server verdict and must fail closed.
  if (code === "network") return new AuthFailure("network");
  if (code === "storage" || code === "storage-unavailable") {
    return new AuthFailure("SECURE_STORAGE_UNAVAILABLE");
  }
  return new AuthFailure("unknown");
}

export function parseNativeSession(value: unknown): AuthSession | null {
  if (value === null || value === undefined) return null;
  const body = record(value);
  if (body === null) throw new AuthFailure("unknown");
  const userId = body.userId;
  if (typeof userId !== "string" || userId === "") throw new AuthFailure("unknown");

  // Identity fields are display-only. Rust omits them when the service did not
  // supply one, so their absence is not an error.
  const email =
    typeof body.email === "string" && body.email.trim() !== "" && body.email.length <= 320
      ? body.email.trim()
      : undefined;
  const image =
    typeof body.image === "string" &&
    body.image.trim().startsWith("https://") &&
    body.image.length <= 2048
      ? body.image.trim()
      : undefined;

  return {
    userId,
    entitled: body.entitled === true,
    ...(email === undefined ? {} : { email }),
    ...(image === undefined ? {} : { image })
  };
}

export function parseNativeToken(value: unknown): string {
  const body = record(value);
  if (body === null || typeof body.token !== "string" || body.token === "") {
    throw new AuthFailure("unknown");
  }
  return body.token;
}

function unsupported(): never {
  throw new AuthFailure("unknown");
}

/**
 * The resend answers uniformly, so a failure here is about the request or the
 * link, never about whether the address exists. Every outcome uses inbox copy,
 * never the sign-in noun: a throttle keeps its wait copy, an outage says the
 * mail did not leave, and anything else is a generic send failure.
 */
export function resendFailure(error: unknown): AuthFailure {
  const code = nativeErrorCode(error);
  if (code === "rate-limited") return new AuthFailure("RATE_LIMITED");
  if (code === "unavailable" || code === "network") {
    return new AuthFailure("SEND_VERIFICATION_UNAVAILABLE");
  }
  return new AuthFailure("SEND_VERIFICATION_FAILED");
}

/**
 * Creates the AuthPort the M1 shell uses in native mode. Account creation and
 * password sign-in happen on their own ports; this one restores the session,
 * mints the entitlement token, signs out, and re-sends the verification mail.
 */
export function createNativeAuthPort(invoke: NativeInvoke): AuthPort {
  async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    try {
      return await invoke<T>(command, args);
    } catch (error) {
      throw nativeAuthFailure(error);
    }
  }

  return {
    async getSession(): Promise<AuthSession | null> {
      return parseNativeSession(await call<unknown>("m1_session"));
    },

    async mintToken(): Promise<string> {
      return parseNativeToken(await call<unknown>("m1_token"));
    },

    async mintControlToken(): Promise<string> {
      return parseNativeToken(await call<unknown>("m1_control_token"));
    },

    async signOut(): Promise<void> {
      await call<void>("m1_sign_out");
    },

    async signIn(): Promise<void> {
      unsupported();
    },

    async signUp(): Promise<SignUpResult> {
      unsupported();
    },

    async sendVerificationEmail(input: { readonly email: string }): Promise<void> {
      try {
        await invoke<void>("m1_password_resend_verification", { email: input.email });
      } catch (error) {
        throw resendFailure(error);
      }
    }
  };
}
