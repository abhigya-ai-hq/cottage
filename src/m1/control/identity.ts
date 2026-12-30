/**
 * Web controller X25519 identity.
 *
 * The private key is account-scoped and stored locally through the existing
 * value store shape (`get`/`set`). Only the 32-byte private key is persisted;
 * the public key is derived on load. Private keys never reach the relay or a
 * peer. The public key is unpadded base64url and always 43 characters.
 */

import { randomBytes as nobleRandomBytes } from "@noble/hashes/utils.js";
import {
  ControlCryptoError,
  base64UrlDecode,
  base64UrlEncode,
  encodeControlPublicKey,
  x25519PublicKey,
  type ControlRandomSource
} from "./crypto.js";

export const CONTROL_IDENTITY_KEY_PREFIX = "controlIdentity:";
export const CONTROL_IDENTITY_VERSION = 1;

/** Same shape as the app's local value store; only `get` and `set` are used. */
export interface ControlIdentityValueStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete?(key: string): Promise<void>;
}

export interface ControlIdentityRecord {
  readonly v: typeof CONTROL_IDENTITY_VERSION;
  readonly userId: string;
  readonly privateKey: string;
}

export interface WebControlIdentity {
  /** Raw X25519 public key, unpadded base64url (43 chars). */
  readonly publicKey: string;
  /** Raw 32-byte X25519 private key. Never log or transmit. */
  readonly privateKey: Uint8Array;
}

export type ControlIdentityErrorCode = "invalid_user" | "invalid_record" | "unavailable";

export class ControlIdentityError extends Error {
  readonly code: ControlIdentityErrorCode;

  constructor(code: ControlIdentityErrorCode, message: string) {
    super(message);
    this.name = "ControlIdentityError";
    this.code = code;
  }
}

export function controlIdentityStorageKey(userId: string): string {
  if (typeof userId !== "string" || userId.length === 0) {
    throw new ControlIdentityError("invalid_user", "A control identity requires a user id.");
  }
  return `${CONTROL_IDENTITY_KEY_PREFIX}${userId}`;
}

function parseRecord(raw: unknown, userId: string): ControlIdentityRecord | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.v !== CONTROL_IDENTITY_VERSION) return null;
  if (record.userId !== userId) return null;
  if (typeof record.privateKey !== "string") return null;
  try {
    base64UrlDecode(record.privateKey, 32);
  } catch {
    return null;
  }
  return {
    v: CONTROL_IDENTITY_VERSION,
    userId,
    privateKey: record.privateKey
  };
}

function identityFromPrivateKey(privateKey: Uint8Array): WebControlIdentity {
  try {
    return {
      publicKey: encodeControlPublicKey(x25519PublicKey(privateKey)),
      privateKey: Uint8Array.from(privateKey)
    };
  } catch (error) {
    if (error instanceof ControlCryptoError) {
      throw new ControlIdentityError("invalid_record", "Stored control identity is invalid.");
    }
    throw error;
  }
}

/**
 * Loads the account-scoped web control identity, creating it only when absent.
 * A stored record that is malformed is rejected instead of silently replaced.
 */
export async function loadOrCreateWebControlIdentity(
  userId: string,
  store: ControlIdentityValueStore,
  random: ControlRandomSource = nobleRandomBytes
): Promise<WebControlIdentity> {
  const key = controlIdentityStorageKey(userId);
  let raw: unknown;
  try {
    raw = await store.get(key);
  } catch {
    throw new ControlIdentityError("unavailable", "Control identity storage is unavailable.");
  }
  if (raw !== undefined && raw !== null) {
    const record = parseRecord(raw, userId);
    if (record === null) {
      throw new ControlIdentityError("invalid_record", "Stored control identity is malformed.");
    }
    return identityFromPrivateKey(base64UrlDecode(record.privateKey, 32));
  }

  let generated: unknown;
  try {
    generated = random(32);
  } catch {
    throw new ControlIdentityError("unavailable", "Control identity random source failed.");
  }
  if (!(generated instanceof Uint8Array) || generated.byteLength !== 32) {
    throw new ControlIdentityError("unavailable", "Control identity random source failed.");
  }
  const privateKey = Uint8Array.from(generated);
  const identity = identityFromPrivateKey(privateKey);
  const record: ControlIdentityRecord = {
    v: CONTROL_IDENTITY_VERSION,
    userId,
    privateKey: base64UrlEncode(privateKey)
  };
  try {
    await store.set(key, record);
  } catch {
    throw new ControlIdentityError("unavailable", "Control identity storage is unavailable.");
  }
  return identity;
}
