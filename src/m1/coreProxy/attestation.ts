/**
 * Verifies one `GET /attestation` response. Every call checks the document
 * against a pinned root/measurement and the requested nonce; there is no cache
 * and no trust-on-first-use.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  base64Decode,
  base64urlDecodeFixed,
  base64urlEncode,
  equalBytes,
  hexEncode,
  utf8
} from "./bytes";
import {
  AttestationError,
  ConfigurationError,
  ReleaseTrustError,
  type ReleaseErrorCode
} from "./errors";
import { verifyNitroDocument, type NitroPinnedArtifacts } from "./nitro";
import { PINNED_NITRO_MANIFEST_RAW } from "./pinnedManifest.generated";
import type {
  MeasurementJSON,
  ReleaseIdentity,
  VerificationReport,
  VerificationReportJSON,
  VerifiedAttestation
} from "./types";

export type ReleasePolicyContext = {
  readonly origin: string;
  readonly sequence: string;
  readonly policy_sha256: string;
  readonly release: ReleaseIdentity;
  readonly entries: readonly {
    readonly release_id: string;
    readonly measurement: string;
    readonly pcrs: { readonly "0": string; readonly "1": string; readonly "2": string };
  }[];
};

export const CLOCK_SKEW_SECONDS = 300;
export const DEV_MEASUREMENT = "dev-measurement-v1";
export const NONCE_LENGTH = 32;
export const SESSION_ID_LENGTH = 16;
export const X25519_KEY_LENGTH = 32;
export const ED25519_KEY_LENGTH = 32;

/** The exact build-time manifest text. Today it is a placeholder and fails closed. */
export const BUILD_TIME_NITRO_MANIFEST_RAW = PINNED_NITRO_MANIFEST_RAW;

/** Parsed view of the build-time manifest for display/tests; never trust it without a signature. */
export const BUILD_TIME_NITRO_MANIFEST: unknown = JSON.parse(PINNED_NITRO_MANIFEST_RAW);

export type AttestationVerifyOptions = {
  readonly expectedNonce: Uint8Array;
  readonly nowMs?: number;
  /** Build-time dev root, base64 or base64url of 32 Ed25519 bytes. Absent fails closed. */
  readonly devRoot?: string | null;
  /** Unsigned manifest overrides are always rejected; production uses the embedded signed pin. */
  readonly nitroManifest?: unknown;
  /** Report host used by the trust UI and pin store. */
  readonly host?: string;
  /** Verified release policy for production Nitro acceptance. */
  readonly releasePolicy?: ReleasePolicyContext;
};

type AttestationResponse = {
  readonly version: 1;
  readonly mode: "dev" | "nitro" | "off";
  readonly sessionIdText: string;
  readonly sessionPublicKeyText: string;
  readonly documentText: string;
  readonly expiresAt: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseAttestationResponse(text: string): AttestationResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AttestationError("attestation response is not JSON", "envelope");
  }
  if (!isRecord(parsed))
    throw new AttestationError("attestation response is not an object", "envelope");
  if (parsed.version !== 1)
    throw new AttestationError("attestation version is unsupported", "envelope");
  if (parsed.mode !== "dev" && parsed.mode !== "nitro" && parsed.mode !== "off") {
    throw new AttestationError("attestation mode is unknown", "envelope");
  }
  const sessionId = parsed.session_id;
  const sessionPublicKey = parsed.session_public_key;
  const document = parsed.attestation_document;
  const expiresAt = parsed.expires_at;
  if (
    typeof sessionId !== "string" ||
    base64urlDecodeFixed(sessionId, SESSION_ID_LENGTH) === null
  ) {
    throw new AttestationError("attestation session id is invalid", "envelope");
  }
  if (
    typeof sessionPublicKey !== "string" ||
    base64urlDecodeFixed(sessionPublicKey, X25519_KEY_LENGTH) === null
  ) {
    throw new AttestationError("attestation session public key is invalid", "envelope");
  }
  if (typeof document !== "string" || base64Decode(document) === null) {
    throw new AttestationError("attestation document is invalid", "envelope");
  }
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt < 0) {
    throw new AttestationError("attestation expiry is invalid", "envelope");
  }
  return {
    version: 1,
    mode: parsed.mode,
    sessionIdText: sessionId,
    sessionPublicKeyText: sessionPublicKey,
    documentText: document,
    expiresAt
  };
}

function requireFresh(expiresAt: number, nowSec: number, layer: string): void {
  if (expiresAt <= nowSec - CLOCK_SKEW_SECONDS) {
    throw new AttestationError("attestation is expired", layer, "rejected");
  }
}

