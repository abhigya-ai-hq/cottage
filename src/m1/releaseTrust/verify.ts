/**
 * Strict release bundle verification and admission rules shared by the
 * browser owner, native-owned flow, and shared vectors. No runtime root keys
 * are accepted: only the build-time pinned root list passed by the caller.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base64urlDecode, base64urlEncode, hexEncode, utf8 } from "../coreProxy/bytes";
import { ReleaseTrustError, type ReleaseErrorCode } from "../coreProxy/errors";
import type { ReleaseIdentity, ReleaseLegacyMatch } from "../coreProxy/types";
import { hasExactKeys, isPlainObject, parseStrictJsonBytes, StrictJsonError } from "./strictJson";

export const CERTIFICATE_DOMAIN_PREFIX = "cottage-core-release-key-v1\0";
export const POLICY_DOMAIN_PREFIX = "cottage-core-release-policy-v1\0";
export const MAX_BUNDLE_BYTES = 16384;
export const MAX_SEQUENCE = 9007199254740991n;
export const IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const FIXTURE_ROOT_IDS = new Set([
  "release-root-dev-2026-01",
  "release-root-fixture-rotation-2026-02",
  "release-root-fixture-untrusted-2026-01"
]);
const FIXTURE_ROOT_FINGERPRINTS = new Set([
  "03396219237f75a64f12aeb7f39723abf400b160c364980a765dac24aeba2464",
  "81adaf4ee89571db83a31ec55a26771b2ea78281a3868f558f94c9825d6e3a36",
  "6e356b862c783c0dfe9cfd5cbe0d6a3df9c1f19817705a8c1be118cc94eb6d35",
  "8bcec6025a8794f789e634b853c6ca0acb19ec33fdae3e9d93e97629e15c2b04",
  "1ea1ca1003d7517aec8448dbbfce132f2d78b90af070518171e9ca75a7e0e13a",
  "eb35680f5b80a818f14bcdbff6c07b6ace90f27eb96ab39b5e7ad72ba06cc7b1",
  "e530224def2dbc480e901ce73f0ac3e70d017780c17c1a7f521d911143ded302",
  "57465af0928901238e17fb052504e340f9d1c3def80d3e4e080ee28ad4c5649e"
]);

export type ReleaseRoot = { readonly id: string; readonly public_key: string };
export type ReleaseOptions = { readonly releaseBuild?: boolean };
export type ReleasePcrTuple = { readonly "0": string; readonly "1": string; readonly "2": string };
export type ReleasePolicyEntry = {
  readonly release_id: string;
  readonly image_sha256: string;
  readonly measurement: string;
  readonly pcrs: ReleasePcrTuple;
};
export type ReleaseQuote = { readonly origin: string; readonly pcrs: ReleasePcrTuple };
export type FloorRecord = {
  readonly version: 1;
  readonly sequence: string;
  readonly policy_sha256: string;
};

export type CertificatePayload = {
  readonly version: 1;
  readonly purpose: "cottage-core-release-key-v1";
  readonly service: "core-proxy";
  readonly origin: string;
  readonly root_id: string;
  readonly key_id: string;
  readonly release_public_key: string;
  readonly min_sequence: string;
  readonly max_sequence: string;
};
export type PolicyPayload = {
  readonly version: 2;
  readonly purpose: "cottage-core-release-policy-v1";
  readonly origin: string;
  readonly sequence: string;
  readonly entries: readonly ReleasePolicyEntry[];
};

export type VerifiedRelease = {
  readonly origin: string;
  readonly root_id: string;
  readonly key_id: string;
  readonly release_public_key: string;
  readonly min_sequence: string;
  readonly max_sequence: string;
  readonly sequence: string;
  readonly policy_sha256: string;
  readonly policy: PolicyPayload;
  readonly policy_bytes: Uint8Array;
  readonly entries: readonly ReleasePolicyEntry[];
};

export type AdmissionOutcome = {
  readonly result: "admit";
  readonly floor: FloorRecord;
  readonly release: ReleaseIdentity;
  readonly matched_release_id: string;
  readonly legacy_matches: readonly ReleaseLegacyMatch[];
};

export function isCanonicalSequence(value: unknown): value is string {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,15}$/.test(value)) return false;
  try {
    const parsed = BigInt(value);
    return parsed >= 1n && parsed <= MAX_SEQUENCE;
  } catch {
    return false;
  }
}

export function compareSequences(a: string, b: string): number {
  const left = BigInt(a);
  const right = BigInt(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Canonical origin: lowercase scheme/host, explicit non-default port, no path/query/fragment. */
