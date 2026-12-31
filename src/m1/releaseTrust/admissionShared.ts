/** Shared admission shapes and constants; no storage or native runtime code. */
import type { Invoke } from "../../platform/invoke";
import type { TrustPinStore } from "../trustPin";
import type { ReleaseIdentity } from "../coreProxy/types";
import type {
  ReleaseQuote,
  ReleaseRoot,
  VerifiedRelease,
  FloorRecord,
  AdmissionOutcome
} from "./verify";

export const RELEASE_ADMISSION_MAX_RETRIES = 2;

export type ReleaseAdmissionOwner = "native" | "browser";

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

export type ReleaseAdmissionDeps = {
  readonly origin: string;
  readonly invoke: Invoke;
  readonly roots?: readonly ReleaseRoot[];
  readonly releaseBuild?: boolean;
  readonly fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  readonly fetchQuote: (origin: string, signal?: AbortSignal) => Promise<ReleaseQuote>;
  readonly indexedDB?: IDBFactory | null;
  readonly legacyStorage?: TrustPinStore | null;
  readonly signal?: AbortSignal;
  readonly maxRetries?: number;
};

export type BrowserAdmissionDeps = {
  readonly origin: string;
  readonly roots: readonly ReleaseRoot[];
  readonly releaseBuild?: boolean;
  readonly fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  readonly fetchQuote: (origin: string, signal?: AbortSignal) => Promise<ReleaseQuote>;
  readonly indexedDB?: IDBFactory | null;
  readonly legacyStorage?: TrustPinStore | null;
  readonly signal?: AbortSignal;
};

export type NativeAdmissionDeps = {
  readonly origin: string;
  readonly invoke: Invoke;
  readonly fetchQuote: (origin: string, signal?: AbortSignal) => Promise<ReleaseQuote>;
  readonly signal?: AbortSignal;
  readonly maxRetries?: number;
};
