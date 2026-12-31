/**
 * Browser-only release admission: one strict-durable IndexedDB read/write
 * transaction owns the per-origin floor. Tauri builds never import this module.
 */
import { ReleaseTrustError } from "../coreProxy/errors";
import { readTrustPin, type TrustPinStore } from "../trustPin";
import {
  fetchReleaseBundle,
  evaluateAdmission,
  matchQuoteToPolicy,
  parseFloorRecord,
  verifyReleaseBundle,
  type AdmissionOutcome,
  type FloorRecord
} from "./verify";
import type { AdmittedSessionRelease, BrowserAdmissionDeps } from "./admissionShared";

export const RELEASE_DB_NAME = "cottage-release-trust-v1";
export const RELEASE_STORE_NAME = "floors";

function rejectStorage(message: string): never {
  throw new ReleaseTrustError(message, "release-storage");
}

function openDatabase(factory: IDBFactory | null | undefined): Promise<IDBDatabase> {
  const resolved =
    factory === undefined
      ? typeof globalThis.indexedDB === "undefined"
        ? null
        : globalThis.indexedDB
      : factory;
  if (!resolved) rejectStorage("IndexedDB is unavailable");
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = resolved.open(RELEASE_DB_NAME, 1);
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

export async function admitViaBrowser(deps: BrowserAdmissionDeps): Promise<AdmittedSessionRelease> {
  const bundleBytes = await fetchReleaseBundle(deps.fetchImpl, deps.origin, deps.signal);
  const quote = await deps.fetchQuote(deps.origin, deps.signal);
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
