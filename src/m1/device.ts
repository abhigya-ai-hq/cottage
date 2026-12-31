/**
 * Per-install device identity.
 *
 * A device key is generated once per install and its private seed is stored in
 * the account-scoped IndexedDB record. The account signing key signs a canonical
 * byte payload binding the account, device, public key and creation time.
 *
 * The device list is attribution/detection metadata, not read control. A device
 * that holds the Account Secret can always read; revoking a credential never
 * removes read access (D5/D7).
 */

import { DateIso, NonEmptyTrimmedString, NonEmptyTrimmedString100 } from "@evolu/common";
import { ed25519 } from "@noble/curves/ed25519";
import type { M1Evolu } from "./evoluSchema";
import { allDevicesQuery, type DeviceRow } from "./evoluSchema";
import { deriveAccountSigningKey, toBase64Url } from "./accountSecret";
import {
  currentDeviceLabel,
  DEVICE_LABEL_MAX_LENGTH,
  isGeneratedDeviceLabel
} from "./deviceLabel";
import type { PlatformType } from "@/utils/platform";
import { M1_RELAY_CONFIG_ERROR, M1_RELAY_TARGETS, M1_RELAY_WS_URLS, m1RelaysReady } from "./config";

export const DEVICE_CREDENTIAL_VERSION = 1;
export const DEVICE_KEY_PREFIX = "deviceKey:";
export const DEVICE_PRIVATE_KEY_BYTES = 32;
export const DEVICE_PUBLIC_KEY_BYTES = 32;
export const DEVICE_SIGNATURE_BYTES = 64;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const UTF8 = new TextEncoder();

export type DeviceKeyValueStore = {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
};

export interface DeviceKeyRecord {
  readonly userId: string;
  /** Ed25519 seed, base64url. Stored only in IndexedDB. */
  readonly privateKey: string;
  readonly deviceId: string;
  readonly publicKey: string;
  readonly credential: string;
  readonly createdAt: string;
  /**
   * Coarse label this install wrote about itself, e.g. "Chrome on macOS".
   * Empty when an older stored record predates the label. Not signed: it is a
   * display hint, never evidence that the device is what it claims.
   */
  readonly label: string;
  readonly revokedAt: string | null;
}

export interface DeviceCredentialInput {
  readonly authUserId: string;
  readonly deviceId: string;
  readonly publicKey: string;
  readonly createdAt: string;
}

export interface DeviceVerification {
  readonly validDeviceIds: readonly string[];
  readonly invalidDeviceIds: readonly string[];
  readonly revokedDeviceIds: readonly string[];
}

/**
 * `active` and `revoked` mean the row's credential verified. `unverified` means
 * it did not, so nothing on that row — including a claimed removal — is trusted.
 */
export type DeviceTableState = "active" | "revoked" | "unverified";

export interface DeviceTableEntry {
  /** Derived from the public key; never a server-side identifier. */
  readonly deviceId: string;
  readonly state: DeviceTableState;
  /**
   * Coarse label the row wrote about itself; null (or absent on a hand-built
   * model) when it wrote none. Not signed, so it is shown only for a verified
   * row and never treated as evidence.
   */
  readonly label?: string | null;
  /**
   * Native platform the row wrote about itself; display metadata only. Shown
   * only for a verified row and never treated as evidence.
   */
  readonly platform?: string | null;
  /** Credential creation time; null when the credential did not verify. */
  readonly signedAt: string | null;
  /**
   * Removal time as recorded in the device table. Kept for an unverified row so
   * the UI can show that a removal was claimed, but the row is never presented
   * as a trusted removal.
   */
  readonly revokedAt: string | null;
  /** True for the device that is rendering this list. */
  readonly local: boolean;
}

export class DeviceCredentialError extends Error {
  readonly code: "invalid-record" | "invalid-credential" | "unavailable";

  constructor(code: "invalid-record" | "invalid-credential" | "unavailable", message: string) {
    super(message);
    this.name = "DeviceCredentialError";
    this.code = code;
  }
}