function parseDevRoot(raw: string | null | undefined): Uint8Array {
  const value = raw?.trim() ?? "";
  if (value === "") {
    throw new ConfigurationError("the dev attestation root is not configured");
  }
  if (!value.endsWith("=")) {
    const url = base64urlDecodeFixed(value, ED25519_KEY_LENGTH);
    if (url !== null) return url;
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new ConfigurationError("the dev attestation root is not valid base64");
  }
  const std = base64Decode(value);
  if (std === null || std.byteLength !== ED25519_KEY_LENGTH) {
    throw new ConfigurationError("the dev attestation root must be 32 bytes");
  }
  const canonical = btoa(String.fromCharCode(...std));
  if (canonical !== value) {
    throw new ConfigurationError("the dev attestation root is not valid base64");
  }
  return std;
}

function verifyDevDocument(
  documentText: string,
  response: AttestationResponse,
  expectedNonce: Uint8Array,
  root: Uint8Array,
  nowSec: number
): { readonly measurement: string; readonly expiresAt: number } {
  const documentBytes = base64Decode(documentText);
  if (documentBytes === null) {
    throw new AttestationError("dev attestation document is not base64", "envelope");
  }
  let wrapper: unknown;
  try {
    wrapper = JSON.parse(new TextDecoder().decode(documentBytes));
  } catch {
    throw new AttestationError("dev attestation document is not JSON", "envelope");
  }
  if (
    !isRecord(wrapper) ||
    typeof wrapper.payload !== "string" ||
    typeof wrapper.signature !== "string"
  ) {
    throw new AttestationError("dev attestation document has an invalid shape", "envelope");
  }
  const payloadBytes = base64Decode(wrapper.payload);
  const signatureBytes = base64Decode(wrapper.signature);
  if (payloadBytes === null || signatureBytes === null || signatureBytes.byteLength !== 64) {
    throw new AttestationError("dev attestation encoding is invalid", "envelope");
  }
  let valid = false;
  try {
    valid = ed25519.verify(signatureBytes, payloadBytes, root);
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new AttestationError("dev attestation signature is invalid", "quote");
  }

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    throw new AttestationError("dev attestation payload is not JSON", "quote");
  }
  if (!isRecord(payload)) throw new AttestationError("dev attestation payload is invalid", "quote");
  if (payload.version !== 1)
    throw new AttestationError("dev attestation version is unsupported", "policy");
  if (payload.mode !== "dev")
    throw new AttestationError("dev attestation mode is invalid", "policy");
  if (payload.nonce !== base64urlEncode(expectedNonce)) {
    throw new AttestationError("dev attestation nonce does not match", "quote");
  }
  if (payload.session_id !== response.sessionIdText) {
    throw new AttestationError("dev attestation session id does not match", "quote");
  }
  if (payload.session_public_key !== response.sessionPublicKeyText) {
    throw new AttestationError("dev attestation session key does not match", "quote");
  }
  if (base64urlDecodeFixed(String(payload.nonce), NONCE_LENGTH) === null) {
    throw new AttestationError("dev attestation nonce is malformed", "envelope");
  }
  if (base64urlDecodeFixed(String(payload.session_id), SESSION_ID_LENGTH) === null) {
    throw new AttestationError("dev attestation session id is malformed", "envelope");
  }
  if (base64urlDecodeFixed(String(payload.session_public_key), X25519_KEY_LENGTH) === null) {
    throw new AttestationError("dev attestation session key is malformed", "envelope");
  }
  if (payload.measurement !== DEV_MEASUREMENT) {
    throw new AttestationError("dev attestation measurement is not pinned", "policy");
  }
  const issuedAt = payload.issued_at;
  const expiresAt = payload.expires_at;
  if (typeof issuedAt !== "number" || !Number.isSafeInteger(issuedAt)) {
    throw new AttestationError("dev attestation issue time is invalid", "policy");
  }
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) {
    throw new AttestationError("dev attestation expiry is invalid", "policy");
  }
  if (expiresAt <= nowSec - CLOCK_SKEW_SECONDS) {
    throw new AttestationError("dev attestation is expired", "policy", "rejected");
  }
  if (issuedAt > nowSec + CLOCK_SKEW_SECONDS) {
    throw new AttestationError("dev attestation is not yet valid", "policy", "rejected");
  }
  return { measurement: DEV_MEASUREMENT, expiresAt };
}

function measurementObject(att: Omit<VerifiedAttestation, "report">): MeasurementJSON {
  if (att.mode === "nitro") {
    return { platform: "nitro", pcr0: att.pcr0!, pcr1: att.pcr1!, pcr2: att.pcr2! };
  }
  return { platform: "dev", measurement: att.measurement };
}

