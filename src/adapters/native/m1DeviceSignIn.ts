/**
 * The native device-authorization flow. Rust creates the grant, polls the
 * token endpoint at the server interval, and stores the session token in the
 * OS keychain. The webview only receives the user code, the verification URL,
 * and (after approval) the account id and entitlement flag.
 */

import type { AuthSession } from "@/ports/auth";
import type { NativeInvoke } from "./m1Session";

export type NativeDeviceFailureCode =
  | "cancelled"
  | "denied"
  | "expired"
  | "signed-out"
  | "unavailable"
  | "storage"
  | "unknown";

const MESSAGES: Record<NativeDeviceFailureCode, string> = {
  cancelled: "Device sign-in was cancelled.",
  denied: "Device sign-in was denied in the browser.",
  expired: "The device code expired. Start again.",
  "signed-out": "Your session expired. Sign in again.",
  unavailable: "Could not reach the sign-in service. Try again.",
  storage: "Secure sign-in storage is unavailable on this device.",
  unknown: "Device sign-in failed. Try again."
};

/** Fixed-copy failure for the device flow; carries no backend text. */
export class NativeDeviceFailure extends Error {
  readonly code: NativeDeviceFailureCode;

  constructor(code: NativeDeviceFailureCode) {
    super(MESSAGES[code]);
    this.name = "NativeDeviceFailure";
    this.code = code;
  }
}

export type NativeDeviceBegin = {
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresIn: number;
  readonly interval: number;
};

export interface NativeDeviceSignIn {
  /** Starts a new grant and returns the code to display. */
  begin(): Promise<NativeDeviceBegin>;
  /**
   * Opens the approval page. Kept separate from `begin` so the code renders and
   * the poll starts even when the OS browser handoff stalls or fails.
   */
  open(begin: NativeDeviceBegin): Promise<void>;
  /** Waits for approval; resolves with the signed-in account. */
  wait(): Promise<AuthSession>;
  /** Stops the pending wait loop; safe when no flow exists. */
  cancel(): Promise<void>;
}

export type OpenUrl = (url: string) => Promise<void>;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function failureCode(error: unknown): NativeDeviceFailureCode {
  switch (error) {
    case "cancelled":
    case "not-pending":
      return "cancelled";
    case "denied":
      return "denied";
    case "expired":
      return "expired";
    case "signed-out":
      return "signed-out";
    case "unavailable":
      return "unavailable";
    case "storage":
    case "storage-unavailable":
      return "storage";
    default:
      return "unknown";
  }
}

function parseBegin(value: unknown): NativeDeviceBegin {
  const body = record(value);
  const userCode = body?.userCode;
  const verificationUri = body?.verificationUri;
  const expiresIn = body?.expiresIn;
  const interval = body?.interval;
  if (
    typeof userCode !== "string" ||
    userCode === "" ||
    typeof verificationUri !== "string" ||
    verificationUri === "" ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0 ||
    typeof interval !== "number" ||
    !Number.isFinite(interval) ||
    interval <= 0
  ) {
    throw new NativeDeviceFailure("unknown");
  }
  return { userCode, verificationUri, expiresIn, interval };
}

function parseSession(value: unknown): AuthSession {
  const body = record(value);
  const userId = body?.userId;
  if (typeof userId !== "string" || userId === "") {
    throw new NativeDeviceFailure("unknown");
  }
  return { userId, entitled: body?.entitled === true };
}

/**
 * Creates the native device sign-in port. `openUrl` is injected so the gate
 * and tests never depend on a particular OS opener implementation.
 */
export function createNativeDeviceSignIn(
  invoke: NativeInvoke,
  openUrl: OpenUrl
): NativeDeviceSignIn {
  async function call<T>(command: string): Promise<T> {
    try {
      return await invoke<T>(command);
    } catch (error) {
      throw new NativeDeviceFailure(failureCode(error));
    }
  }

  return {
    async begin(): Promise<NativeDeviceBegin> {
      return parseBegin(await call<unknown>("m1_device_begin"));
    },

    async open(begin: NativeDeviceBegin): Promise<void> {
      // A failed opener must not strand an approved grant: the code stays on
      // screen so the user can enter it manually. Catch synchronous throws too.
      try {
        await openUrl(begin.verificationUri);
      } catch {
        // The waiting card still offers the page manually.
      }
    },

    async wait(): Promise<AuthSession> {
      return parseSession(await call<unknown>("m1_device_wait"));
    },

    async cancel(): Promise<void> {
      await call<void>("m1_device_cancel");
    }
  };
}
