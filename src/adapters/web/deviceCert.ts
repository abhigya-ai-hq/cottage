/**
 * Web certificate transport: same-origin, cookie-authenticated, uncached. The
 * body and proofs are built in the page; only `device_revoked` and
 * `device_owner_mismatch` are read from an error body.
 */

import {
  DeviceCertError,
  parseDeviceCertResponse,
  type DeviceCertPort,
  type DeviceCertRequest,
  type DeviceCertResponse
} from "@/ports/deviceCert";

export const DEVICE_CERT_PATH = "/api/devices/cert";

export type DeviceCertFetch = (input: string, init?: RequestInit) => Promise<Response>;

export function createWebDeviceCertClient(
  options: { readonly fetch?: DeviceCertFetch } = {}
): DeviceCertPort {
  const fetchImpl: DeviceCertFetch =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  return {
    async mint(request: DeviceCertRequest): Promise<DeviceCertResponse> {
      let response: Response;
      try {
        response = await fetchImpl(DEVICE_CERT_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(request),
          credentials: "include",
          cache: "no-store",
          redirect: "error",
          referrerPolicy: "no-referrer",
          mode: "same-origin"
        });
      } catch {
        throw new DeviceCertError("network");
      }
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        // Status fallbacks below still cover an unreadable body.
      }
      const error =
        typeof body === "object" && body !== null && !Array.isArray(body)
          ? (body as { readonly error?: unknown }).error
          : undefined;
      if (response.status === 403 && error === "device_revoked") {
        throw new DeviceCertError("device_revoked", 403);
      }
      if (response.status === 403 && error === "owner_not_registered") {
        throw new DeviceCertError("owner-not-registered", 403);
      }
      if (response.status === 400 && error === "clock_skew") {
        const serverTime =
          typeof body === "object" && body !== null
            ? (body as { readonly serverTime?: unknown }).serverTime
            : undefined;
        throw new DeviceCertError(
          "clock-skew",
          400,
          typeof serverTime === "number" ? serverTime : undefined
        );
      }
      if (response.status === 409 && error === "device_owner_mismatch") {
        throw new DeviceCertError("device-owner-mismatch", 409);
      }
      if (response.status === 409 && error === "device_limit") {
        // The account is at its device cap. This is actionable in the devices
        // screen, not an unexplained outage.
        throw new DeviceCertError("device-limit", 409);
      }
      if (response.status === 401) throw new DeviceCertError("unauthorized", 401);
      if (response.status === 429) throw new DeviceCertError("rate-limited", 429);
      if (response.status === 400 || response.status === 422) {
        throw new DeviceCertError("invalid", response.status);
      }
      if (response.status >= 500) {
        throw new DeviceCertError("server-error", response.status);
      }
      if (!response.ok) throw new DeviceCertError("unavailable", response.status);
      return parseDeviceCertResponse(body);
    }
  };
}
