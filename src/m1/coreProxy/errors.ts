import type { DigestPinFailure } from "../trustPin";
import type { VerificationReport, VerificationReportJSON } from "./types";

/** A failure before a request was sealed: the server could not be trusted. */
export class AttestationError extends Error {
  readonly layer?: string;
  readonly reason?: string;

  constructor(message: string, layer?: string, reason?: string) {
    super(message);
    this.name = "AttestationError";
    if (layer !== undefined) this.layer = layer;
    if (reason !== undefined) this.reason = reason;
  }
}

export const RELEASE_ERROR_CODES = [
  "release-missing",
  "release-untrusted",
  "release-mismatch",
  "release-downgrade",
  "release-conflict",
  "release-migration-required",
  "release-storage"
] as const;

export type ReleaseErrorCode = (typeof RELEASE_ERROR_CODES)[number];

export class ReleaseTrustError extends AttestationError {
  readonly code: ReleaseErrorCode;
  /** Verification failure report carrying `verified_facts.release_error`. */
  report?: VerificationReport;

  constructor(message: string, code: ReleaseErrorCode, layer = "release") {
    super(message, layer, "rejected");
    this.name = "ReleaseTrustError";
    this.code = code;
  }
}

/** The proxy or auth endpoint could not be reached. */
export class NetworkError extends Error {
  constructor(message = "the server could not be reached") {
    super(message);
    this.name = "NetworkError";
  }
}

/** Local configuration is missing or invalid. */
export class ConfigurationError extends Error {
  constructor(message = "the client configuration is invalid") {
    super(message);
    this.name = "ConfigurationError";
  }
}

/** A framing, encoding, or protocol-contract violation. */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

export const SEALED_ERROR_CODES = [
  "bad_request",
  "unauthorized",
  "payload_too_large",
  "replayed",
  "overloaded",
  "stale_request",
  "upstream_unavailable",
  "internal",
  "entitlement_required",
  "usage_denied",
  "usage_sink_unavailable"
] as const;

export type SealedErrorCode = (typeof SEALED_ERROR_CODES)[number];

const DEFAULT_SEALED_MESSAGE: Readonly<Record<SealedErrorCode, string>> = {
  bad_request: "the request was rejected by the core proxy",
  unauthorized: "the session is not authenticated",
  payload_too_large: "the request exceeded the core proxy size limit",
  replayed: "the request was already processed",
  overloaded: "the service is temporarily unavailable",
  stale_request: "the request expired before it was processed",
  upstream_unavailable: "the model service is unavailable",
  internal: "the core proxy could not complete the request",
  entitlement_required: "the account is not entitled",
  usage_denied: "usage is not allowed",
  usage_sink_unavailable: "the service is temporarily unavailable"
};

/**
 * A sealed pre-upstream error from the core proxy. The protocol code stays on
 * the error so callers can distinguish a denied usage request from an auth or
 * entitlement failure without inspecting a bare HTTP status.
 */
export class SealedCoreError extends Error {
  readonly code: SealedErrorCode;
  readonly status: number;

  constructor(code: SealedErrorCode, status: number) {
    super(DEFAULT_SEALED_MESSAGE[code]);
    this.name = "SealedCoreError";
    this.code = code;
    this.status = status;
  }
}

export { SealedCoreError as SealedError };

/** A request body or sealed envelope exceeds the core's size limits (HTTP 413). */
export class PayloadTooLargeError extends ProtocolError {
  readonly code = "payload_too_large";
  readonly status = 413;

  constructor(message = "request body or sealed envelope exceeds the 4 MiB limit") {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

export type CoreVerificationFailure = {
  readonly category: "attestation" | "network" | "configuration" | "unknown";
  readonly reason?: "rejected" | "unavailable" | "invalid";
  readonly message: string;
  readonly layer?: string;
  readonly report?: VerificationReportJSON;
  /** Shared release failure code reported in `verified_facts.release_error`. */
  readonly releaseError?: ReleaseErrorCode;
};

export function describeCoreVerificationError(error: unknown): CoreVerificationFailure {
  if (error instanceof ReleaseTrustError) {
    return {
      category: "attestation",
      reason: "rejected",
      message: error.message,
      layer: error.layer ?? "release",
      releaseError: error.code,
      ...(error.report === undefined ? {} : { report: error.report.toJSON() })
    };
  }
  if (error instanceof AttestationError) {
    return {
      category: "attestation",
      reason: error.reason === "unavailable" ? "unavailable" : "rejected",
      message: error.message,
      ...(error.layer ? { layer: error.layer } : {})
    };
  }
  if (error instanceof NetworkError) {
    return { category: "network", reason: "unavailable", message: error.message };
  }
  if (error instanceof ConfigurationError) {
    return { category: "configuration", reason: "invalid", message: error.message };
  }
  return {
    category: "unknown",
    message: error instanceof Error ? error.message : String(error)
  };
}

export type { DigestPinFailure };
export type { ReleaseIdentity } from "./types";