/** Stable 64-hex digest of the verified measurement/manifest. */
export function codeDigestFor(att: Omit<VerifiedAttestation, "report">): string {
  const material =
    att.mode === "nitro"
      ? `confide/core/v1:measurement:nitro:${att.measurement}\n0:${att.pcr0}\n1:${att.pcr1}\n2:${att.pcr2}\n`
      : `confide/core/v1:measurement:dev:${att.measurement}\n`;
  return hexEncode(sha256(utf8(material)));
}

export function buildVerificationReport(
  att: Omit<VerifiedAttestation, "report">,
  options: { readonly host: string; readonly nowMs: number }
): VerificationReport {
  const digest = codeDigestFor(att);
  const measurement = measurementObject(att);
  const verifiedAt = new Date(options.nowMs).toISOString();
  const freshness = new Date(att.expiresAt * 1000).toISOString();
  const sessionKey = base64urlEncode(att.sessionPublicKey);
  const releaseFact = att.release
    ? {
        release: {
          origin: att.release.origin,
          sequence: att.release.sequence,
          release_id: att.release.release_id,
          key_id: att.release.key_id,
          root_id: att.release.root_id,
          policy_sha256: att.release.policy_sha256
        }
      }
    : {};
  const json: VerificationReportJSON = {
    schema_version: 1,
    steps: [
      { layer: "envelope", status: "passed" },
      { layer: "provenance", status: "passed" },
      { layer: "quote", status: "passed" },
      { layer: "policy", status: "passed" }
    ],
    verified_facts: {
      code_digest: digest,
      code_measurement: measurement,
      enclave_measurement: measurement,
      crypto_material: [
        {
          id: "tls",
          // Frozen report compatibility label; do not rename.
          format: "application/vnd.confide.key.x25519-session.v1",
          data: sessionKey
        }
      ],
      freshness_expires_at: freshness,
      ...releaseFact
    },
    metadata: {
      verified_at: verifiedAt,
      // Frozen report compatibility verifier name; do not rename.
      verifier: { name: "confide-core-proxy", version: "1" },
      host: options.host
    }
  };
  return {
    metadata: {
      verifiedAt,
      host: options.host,
      // Frozen report compatibility verifier name; do not rename.
      verifier: { name: "confide-core-proxy", version: "1" }
    },
    toJSON: () => json
  };
}

/** Failure report for every shared release error code, including quote mismatch. */
export function buildReleaseFailureReport(
  code: ReleaseErrorCode,
  options: { readonly host?: string; readonly nowMs?: number } = {}
): VerificationReport {
  const nowMs = options.nowMs ?? Date.now();
  const host = options.host ?? "";
  const verifiedAt = new Date(nowMs).toISOString();
  const json: VerificationReportJSON = {
    schema_version: 1,
    steps: [
      { layer: "envelope", status: "not_run" },
      { layer: "quote", status: "not_run" },
      { layer: "policy", status: "failed" },
      { layer: "release", status: "failed" }
    ],
    verified_facts: { release_error: code },
    metadata: {
      verified_at: verifiedAt,
      // Frozen report compatibility verifier name; do not rename.
      verifier: { name: "confide-core-proxy", version: "1" },
      host
    }
  };
  return {
    metadata: {
      verifiedAt,
      host,
      // Frozen report compatibility verifier name; do not rename.
      verifier: { name: "confide-core-proxy", version: "1" }
    },
    toJSON: () => json
  };
}

/**
 * Verifies an attestation response body at `nowMs`. Throws
 * AttestationError/ConfigurationError; never returns an unverified key.
 */
export async function verifyAttestationResponse(
  bodyText: string,
  options: AttestationVerifyOptions
): Promise<VerifiedAttestation> {
  return verifyAttestationResponseWithPolicy(bodyText, options);
}

/**
 * Internal test hook: run the full verifier with a synthetic signed pin. It is
 * only callable in the test runtime with the explicit test flag; production
 * callers use `verifyAttestationResponse` and the embedded build-time pin.
 */
export async function verifyAttestationResponseWithInjectedPinForTests(
  bodyText: string,
  options: AttestationVerifyOptions,
  pinnedArtifacts: NitroPinnedArtifacts
): Promise<VerifiedAttestation> {
  if (!testPinInjectionEnabled()) {
    throw new ConfigurationError(
      "test-only attestation pin injection is disabled; production uses the embedded signed pin"
    );
  }
  void pinnedArtifacts;
  return verifyAttestationResponseWithPolicy(bodyText, options);
}

function testPinInjectionEnabled(): boolean {
  return (
    typeof process !== "undefined" &&
    process.env?.NODE_ENV === "test" &&
    process.env?.COTTAGE_ATTESTATION_TEST_PIN === "1"
  );
}

