/** Compile-time browser admission owner (Vite substitutes native owner in Tauri builds). */
import { admitViaBrowser } from "./admissionBrowser";
import { ReleaseTrustError } from "../coreProxy/errors";
import type { AdmittedSessionRelease, ReleaseAdmissionDeps } from "./admissionShared";

export const admissionOwner = "browser" as const;

export function admitReleaseForConnection(
  deps: ReleaseAdmissionDeps
): Promise<AdmittedSessionRelease> {
  if (deps.roots === undefined || deps.fetchImpl === undefined) {
    return Promise.reject(
      new ReleaseTrustError("browser release admission is not configured", "release-storage")
    );
  }
  return admitViaBrowser({
    origin: deps.origin,
    roots: deps.roots,
    releaseBuild: deps.releaseBuild,
    fetchImpl: deps.fetchImpl,
    fetchQuote: deps.fetchQuote,
    indexedDB: deps.indexedDB,
    legacyStorage: deps.legacyStorage,
    signal: deps.signal
  });
}