export function deviceKeyStorageKey(userId: string): string {
  return `${DEVICE_KEY_PREFIX}${userId}`;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  return toBase64Url(bytes);
}

export function base64UrlDecode(value: string, expectedBytes?: number): Uint8Array {
  if (typeof value !== "string" || value.length === 0 || !BASE64URL_RE.test(value)) {
    throw new DeviceCredentialError("invalid-record", "Invalid base64url value.");
  }
  let binary: string;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  } catch {
    throw new DeviceCredentialError("invalid-record", "Invalid base64url value.");
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (expectedBytes !== undefined && bytes.length !== expectedBytes) {
    throw new DeviceCredentialError("invalid-record", "Invalid byte length.");
  }
  return bytes;
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function lengthPrefixed(bytes: Uint8Array): Uint8Array {
  const output = new Uint8Array(4 + bytes.length);
  new DataView(output.buffer).setUint32(0, bytes.length, false);
  output.set(bytes, 4);
  return output;
}

function isIsoTimestamp(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

/**
 * Canonical signed payload:
 *   version || u32(len(authUserId)) || authUserId ||
 *   u32(len(deviceId)) || deviceId || publicKey(32) ||
 *   u32(len(createdAt)) || createdAt
 *
 * No JSON is involved. Every variable field is length-prefixed so distinct
 * tuples cannot serialize to the same bytes.
 */
export function deviceCredentialPayload(input: DeviceCredentialInput): Uint8Array {
  if (input.authUserId.length === 0 || input.authUserId.length > 256) {
    throw new DeviceCredentialError("invalid-record", "Invalid account id.");
  }
  if (input.deviceId.length === 0 || input.deviceId.length > 256) {
    throw new DeviceCredentialError("invalid-record", "Invalid device id.");
  }
  if (!isIsoTimestamp(input.createdAt)) {
    throw new DeviceCredentialError("invalid-record", "Invalid device timestamp.");
  }
  const publicKey = base64UrlDecode(input.publicKey, DEVICE_PUBLIC_KEY_BYTES);
  return concatBytes(
    Uint8Array.of(DEVICE_CREDENTIAL_VERSION),
    lengthPrefixed(UTF8.encode(input.authUserId)),
    lengthPrefixed(UTF8.encode(input.deviceId)),
    publicKey,
    lengthPrefixed(UTF8.encode(input.createdAt))
  );
}

export function accountSigningPublicKey(accountSecret: Uint8Array): Uint8Array {
  return ed25519.getPublicKey(deriveAccountSigningKey(accountSecret));
}

export function signDeviceCredential(
  input: DeviceCredentialInput,
  accountSecret: Uint8Array
): string {
  return base64UrlEncode(
    ed25519.sign(deviceCredentialPayload(input), deriveAccountSigningKey(accountSecret))
  );
}

export function verifyDeviceCredential(
  input: DeviceCredentialInput & { readonly credential: string },
  accountSecret: Uint8Array
): boolean {
  try {
    const publicKey = base64UrlDecode(input.publicKey, DEVICE_PUBLIC_KEY_BYTES);
    const credential = base64UrlDecode(input.credential, DEVICE_SIGNATURE_BYTES);
    const accountPublicKey = accountSigningPublicKey(accountSecret);
    return ed25519.verify(
      credential,
      deviceCredentialPayload({
        authUserId: input.authUserId,
        deviceId: input.deviceId,
        publicKey: base64UrlEncode(publicKey),
        createdAt: input.createdAt
      }),
      accountPublicKey
    );
  } catch {
    return false;
  }
}

function randomDeviceSeed(): Uint8Array {
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    throw new DeviceCredentialError("unavailable", "Secure random generation is unavailable.");
  }
  const seed = new Uint8Array(DEVICE_PRIVATE_KEY_BYTES);
  crypto.getRandomValues(seed);
  return seed;
}

/** Creates a fresh per-install key and its signed credential. */
export function createDeviceKeyRecord(
  userId: string,
  accountSecret: Uint8Array,
  now: () => Date = () => new Date()
): DeviceKeyRecord {
  const seed = randomDeviceSeed();
  const publicKey = ed25519.getPublicKey(seed);
  const deviceId = base64UrlEncode(publicKey);
  const createdAt = now().toISOString();
  const credential = signDeviceCredential(
    { authUserId: userId, deviceId, publicKey: base64UrlEncode(publicKey), createdAt },
    accountSecret
  );
  return {
    userId,
    privateKey: base64UrlEncode(seed),
    deviceId,
    publicKey: base64UrlEncode(publicKey),
    credential,
    createdAt,
    label: currentDeviceLabel(),
    revokedAt: null
  };
}

function parseStoredRecord(value: unknown, userId: string): DeviceKeyRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.userId !== userId) return null;
  if (typeof record.privateKey !== "string") return null;
  if (typeof record.deviceId !== "string") return null;
  if (typeof record.publicKey !== "string") return null;
  if (typeof record.credential !== "string") return null;
  if (typeof record.createdAt !== "string") return null;
  if (record.revokedAt !== null && typeof record.revokedAt !== "string") return null;
  // The label was added after the first records were stored. A record without
  // one is still the same signed identity, so it parses with an empty label
  // rather than failing verification. The label is not signed, so an over-long
  // or tampered one is clipped instead of blocking the row write.
  const label =
    typeof record.label === "string" ? record.label.trim().slice(0, DEVICE_LABEL_MAX_LENGTH) : "";
  return {
    userId,
    privateKey: record.privateKey,
    deviceId: record.deviceId,
    publicKey: record.publicKey,
    credential: record.credential,
    createdAt: record.createdAt,
    label,
    revokedAt: record.revokedAt as string | null
  };
}

