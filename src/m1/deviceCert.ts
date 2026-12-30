/**
 * Device certificate lifecycle (v2): binds the install's Ed25519 device key to
 * one owner and stores `{ cert, notAfter, kid }` under `deviceCert:<userId>`.
 *
 * `notAfter` is the service's clock, not this device's. Whenever the mint reveals
 * the server's clock — a `clock_skew` refusal, or `serverTime` on a response —
 * the record also carries `expiresAtMs`, the same instant on the local clock, so
 * a device whose clock is wrong still refreshes at the right moment instead of
 * minting in a loop (clock ahead) or dialing a dead certificate (clock behind).
 */

import { ed25519 } from "@noble/curves/ed25519";
import {
  DeviceCertError,
  isWellFormedDeviceCert,
  parseDeviceCertResponse,
  type DeviceCertPort,
  type DeviceCertRequest,
  type DeviceCertResponse
} from "@/ports/deviceCert";
import type { DeviceStatusRequest } from "@/ports/devices";
import { base64UrlDecode, base64UrlEncode, concatBytes, relayAuthKey } from "./relayAuth";
import {
  base64UrlDecode as deviceBase64UrlDecode,
  DeviceCredentialError,
  loadOrCreateDeviceKey
} from "./device";
export const DEVICE_CERT_KEY_PREFIX = "deviceCert:";
/** Refresh this long before `notAfter`, so a live session never dials an expired cert. */
export const DEVICE_CERT_REFRESH_SKEW_SECONDS = 10 * 60;
/**
 * Bounds one mint attempt, so a hung service cannot hold local history closed.
 * The resolve as a whole is bounded by two attempts (a `clock_skew` retry), i.e.
 * `2 * DEVICE_CERT_MINT_TIMEOUT_MS`. Reading the cached record and loading or
 * creating the device key are local storage reads and are not bounded here.
 */
export const DEVICE_CERT_MINT_TIMEOUT_MS = 15_000;
/** The future-most local instant this module will trust a server-anchored record for. */
const MAX_CERT_LIFETIME_MS = 400 * 24 * 60 * 60 * 1000;
const REQUEST_DOMAIN = new TextEncoder().encode("device-cert-request/v1");
const STATUS_DOMAIN = new TextEncoder().encode("device-status/v1");
const DEVICE_SEED_BYTES = 32;
const HASH_BYTES = 32;
const UTF8 = new TextEncoder();
const TEXT = new TextDecoder();
export interface DeviceCertRecord {
  readonly cert: string;
  readonly notAfter: number;
  readonly kid: string;
  /** True when every relay is required; a transient failure may not fall back. */
  readonly enforced: boolean;
  /**
   * `notAfter` on this device's clock, in ms. Present only when the service's
   * clock was observed during the mint; absent means "assume the clocks agree".
   */
  readonly expiresAtMs?: number;
}
export interface DeviceCertValueStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete?(key: string): Promise<void>;
}
const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

function parseStored(value: unknown): DeviceCertRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { cert, notAfter, kid, enforced, expiresAtMs } = value as Record<string, unknown>;
  if (!isWellFormedDeviceCert(cert) || !text(kid, 128)) return null;
  if (typeof notAfter !== "number" || !Number.isSafeInteger(notAfter) || notAfter <= 0) {
    return null;
  }
  // A stored anchor that is not a sane local instant is dropped, never trusted:
  // the record then falls back to `notAfter` on the local clock.
  const anchored =
    typeof expiresAtMs === "number" &&
    Number.isSafeInteger(expiresAtMs) &&
    expiresAtMs > 0 &&
    expiresAtMs <= notAfter * 1000 + MAX_CERT_LIFETIME_MS;
  return {
    cert,
    notAfter,
    kid,
    enforced: enforced === true,
    ...(anchored ? { expiresAtMs } : {})
  };
}
export function createDeviceCertStore(values: DeviceCertValueStore, userId: string) {
  const key = `${DEVICE_CERT_KEY_PREFIX}${userId}`;
  return {
    async load() {
      try {
        const raw = await values.get(key);
        return raw === undefined || raw === null ? null : parseStored(raw);
      } catch {
        throw new DeviceCertError("unavailable");
      }
    },
    async save(record: DeviceCertRecord) {
      try {
        await values.set(key, record);
      } catch {
        throw new DeviceCertError("unavailable");
      }
    }
  };
}
export function parseDeviceCertClaims(cert: string): {
  version: number;
  kid: string;
  ownerId: string;
  deviceId: string;
  ownerAuthKeyHash: Uint8Array;
  issuedAt: number;
  notAfter: number;
} | null {
  if (!isWellFormedDeviceCert(cert)) return null;
  let bytes: Uint8Array;
  try {
    bytes = base64UrlDecode(cert.split(".")[1] ?? "", undefined, "certificate payload");
  } catch {
    return null;
  }
  let offset = 1;
  const u32 = (): number => {
    if (offset + 4 > bytes.length) throw new Error("truncated");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const value = view.getUint32(offset, false);
    offset += 4;
    return value;
  };
  const field = (): Uint8Array => {
    const length = u32();
    if (offset + length > bytes.length) throw new Error("truncated");
    const part = bytes.subarray(offset, offset + length);
    offset += length;
    return part;
  };
  try {
    const version = bytes[0];
    const kid = TEXT.decode(field());
    const ownerId = TEXT.decode(field());
    const deviceId = TEXT.decode(field());
    if (offset + HASH_BYTES > bytes.length) return null;
    const ownerAuthKeyHash = bytes.subarray(offset, offset + HASH_BYTES);
    offset += HASH_BYTES;
    const issuedAt = u32();
    const notAfter = u32();
    if (version !== 1 || offset !== bytes.length) return null;
    return { version, kid, ownerId, deviceId, ownerAuthKeyHash, issuedAt, notAfter };
  } catch {
    return null;
  }
}
function uint32be(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new DeviceCertError("invalid");
  }
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}
const lp = (bytes: Uint8Array): Uint8Array => concatBytes(uint32be(bytes.length), bytes);
const proof = (fields: readonly Uint8Array[]): Uint8Array =>
  concatBytes(REQUEST_DOMAIN, Uint8Array.of(0), ...fields);
