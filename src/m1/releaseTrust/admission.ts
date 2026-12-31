/**
 * Release admission owners. Browser-only builds own the durable floor in a
 * strict-durable IndexedDB read/write transaction with no memory fallback.
 * Tauri builds compile with native ownership and never call this IDB path.
 */
import type { Invoke } from "../../platform/invoke";
import type { ReleaseIdentity } from "../coreProxy/types";
import { ReleaseTrustError } from "../coreProxy/errors";
import { readTrustPin, type TrustPinStore } from "../trustPin";
import {
  fetchReleaseBundle,
  evaluateAdmission,
  matchQuoteToPolicy,
  parseFloorRecord,
  releaseErrorCodeOf,
  verifyReleaseBundle,
  type AdmissionOutcome,
  type FloorRecord,
  type ReleaseQuote,
  type ReleaseRoot,
  type VerifiedRelease
} from "./verify";
import { admitViaNative, type NativeAdmittedRelease } from "./native";

export const RELEASE_DB_NAME = "cottage-release-trust-v1";
export const RELEASE_STORE_NAME = "floors";
export const RELEASE_ADMISSION_MAX_RETRIES = 2;

export type ReleaseAdmissionOwner = "native" | "browser";

/** Compile-time owner flag; Tauri builds never own a browser admission path. */
export function tauriAdmissionBuild(): boolean {
  return typeof __COTTAGE_TAURI_BUILD__ !== "undefined" && __COTTAGE_TAURI_BUILD__;
}

export function releaseAdmissionOwner(): ReleaseAdmissionOwner {
  return tauriAdmissionBuild() ? "native" : "browser";
}

export type AdmittedSessionRelease = {
  readonly origin: string;
  readonly sequence: string;
  readonly policy_sha256: string;
  readonly policy_bytes: Uint8Array;
  readonly policy: VerifiedRelease["policy"];
  readonly entries: VerifiedRelease["entries"];
  readonly release: ReleaseIdentity;
  readonly floor: FloorRecord;
  readonly outcome: AdmissionOutcome;
  readonly legacy_matches: AdmissionOutcome["legacy_matches"];
};

export type BrowserAdmissionDeps = {
  readonly origin: string;
  readonly roots: readonly ReleaseRoot[];
  readonly releaseBuild?: boolean;
  readonly fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  readonly fetchQuote: (origin: string, signal?: AbortSignal) => Promise<ReleaseQuote>;
  readonly indexedDB?: IDBFactory;
  readonly legacyStorage?: TrustPinStore | null;
  readonly signal?: AbortSignal;
};

function rejectStorage(message: string): never {
  throw new ReleaseTrustError(message, "release-storage");
}

function openDatabase(factory: IDBFactory | undefined): Promise<IDBDatabase> {
  if (!factory) rejectStorage("IndexedDB is unavailable");
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(RELEASE_DB_NAME, 1);
    } catch {
      reject(
        new ReleaseTrustError("release floor database could not be opened", "release-storage")
      );
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(RELEASE_STORE_NAME)) {
        db.createObjectStore(RELEASE_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(
        new ReleaseTrustError("release floor database could not be opened", "release-storage")
      );
    request.onblocked = () =>
      reject(new ReleaseTrustError("release floor database is blocked", "release-storage"));
  });
}

function legacyPendingDigests(
  storage: TrustPinStore | null | undefined,
  origin: string
): readonly string[] {
  if (storage === null || storage === undefined) return [];
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    rejectStorage("legacy pin origin is invalid");
  }
  const read = readTrustPin(storage, host);
  if (read.kind === "pinned") return [read.pin.digest];
  if (read.kind === "invalid" || read.kind === "unavailable") {
    rejectStorage("legacy trust pin storage is unreadable");
  }
  return [];
}

function readFloorRaw(raw: unknown): FloorRecord | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") rejectStorage("stored release floor is corrupt");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    rejectStorage("stored release floor is corrupt");
  }
  const floor = parseFloorRecord(parsed);
  if (floor === null) rejectStorage("stored release floor is corrupt");
  return floor;
}