export function canonicalOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return null;
  if (/[\s\\?#@]/.test(value)) return null;
  const match = /^(https?):\/\/([^/]+?)(?::([0-9]+))?$/.exec(value);
  if (match === null) return null;
  const scheme = match[1]!;
  const authority = match[2]!;
  const port = match[3];
  if (port !== undefined) {
    if (!/^[1-9][0-9]*$/.test(port)) return null;
    const numeric = Number(port);
    if (!Number.isSafeInteger(numeric) || numeric < 1 || numeric > 65535) return null;
    if ((scheme === "https" && numeric === 443) || (scheme === "http" && numeric === 80)) {
      return null;
    }
  }
  let hostPart: string;
  if (authority.startsWith("[") || authority.endsWith("]")) {
    if (!/^\[[0-9a-f:]+\]$/.test(authority)) return null;
    let parsed: URL;
    try {
      parsed = new URL(`${scheme}://${authority}${port === undefined ? "" : `:${port}`}`);
    } catch {
      return null;
    }
    // URL normalizes IPv6 to compressed lowercase; require exact canonical form.
    if (parsed.hostname !== authority.toLowerCase()) return null;
    hostPart = parsed.hostname;
    if (authority.endsWith("::") || authority.includes(":::")) return null;
  } else {
    if (!/^[a-z0-9.-]+$/.test(authority) || authority.endsWith(".") || authority.startsWith(".")) {
      return null;
    }
    if (authority.includes("..")) return null;
    if (/^[0-9.]+$/.test(authority)) {
      const octets = authority.split(".");
      if (octets.length !== 4) return null;
      for (const octet of octets) {
        if (!/^(0|[1-9][0-9]{0,2})$/.test(octet)) return null;
        if (Number(octet) > 255) return null;
      }
    } else {
      const labels = authority.split(".");
      if (labels.length === 0 || authority.length > 253) return null;
      for (const label of labels) {
        if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return null;
      }
      const last = labels[labels.length - 1]!;
      // Reject WHATWG numeric host forms (all-numeric label, 0x hex, integer forms).
      if (
        /^[0-9]+$/.test(last) ||
        /^0x/i.test(last) ||
        (last === "localhost" && labels.length === 1)
      ) {
        if (/^[0-9]+$/.test(last) || /^0x/i.test(last)) return null;
      }
    }
    hostPart = authority;
  }
  return `${scheme}://${hostPart}${port === undefined ? "" : `:${port}`}`;
}

function decodeCanonicalBase64url(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || value.length === 0 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    return null;
  }
  const decoded = base64urlDecode(value);
  if (decoded === null || base64urlEncode(decoded) !== value) return null;
  return decoded;
}

function decodeFixed(value: unknown, length: number): Uint8Array | null {
  const decoded = decodeCanonicalBase64url(value);
  if (decoded === null || decoded.byteLength !== length) return null;
  return decoded;
}

function sha256Hex(bytes: Uint8Array): string {
  return hexEncode(sha256(bytes));
}

function rejectUntrusted(message: string): never {
  throw new ReleaseTrustError(message, "release-untrusted");
}

function rejectMissing(message: string): never {
  throw new ReleaseTrustError(message, "release-missing");
}

function rejectMismatch(message: string): never {
  throw new ReleaseTrustError(message, "release-mismatch");
}

function parseDecodedObject(bytes: Uint8Array, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = parseStrictJsonBytes(bytes);
  } catch (error) {
    if (error instanceof StrictJsonError) rejectUntrusted(`${label} is not strict UTF-8 JSON`);
    throw error;
  }
  if (!isPlainObject(parsed)) rejectUntrusted(`${label} must be a JSON object`);
  return parsed;
}