function verifyStoredRecord(record: DeviceKeyRecord, accountSecret: Uint8Array): boolean {
  try {
    const seed = base64UrlDecode(record.privateKey, DEVICE_PRIVATE_KEY_BYTES);
    const publicKey = ed25519.getPublicKey(seed);
    if (base64UrlEncode(publicKey) !== record.publicKey) return false;
    if (base64UrlEncode(publicKey) !== record.deviceId) return false;
    return verifyDeviceCredential(
      {
        authUserId: record.userId,
        deviceId: record.deviceId,
        publicKey: record.publicKey,
        createdAt: record.createdAt,
        credential: record.credential
      },
      accountSecret
    );
  } catch {
    return false;
  }
}

/**
 * Loads the account-scoped install key, creating it only when absent. A record
 * that exists but does not verify is rejected instead of silently replaced,
 * unless the caller is adopting a newly linked Account Secret and asks for a
 * replacement (`replaceInvalid`). The replacement is still account-scoped and
 * is written only after the new record is built.
 */
export async function loadOrCreateDeviceKey(input: {
  readonly userId: string;
  readonly accountSecret: Uint8Array;
  readonly store: DeviceKeyValueStore;
  readonly now?: () => Date;
  readonly replaceInvalid?: boolean;
}): Promise<DeviceKeyRecord> {
  const key = deviceKeyStorageKey(input.userId);
  let raw: unknown;
  try {
    raw = await input.store.get(key);
  } catch {
    throw new DeviceCredentialError("unavailable", "Device key storage is unavailable.");
  }
  if (raw !== undefined && raw !== null) {
    const record = parseStoredRecord(raw, input.userId);
    if (record !== null && verifyStoredRecord(record, input.accountSecret)) {
      return record;
    }
    if (input.replaceInvalid !== true) {
      throw new DeviceCredentialError(
        "invalid-credential",
        "The stored device key is malformed or does not verify for this account."
      );
    }
    const replacement = createDeviceKeyRecord(input.userId, input.accountSecret, input.now);
    try {
      await input.store.set(key, replacement);
    } catch {
      throw new DeviceCredentialError("unavailable", "Device key storage is unavailable.");
    }
    return replacement;
  }
  const record = createDeviceKeyRecord(input.userId, input.accountSecret, input.now);
  try {
    await input.store.set(key, record);
  } catch {
    throw new DeviceCredentialError("unavailable", "Device key storage is unavailable.");
  }
  return record;
}

