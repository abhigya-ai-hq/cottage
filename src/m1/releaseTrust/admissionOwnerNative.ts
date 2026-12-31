/** Compile-time Tauri admission owner: no IndexedDB admission module is included. */
import { admitViaNativeForConnection } from "./admissionNative";
import type { AdmittedSessionRelease, ReleaseAdmissionDeps } from "./admissionShared";

export const admissionOwner = "native" as const;

export function admitReleaseForConnection(
  deps: ReleaseAdmissionDeps
): Promise<AdmittedSessionRelease> {
  return admitViaNativeForConnection({
    origin: deps.origin,
    invoke: deps.invoke,
    fetchQuote: deps.fetchQuote,
    signal: deps.signal,
    maxRetries: deps.maxRetries
  });
}
