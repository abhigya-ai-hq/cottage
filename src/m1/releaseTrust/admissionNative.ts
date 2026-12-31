/**
 * Tauri admission: native owns the durable floor and returns the complete
 * verified policy in camelCase reply fields; the webview never uses IDB.
 */
import type { Invoke } from "../../platform/invoke";
import { ReleaseTrustError } from "../coreProxy/errors";
import type { ReleaseIdentity } from "../coreProxy/types";
import { base64urlDecode, base64urlEncode, hexEncode } from "../coreProxy/bytes";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  matchQuoteToPolicy,
  parsePolicyBytes,
  releaseErrorCodeOf,
  type PolicyPayload,
  type ReleasePolicyEntry,
  type VerifiedRelease
} from "./verify";
import { hasExactKeys, isPlainObject } from "./strictJson";
import {
  RELEASE_ADMISSION_MAX_RETRIES,
  type AdmittedSessionRelease,
  type NativeAdmissionDeps
} from "./admissionShared";

export const RELEASE_FLOOR_ADMIT_COMMAND = "release_floor_admit";

export type NativeAdmittedRelease = {
  readonly origin: string;
  readonly sequence: string;
  readonly policy_sha256: string;
  readonly policy_bytes: Uint8Array;
  readonly policy: PolicyPayload;
  readonly entries: readonly ReleasePolicyEntry[];
  readonly release: ReleaseIdentity;
};

/**
 * Parses the native `release_floor_admit(origin)` reply. The exact wire keys
 * are camelCase: origin, sequence, releaseId, keyId, rootId, policySha256,
 * policyBytes. Every identity field is rechecked against the exact policy bytes.
 */
export function parseNativeAdmittedRelease(payload: unknown): NativeAdmittedRelease {
  if (!isPlainObject(payload)) {
    throw new ReleaseTrustError("native release admission reply is malformed", "release-storage");
  }
  if (
    !hasExactKeys(payload, [
      "origin",
      "sequence",
      "releaseId",
      "keyId",
      "rootId",
      "policySha256",
      "policyBytes"
    ]) ||
    typeof payload.origin !== "string" ||
    typeof payload.sequence !== "string" ||
    typeof payload.releaseId !== "string" ||
    typeof payload.keyId !== "string" ||
    typeof payload.rootId !== "string" ||
    typeof payload.policySha256 !== "string" ||
    typeof payload.policyBytes !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(payload.policyBytes)
  ) {
    throw new ReleaseTrustError("native release admission reply is malformed", "release-storage");
  }
  const policyBytes = base64urlDecode(payload.policyBytes);
  if (policyBytes === null || base64urlEncode(policyBytes) !== payload.policyBytes) {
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
    digest !== payload.policySha256
  ) {
    throw new ReleaseTrustError(
      "native release identity does not match its policy bytes",
      "release-mismatch"
    );
  }
  if (!policy.entries.some((entry) => entry.release_id === payload.releaseId)) {
    throw new ReleaseTrustError(
      "native release identity names no policy entry",
      "release-mismatch"
    );
  }
  return {
    origin: payload.origin,
    sequence: payload.sequence,
    policy_sha256: payload.policySha256,
    policy_bytes: policyBytes,
    policy,
    entries: policy.entries,
    release: {
      origin: payload.origin,
      sequence: payload.sequence,
      release_id: payload.releaseId,
      key_id: payload.keyId,
      root_id: payload.rootId,
      policy_sha256: payload.policySha256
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
    throw new ReleaseTrustError("native release admission failed", "release-storage");
  }
  return parseNativeAdmittedRelease(reply);
}

export async function admitViaNativeForConnection(
  deps: NativeAdmissionDeps
): Promise<AdmittedSessionRelease> {
  const retries = deps.maxRetries ?? RELEASE_ADMISSION_MAX_RETRIES;
  for (let attempt = 0; ; attempt += 1) {
    const native: NativeAdmittedRelease = await admitViaNative(deps.invoke, deps.origin);
    const quote = await deps.fetchQuote(deps.origin, deps.signal);
    if (quote.origin !== native.origin) {
      if (attempt >= retries) {
        throw new ReleaseTrustError(
          "quote origin does not match native release policy",
          "release-mismatch"
        );
      }
      continue;
    }
    try {
      const verified = {
        origin: native.origin,
        root_id: native.release.root_id,
        key_id: native.release.key_id,
        release_public_key: "",
        min_sequence: native.sequence,
        max_sequence: native.sequence,
        sequence: native.sequence,
        policy_sha256: native.policy_sha256,
        policy: native.policy,
        policy_bytes: native.policy_bytes,
        entries: native.entries
      } satisfies VerifiedRelease;
      const identity = matchQuoteToPolicy(verified, quote);
      if (identity.policy_sha256 !== native.release.policy_sha256) {
        throw new ReleaseTrustError("quote matched a different policy hash", "release-mismatch");
      }
      return {
        origin: native.origin,
        sequence: native.sequence,
        policy_sha256: native.policy_sha256,
        policy_bytes: native.policy_bytes,
        policy: native.policy,
        entries: native.entries,
        release: identity,
        floor: { version: 1, sequence: native.sequence, policy_sha256: native.policy_sha256 },
        outcome: {
          result: "admit",
          floor: { version: 1, sequence: native.sequence, policy_sha256: native.policy_sha256 },
          release: identity,
          matched_release_id: identity.release_id,
          legacy_matches: []
        },
        legacy_matches: []
      };
    } catch (error) {
      const code = releaseErrorCodeOf(error);
      if (code === "release-mismatch" && attempt < retries && !deps.signal?.aborted) continue;
      throw error;
    }
  }
}