const CERT_KEYS = [
  "version",
  "purpose",
  "service",
  "origin",
  "root_id",
  "key_id",
  "release_public_key",
  "min_sequence",
  "max_sequence"
] as const;
const POLICY_KEYS = ["version", "purpose", "origin", "sequence", "entries"] as const;
const ENTRY_KEYS = ["release_id", "image_sha256", "measurement", "pcrs"] as const;

export function parseCertificateBytes(bytes: Uint8Array): CertificatePayload {
  const parsed = parseDecodedObject(bytes, "release certificate");
  if (!hasExactKeys(parsed, CERT_KEYS)) rejectUntrusted("release certificate has invalid fields");
  if (parsed.version !== 1) rejectUntrusted("release certificate version is unsupported");
  if (parsed.purpose !== "cottage-core-release-key-v1") {
    rejectUntrusted("release certificate purpose is unsupported");
  }
  if (parsed.service !== "core-proxy")
    rejectUntrusted("release certificate service is unsupported");
  const origin = canonicalOrigin(parsed.origin);
  if (origin === null || origin !== parsed.origin)
    rejectUntrusted("release certificate origin is invalid");
  if (typeof parsed.root_id !== "string" || !IDENTIFIER_PATTERN.test(parsed.root_id)) {
    rejectUntrusted("release certificate root id is invalid");
  }
  if (typeof parsed.key_id !== "string" || !IDENTIFIER_PATTERN.test(parsed.key_id)) {
    rejectUntrusted("release certificate key id is invalid");
  }
  const releaseKey = decodeFixed(parsed.release_public_key, 32);
  if (releaseKey === null || releaseKey.every((byte) => byte === 0)) {
    rejectUntrusted("release certificate public key is invalid");
  }
  if (!isCanonicalSequence(parsed.min_sequence) || !isCanonicalSequence(parsed.max_sequence)) {
    rejectUntrusted("release certificate sequence bounds are invalid");
  }
  if (compareSequences(parsed.min_sequence, parsed.max_sequence) > 0) {
    rejectUntrusted("release certificate sequence range is inverted");
  }
  return parsed as unknown as CertificatePayload;
}

