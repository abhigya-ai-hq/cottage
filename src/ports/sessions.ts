/**
 * The signed-in account's session list. A session is a sign-in credential: a
 * browser cookie or a native device grant. Revoking one signs that client out;
 * it is not a device-registry removal (that is `DevicesPort`, which removes an
 * Evolu device and stops its sync).
 *
 * The native endpoint is bearer-authenticated and returns only an allowlisted
 * row shape. The web uses its Devices destination; a browser never uses this
 * port.
 */

export interface DeviceSessionRow {
  readonly id: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt: string;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  /** The credential that made this request. */
  readonly current: boolean;
}

/** Fixed failure kinds; backend text never reaches a caller. */
export type DeviceSessionsErrorKind =
  | "signed-out"
  | "unauthorized"
  | "rate-limited"
  | "invalid"
  | "not-found"
  | "unavailable"
  | "network"
  | "unknown";

export type DeviceSessionsListResult =
  | { readonly kind: "ok"; readonly sessions: readonly DeviceSessionRow[] }
  | { readonly kind: DeviceSessionsErrorKind };

export type DeviceSessionsRevokeResult =
  | { readonly kind: "revoked"; readonly current: boolean }
  | { readonly kind: DeviceSessionsErrorKind };

export interface DeviceSessionsPort {
  list(): Promise<DeviceSessionsListResult>;
  /** Revoking the current row invalidates the token; the caller must sign out. */
  revoke(sessionId: string): Promise<DeviceSessionsRevokeResult>;
}
