/**
 * Devices API port (contract v2).
 *
 * The server device registry is the authority for the devices screen; the
 * synced Evolu row is a display cache. Removal is per device credential, so
 * `device-revoked` and `current-device` are outcomes, not generic failures.
 *
 * Every failure is a fixed kind. Backend error text is never returned, so a
 * caller cannot render it.
 */

export type DevicesErrorKind =
  | "device-revoked"
  | "current-device"
  | "device-owner-mismatch"
  | "owner-not-registered"
  | "unauthenticated"
  | "forbidden"
  | "rate-limited"
  | "network"
  | "server"
  | "unknown";

/** One row of `GET /api/devices`, allowlisted on the way in. */
export interface DeviceSummary {
  readonly deviceId: string;
  readonly ownerId: string;
  readonly createdAt: string | null;
  readonly revokedAt: string | null;
}

export type DeviceListResult =
  | { readonly kind: "ok"; readonly devices: readonly DeviceSummary[] }
  | { readonly kind: DevicesErrorKind };

/**
 * A successful removal names when the registry recorded it, and whether every
 * configured sync service has confirmed. `pending` is server-supplied display
 * text only; it is length-capped and joined, never used as a selector.
 */
export type DeviceRemoveResult =
  | {
      readonly kind: "removed";
      readonly revokedAt: string | null;
      readonly complete: boolean;
      readonly pending: readonly string[];
    }
  | { readonly kind: DevicesErrorKind };

/** `POST /api/devices/status`. Authenticated by the device key alone. */
export interface DeviceStatusRequest {
  readonly ownerId: string;
  readonly deviceId: string;
  readonly timestamp: number;
  /** Ed25519(deviceKey, "device-status/v1" transcript), base64url. */
  readonly signature: string;
}

export type DeviceStatusResult =
  | {
      readonly kind: "ok";
      readonly revoked: boolean;
      readonly revokedAt: string | null;
      readonly serverTime?: number;
    }
  /** `400 clock_skew`: retry once with `serverTime` as the timestamp. */
  | { readonly kind: "clock-skew"; readonly serverTime: number }
  | { readonly kind: DevicesErrorKind };

export interface DevicesPort {
  /** `GET /api/devices`: cookie-authenticated on the web. */
  list(): Promise<DeviceListResult>;
  /** `DELETE /api/devices/:deviceId`: no body, idempotent. */
  remove(deviceId: string): Promise<DeviceRemoveResult>;
  /**
   * `POST /api/devices/status`: no session, so a removed device whose sessions
   * were deleted can still learn that it was removed.
   */
  status(request: DeviceStatusRequest): Promise<DeviceStatusResult>;
}

/** True for the one path segment a device id may become. */
export function isDeviceIdSegment(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
