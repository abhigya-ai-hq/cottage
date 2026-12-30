/**
 * Native device identity: a display model name and a raw OS machine id.
 *
 * The raw machine id is local-only. It stays in memory, is never written to
 * Evolu, logs, or the UI, and is turned into an account-scoped opaque id before
 * it reaches any synced row. Web shells have no identity.
 */

import { hkdf } from "@noble/hashes/hkdf";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha256";
import { defaultInvoke, type Invoke } from "@/platform/invoke";
import { getPlatformType, hasTauriRuntime, type PlatformType } from "@/utils/platform";
import { toBase64Url } from "./accountSecret";

export const DEVICE_IDENTITY_COMMAND = "device_identity";

/** Bound on a model name, matching the device schema's label limit. */
export const NATIVE_MODEL_MAX_LENGTH = 100;
/** Bound on a raw OS machine id before it is hashed. */
export const RAW_MACHINE_ID_MAX_LENGTH = 128;

/** Frozen HKDF domain-separation label for the derived device machine id; do
 * not rename, or existing derived ids change. */
const DEVICE_MACHINE_INFO = "confide-device-machine-v1";
/** HKDF salt: a fixed 32-byte zero salt, so the secret alone scopes the key. */
const DEVICE_MACHINE_SALT = new Uint8Array(32);
const DEVICE_MACHINE_PREFIX = "m_";
/** Result length bound (prefix + 32-byte HMAC base64url is 45 chars). */
export const DEVICE_MACHINE_ID_MAX_LENGTH = 100;

export interface NativeDeviceIdentity {
  readonly model: string | null;
  readonly machineId: string | null;
}

export const NO_NATIVE_DEVICE_IDENTITY: NativeDeviceIdentity = Object.freeze({
  model: null,
  machineId: null
});

function trimmedBounded(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  return trimmed.slice(0, max);
}

/** Normalizes a native response: missing or malformed fields become null. */
export function normalizeNativeDeviceIdentity(value: unknown): NativeDeviceIdentity {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return NO_NATIVE_DEVICE_IDENTITY;
  }
  const record = value as Record<string, unknown>;
  const model = trimmedBounded(record.model, NATIVE_MODEL_MAX_LENGTH);
  const machineId = trimmedBounded(record.machineId, RAW_MACHINE_ID_MAX_LENGTH);
  if (model === null && machineId === null) return NO_NATIVE_DEVICE_IDENTITY;
  return { model, machineId };
}

/** Native shells only: web and unresolved non-Tauri runtimes have no identity. */
export function isNativeDeviceIdentityShell(
  platform: PlatformType | null = getPlatformType()
): boolean {
  if (platform === "web") return false;
  if (platform !== null) return true;
  return hasTauriRuntime();
}

export interface ReadNativeDeviceIdentityOptions {
  readonly invoke?: Invoke;
  /** Override native-shell detection for tests and composition roots. */
  readonly isNative?: boolean;
}

/**
 * Reads the local identity once on native startup. Best-effort: a failed or
 * missing command returns no identity so startup falls back to existing labels.
 */
export async function readNativeDeviceIdentity(
  options: ReadNativeDeviceIdentityOptions = {}
): Promise<NativeDeviceIdentity> {
  const isNative = options.isNative ?? isNativeDeviceIdentityShell();
  if (!isNative) return NO_NATIVE_DEVICE_IDENTITY;
  try {
    const raw = await (options.invoke ?? defaultInvoke)(DEVICE_IDENTITY_COMMAND, {});
    return normalizeNativeDeviceIdentity(raw);
  } catch {
    return NO_NATIVE_DEVICE_IDENTITY;
  }
}

/**
 * Derives a stable opaque machine id scoped to one account.
 *
 * HKDF-SHA256 turns the account secret into a key under the versioned domain
 * label; HMAC-SHA256 over the trimmed raw id gives a value that differs across
 * accounts and across raw ids. It is a grouping hint, never security evidence.
 */
export function deriveAccountMachineId(
  accountSecret: Uint8Array | null | undefined,
  rawMachineId: string | null | undefined
): string | null {
  const raw = typeof rawMachineId === "string" ? rawMachineId.trim() : "";
  if (raw === "" || accountSecret === null || accountSecret === undefined) return null;
  if (accountSecret.length === 0) return null;
  const encoder = new TextEncoder();
  const key = hkdf(
    sha256,
    accountSecret,
    DEVICE_MACHINE_SALT,
    encoder.encode(DEVICE_MACHINE_INFO),
    32
  );
  const digest = hmac(sha256, key, encoder.encode(raw));
  return `${DEVICE_MACHINE_PREFIX}${toBase64Url(digest)}`.slice(0, DEVICE_MACHINE_ID_MAX_LENGTH);
}