const statusTranscript = (fields: readonly Uint8Array[]): Uint8Array =>
  concatBytes(STATUS_DOMAIN, Uint8Array.of(0), ...fields);
export interface BuildDeviceCertRequestInput {
  readonly ownerId: string;
  readonly deviceId: string;
  readonly devicePrivateKey: Uint8Array;
  readonly accountSecret: Uint8Array;
  readonly issuedAt: number;
}
export function buildDeviceCertRequest(input: BuildDeviceCertRequestInput): DeviceCertRequest {
  if (!text(input.ownerId, 256) || input.devicePrivateKey.length !== DEVICE_SEED_BYTES) {
    throw new DeviceCertError("invalid");
  }
  const devicePublicKey = ed25519.getPublicKey(input.devicePrivateKey);
  const deviceId = base64UrlEncode(devicePublicKey);
  if (deviceId !== input.deviceId) throw new DeviceCertError("invalid");
  let relaySeed: Uint8Array;
  let ownerAuthPub: Uint8Array;
  try {
    relaySeed = relayAuthKey(input.accountSecret);
    ownerAuthPub = ed25519.getPublicKey(relaySeed);
  } catch {
    throw new DeviceCertError("invalid");
  }
  const owner = lp(UTF8.encode(input.ownerId));
  const device = lp(UTF8.encode(deviceId));
  const issuedAt = uint32be(input.issuedAt);
  return {
    ownerId: input.ownerId,
    deviceId,
    devicePublicKey: base64UrlEncode(devicePublicKey),
    ownerAuthPub: base64UrlEncode(ownerAuthPub),
    issuedAt: input.issuedAt,
    ownerProof: base64UrlEncode(
      ed25519.sign(proof([owner, device, lp(ownerAuthPub), issuedAt]), relaySeed)
    ),
    deviceProof: base64UrlEncode(
      ed25519.sign(proof([owner, device, issuedAt]), input.devicePrivateKey)
    )
  };
}
/** True when the record is inside the refresh window, measured on the local clock. */
const needsRefresh = (record: DeviceCertRecord, nowMs: number): boolean =>
  (record.expiresAtMs ?? record.notAfter * 1000) - nowMs < DEVICE_CERT_REFRESH_SKEW_SECONDS * 1000;

/**
 * Bounds one mint. A hung auth service otherwise leaves `relayUrls` null, and
 * the shell never opens its local database; the timeout turns that into a
 * typed failure the UI can name and retry.
 */
