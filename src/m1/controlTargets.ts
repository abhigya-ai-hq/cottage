/**
 * Conversation execution-target and device control-key helpers over Evolu.
 *
 * A conversation may name another linked device to run its next or current
 * turns. The selected id lives in the additive nullable column
 * `conversation.executionDeviceId`; NULL means "this device", so every
 * conversation written before the column existed keeps its old behavior.
 *
 * A device publishes its public X25519 control key in `device.controlKey`.
 * That key is not part of the signed device credential: it is a display and
 * transport key for peer sessions, never evidence that a device is what it
 * claims. Only active, non-revoked device rows contribute keys.
 */

import { NonEmptyTrimmedString100 } from "@evolu/common";
import {
  allConversationsQuery,
  allDevicesQuery,
  type ConversationRow,
  type DeviceRow,
  type M1Evolu
} from "./evoluSchema";

/** Raw X25519 public key: 43 base64url characters without padding. */
export const CONTROL_KEY_LENGTH = 43;

const BASE64URL_43_RE = /^[A-Za-z0-9_-]{43}$/;

export type ControlTargetErrorCode =
  | "invalid-conversation-id"
  | "invalid-device-id"
  | "invalid-control-key"
  | "device-not-found"
  | "unavailable";

export class ControlTargetError extends Error {
  readonly code: ControlTargetErrorCode;

  constructor(code: ControlTargetErrorCode, message: string) {
    super(message);
    this.name = "ControlTargetError";
    this.code = code;
  }
}

/**
 * Accepts a 43-character base64url string without padding, or returns null.
 * Trimming, padding, whitespace, or any other length is refused.
 */
export function parseControlKey(value: unknown): string | null {
  if (typeof value !== "string" || value.length !== CONTROL_KEY_LENGTH) return null;
  return BASE64URL_43_RE.test(value) ? value : null;
}

function isDeleted(isDeleted: boolean | number | null | undefined): boolean {
  return isDeleted === 1 || isDeleted === true;
}

function isRevoked(revokedAt: unknown): boolean {
  return revokedAt !== null && revokedAt !== undefined && revokedAt !== "";
}

function mutation(
  write: (options: { onSuccess: () => void; onError: (error: unknown) => void }) => unknown,
  message: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    try {
      write({
        onSuccess: () => {
          if (settled) return;
          settled = true;
          resolve();
        },
        onError: () => {
          if (settled) return;
          settled = true;
          reject(new ControlTargetError("unavailable", message));
        }
      });
    } catch {
      settled = true;
      reject(new ControlTargetError("unavailable", message));
    }
  });
}

function validateDeviceId(deviceId: string): string {
  if (typeof deviceId !== "string") {
    throw new ControlTargetError("invalid-device-id", "The device id is not valid.");
  }
  const trimmed = deviceId.trim();
  if (trimmed === "" || trimmed.length > 100) {
    throw new ControlTargetError("invalid-device-id", "The device id is not valid.");
  }
  return trimmed;
}

function conversationIdValue(conversationId: string): ConversationRow["id"] {
  if (typeof conversationId !== "string") {
    throw new ControlTargetError("invalid-conversation-id", "The conversation id is not valid.");
  }
  const trimmed = conversationId.trim();
  if (trimmed === "" || trimmed.length > 100) {
    throw new ControlTargetError("invalid-conversation-id", "The conversation id is not valid.");
  }
  return trimmed as ConversationRow["id"];
}

/**
 * Reads the selected execution device for one conversation. A missing row,
 * deleted row, missing column, or blank value all read as null, which means
 * "this device".
 */