function isDeleted(isDeleted: boolean | number | null): boolean {
  return isDeleted === 1 || isDeleted === true;
}

/** Verifies every non-deleted device row; nothing is granted by a valid row. */
export function verifyDeviceRows(
  rows: readonly DeviceRow[],
  authUserId: string,
  accountSecret: Uint8Array
): DeviceVerification {
  const validDeviceIds: string[] = [];
  const invalidDeviceIds: string[] = [];
  const revokedDeviceIds: string[] = [];
  for (const row of rows) {
    if (isDeleted(row.isDeleted)) continue;
    const deviceId = typeof row.deviceId === "string" ? row.deviceId : "";
    const publicKey = typeof row.publicKey === "string" ? row.publicKey : "";
    const credential = typeof row.credential === "string" ? row.credential : "";
    const createdAt = typeof row.signedAt === "string" ? row.signedAt : "";
    const valid =
      deviceId !== "" &&
      publicKey !== "" &&
      credential !== "" &&
      verifyDeviceCredential(
        { authUserId, deviceId, publicKey, createdAt, credential },
        accountSecret
      );
    if (!valid) {
      invalidDeviceIds.push(deviceId || "unknown-device");
      continue;
    }
    validDeviceIds.push(deviceId);
    if (row.revokedAt !== null) revokedDeviceIds.push(deviceId);
  }
  return { validDeviceIds, invalidDeviceIds, revokedDeviceIds };
}

/** Fixed warning text for rejected rows; the IDs are metadata, not a grant. */
export function deviceVerificationWarning(verification: DeviceVerification): string | null {
  if (verification.invalidDeviceIds.length === 0) return null;
  return `Device credential verification failed for: ${verification.invalidDeviceIds.join(", ")}. The affected credential was rejected and grants nothing.`;
}

/** A short, stable device label. The full id is a public key, not a secret. */
export function shortDeviceId(deviceId: string): string {
  if (deviceId.length <= 16) return deviceId === "" ? "Unknown device" : deviceId;
  return `${deviceId.slice(0, 8)}…${deviceId.slice(-4)}`;
}

/**
 * Turns device rows into the model a management surface renders.
 *
 * Revocation is attribution metadata: a revoked device keeps the Account
 * Secret, the Evolu write key and its relay registration, so it can still read
 * and write (D5/D7). This function therefore reports state; it never filters a
 * revoked device out, and callers must not present it as an access control.
 * Rows are ordered removed first, most recently removed first.
 */
