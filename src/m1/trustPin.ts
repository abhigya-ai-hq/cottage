import { AttestationError } from "./coreProxy/errors";
import type { VerificationReport, VerificationReportJSON } from "./coreProxy/types";
import { isAttestationCodeDigest, type DigestStorage } from "./attestation";

/**
 * One key per router host. The host is encoded into the key and repeated
 * inside the record, so a pin recorded for one router is never read as the
 * pin for another, even if a value is copied between keys.
 */
export const TRUST_PIN_KEY_PREFIX = "cottage.m1.tinfoil.trust-pin.v1.";

/** What this browser's user last accepted for one router host. */
export type TrustPin = {
  readonly digest: string;
  readonly acceptedAt: string;
};

/**
 * A pin store that can also be enumerated. `Storage` provides the key listing;
 * a locked-down store or a test double may not, and then nothing is listed.
 * The optional members are the only difference from {@link DigestStorage}.
 */
export type TrustPinStore = DigestStorage & {
  readonly length?: number;
  key?(index: number): string | null;
};

/** One accepted host paired with the digest accepted for it. */
export type ListedTrustPin = {
  readonly host: string;
  readonly pin: TrustPin;
};

/**
 * The outcome of enumerating a pin store.
 *
 * `unreadable` is not "no pins": a store that cannot be enumerated, or that
 * holds a damaged record, must stop seeding rather than let the native runtime
 * treat the host as first use and pin whatever discovery returned.
 */
export type TrustPinList =
  | { readonly kind: "ok"; readonly pins: ListedTrustPin[] }
  | { readonly kind: "unreadable" };

export type TrustPinRead =
  /** No pin is stored for this host; this is first use. */
  | { readonly kind: "none" }
  | { readonly kind: "pinned"; readonly pin: TrustPin }
  /** A value is present but is not a pin this client can trust. */
  | { readonly kind: "invalid" }
  /** The store refused the read, or no host was given, so presence is unknown. */
  | { readonly kind: "unavailable" };

/**
 * Whether the observed digest is the one this browser accepted. Kept separate
 * from the attestation status: a report can verify while its measurement is
 * not accepted, and that state blocks sending.
 */
export type DigestTrust = "unchecked" | "match" | "changed" | "unreadable" | "unstored";

export type DigestEvaluation = {
  readonly trust: Exclude<DigestTrust, "unchecked">;
  /** The digest accepted before this verification, when it is known. */
  readonly previousDigest: string | null;
  /** True only when this call wrote the pin, which happens on first use. */
  readonly pinned: boolean;
};

/**
 * The send-time verdict. Unlike a verification, this never writes: a request
 * may only go out under a digest that was already accepted, and a pin that is
 * missing, unreadable or different stops it.
 */
export type DigestCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly trust: "changed" | "unreadable";
      readonly previousDigest: string | null;
    };

/** What a rejected send carries to the UI, so it can show the blocked screen. */
export type DigestPinFailure = {
  readonly trust: "changed" | "unreadable";
  readonly previousDigest: string | null;
  readonly observedDigest: string | null;
  readonly report?: VerificationReportJSON;
};

/**
 * A request refused before its sealed body left the page because the digest
 * it was sealed under is not the accepted one. Extends the SDK's attestation
 * error so the transport rethrows it unchanged instead of wrapping it as a
 * network failure.
 */
export class DigestPinError extends AttestationError {
  readonly digest: DigestPinFailure;

  constructor(failure: DigestPinFailure) {
    super(
      failure.trust === "changed"
        ? "the router's attested code digest does not match the accepted one"
        : "the router's attested code digest could not be checked against the accepted one"
    );
    this.name = "DigestPinError";
    this.digest = failure;
  }
}