export async function readExecutionDeviceId(
  evolu: Pick<M1Evolu, "loadQuery">,
  conversationId: string
): Promise<string | null> {
  if (typeof conversationId !== "string" || conversationId.trim() === "") return null;
  let rows;
  try {
    rows = await evolu.loadQuery(allConversationsQuery);
  } catch {
    throw new ControlTargetError("unavailable", "The conversation could not be read.");
  }
  const row = rows.find(
    (candidate) => !isDeleted(candidate.isDeleted) && candidate.id === conversationId
  );
  if (row === undefined) return null;
  const value = row.executionDeviceId;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Writes one conversation's execution device. NULL clears the selection and
 * returns the conversation to this device. A non-null id is trimmed and must
 * be 1..100 characters. Only the `executionDeviceId` column is written, so a
 * concurrent rename, pin, or model change on another device survives.
 */
export async function setExecutionDeviceId(
  evolu: Pick<M1Evolu, "update">,
  conversationId: string,
  deviceId: string | null
): Promise<void> {
  const id = conversationIdValue(conversationId);
  let value: ConversationRow["executionDeviceId"];
  if (deviceId === null) {
    value = null;
  } else {
    const trimmed = validateDeviceId(deviceId);
    try {
      value = NonEmptyTrimmedString100.orThrow(trimmed);
    } catch {
      throw new ControlTargetError("invalid-device-id", "The device id is not valid.");
    }
  }
  await mutation(
    (options) => evolu.update("conversation", { id, executionDeviceId: value }, options),
    "The execution device could not be stored."
  );
}

/**
 * Resolves the device that should run a turn: the explicit target when one is
 * selected, otherwise the local device.
 */
export function resolveExecutionDevice(
  targetDeviceId: string | null | undefined,
  localDeviceId: string
): string {
  if (typeof targetDeviceId === "string") {
    const trimmed = targetDeviceId.trim();
    if (trimmed !== "") return trimmed;
  }
  return localDeviceId;
}

/** Reads the public control keys of active, non-revoked device rows. */
export async function readDeviceControlKeys(
  evolu: Pick<M1Evolu, "loadQuery">
): Promise<ReadonlyMap<string, string>> {
  let rows: readonly DeviceRow[];
  try {
    rows = await evolu.loadQuery(allDevicesQuery);
  } catch {
    throw new ControlTargetError("unavailable", "The device table could not be read.");
  }
  const keys = new Map<string, string>();
  for (const row of rows) {
    if (isDeleted(row.isDeleted) || isRevoked(row.revokedAt)) continue;
    const deviceId = typeof row.deviceId === "string" ? row.deviceId.trim() : "";
    if (deviceId === "") continue;
    const key = parseControlKey(row.controlKey);
    if (key === null) continue;
    keys.set(deviceId, key);
  }
  return keys;
}

/**
 * Publishes this device's public control key on its existing active device
 * row. The row must already exist; a missing or revoked row is an error because
 * this helper never creates or unrevokes device rows. Only `controlKey` is
 * written, so the label and signed credential are untouched.
 */
export async function setOwnDeviceControlKey(
  evolu: Pick<M1Evolu, "loadQuery" | "update">,
  deviceId: string,
  publicKey: string
): Promise<void> {
  const trimmedDeviceId = validateDeviceId(deviceId);
  const parsedKey = parseControlKey(publicKey);
  if (parsedKey === null) {
    throw new ControlTargetError(
      "invalid-control-key",
      "The control key must be a 43-character base64url string."
    );
  }
  let rows: readonly DeviceRow[];
  try {
    rows = await evolu.loadQuery(allDevicesQuery);
  } catch {
    throw new ControlTargetError("unavailable", "The device table could not be read.");
  }
  const row = rows.find(
    (candidate) =>
      !isDeleted(candidate.isDeleted) &&
      !isRevoked(candidate.revokedAt) &&
      typeof candidate.deviceId === "string" &&
      candidate.deviceId.trim() === trimmedDeviceId
  );
  if (row === undefined) {
    throw new ControlTargetError(
      "device-not-found",
      "No active device row matches this device. Create the device row first."
    );
  }
  if (parseControlKey(row.controlKey) === parsedKey) return;
  let value: NonNullable<DeviceRow["controlKey"]>;
  try {
    value = NonEmptyTrimmedString100.orThrow(parsedKey);
  } catch {
    throw new ControlTargetError(
      "invalid-control-key",
      "The control key must be a 43-character base64url string."
    );
  }
  await mutation(
    (options) => evolu.update("device", { id: row.id, controlKey: value }, options),
    "The device control key could not be stored."
  );
}