export function summarizeDeviceRows(
  rows: readonly DeviceRow[],
  input: {
    readonly authUserId: string;
    readonly accountSecret: Uint8Array;
    readonly localDeviceId?: string | null;
  }
): readonly DeviceTableEntry[] {
  const entries: DeviceTableEntry[] = [];
  for (const row of rows) {
    if (isDeleted(row.isDeleted)) continue;
    const deviceId = typeof row.deviceId === "string" ? row.deviceId : "";
    const publicKey = typeof row.publicKey === "string" ? row.publicKey : "";
    const credential = typeof row.credential === "string" ? row.credential : "";
    const createdAt = typeof row.signedAt === "string" ? row.signedAt : "";
    const revokedAt =
      typeof row.revokedAt === "string" && row.revokedAt !== "" ? row.revokedAt : null;
    const label =
      typeof row.label === "string" && row.label.trim() !== ""
        ? row.label.trim().slice(0, DEVICE_LABEL_MAX_LENGTH)
        : null;
    const platform =
      typeof row.platform === "string" && row.platform.trim() !== ""
        ? row.platform.trim().slice(0, DEVICE_LABEL_MAX_LENGTH)
        : null;
    const local = deviceId !== "" && deviceId === input.localDeviceId;
    const valid =
      deviceId !== "" &&
      publicKey !== "" &&
      credential !== "" &&
      verifyDeviceCredential(
        { authUserId: input.authUserId, deviceId, publicKey, createdAt, credential },
        input.accountSecret
      );

    entries.push(
      valid
        ? {
            deviceId,
            state: revokedAt === null ? "active" : "revoked",
            // A verified row may carry a label or platform, but neither is
            // covered by the credential; both are display hints only.
            label,
            ...(platform === null ? {} : { platform }),
            signedAt: createdAt,
            revokedAt,
            local
          }
        : {
            // Keep an empty id empty: the UI renders it as "Unknown device"
            // rather than exposing an internal sentinel. An unverified row
            // never gets to name itself.
            deviceId,
            state: "unverified",
            label: null,
            signedAt: null,
            revokedAt,
            local
          }
    );
  }

  return entries.sort((left, right) => {
    const leftRemoved = left.state !== "active";
    const rightRemoved = right.state !== "active";
    if (leftRemoved !== rightRemoved) return leftRemoved ? -1 : 1;
    if (left.state !== right.state) return left.state === "revoked" ? -1 : 1;
    const leftAt = Date.parse(left.revokedAt ?? left.signedAt ?? "");
    const rightAt = Date.parse(right.revokedAt ?? right.signedAt ?? "");
    return (rightAt || 0) - (leftAt || 0) || left.deviceId.localeCompare(right.deviceId);
  });
}

/**
 * Reads the synced device table and summarizes it.
 *
 * This is the read path behind the devices screen. It is read-only: revocation
 * is written with `revokeDeviceRow`, and nothing here grants or removes access.
 */
export async function readDeviceTable(input: {
  readonly evolu: Pick<M1Evolu, "loadQuery">;
  readonly authUserId: string;
  readonly accountSecret: Uint8Array;
  readonly localDeviceId?: string | null;
}): Promise<readonly DeviceTableEntry[]> {
  const rows = await input.evolu.loadQuery(allDevicesQuery);
  return summarizeDeviceRows(rows, {
    authUserId: input.authUserId,
    accountSecret: input.accountSecret,
    ...(input.localDeviceId === undefined ? {} : { localDeviceId: input.localDeviceId })
  });
}

/**
 * Reads this install's stored device key without creating or replacing one.
 *
 * The Devices page uses the id to mark the row for the device it is running on.
 * A missing, foreign or tampered record returns null: the row is then simply
 * not marked local, and no key material is written by a read.
 */
export async function loadStoredDeviceKey(input: {
  readonly userId: string;
  readonly accountSecret: Uint8Array;
  readonly store: DeviceKeyValueStore;
}): Promise<DeviceKeyRecord | null> {
  let raw: unknown;
  try {
    raw = await input.store.get(deviceKeyStorageKey(input.userId));
  } catch {
    return null;
  }
  if (raw === undefined || raw === null) return null;
  const record = parseStoredRecord(raw, input.userId);
  if (record === null || !verifyStoredRecord(record, input.accountSecret)) return null;
  return record;
}

/**
 * Reads this install's device id without the Account Secret.
 *
 * The id is a public key, so a browser that cannot decrypt the workspace can
 * still mark its own row on the server list. Only the stored key's internal
 * consistency is checked (seed → public key → id); the signed credential is not
 * verified, so this is a display hint and never a grant.
 */
