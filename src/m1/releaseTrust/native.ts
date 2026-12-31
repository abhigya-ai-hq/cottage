/**
 * Compile-time Tauri admission seam. The native runtime owns the durable
 * release floor for every Tauri build; the webview never opens IndexedDB for
 * admission and never accepts a caller-supplied policy, sequence, or hash.
 */
import type { Invoke } from "../../platform/invoke";
import { ReleaseTrustError } from "../coreProxy/errors";
import type { ReleaseIdentity } from "../coreProxy/types";
import { base64urlDecode, base64urlEncode, hexEncode } from "../coreProxy/bytes";
import { sha256 } from "@noble/hashes/sha2.js";
import { parsePolicyBytes, type PolicyPayload, type ReleasePolicyEntry } from "./verify";
import { hasExactKeys, isPlainObject } from "./strictJson";

export const RELEASE_FLOOR_ADMIT_COMMAND = "release_floor_admit";
export const AGENT_IMPORT_LEGACY_PINS_COMMAND = "agent_import_legacy_pins";
export const AGENT_LEGACY_IMPORT_COMPLETE_COMMAND = "agent_legacy_import_complete";

export type NativeAdmittedRelease = {
  readonly origin: string;
  readonly sequence: string;
  readonly policy_sha256: string;
  readonly policy_bytes: Uint8Array;
  readonly policy: PolicyPayload;
  readonly entries: readonly ReleasePolicyEntry[];
  readonly release: ReleaseIdentity;
};

function isIdentity(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    typeof value.origin === "string" &&
    typeof value.sequence === "string" &&
    typeof value.release_id === "string" &&
    typeof value.key_id === "string" &&
    typeof value.root_id === "string" &&
    typeof value.policy_sha256 === "string"
  );
}

/**
 * Parses the native `release_floor_admit(origin)` reply. The reply carries the
 * complete verified policy bytes and the release identity; every field is
 * rechecked against the exact policy bytes and hash before use.
 */
export function parseNativeAdmittedRelease(payload: unknown): NativeAdmittedRelease {
  if (!isPlainObject(payload)) {
    throw new ReleaseTrustError("native release admission reply is malformed", "release-storage");
  }
  if (
    !hasExactKeys(payload, [
      "origin",
      "sequence",
      "release_id",
      "key_id",
      "root_id",
      "policy_sha256",
      "policy_bytes"
    ]) ||
    !isIdentity(payload) ||
    typeof payload.policy_bytes !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(payload.policy_bytes)
  ) {
    throw new ReleaseTrustError("native release admission reply is malformed", "release-storage");
  }
  const policyBytes = base64urlDecode(payload.policy_bytes);
  if (policyBytes === null || base64urlEncode(policyBytes) !== payload.policy_bytes) {
    throw new ReleaseTrustError("native release policy encoding is invalid", "release-storage");
  }
  let policy: PolicyPayload;
  try {
    policy = parsePolicyBytes(policyBytes);
  } catch {
    throw new ReleaseTrustError("native release policy is invalid", "release-storage");
  }
  const digest = hexEncode(sha256(policyBytes));
  if (
    policy.origin !== payload.origin ||
    policy.sequence !== payload.sequence ||
    digest !== payload.policy_sha256
  ) {
    throw new ReleaseTrustError(
      "native release identity does not match its policy bytes",
      "release-mismatch"
    );
  }
  if (!policy.entries.some((entry) => entry.release_id === payload.release_id)) {
    throw new ReleaseTrustError(
      "native release identity names no policy entry",
      "release-mismatch"
    );
  }
  const reply = payload as unknown as ReleaseIdentity & { readonly policy_bytes: string };
  return {
    origin: reply.origin,
    sequence: reply.sequence,
    policy_sha256: reply.policy_sha256,
    policy_bytes: policyBytes,
    policy,
    entries: policy.entries,
    release: {
      origin: reply.origin,
      sequence: reply.sequence,
      release_id: reply.release_id,
      key_id: reply.key_id,
      root_id: reply.root_id,
      policy_sha256: reply.policy_sha256
    }
  };
}

export async function admitViaNative(
  invoke: Invoke,
  origin: string
): Promise<NativeAdmittedRelease> {
  let reply: unknown;
  try {
    reply = await invoke(RELEASE_FLOOR_ADMIT_COMMAND, { origin });
  } catch {
    // Native ownership is terminal: an invoke failure never falls back to IDB.
    throw new ReleaseTrustError("native release admission failed", "release-storage");
  }
  return parseNativeAdmittedRelease(reply);
}

export type LegacyPinImport = { readonly host: string; readonly digest: string };

/** Hands every browser legacy pin to native; native filters and stores core constraints. */
export async function importBrowserLegacyPins(
  invoke: Invoke,
  pins: readonly LegacyPinImport[],
  proxyUrl: string
): Promise<void> {
  await invoke(AGENT_IMPORT_LEGACY_PINS_COMMAND, {
    pins: pins.map(({ host, digest }) => ({ host, digest })),
    proxyUrl
  });
  await invoke(AGENT_LEGACY_IMPORT_COMPLETE_COMMAND, { proxyUrl });
}