export function trustPinKey(host: string): string {
  return `${TRUST_PIN_KEY_PREFIX}${encodeURIComponent(host)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The exact form this client writes, so a loose date string is not accepted. */
function isStrictIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

function parsePin(raw: string, host: string): TrustPin | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(parsed)) return null;
  if (parsed.version !== 1) return null;
  if (parsed.host !== host) return null;
  if (!isAttestationCodeDigest(parsed.digest)) return null;
  if (!isStrictIsoTimestamp(parsed.acceptedAt)) return null;

  return { digest: parsed.digest, acceptedAt: parsed.acceptedAt };
}

/**
 * Reads the pin for one host. A value that is present but malformed is
 * `invalid`, not `none`: treating it as first use would silently re-pin over
 * a tamper signal.
 */
export function readTrustPin(
  storage: DigestStorage | null | undefined,
  host: string
): TrustPinRead {
  if (!storage || host.trim() === "") return { kind: "unavailable" };

  let raw: string | null;
  try {
    raw = storage.getItem(trustPinKey(host));
  } catch {
    return { kind: "unavailable" };
  }

  if (raw === null) return { kind: "none" };

  const pin = parsePin(raw, host);
  return pin === null ? { kind: "invalid" } : { kind: "pinned", pin };
}

/**
 * Every pin this store holds, for handing the accepted set to the native agent.
 *
 * Only records that {@link readTrustPin} accepts are returned. Unlike a read
 * that merely finds nothing, this distinguishes an empty store from one that
 * cannot be trusted: a store that cannot be enumerated, a trust-prefixed key
 * whose record is missing, malformed, invalid, or for another host, and a
 * duplicate or non-canonical key all report `unreadable`. Failing closed here
 * keeps the native runtime from treating the host as first use and pinning
 * whatever discovery returned. An enumerable store with no trust keys is `ok`
 * with no pins, which is genuine first use.
 */
export function listTrustPins(storage: TrustPinStore | null | undefined): TrustPinList {
  if (!storage) return { kind: "unreadable" };

  let length: unknown;
  try {
    length = storage.length;
  } catch {
    return { kind: "unreadable" };
  }
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
    return { kind: "unreadable" };
  }
  if (typeof storage.key !== "function") return { kind: "unreadable" };

  const pins: ListedTrustPin[] = [];
  const seen = new Set<string>();

  for (let index = 0; index < length; index += 1) {
    let key: string | null;
    try {
      key = storage.key(index);
    } catch {
      return { kind: "unreadable" };
    }
    if (typeof key !== "string" || !key.startsWith(TRUST_PIN_KEY_PREFIX)) continue;

    // A pin is only read under the key this client would itself write. A
    // non-canonical key, or the same host listed twice, is a damaged store.
    let host: string;
    try {
      host = decodeURIComponent(key.slice(TRUST_PIN_KEY_PREFIX.length));
    } catch {
      return { kind: "unreadable" };
    }
    if (host === "" || trustPinKey(host) !== key || seen.has(host)) {
      return { kind: "unreadable" };
    }

    const read = readTrustPin(storage, host);
    // `none` means the key names a host but its record is gone; `invalid` and
    // `unavailable` mean it cannot be read. All of them are a damaged store,
    // never first use.
    if (read.kind !== "pinned") return { kind: "unreadable" };

    seen.add(host);
    pins.push({ host, pin: read.pin });
  }

  return { kind: "ok", pins };
}

/**
 * Writes the accepted digest and reads it back. A store that accepts the call
 * and drops the write (a privacy mode, a full quota, a policy that fakes a
 * successful `setItem`) is reported as a failure, never as a pin.
 */
export function writeTrustPin(
  storage: DigestStorage | null | undefined,
  host: string,
  digest: string,
  acceptedAt: Date
): boolean {
  if (!storage || host.trim() === "" || !isAttestationCodeDigest(digest)) return false;
  if (Number.isNaN(acceptedAt.getTime())) return false;

  try {
    storage.setItem(
      trustPinKey(host),
      JSON.stringify({
        version: 1,
        host,
        digest,
        acceptedAt: acceptedAt.toISOString()
      })
    );

    const stored = storage.getItem(trustPinKey(host));
    if (stored === null) return false;
    const readBack = parsePin(stored, host);
    return readBack !== null && readBack.digest === digest;
  } catch {
    return false;
  }
}

/**
 * Compares a freshly verified digest with the pin for its host.
 *
 * First use pins the digest and proceeds. A matching digest proceeds. A
 * different digest, or a stored value that cannot be read, returns a blocked
 * state and writes nothing: acceptance is a separate, explicit action.
 */
export function evaluateObservedDigest(
  storage: DigestStorage | null | undefined,
  host: string,
  digest: string,
  now: Date = new Date()
): DigestEvaluation {
  // No store at all is a known state the UI discloses; a missing host is a
  // missing security input, so it fails closed.
  if (!storage) return { trust: "unstored", previousDigest: null, pinned: false };
  if (host.trim() === "") return { trust: "unreadable", previousDigest: null, pinned: false };

  const read = readTrustPin(storage, host);

  if (read.kind === "invalid" || read.kind === "unavailable") {
    return { trust: "unreadable", previousDigest: null, pinned: false };
  }

  if (read.kind === "pinned") {
    return read.pin.digest === digest
      ? { trust: "match", previousDigest: read.pin.digest, pinned: false }
      : { trust: "changed", previousDigest: read.pin.digest, pinned: false };
  }

  const pinned = writeTrustPin(storage, host, digest, now);
  return pinned
    ? { trust: "match", previousDigest: null, pinned: true }
    : { trust: "unstored", previousDigest: null, pinned: false };
}

/**
 * The send-time check. It only reads: a request may never pin, and a pin that
 * vanished since verification blocks instead of counting as first use.
 */
export function checkObservedDigest(
  storage: DigestStorage | null | undefined,
  host: string,
  digest: string | null
): DigestCheck {
  if (!storage) return { ok: true };
  if (host.trim() === "" || digest === null) {
    return { ok: false, trust: "unreadable", previousDigest: null };
  }

  const read = readTrustPin(storage, host);

  if (read.kind === "pinned") {
    return read.pin.digest === digest
      ? { ok: true }
      : { ok: false, trust: "changed", previousDigest: read.pin.digest };
  }

  // `none` means the accepted digest was removed while this page was open;
  // `invalid` and `unavailable` mean it cannot be read. All fail closed.
  return { ok: false, trust: "unreadable", previousDigest: null };
}

/**
 * Legacy browser pin records split for native bootstrap: core records for the
 * configured proxy authority are imported as migration constraints, never
 * seeded as a synthetic core digest pin. Unrelated host pins keep seeding.
 */
export type LegacyPinSplit =
  | {
      readonly kind: "ok";
      readonly core: ListedTrustPin[];
      readonly unrelated: ListedTrustPin[];
    }
  | { readonly kind: "unreadable" };

export function splitLegacyPinsForProxy(
  storage: TrustPinStore | null | undefined,
  proxyUrl: string
): LegacyPinSplit {
  const listed = listTrustPins(storage);
  if (listed.kind === "unreadable") return { kind: "unreadable" };
  let host: string;
  try {
    host = new URL(proxyUrl.trim()).host;
  } catch {
    return { kind: "unreadable" };
  }
  if (host === "") return { kind: "unreadable" };
  const core: ListedTrustPin[] = [];
  const unrelated: ListedTrustPin[] = [];
  for (const item of listed.pins) {
    if (item.host === host) core.push(item);
    else unrelated.push(item);
  }
  return { kind: "ok", core, unrelated };
}

/** True when a verification report carries a verified release identity. */
export function reportRelease(report: VerificationReport): boolean {
  return report.toJSON().verified_facts?.release !== undefined;
}

/** The host and digest a verification report attests, without trusting the caller's copy. */
export function reportDigest(report: VerificationReport): {
  readonly host: string;
  readonly digest: string | null;
} {
  const json = report.toJSON();
  const digest = json.verified_facts?.code_digest;
  return {
    host: json.metadata.host ?? "",
    digest: isAttestationCodeDigest(digest) ? digest : null
  };
}

/** The send-time check applied to the verification that is about to seal a request. */
export function assertReportDigest(
  storage: DigestStorage | null | undefined,
  report: VerificationReport
): DigestCheck {
  const { host, digest } = reportDigest(report);
  return checkObservedDigest(storage, host, digest);
}

/** The payload both the SDK-level guard and the pre-send check attach to a rejection. */
export function digestPinFailure(
  report: VerificationReport,
  check: Extract<DigestCheck, { ok: false }>
): DigestPinFailure {
  return {
    trust: check.trust,
    previousDigest: check.previousDigest,
    observedDigest: reportDigest(report).digest,
    report: report.toJSON()
  };
}

/**
 * Records an explicit acceptance. This is the only path that replaces a pin
 * for a host that already has one.
 */
export function acceptObservedDigest(
  storage: DigestStorage | null | undefined,
  host: string,
  digest: string,
  now: Date = new Date()
): boolean {
  return writeTrustPin(storage, host, digest, now);
}