/**
 * Browser-only admission: fetch bundle and fresh quote first, then perform the
 * floor read, comparison, and write inside one strict-durable read/write
 * transaction. Two tabs racing serialize on this transaction; the lower
 * sequence cannot replace a higher floor.
 */
export async function admitViaBrowser(deps: BrowserAdmissionDeps): Promise<AdmittedSessionRelease> {
  const bundleBytes = await fetchReleaseBundle(deps.fetchImpl, deps.origin, deps.signal);
  const quote = await deps.fetchQuote(deps.origin, deps.signal);
  // Throws release-missing/untrusted/mismatch before durable state is touched.
  const verified = verifyReleaseBundle(bundleBytes, deps.roots, {
    releaseBuild: deps.releaseBuild
  });
  const matchedIdentity = matchQuoteToPolicy(verified, quote);

  const db = await openDatabase(deps.indexedDB);
  try {
    const outcome = await new Promise<AdmissionOutcome>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(
          error instanceof ReleaseTrustError
            ? error
            : new ReleaseTrustError("release floor transaction failed", "release-storage")
        );
      };
      let tx: IDBTransaction;
      try {
        tx = db.transaction(RELEASE_STORE_NAME, "readwrite", { durability: "strict" });
      } catch {
        fail(new ReleaseTrustError("release floor transaction could not start", "release-storage"));
        return;
      }
      const store = tx.objectStore(RELEASE_STORE_NAME);
      let request: IDBRequest;
      try {
        request = store.get(deps.origin);
      } catch {
        fail(new ReleaseTrustError("release floor could not be read", "release-storage"));
        return;
      }
      let result: AdmissionOutcome | null = null;
      request.onerror = () =>
        fail(new ReleaseTrustError("release floor could not be read", "release-storage"));
      request.onsuccess = () => {
        try {
          const priorFloor = readFloorRaw(request.result);
          const pending =
            priorFloor === null ? legacyPendingDigests(deps.legacyStorage, deps.origin) : [];
          const admission = evaluateAdmission({
            bundleBytes,
            roots: deps.roots,
            quote,
            priorFloor,
            pendingDigests: pending,
            releaseBuild: deps.releaseBuild
          });
          store.put(JSON.stringify(admission.floor), deps.origin);
          result = admission;
        } catch (error) {
          try {
            tx.abort();
          } catch {
            // Transaction may already be aborting.
          }
          fail(error);
        }
      };
      tx.oncomplete = () => {
        if (settled) return;
        if (result === null) {
          fail(new ReleaseTrustError("release floor write did not complete", "release-storage"));
          return;
        }
        settled = true;
        resolve(result);
      };
      tx.onerror = () =>
        fail(new ReleaseTrustError("release floor transaction failed", "release-storage"));
      tx.onabort = () => {
        if (!settled)
          fail(new ReleaseTrustError("release floor transaction aborted", "release-storage"));
      };
    });

    return {
      origin: verified.origin,
      sequence: verified.sequence,
      policy_sha256: verified.policy_sha256,
      policy_bytes: verified.policy_bytes,
      policy: verified.policy,
      entries: verified.entries,
      release: outcome.release ?? matchedIdentity,
      floor: outcome.floor,
      outcome,
      legacy_matches: outcome.legacy_matches
    };
  } finally {
    db.close();
  }
}

export type NativeAdmissionDeps = {
  readonly origin: string;
  readonly invoke: Invoke;
  readonly fetchQuote: (origin: string, signal?: AbortSignal) => Promise<ReleaseQuote>;
  readonly signal?: AbortSignal;
  readonly maxRetries?: number;
};

/**
 * Tauri admission: native returns the complete verified policy, then the
 * webview checks its own fresh quote against that exact policy hash. A split
 * core rollout mismatch re-runs native admission bounded times, then fails.
 */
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