export async function loadStoredDeviceIdentity(input: {
  readonly userId: string;
  readonly store: DeviceKeyValueStore;
}): Promise<string | null> {
  let raw: unknown;
  try {
    raw = await input.store.get(deviceKeyStorageKey(input.userId));
  } catch {
    return null;
  }
  if (raw === undefined || raw === null) return null;
  const record = parseStoredRecord(raw, input.userId);
  if (record === null) return null;
  try {
    const seed = base64UrlDecode(record.privateKey, DEVICE_PRIVATE_KEY_BYTES);
    const publicKey = base64UrlEncode(ed25519.getPublicKey(seed));
    if (publicKey !== record.publicKey || publicKey !== record.deviceId) return null;
    return record.deviceId;
  } catch {
    return null;
  }
}

/** Optional own-row identity. `machineId` is already account-scoped and opaque. */
export interface DeviceRowIdentity {
  readonly machineId: string | null;
  readonly platform: PlatformType | null;
}

function nullableIdentityValue(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().slice(0, DEVICE_LABEL_MAX_LENGTH);
  return trimmed === "" ? null : trimmed;
}

/**
 * Appends this install's device row when none exists. When the row exists it
 * refreshes the generated label to the fresh model label and writes own-row
 * identity (machineId/platform) when supplied, never clearing a stored value
 * with a blank. Every other device row is left untouched: the label is a
 * display cache, identity is a grouping hint, and neither is part of the
 * signed credential.
 */
export async function ensureDeviceRow(
  evolu: M1Evolu,
  record: DeviceKeyRecord,
  freshLabel: string = currentDeviceLabel(),
  identity?: Partial<DeviceRowIdentity> | null
): Promise<void> {
  const label = freshLabel.trim().slice(0, DEVICE_LABEL_MAX_LENGTH);
  const labelValue = label === "" ? null : NonEmptyTrimmedString100.orThrow(label);
  const machineId = nullableIdentityValue(identity?.machineId);
  const platform = nullableIdentityValue(identity?.platform);
  const rows = await evolu.loadQuery(allDevicesQuery);
  const existing = rows.find(
    (row) => !isDeleted(row.isDeleted) && row.deviceId === record.deviceId
  );
  if (existing !== undefined) {
    const currentMachineId =
      typeof existing.machineId === "string" ? existing.machineId.trim() : "";
    const currentPlatform = typeof existing.platform === "string" ? existing.platform.trim() : "";
    const currentLabel = typeof existing.label === "string" ? existing.label.trim() : "";
    // A name a person chose or a model label is never replaced by a generic
    // platform fallback on launch.
    const updates = {
      id: existing.id,
      ...(machineId !== null && currentMachineId !== machineId
        ? { machineId: NonEmptyTrimmedString100.orThrow(machineId) }
        : {}),
      ...(platform !== null && currentPlatform !== platform
        ? { platform: NonEmptyTrimmedString100.orThrow(platform) }
        : {}),
      ...(currentLabel !== label && isGeneratedDeviceLabel(currentLabel)
        ? { label: labelValue }
        : {})
    };
    if (Object.keys(updates).length === 1) return;
    await new Promise<void>((resolve, reject) => {
      evolu.update("device", updates, {
        onSuccess: () => resolve(),
        onError: () =>
          reject(
            new DeviceCredentialError("unavailable", "Device row details could not be refreshed.")
          )
      });
    });
    return;
  }
  await new Promise<void>((resolve, reject) => {
    evolu.insert(
      "device",
      {
        deviceId: NonEmptyTrimmedString100.orThrow(record.deviceId),
        publicKey: NonEmptyTrimmedString100.orThrow(record.publicKey),
        credential: NonEmptyTrimmedString.orThrow(record.credential),
        signedAt: DateIso.orThrow(record.createdAt),
        label: labelValue,
        machineId: machineId === null ? null : NonEmptyTrimmedString100.orThrow(machineId),
        platform: platform === null ? null : NonEmptyTrimmedString100.orThrow(platform),
        revokedAt: record.revokedAt === null ? null : DateIso.orThrow(record.revokedAt)
      },
      {
        onSuccess: () => resolve(),
        onError: () =>
          reject(new DeviceCredentialError("unavailable", "Device row could not be stored."))
      }
    );
  });
}