function isMeasurement(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if ([...value].length > 128) return false;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

function isPcr(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{96}$/.test(value);
}

export function parsePolicyBytes(bytes: Uint8Array): PolicyPayload {
  const parsed = parseDecodedObject(bytes, "release policy");
  if (!hasExactKeys(parsed, POLICY_KEYS)) rejectUntrusted("release policy has invalid fields");
  if (parsed.version !== 2) rejectUntrusted("release policy version is unsupported");
  if (parsed.purpose !== "cottage-core-release-policy-v1") {
    rejectUntrusted("release policy purpose is unsupported");
  }
  const origin = canonicalOrigin(parsed.origin);
  if (origin === null || origin !== parsed.origin)
    rejectUntrusted("release policy origin is invalid");
  if (!isCanonicalSequence(parsed.sequence)) rejectUntrusted("release policy sequence is invalid");
  if (!Array.isArray(parsed.entries) || parsed.entries.length === 0) {
    rejectUntrusted("release policy entries are invalid");
  }
  const releaseIds = new Set<string>();
  const tuples = new Set<string>();
  const entries: ReleasePolicyEntry[] = [];
  for (const rawEntry of parsed.entries) {
    if (!isPlainObject(rawEntry) || !hasExactKeys(rawEntry, ENTRY_KEYS)) {
      rejectUntrusted("release policy entry has invalid fields");
    }
    if (typeof rawEntry.release_id !== "string" || !IDENTIFIER_PATTERN.test(rawEntry.release_id)) {
      rejectUntrusted("release policy entry release id is invalid");
    }
    if (releaseIds.has(rawEntry.release_id)) {
      rejectUntrusted("release policy entry release ids are not unique");
    }
    releaseIds.add(rawEntry.release_id);
    if (
      typeof rawEntry.image_sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(rawEntry.image_sha256)
    ) {
      rejectUntrusted("release policy entry image digest is invalid");
    }
    if (!isMeasurement(rawEntry.measurement)) {
      rejectUntrusted("release policy entry measurement is invalid");
    }
    const pcrs = rawEntry.pcrs;
    if (!isPlainObject(pcrs) || !hasExactKeys(pcrs, ["0", "1", "2"])) {
      rejectUntrusted("release policy entry PCR fields are invalid");
    }
    if (!isPcr(pcrs["0"]) || !isPcr(pcrs["1"]) || !isPcr(pcrs["2"])) {
      rejectUntrusted("release policy entry PCR encoding is invalid");
    }
    const tuple = `${pcrs["0"]}:${pcrs["1"]}:${pcrs["2"]}`;
    if (tuples.has(tuple)) rejectUntrusted("release policy entry PCR tuples are not unique");
    tuples.add(tuple);
    entries.push({
      release_id: rawEntry.release_id,
      image_sha256: rawEntry.image_sha256,
      measurement: rawEntry.measurement,
      pcrs: { "0": pcrs["0"], "1": pcrs["1"], "2": pcrs["2"] }
    });
  }
  return {
    version: 2,
    purpose: "cottage-core-release-policy-v1",
    origin,
    sequence: parsed.sequence as string,
    entries
  };
}

function decodePinnedRoots(
  roots: readonly ReleaseRoot[],
  options: ReleaseOptions,
  rootId: string
): { readonly root: ReleaseRoot; readonly publicKey: Uint8Array; readonly fingerprint: string } {
  if (!Array.isArray(roots) || roots.length === 0) rejectUntrusted("no release roots are pinned");
  const seenIds = new Set<string>();
  let found: { root: ReleaseRoot; publicKey: Uint8Array; fingerprint: string } | null = null;
  for (const root of roots) {
    if (
      !isPlainObject(root) ||
      !hasExactKeys(root as unknown as Record<string, unknown>, ["id", "public_key"])
    ) {
      rejectUntrusted("pinned release root is malformed");
    }
    if (typeof root.id !== "string" || !IDENTIFIER_PATTERN.test(root.id)) {
      rejectUntrusted("pinned release root id is invalid");
    }
    if (seenIds.has(root.id)) rejectUntrusted("pinned release root ids are not unique");
    seenIds.add(root.id);
    const publicKey = decodeFixed(root.public_key, 32);
    if (
      typeof root.public_key !== "string" ||
      publicKey === null ||
      publicKey.every((byte) => byte === 0)
    ) {
      rejectUntrusted("pinned release root key is invalid");
    }
    const fingerprint = sha256Hex(publicKey);
    if (
      options.releaseBuild === true &&
      (FIXTURE_ROOT_IDS.has(root.id) || FIXTURE_ROOT_FINGERPRINTS.has(fingerprint))
    ) {
      rejectUntrusted("fixture release root is not allowed in a release build");
    }
    const typedRoot = { id: root.id, public_key: root.public_key as string };
    if (typedRoot.id === rootId) found = { root: typedRoot, publicKey, fingerprint };
  }
  if (found === null) rejectUntrusted("release root is not pinned");
  return found;
}

/**
 * Verifies bundle envelope, decoded certificate/policy payloads, pinned root
 * binding, and both Ed25519 signatures. Binding to a quote is separate.
 */
export function verifyReleaseBundle(
  bytes: Uint8Array,
  roots: readonly ReleaseRoot[],
  options: ReleaseOptions = {}
): VerifiedRelease {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0)
    rejectMissing("release bundle is empty");
  if (bytes.byteLength > MAX_BUNDLE_BYTES) rejectMissing("release bundle is too large");
  let parsed: unknown;
  try {
    parsed = parseStrictJsonBytes(bytes);
  } catch {
    rejectMissing("release bundle is not strict JSON");
  }
  if (!isPlainObject(parsed)) rejectMissing("release bundle must be an object");
  const bundleKeys = [
    "version",
    "root_id",
    "certificate",
    "certificate_signature",
    "policy",
    "policy_signature"
  ] as const;
  if (!hasExactKeys(parsed, bundleKeys)) rejectMissing("release bundle has invalid fields");
  if (parsed.version !== 1) rejectMissing("release bundle version is unsupported");
  if (typeof parsed.root_id !== "string") rejectMissing("release bundle root id is invalid");
  const certificateBytes = decodeCanonicalBase64url(parsed.certificate);
  const policyBytes = decodeCanonicalBase64url(parsed.policy);
  const certificateSignature = decodeFixed(parsed.certificate_signature, 64);
  const policySignature = decodeFixed(parsed.policy_signature, 64);
  if (
    certificateBytes === null ||
    policyBytes === null ||
    certificateSignature === null ||
    policySignature === null
  ) {
    rejectMissing("release bundle encoding is invalid");
  }

  const certificate = parseCertificateBytes(certificateBytes);
  const policy = parsePolicyBytes(policyBytes);

  if (certificate.root_id !== parsed.root_id)
    rejectUntrusted("release root id does not match certificate");
  const pinned = decodePinnedRoots(roots, options, certificate.root_id);
  const releaseKey = decodeFixed(certificate.release_public_key, 32);
  if (releaseKey === null) rejectUntrusted("release key is invalid");
  let certificateValid = false;
  let policyValid = false;
  try {
    certificateValid = ed25519.verify(
      certificateSignature,
      new Uint8Array([...utf8(CERTIFICATE_DOMAIN_PREFIX), ...certificateBytes]),
      pinned.publicKey
    );
    policyValid = ed25519.verify(
      policySignature,
      new Uint8Array([...utf8(POLICY_DOMAIN_PREFIX), ...policyBytes]),
      releaseKey
    );
  } catch {
    certificateValid = false;
    policyValid = false;
  }
  if (!certificateValid) rejectUntrusted("release certificate signature is invalid");
  if (!policyValid) rejectUntrusted("release policy signature is invalid");

  if (policy.origin !== certificate.origin)
    rejectMismatch("release policy origin does not match certificate");
  if (
    compareSequences(policy.sequence, certificate.min_sequence) < 0 ||
    compareSequences(policy.sequence, certificate.max_sequence) > 0
  ) {
    rejectMismatch("release policy sequence is outside the certificate range");
  }
  return {
    origin: certificate.origin,
    root_id: certificate.root_id,
    key_id: certificate.key_id,
    release_public_key: certificate.release_public_key,
    min_sequence: certificate.min_sequence,
    max_sequence: certificate.max_sequence,
    sequence: policy.sequence,
    policy_sha256: sha256Hex(policyBytes),
    policy,
    policy_bytes: policyBytes,
    entries: policy.entries
  };
}