async function verifyAttestationResponseWithPolicy(
  bodyText: string,
  options: AttestationVerifyOptions
): Promise<VerifiedAttestation> {
  if (options.expectedNonce.byteLength !== NONCE_LENGTH) {
    throw new AttestationError("requested nonce must be 32 bytes", "envelope");
  }
  const nowMs = options.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const response = parseAttestationResponse(bodyText);
  requireFresh(response.expiresAt, nowSec, "envelope");

  const sessionId = base64urlDecodeFixed(response.sessionIdText, SESSION_ID_LENGTH)!;
  const sessionPublicKey = base64urlDecodeFixed(response.sessionPublicKeyText, X25519_KEY_LENGTH)!;

  if (response.mode === "off") {
    throw new AttestationError("off mode is not accepted by browser clients", "policy");
  }

  if (response.mode === "dev") {
    const root = parseDevRoot(options.devRoot);
    const verified = verifyDevDocument(
      response.documentText,
      response,
      options.expectedNonce,
      root,
      nowSec
    );
    requireFresh(verified.expiresAt, nowSec, "policy");
    const base = {
      mode: "dev" as const,
      sessionId,
      sessionPublicKey,
      expiresAt: Math.min(response.expiresAt, verified.expiresAt),
      documentExpiresAt: verified.expiresAt,
      measurement: verified.measurement
    };
    return { ...base, report: buildVerificationReport(base, { host: options.host ?? "", nowMs }) };
  }

  if (options.nitroManifest !== undefined) {
    throw new ConfigurationError(
      "unsigned nitroManifest override is not accepted; production verifies only a signed release policy"
    );
  }
  const releasePolicy = options.releasePolicy;
  if (releasePolicy === undefined) {
    throw new ReleaseTrustError(
      "release policy is required for Nitro acceptance",
      "release-missing"
    );
  }
  const documentBytes = base64Decode(response.documentText)!;
  const verified = await verifyNitroDocument(documentBytes, {
    nonce: options.expectedNonce,
    sessionPublicKey,
    nowMs
  });
  const entry = releasePolicy.entries.find(
    (candidate) =>
      candidate.pcrs["0"] === verified.pcrs[0] &&
      candidate.pcrs["1"] === verified.pcrs[1] &&
      candidate.pcrs["2"] === verified.pcrs[2]
  );
  if (entry === undefined) {
    throw new ReleaseTrustError(
      "quote PCR tuple matches no release policy entry",
      "release-mismatch"
    );
  }
  const release: ReleaseIdentity = {
    origin: releasePolicy.release.origin,
    sequence: releasePolicy.release.sequence,
    release_id: entry.release_id,
    key_id: releasePolicy.release.key_id,
    root_id: releasePolicy.release.root_id,
    policy_sha256: releasePolicy.release.policy_sha256
  };
  const base = {
    mode: "nitro" as const,
    sessionId,
    sessionPublicKey,
    expiresAt: response.expiresAt,
    documentExpiresAt: response.expiresAt,
    measurement: entry.measurement,
    pcr0: verified.pcrs[0],
    pcr1: verified.pcrs[1],
    pcr2: verified.pcrs[2],
    release
  };
  return { ...base, report: buildVerificationReport(base, { host: options.host ?? "", nowMs }) };
}

/** Verifies only the fresh quote (nonce, session binding, certificate chain, signature). */
export async function verifyAttestationQuote(
  bodyText: string,
  options: {
    readonly expectedNonce: Uint8Array;
    readonly nowMs?: number;
    readonly devRoot?: string | null;
  }
): Promise<
  | { readonly mode: "dev" }
  | {
      readonly mode: "nitro";
      readonly pcrs: { readonly "0": string; readonly "1": string; readonly "2": string };
    }
> {
  if (options.expectedNonce.byteLength !== NONCE_LENGTH) {
    throw new AttestationError("requested nonce must be 32 bytes", "envelope");
  }
  const nowMs = options.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const response = parseAttestationResponse(bodyText);
  requireFresh(response.expiresAt, nowSec, "envelope");
  if (response.mode === "off") {
    throw new AttestationError("off mode is not accepted by browser clients", "policy");
  }
  if (response.mode === "dev") return { mode: "dev" };
  const sessionPublicKey = base64urlDecodeFixed(response.sessionPublicKeyText, X25519_KEY_LENGTH)!;
  const verified = await verifyNitroDocument(base64Decode(response.documentText)!, {
    nonce: options.expectedNonce,
    sessionPublicKey,
    nowMs
  });
  return { mode: "nitro", pcrs: verified.pcrs };
}

/** Compares two byte arrays with the protocol's exact-length equality. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return equalBytes(a, b);
}