/**
 * Appends this install's device credential to the synced device table.
 *
 * A linked receiver calls this after it stores the transferred Account Secret
 * and opens the workspace. The operation is idempotent: the key is loaded or
 * created once, and `ensureDeviceRow` refreshes this row's label and identity
 * when they have gone stale.
 */
export async function appendCurrentDevice(input: {
  readonly evolu: M1Evolu;
  readonly userId: string;
  readonly accountSecret: Uint8Array;
  readonly store: DeviceKeyValueStore;
  readonly now?: () => Date;
  /** Set when a linked Account Secret was just adopted on this install. */
  readonly replaceInvalid?: boolean;
  /** Account-scoped machine id and native platform for this install's row. */
  readonly identity?: DeviceRowIdentity | null;
}): Promise<DeviceKeyRecord> {
  const record = await loadOrCreateDeviceKey({
    userId: input.userId,
    accountSecret: input.accountSecret,
    store: input.store,
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.replaceInvalid === undefined ? {} : { replaceInvalid: input.replaceInvalid })
  });
  await ensureDeviceRow(input.evolu, record, undefined, input.identity);
  return record;
}

/**
 * Marks one device credential revoked. This is attribution metadata only: a
 * device that already has the Account Secret keeps read and write access, which
 * is why the sender screen says so explicitly.
 *
 * Returns false when no matching row exists yet (for example when the new
 * device has not synced its row).
 */
export async function revokeDeviceRow(input: {
  readonly evolu: M1Evolu;
  readonly deviceId: string;
  readonly revokedAt?: Date;
}): Promise<boolean> {
  const rows = await input.evolu.loadQuery(allDevicesQuery);
  const row = rows.find(
    (candidate) =>
      !isDeleted(candidate.isDeleted) &&
      candidate.deviceId === input.deviceId &&
      candidate.revokedAt === null
  );
  if (row === undefined) {
    return rows.some(
      (candidate) =>
        !isDeleted(candidate.isDeleted) &&
        candidate.deviceId === input.deviceId &&
        candidate.revokedAt !== null
    );
  }
  const revokedAt = (input.revokedAt ?? new Date()).toISOString();
  await new Promise<void>((resolve, reject) => {
    input.evolu.update(
      "device",
      { id: row.id, revokedAt: DateIso.orThrow(revokedAt) },
      {
        onSuccess: () => resolve(),
        onError: () =>
          reject(
            new DeviceCredentialError("unavailable", "Device credential could not be revoked.")
          )
      }
    );
  });
  return true;
}

/**
 * What a device-table read produced. `unavailable` is not "no removals": the
 * account's list exists, this browser just cannot show it. `localDeviceId` is
 * the public device id of the install doing the reading, when it can be
 * recovered without the Account Secret.
 */
export type DeviceTableRead =
  | {
      readonly kind: "ok";
      readonly entries: readonly DeviceTableEntry[];
      readonly localDeviceId: string | null;
    }
  | { readonly kind: "unavailable"; readonly localDeviceId: string | null };

/** Everything the local reader needs, injectable so the default path is testable. */
export interface LocalDeviceTableDeps {
  loadAccountSecret(userId: string): Promise<Uint8Array | null>;
  loadDeviceKey(input: {
    readonly userId: string;
    readonly accountSecret: Uint8Array;
  }): Promise<{ readonly deviceId: string } | null>;
  /** Reads the install id alone, so a browser with no secret can still mark it. */
  loadDeviceIdentity?(userId: string): Promise<string | null>;
  readTable(input: {
    readonly userId: string;
    readonly accountSecret: Uint8Array;
    readonly localDeviceId: string | null;
  }): Promise<readonly DeviceTableEntry[]>;
}