async function mintWithTimeout(
  port: DeviceCertPort,
  request: DeviceCertRequest,
  timeoutMs: number
): Promise<DeviceCertResponse> {
  const wait =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEVICE_CERT_MINT_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new DeviceCertError("timeout")), wait);
  });
  try {
    return await Promise.race([port.mint(request), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
export interface BuildDeviceStatusRequestInput {
  readonly ownerId: string;
  readonly deviceId: string;
  readonly devicePrivateKey: Uint8Array;
  readonly timestamp: number;
}
/**
 * The status route's proof. The device key is `base64url-decode(deviceId)`, so
 * the route needs no stored row; this body is the only credential it sees.
 */
export function buildDeviceStatusRequest(
  input: BuildDeviceStatusRequestInput
): DeviceStatusRequest {
  if (!text(input.ownerId, 256) || input.devicePrivateKey.length !== DEVICE_SEED_BYTES) {
    throw new DeviceCertError("invalid");
  }
  const devicePublicKey = ed25519.getPublicKey(input.devicePrivateKey);
  const deviceId = base64UrlEncode(devicePublicKey);
  if (deviceId !== input.deviceId) throw new DeviceCertError("invalid");
  const owner = lp(UTF8.encode(input.ownerId));
  const device = lp(UTF8.encode(deviceId));
  const timestamp = uint32be(input.timestamp);
  return {
    ownerId: input.ownerId,
    deviceId,
    timestamp: input.timestamp,
    signature: base64UrlEncode(
      ed25519.sign(statusTranscript([owner, device, timestamp]), input.devicePrivateKey)
    )
  };
}
export interface EnsureDeviceCertInput {
  readonly userId: string;
  readonly ownerId: string;
  readonly accountSecret: Uint8Array;
  readonly values: DeviceCertValueStore;
  readonly port: DeviceCertPort;
  readonly now?: () => Date;
  readonly replaceInvalidDeviceKey?: boolean;
  /** Ask the service even when a cached certificate has time left. */
  readonly forceRefresh?: boolean;
  /** Test seam; production waits `DEVICE_CERT_MINT_TIMEOUT_MS`. */
  readonly mintTimeoutMs?: number;
}
export async function ensureDeviceCert(input: EnsureDeviceCertInput): Promise<DeviceCertRecord> {
  const now = input.now ?? (() => new Date());
  const localSeconds = (): number => Math.floor(now().getTime() / 1000);
  const issuedAt = localSeconds();
  if (!Number.isFinite(issuedAt) || issuedAt < 0) throw new DeviceCertError("invalid");
  const store = createDeviceCertStore(input.values, input.userId);
  let deviceKey;
  try {
    deviceKey = await loadOrCreateDeviceKey({
      userId: input.userId,
      accountSecret: input.accountSecret,
      store: input.values,
      now,
      ...(input.replaceInvalidDeviceKey === true ? { replaceInvalid: true } : {})
    });
  } catch (error) {
    if (error instanceof DeviceCredentialError && error.code === "invalid-credential") {
      throw new DeviceCertError("invalid-credential");
    }
    throw new DeviceCertError("unavailable");
  }
  const existing = await store.load();
  if (
    input.forceRefresh !== true &&
    existing !== null &&
    !needsRefresh(existing, now().getTime())
  ) {
    const claims = parseDeviceCertClaims(existing.cert);
    if (claims?.ownerId === input.ownerId && claims.deviceId === deviceKey.deviceId) {
      if (claims.kid === existing.kid) return existing;
      const updated: DeviceCertRecord = { ...existing, kid: claims.kid };
      await store.save(updated);
      return updated;
    }
  }
  const mint = async (at: number): Promise<DeviceCertResponse> =>
    parseDeviceCertResponse(
      await mintWithTimeout(
        input.port,
        buildDeviceCertRequest({
          ownerId: input.ownerId,
          deviceId: deviceKey.deviceId,
          devicePrivateKey: deviceBase64UrlDecode(deviceKey.privateKey, DEVICE_SEED_BYTES),
          accountSecret: input.accountSecret,
          issuedAt: at
        }),
        input.mintTimeoutMs ?? DEVICE_CERT_MINT_TIMEOUT_MS
      )
    );
  let response: DeviceCertResponse;
  // How far this device's clock runs ahead of the service's, in ms, when known.
  let offsetMs = 0;
  try {
    response = await mint(issuedAt);
  } catch (error) {
    const serverTime =
      error instanceof DeviceCertError && error.code === "clock-skew"
        ? error.serverTime
        : undefined;
    if (
      serverTime === undefined ||
      serverTime === issuedAt ||
      !Number.isInteger(serverTime) ||
      serverTime < 0
    ) {
      throw error;
    }
    // Exactly one retry with the server's clock; a second skew is surfaced.
    // The refused attempt is what revealed the offset, so keep it.
    const retryAt = localSeconds();
    offsetMs = (serverTime - retryAt) * 1000;
    response = await mint(serverTime);
  }
  if (
    typeof response.serverTime === "number" &&
    Number.isSafeInteger(response.serverTime) &&
    response.serverTime >= 0
  ) {
    // The response states the server's clock; it describes this moment better
    // than the attempt that minted, so it wins.
    offsetMs = (response.serverTime - localSeconds()) * 1000;
  }
  const claims = parseDeviceCertClaims(response.cert);
  if (
    claims === null ||
    claims.ownerId !== input.ownerId ||
    claims.deviceId !== deviceKey.deviceId ||
    claims.notAfter !== response.notAfter
  ) {
    throw new DeviceCertError("invalid");
  }
  const expiresAtMs = response.notAfter * 1000 - offsetMs;
  const record: DeviceCertRecord = {
    cert: response.cert,
    notAfter: response.notAfter,
    kid: claims.kid,
    enforced: response.enforced,
    // Only an observed offset is stored; a zero offset is indistinguishable
    // from "the clocks agree", and `notAfter` already covers that case.
    ...(offsetMs !== 0 && Number.isSafeInteger(expiresAtMs) && expiresAtMs > 0
      ? { expiresAtMs }
      : {})
  };
  // The cache keeps the contract's fields plus the local anchor above;
  // `enforced` is the current response's observation and is never persisted as
  // authority for a later response.
  await store.save(record);
  return { ...record, enforced: response.enforced === true };
}

/** Removes this account's cached certificate, e.g. on sign-out. */
export async function clearDeviceCert(values: DeviceCertValueStore, userId: string): Promise<void> {
  if (values.delete === undefined) return;
  try {
    await values.delete(`${DEVICE_CERT_KEY_PREFIX}${userId}`);
  } catch {
    // Sign-out still clears the runtime and the Account Secret record.
  }
}
