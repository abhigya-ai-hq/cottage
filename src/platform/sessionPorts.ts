/**
 * Native session-list adapter and the fail-closed stand-in.
 *
 * The token never crosses IPC: Rust calls the bearer endpoint with the keychain
 * copy and returns only the allowlisted row shape. A malformed payload is a
 * failure, not a partially rendered list.
 */

import type {
  DeviceSessionRow,
  DeviceSessionsErrorKind,
  DeviceSessionsListResult,
  DeviceSessionsPort,
  DeviceSessionsRevokeResult
} from "@/ports/sessions";
import { defaultInvoke, type Invoke } from "./invoke";

const ERROR_KINDS: Readonly<Record<string, DeviceSessionsErrorKind>> = {
  "signed-out": "signed-out",
  unauthorized: "unauthorized",
  "rate-limited": "rate-limited",
  invalid: "invalid",
  "invalid-response": "invalid",
  "not-found": "not-found",
  unavailable: "unavailable",
  network: "network",
  state: "unknown",
  storage: "unavailable",
  "storage-unavailable": "unavailable"
};

function failureKind(error: unknown): DeviceSessionsErrorKind {
  if (typeof error === "string") return ERROR_KINDS[error] ?? "unknown";
  if (error !== null && typeof error === "object") {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string") return ERROR_KINDS[code] ?? "unknown";
  }
  return "unknown";
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value === "string") return value;
  return undefined;
}

function rows(value: unknown): DeviceSessionRow[] | null {
  const body = record(value);
  if (body === null || !Array.isArray(body.sessions)) return null;

  const parsed: DeviceSessionRow[] = [];
  for (const entry of body.sessions) {
    const row = record(entry);
    if (row === null) return null;
    const id = row.id;
    const createdAt = row.createdAt;
    const updatedAt = row.updatedAt;
    const expiresAt = row.expiresAt;
    const ipAddress = nullableString(row.ipAddress ?? null);
    const userAgent = nullableString(row.userAgent ?? null);
    const current = row.current;
    if (
      typeof id !== "string" ||
      id.trim() === "" ||
      typeof createdAt !== "string" ||
      typeof updatedAt !== "string" ||
      typeof expiresAt !== "string" ||
      ipAddress === undefined ||
      userAgent === undefined ||
      typeof current !== "boolean"
    ) {
      return null;
    }
    parsed.push({ id, createdAt, updatedAt, expiresAt, ipAddress, userAgent, current });
  }
  return parsed;
}

export interface NativeSessionPortOptions {
  readonly invoke?: Invoke;
}

export function createNativeSessionPort(
  options: NativeSessionPortOptions = {}
): DeviceSessionsPort {
  const invoke = options.invoke ?? defaultInvoke;

  return {
    async list(): Promise<DeviceSessionsListResult> {
      try {
        const parsed = rows(await invoke("m1_device_sessions", {}));
        return parsed === null ? { kind: "invalid" } : { kind: "ok", sessions: parsed };
      } catch (error) {
        return { kind: failureKind(error) };
      }
    },

    async revoke(sessionId: string): Promise<DeviceSessionsRevokeResult> {
      const id = sessionId.trim();
      if (id === "" || id.length > 255) return { kind: "invalid" };
      try {
        const value = record(await invoke("m1_device_sessions_revoke", { sessionId: id }));
        if (value === null || typeof value.current !== "boolean") {
          return { kind: "invalid" };
        }
        return { kind: "revoked", current: value.current };
      } catch (error) {
        return { kind: failureKind(error) };
      }
    }
  };
}

/** A realm with no native session endpoint. The web uses its Devices destination. */
export function createNullSessionPort(): DeviceSessionsPort {
  return {
    async list() {
      return { kind: "unavailable" };
    },
    async revoke() {
      return { kind: "unavailable" };
    }
  };
}
