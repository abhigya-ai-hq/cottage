/**
 * Device certificate port (contract v2). `device_revoked` is a removed device;
 * `device-owner-mismatch` means the device key belongs to another owner.
 *
 * `GET /api/devices` returns `{ devices: [{ deviceId, ownerId, createdAt,
 * revokedAt }] }`; the server list is authoritative, the Evolu row a cache.
 * This track does not fetch or render it.
 */

export type DeviceCertErrorCode =
  | "device_revoked"
  | "device-owner-mismatch"
  | "owner-not-registered"
  | "clock-skew"
  | "invalid-credential"
  | "unauthorized"
  | "rate-limited"
  | "server-error"
  | "invalid"
  | "network"
  | "unavailable"
  /** The mint did not answer inside the client's bounded wait. */
  | "timeout"
  /** `409 device_limit`: the account already has its maximum devices. */
  | "device-limit";

export class DeviceCertError extends Error {
  readonly code: DeviceCertErrorCode;
  readonly status?: number;
  /** The server clock on a `clock_skew` refusal, used for one corrected retry. */
  readonly serverTime?: number;

  constructor(code: DeviceCertErrorCode, status?: number, serverTime?: number) {
    super(code);
    this.name = "DeviceCertError";
    this.code = code;
    if (status !== undefined) this.status = status;
    if (serverTime !== undefined) this.serverTime = serverTime;
  }
}

/** The `POST /api/devices/cert` body. Every field is required. */
export interface DeviceCertRequest {
  readonly ownerId: string;
  readonly deviceId: string;
  readonly devicePublicKey: string;
  readonly ownerAuthPub: string;
  readonly issuedAt: number;
  readonly ownerProof: string;
  readonly deviceProof: string;
}

export interface DeviceCertResponse {
  readonly cert: string;
  readonly notAfter: number;
  /** True only when every relay is `required`; removal copy flips on this. */
  readonly enforced: boolean;
  readonly serverTime?: number;
}

export interface DeviceCertPort {
  mint(request: DeviceCertRequest): Promise<DeviceCertResponse>;
}

export interface DeviceStatusRequest {
  readonly ownerId: string;
  readonly deviceId: string;
  readonly timestamp: number;
  readonly signature: string;
}

export interface DeviceStatusResponse {
  readonly revoked: boolean;
  readonly revokedAt: string | null;
}

export interface DeviceStatusPort {
  status(request: DeviceStatusRequest): Promise<DeviceStatusResponse>;
}

/** `dc1.<payload>.<signature>`, unpadded base64url: one safe path segment. */
const DEVICE_CERT_RE = /^dc1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export function isWellFormedDeviceCert(value: unknown): value is string {
  return typeof value === "string" && DEVICE_CERT_RE.test(value);
}

/** Validates a response body; anything unexpected fails closed. */
export function parseDeviceCertResponse(body: unknown): DeviceCertResponse {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new DeviceCertError("invalid");
  }
  const record = body as Record<string, unknown>;
  if (!isWellFormedDeviceCert(record.cert)) throw new DeviceCertError("invalid");
  if (
    typeof record.notAfter !== "number" ||
    !Number.isSafeInteger(record.notAfter) ||
    record.notAfter <= 0
  ) {
    throw new DeviceCertError("invalid");
  }
  return {
    cert: record.cert,
    notAfter: record.notAfter,
    enforced: record.enforced === true,
    ...(typeof record.serverTime === "number" ? { serverTime: record.serverTime } : {})
  };
}

export function parseDeviceStatusResponse(body: unknown): DeviceStatusResponse {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new DeviceCertError("invalid");
  }
  const record = body as Record<string, unknown>;
  const revokedAt = record.revokedAt;
  if (typeof record.revoked !== "boolean") throw new DeviceCertError("invalid");
  if (
    revokedAt !== null &&
    (typeof revokedAt !== "string" || revokedAt === "" || revokedAt.length > 64)
  ) {
    throw new DeviceCertError("invalid");
  }
  return { revoked: record.revoked, revokedAt };
}
