/**
 * Web devices transport: same-origin, cookie-authenticated for list and
 * removal, device-key authenticated for status.
 *
 * The response body is allowlisted, so a field the page does not render can
 * never reach component state. Only the four named error codes are read from a
 * body; everything else falls back to the status.
 */

import {
  isDeviceIdSegment,
  type DeviceListResult,
  type DeviceRemoveResult,
  type DeviceStatusRequest,
  type DeviceStatusResult,
  type DeviceSummary,
  type DevicesErrorKind,
  type DevicesPort
} from "@/ports/devices";

export const DEVICES_PATH = "/api/devices";
export const DEVICE_STATUS_PATH = "/api/devices/status";

export type DevicesFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface DevicesClientOptions {
  readonly fetch?: DevicesFetch;
}

function errorField(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const value = (body as { readonly error?: unknown }).error;
  return typeof value === "string" ? value : null;
}

function errorKind(status: number, error: string | null): DevicesErrorKind {
  if (status === 403 && error === "device_revoked") return "device-revoked";
  if (status === 409 && error === "current_device") return "current-device";
  if (status === 409 && error === "device_owner_mismatch") return "device-owner-mismatch";
  if (status === 403 && error === "owner_not_registered") return "owner-not-registered";
  if (status === 401) return "unauthenticated";
  if (status === 403) return "forbidden";
  if (status === 429) return "rate-limited";
  if (status >= 500) return "server";
  return "unknown";
}

function textField(value: unknown, max = 256): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" || trimmed.length > max ? null : trimmed;
}

function dateField(value: unknown): string | null {
  const raw = textField(value, 64);
  if (raw === null) return null;
  return Number.isNaN(new Date(raw).getTime()) ? null : raw;
}

function parseDevices(body: unknown): readonly DeviceSummary[] | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const raw = (body as { readonly devices?: unknown }).devices;
  if (!Array.isArray(raw)) return null;

  const devices: DeviceSummary[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const deviceId = textField(record.deviceId, 128);
    const ownerId = textField(record.ownerId, 128);
    if (deviceId === null || ownerId === null || !isDeviceIdSegment(deviceId)) continue;
    devices.push({
      deviceId,
      ownerId,
      createdAt: dateField(record.createdAt),
      revokedAt: dateField(record.revokedAt)
    });
  }
  return devices;
}

/** Labels are display text, not selectors: cap them and drop anything odd. */
function pendingLabels(body: unknown): readonly string[] {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return [];
  const record = body as Record<string, unknown>;
  const labels: string[] = [];

  if (Array.isArray(record.pending)) {
    for (const entry of record.pending) {
      const label = textField(entry, 64);
      if (label !== null) labels.push(label);
    }
  }

  if (Array.isArray(record.relays)) {
    for (const entry of record.relays) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const relay = entry as Record<string, unknown>;
      const status = textField(relay.status, 32);
      if (status === null || status === "ok" || status === "done" || status === "complete") {
        continue;
      }
      const label = textField(relay.label, 64) ?? textField(relay.name, 64);
      if (label !== null) labels.push(label);
    }
  }

  return [...new Set(labels)];
}

function parseRemoval(body: unknown): {
  readonly revokedAt: string | null;
  readonly complete: boolean;
  readonly pending: readonly string[];
} {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { revokedAt: null, complete: true, pending: [] };
  }
  const record = body as Record<string, unknown>;
  return {
    revokedAt: dateField(record.revokedAt),
    complete: record.complete !== false,
    pending: pendingLabels(body)
  };
}

function parseStatus(body: unknown): DeviceStatusResult {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { kind: "unknown" };
  }
  const record = body as Record<string, unknown>;
  if (typeof record.revoked !== "boolean") return { kind: "unknown" };
  return {
    kind: "ok",
    revoked: record.revoked,
    revokedAt: dateField(record.revokedAt),
    ...(typeof record.serverTime === "number" && Number.isSafeInteger(record.serverTime)
      ? { serverTime: record.serverTime }
      : {})
  };
}

export function createWebDevicesClient(options: DevicesClientOptions = {}): DevicesPort {
  const fetchImpl: DevicesFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function send(
    path: string,
    init: RequestInit,
    credentials: RequestCredentials
  ): Promise<Response | null> {
    try {
      return await fetchImpl(`${DEVICES_PATH}${path}`, {
        ...init,
        credentials,
        cache: "no-store",
        mode: "same-origin",
        redirect: "error",
        referrerPolicy: "no-referrer"
      });
    } catch {
      return null;
    }
  }

  async function readBody(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      return null;
    }
  }

  return {
    async list(): Promise<DeviceListResult> {
      const response = await send("", { method: "GET" }, "include");
      if (response === null) return { kind: "network" };
      const body = await readBody(response);
      if (!response.ok) return { kind: errorKind(response.status, errorField(body)) };
      const devices = parseDevices(body);
      return devices === null ? { kind: "unknown" } : { kind: "ok", devices };
    },

    async remove(deviceId: string): Promise<DeviceRemoveResult> {
      if (!isDeviceIdSegment(deviceId)) return { kind: "unknown" };
      const response = await send(`/${deviceId}`, { method: "DELETE" }, "include");
      if (response === null) return { kind: "network" };
      const body = await readBody(response);
      if (!response.ok) return { kind: errorKind(response.status, errorField(body)) };
      return { kind: "removed", ...parseRemoval(body) };
    },

    async status(request: DeviceStatusRequest): Promise<DeviceStatusResult> {
      // The signature is built in the page; the route needs no cookie and must
      // work after the device's sessions were deleted.
      const response = await send(
        "/status",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(request)
        },
        "omit"
      );
      if (response === null) return { kind: "network" };
      const body = await readBody(response);
      if (!response.ok) {
        if (
          response.status === 400 &&
          errorField(body) === "clock_skew" &&
          typeof body === "object" &&
          body !== null &&
          typeof (body as { readonly serverTime?: unknown }).serverTime === "number"
        ) {
          return {
            kind: "clock-skew",
            serverTime: (body as { readonly serverTime: number }).serverTime
          };
        }
        return { kind: errorKind(response.status, errorField(body)) };
      }
      return parseStatus(body);
    }
  };
}
