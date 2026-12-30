/**
 * The native Google sign-in handoff. Rust generates the PKCE verifier, builds
 * the start URL, and keeps the verifier in memory. The webview opens the URL,
 * receives the `ai.cottage.app` callback, and hands the callback URL back; only
 * then can Rust exchange the grant for a session token and store it in the OS
 * credential store. The verifier never crosses IPC, and the grant is useless
 * without it.
 */

import type { AuthSession } from "@/ports/auth";
import type { NativeInvoke } from "./m1Session";
import { NATIVE_STORAGE_UNAVAILABLE_MESSAGE } from "./m1PasswordSignIn";

export type NativeOAuthFailureCode =
  | "abandoned"
  | "denied"
  | "expired"
  | "cancelled"
  | "rate-limited"
  | "link-failed"
  | "retry"
  | "state"
  | "storage"
  | "storage-unavailable"
  | "unavailable"
  | "unknown";

const MESSAGES: Record<NativeOAuthFailureCode, string> = {
  // The app came back to the foreground with no callback. The shell attempt is
  // dropped before anything is claimed, so no token exists to report.
  abandoned: "The browser closed before sign-in completed. Nothing was saved.",
  denied: "Google sign-in was cancelled.",
  expired: "That sign-in link expired. Try again.",
  cancelled: "Sign-in was cancelled.",
  "rate-limited": "Too many attempts. Wait a moment and try again.",
  // The Google identity is real but cannot be paired with that Cottage
  // account. Name both safe ways forward; never the account's status.
  "link-failed":
    "This Google account can't be linked to that Cottage account. Sign in with your password, or use the Google account you signed up with.",
  // The handoff did not finish. A fresh attempt starts from the same button.
  retry: "Google sign-in didn't finish. Try again.",
  // A callback for another attempt is not actionable; it reads as a failure,
  // never as a session.
  state: "Sign-in failed. Try again.",
  storage: NATIVE_STORAGE_UNAVAILABLE_MESSAGE,
  "storage-unavailable": NATIVE_STORAGE_UNAVAILABLE_MESSAGE,
  unavailable: "Could not reach the sign-in service. Try again.",
  unknown: "Sign-in failed. Try again."
};

/**
 * Linking refusals: the Google account cannot be paired with this account.
 * Kept identical to `OAUTH_LINK_FAILURE_CODES` in
 * `src-tauri/src/m1_auth.rs`; `m1OAuthCodes.parity.test.ts` fails on drift.
 */
export const OAUTH_LINK_FAILURE_CODES = [
  "account_not_linked",
  "unable_to_link_account",
  "account_already_linked_to_different_user",
  "email_does_not_match",
  "email_not_found",
  "email_not_verified",
  "signup_disabled"
] as const;

/**
 * Answers that mean the handoff did not finish; a retry can succeed. Kept
 * identical to `OAUTH_RETRY_CODES` in `src-tauri/src/m1_auth.rs`; the parity
 * test fails on drift.
 */
export const OAUTH_RETRY_CODES = [
  "state_mismatch",
  "no_code",
  "no_callback_url",
  "invalid_code",
  "issuer_mismatch",
  "nonce_binding_missing",
  "unable_to_get_user_info",
  "unable_to_create_user",
  "unable_to_create_session",
  "unable_to_update_account",
  "oauth_provider_not_found"
] as const;

const LINK_FAILURE_CODES: ReadonlySet<string> = new Set(OAUTH_LINK_FAILURE_CODES);
const RETRY_CODES: ReadonlySet<string> = new Set(OAUTH_RETRY_CODES);

/** Fixed-copy failure for the Google handoff; carries no backend text. */
export class NativeOAuthFailure extends Error {
  readonly code: NativeOAuthFailureCode;

  constructor(code: NativeOAuthFailureCode) {
    super(MESSAGES[code]);
    this.name = "NativeOAuthFailure";
    this.code = code;
  }
}

export interface NativeOAuthSignIn {
  /** Starts an attempt and returns the URL to open in the browser. */
  begin(): Promise<string>;
  /**
   * Presents the pending start URL in an OS-owned auth surface. The shell
   * opens the URL it generated; no URL crosses IPC here. `false` means this
   * platform has none, and the caller keeps its system-browser path.
   */
  open(): Promise<boolean>;
  /**
   * Completes the attempt from the deep link. This is the only call that can
   * claim the grant, and the attempt is spent whether it succeeds or fails.
   */
  claim(callbackUrl: string): Promise<AuthSession>;
  /** Drops the in-flight attempt; safe when there is none. */
  cancel(): Promise<void>;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function failureCode(error: unknown): NativeOAuthFailureCode {
  if (typeof error === "string") {
    if (error === "access_denied") return "denied";
    if (LINK_FAILURE_CODES.has(error)) return "link-failed";
    if (RETRY_CODES.has(error)) return "retry";
  }
  switch (error) {
    case "denied":
      return "denied";
    case "expired":
      return "expired";
    case "cancelled":
      return "cancelled";
    case "rate-limited":
      return "rate-limited";
    case "state":
      return "state";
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

function parseBegin(value: unknown): string {
  const body = record(value);
  const url = body?.url;
  if (typeof url !== "string" || url === "") throw new NativeOAuthFailure("unknown");
  return url;
}

function parseSession(value: unknown): AuthSession {
  const body = record(value);
  const userId = body?.userId;
  if (typeof userId !== "string" || userId === "") {
    throw new NativeOAuthFailure("unknown");
  }
  return { userId, entitled: body?.entitled === true };
}

/** Creates the native Google port around the shell's narrow invoke. */
export function createNativeOAuthSignIn(invoke: NativeInvoke): NativeOAuthSignIn {
  async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    try {
      return await invoke<T>(command, args);
    } catch (error) {
      throw new NativeOAuthFailure(failureCode(error));
    }
  }

  return {
    async begin(): Promise<string> {
      return parseBegin(await call<unknown>("m1_oauth_begin"));
    },

    async open(): Promise<boolean> {
      try {
        await invoke<void>("m1_oauth_open");
        return true;
      } catch (error) {
        // Only a missing native surface falls back. A refused session is
        // final, so the auth surface never silently degrades.
        if (error === "unsupported") return false;
        throw new NativeOAuthFailure(failureCode(error));
      }
    },

    async claim(callbackUrl: string): Promise<AuthSession> {
      return parseSession(await call<unknown>("m1_oauth_claim", { callbackUrl }));
    },

    async cancel(): Promise<void> {
      await call<void>("m1_oauth_cancel");
    }
  };
}
