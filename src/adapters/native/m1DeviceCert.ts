/**
 * Native device certificate transport: the webview builds the signed body,
 * the shell attaches the bearer. Rust errors are `{ code, serverTime? }`.
 */

import {
  DeviceCertError,
  parseDeviceCertResponse,
  parseDeviceStatusResponse,
  type DeviceCertErrorCode,
  type DeviceCertPort,
  type DeviceCertRequest,
  type DeviceCertResponse,
  type DeviceStatusPort,
  type DeviceStatusRequest,
  type DeviceStatusResponse
} from "@/ports/deviceCert";
import type { NativeInvoke } from "./m1Session";

export const NATIVE_DEVICE_CERT_COMMAND = "m1_device_cert";
export const NATIVE_DEVICE_STATUS_COMMAND = "m1_device_status";

const CODES: Record<string, readonly [DeviceCertErrorCode, number?]> = {
  device_revoked: ["device_revoked", 403],
  "device-owner-mismatch": ["device-owner-mismatch", 409],
  "device-limit": ["device-limit", 409],
  device_limit: ["device-limit", 409],
  "owner-not-registered": ["owner-not-registered", 403],
  "clock-skew": ["clock-skew", 400],
  unauthorized: ["unauthorized", 401],
  "signed-out": ["unauthorized", 401],
  "rate-limited": ["rate-limited", 429],
  network: ["network"],
  invalid: ["invalid"],
  "invalid-response": ["invalid"]
};

function failure(error: unknown): DeviceCertError {
  const record =
    typeof error === "object" && error !== null && !Array.isArray(error)
      ? (error as Record<string, unknown>)
      : null;
  const raw =
    typeof error === "string" ? error : typeof record?.code === "string" ? record.code : "";
  const [code, status] = CODES[raw] ?? ["unavailable"];
  return new DeviceCertError(
    code,
    status,
    typeof record?.serverTime === "number" ? record.serverTime : undefined
  );
}

export function createNativeDeviceCertClient(
  invoke: NativeInvoke
): DeviceCertPort & DeviceStatusPort {
  async function call<T>(command: string, request: unknown): Promise<T> {
    try {
      return await invoke<T>(command, { request });
    } catch (error) {
      throw failure(error);
    }
  }

  return {
    async mint(request: DeviceCertRequest): Promise<DeviceCertResponse> {
      return parseDeviceCertResponse(await call<unknown>(NATIVE_DEVICE_CERT_COMMAND, request));
    },
    async status(request: DeviceStatusRequest): Promise<DeviceStatusResponse> {
      return parseDeviceStatusResponse(await call<unknown>(NATIVE_DEVICE_STATUS_COMMAND, request));
    }
  };
}
