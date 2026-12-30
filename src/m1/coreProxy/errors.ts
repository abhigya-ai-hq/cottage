import type { DigestPinFailure } from "../trustPin";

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
  readonly report?: unknown;
};

export function describeCoreVerificationError(error: unknown): CoreVerificationFailure {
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