export function matchQuoteToPolicy(release: VerifiedRelease, quote: ReleaseQuote): ReleaseIdentity {
  if (!isPlainObject(quote)) rejectMismatch("quote is missing");
  if (canonicalOrigin(quote.origin) !== release.origin)
    rejectMismatch("quote origin does not match release origin");
  const pcrs = quote.pcrs;
  if (!isPlainObject(pcrs) || !isPcr(pcrs["0"]) || !isPcr(pcrs["1"]) || !isPcr(pcrs["2"])) {
    rejectMismatch("quote PCR tuple is invalid");
  }
  const entry = release.entries.find(
    (candidate) =>
      candidate.pcrs["0"] === pcrs["0"] &&
      candidate.pcrs["1"] === pcrs["1"] &&
      candidate.pcrs["2"] === pcrs["2"]
  );
  if (entry === undefined) rejectMismatch("quote PCR tuple matches no release policy entry");
  return {
    origin: release.origin,
    sequence: release.sequence,
    release_id: entry.release_id,
    key_id: release.key_id,
    root_id: release.root_id,
    policy_sha256: release.policy_sha256
  };
}

export function legacyDigestFor(entry: ReleasePolicyEntry, encoding: "browser" | "native"): string {
  const head = `confide/core/v1:measurement:nitro:${entry.measurement}\n`;
  const material =
    encoding === "browser"
      ? `${head}0:${entry.pcrs["0"]}\n1:${entry.pcrs["1"]}\n2:${entry.pcrs["2"]}\n`
      : `${head}${entry.pcrs["0"]}\n${entry.pcrs["1"]}\n${entry.pcrs["2"]}\n`;
  return sha256Hex(utf8(material));
}