const defaultLocalDeviceTableDeps: LocalDeviceTableDeps = {
  async loadAccountSecret(userId) {
    const secretStore = await import("./accountSecretStore");
    const store = secretStore.createAccountSecretStore(
      secretStore.createIndexedDbAccountSecretKeyValueStore(),
      userId
    );
    const record = await store.load();
    if (record === null) return null;
    return base64UrlDecode(record.accountSecret, 32);
  },

  async loadDeviceKey({ userId, accountSecret }) {
    const secretStore = await import("./accountSecretStore");
    const record = await loadStoredDeviceKey({
      userId,
      accountSecret,
      store: secretStore.createIndexedDbAccountSecretKeyValueStore()
    });
    return record === null ? null : { deviceId: record.deviceId };
  },

  async loadDeviceIdentity(userId) {
    const secretStore = await import("./accountSecretStore");
    return loadStoredDeviceIdentity({
      userId,
      store: secretStore.createIndexedDbAccountSecretKeyValueStore()
    });
  },

  async readTable({ userId, accountSecret, localDeviceId }) {
    const [runtime, owner] = await Promise.all([import("./evoluRuntime"), import("./owner")]);
    const appOwner = owner.createM1Owner(accountSecret);
    // Same owner/relay config as the shell, certified; failure means local-only.
    let relayUrls: string[] = [];
    if (M1_RELAY_CONFIG_ERROR === null && m1RelaysReady(M1_RELAY_TARGETS)) {
      try {
        const [secretStore, cert, url, web] = await Promise.all([
          import("./accountSecretStore"),
          import("./deviceCert"),
          import("./deviceCertUrl"),
          import("@/adapters/web/deviceCert")
        ]);
        const record = await cert.ensureDeviceCert({
          userId,
          ownerId: appOwner.id,
          accountSecret,
          values: secretStore.createIndexedDbAccountSecretKeyValueStore(),
          port: web.createWebDeviceCertClient()
        });
        relayUrls = M1_RELAY_WS_URLS.flatMap((wsUrl) => {
          try {
            return [url.buildRelayUrl(wsUrl, record.cert)];
          } catch {
            return [];
          }
        });
      } catch {
        relayUrls = [];
      }
    }
    const acquired = await runtime.acquireM1EvoluRuntime(appOwner, relayUrls);
    try {
      return await readDeviceTable({
        evolu: acquired.runtime.evolu,
        authUserId: userId,
        accountSecret,
        localDeviceId
      });
    } finally {
      acquired.release();
    }
  }
};

/**
 * Reads this account's device table from the local encrypted database.
 *
 * The read is local: opening the Evolu database only ensures its schema and
 * answers the query from disk. No admission check happens here and no device or
 * relay write is made. The runtime uses the app's owner and relay
 * configuration, because `/sessions` opens in another tab while the app is
 * running and a second, transport-less owner registration would compete with
 * it. The caller shows what this browser already synced, so an unreadable
 * workspace is reported as unavailable rather than as "no removed devices".
 */
export async function listLocalDeviceTable(
  userId: string,
  deps: LocalDeviceTableDeps = defaultLocalDeviceTableDeps
): Promise<DeviceTableRead> {
  // The id can be read without the secret: it is only used to mark this
  // install's row on the server list.
  let localDeviceId: string | null = null;
  if (deps.loadDeviceIdentity !== undefined) {
    try {
      localDeviceId = await deps.loadDeviceIdentity(userId);
    } catch {
      localDeviceId = null;
    }
  }

  try {
    const accountSecret = await deps.loadAccountSecret(userId);
    // A signed-in browser without the Account Secret cannot decrypt the device
    // list. That is an unavailable read, not an account with no removals.
    if (accountSecret === null) return { kind: "unavailable", localDeviceId };

    try {
      localDeviceId =
        (await deps.loadDeviceKey({ userId, accountSecret }))?.deviceId ?? localDeviceId;
    } catch {
      // A corrupt or unreadable install key only costs the "This device" mark.
    }

    return {
      kind: "ok",
      localDeviceId,
      entries: await deps.readTable({ userId, accountSecret, localDeviceId })
    };
  } catch {
    return { kind: "unavailable", localDeviceId };
  }
}