export function matchLegacyDigests(
  entries: readonly ReleasePolicyEntry[],
  pendingDigests: readonly string[]
): readonly ReleaseLegacyMatch[] {
  const matches: ReleaseLegacyMatch[] = [];
  for (const digest of pendingDigests) {
    let match: ReleaseLegacyMatch | null = null;
    for (const entry of entries) {
      for (const encoding of ["browser", "native"] as const) {
        if (legacyDigestFor(entry, encoding) === digest) {
          match = { digest, encoding, release_id: entry.release_id };
          break;
        }
      }
      if (match !== null) break;
    }
    if (match === null) {
      throw new ReleaseTrustError(
        "a pending legacy digest matches no policy entry",
        "release-migration-required"
      );
    }
    matches.push(match);
  }
  return matches;
}

export function parseFloorRecord(value: unknown): FloorRecord | null {
  if (!isPlainObject(value)) return null;
  if (!hasExactKeys(value, ["version", "sequence", "policy_sha256"])) return null;
  if (value.version !== 1) return null;
  if (!isCanonicalSequence(value.sequence)) return null;
  if (typeof value.policy_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.policy_sha256)) {
    return null;
  }
  return { version: 1, sequence: value.sequence, policy_sha256: value.policy_sha256 };
}

export function evaluateAdmission(input: {
  readonly bundleBytes: Uint8Array;
  readonly roots: readonly ReleaseRoot[];
  readonly quote: ReleaseQuote;
  readonly priorFloor: FloorRecord | null;
  readonly pendingDigests?: readonly string[] | null;
  readonly releaseBuild?: boolean;
}): AdmissionOutcome {
  const release = verifyReleaseBundle(input.bundleBytes, input.roots, {
    releaseBuild: input.releaseBuild
  });
  const identity = matchQuoteToPolicy(release, input.quote);
  let legacyMatches: readonly ReleaseLegacyMatch[] = [];
  if (input.priorFloor !== null) {
    if (
      !isCanonicalSequence(input.priorFloor.sequence) ||
      !/^[0-9a-f]{64}$/.test(input.priorFloor.policy_sha256)
    ) {
      throw new ReleaseTrustError("release floor record is corrupt", "release-storage");
    }
    const order = compareSequences(release.sequence, input.priorFloor.sequence);
    if (order < 0) {
      throw new ReleaseTrustError(
        "release sequence is lower than the durable floor",
        "release-downgrade"
      );
    }
    if (order === 0 && release.policy_sha256 !== input.priorFloor.policy_sha256) {
      throw new ReleaseTrustError(
        "release sequence conflicts with the durable floor",
        "release-conflict"
      );
    }
  } else {
    legacyMatches = matchLegacyDigests(release.entries, input.pendingDigests ?? []);
  }
  return {
    result: "admit",
    floor: { version: 1, sequence: release.sequence, policy_sha256: release.policy_sha256 },
    release: identity,
    matched_release_id: identity.release_id,
    legacy_matches: legacyMatches
  };
}

export function releaseErrorCodeOf(error: unknown): ReleaseErrorCode | null {
  return error instanceof ReleaseTrustError ? error.code : null;
}

/** Reads a response body up to maxBytes, cancelling as soon as the cap is crossed. */
export async function readBoundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (response.body === null) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        rejectMissing("release bundle is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Browser-only bundle fetch: same core origin, no-store, redirects rejected, 16 KiB cap. */
export async function fetchReleaseBundle(
  fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  origin: string,
  signal?: AbortSignal
): Promise<Uint8Array> {
  if (canonicalOrigin(origin) !== origin) rejectMissing("release origin is not canonical");
  const url = `${origin}/release/v1/bundle`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
      ...(signal ? { signal } : {})
    });
  } catch {
    rejectMissing("release bundle could not be fetched");
  }
  if (response.redirected || response.type === "opaqueredirect") {
    await response.body?.cancel().catch(() => {});
    rejectMissing("release bundle redirect is not allowed");
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    rejectMissing("release bundle is unavailable");
  }
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_BUNDLE_BYTES) {
    await response.body?.cancel().catch(() => {});
    rejectMissing("release bundle is too large");
  }
  return readBoundedBody(response, MAX_BUNDLE_BYTES);
}
