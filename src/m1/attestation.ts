// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="../vite-env.d.ts" />
import type {
  MeasurementJSON,
  ReleaseIdentity,
  VerificationReportJSON
} from "./coreProxy/types";

/**
 * The local core proxy default. The browser fetches and verifies the proxy's
 * `/attestation` endpoint on every request; no default root is implied.
 */
export const DEFAULT_TINFOIL_PROXY_URL = "http://localhost:8080/";

export type DigestStorage = Pick<Storage, "getItem" | "setItem">;

export type MeasurementRegisterSummary = {
  label: string;
  value: string;
};

export type MeasurementSummary = {
  platform: string;
  registers: MeasurementRegisterSummary[];
};

export type VerificationStepSummary = {
  layer: string;
  status: string;
  message?: string;
};

export type FreshnessSummary = {
  state: "fresh" | "expired" | "unknown";
  label: string;
  expiresAt?: string;
};

export type CryptoMaterialSummary = {
  id: string;
  format: string;
  data: string;
};

export type AttestationReportSummary = {
  verified: boolean;
  host?: string;
  verifiedAt?: string;
  verifier?: string;
  steps: VerificationStepSummary[];
  codeDigest?: string;
  codeTag?: string;
  configRepo?: string;
  codeMeasurement?: MeasurementSummary;
  enclaveMeasurement?: MeasurementSummary;
  runtime?: string;
  platform?: string;
  freshness: FreshnessSummary;
  cryptoMaterial: CryptoMaterialSummary[];
  release?: ReleaseIdentity;
};

/** The explicit build-time release flag, safe in Bun and Storybook tests. */
export function cottageReleaseBuild(): boolean {
  return typeof __COTTAGE_RELEASE_BUILD__ !== "undefined" && __COTTAGE_RELEASE_BUILD__;
}

export interface ProxyUrlMode {
  /** Built with COTTAGE_RELEASE_BUILD=1. */
  readonly release?: boolean;
  /** Vite production build (import.meta.env.PROD). */
  readonly production?: boolean;
  /** Vite development build (import.meta.env.DEV). */
  readonly dev?: boolean;
}

function isLoopbackProxyHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "::" ||
    host.startsWith("127.") ||
    host.startsWith("::ffff:127.") ||
    host.startsWith("::ffff:7f")
  );
}

/** Validate the strict HTTPS origin a release build must carry. */
export function validateReleaseProxyUrl(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") {
    throw new Error(
      "COTTAGE_RELEASE_BUILD=1 requires VITE_PROXY_URL (equal to COTTAGE_PROXY_URL) to be set"
    );
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("COTTAGE_RELEASE_BUILD=1 proxy URL is not a valid URL");
  }
  if (url.protocol !== "https:") {
    throw new Error("COTTAGE_RELEASE_BUILD=1 proxy URL must use https");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(
      "COTTAGE_RELEASE_BUILD=1 proxy URL must not contain credentials, query, or fragment"
    );
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new Error("COTTAGE_RELEASE_BUILD=1 proxy URL must be an origin without a path");
  }
  if (isLoopbackProxyHost(url.hostname)) {
    throw new Error("COTTAGE_RELEASE_BUILD=1 proxy URL must not point at localhost");
  }
  return url.origin;
}

/**
 * Returns the configured core proxy URL. The proxy serves both attestation and
 * sealed routes.
 *
 * - Release builds require an explicit, valid HTTPS origin and throw a
 *   configuration error when it is missing; they never dial localhost.
 * - Non-release production builds leave the proxy unset (empty string) when no
 *   URL was configured, so requests fail with the existing unconfigured error.
 * - Only development builds fall back to the local loopback default.
 */
export function configuredTinfoilProxyUrl(
  raw: string | undefined,
  options: ProxyUrlMode = {}
): string {
  const release = options.release ?? cottageReleaseBuild();
  const production = options.production ?? import.meta.env.PROD === true;
  const dev = options.dev ?? import.meta.env.DEV === true;
  const trimmed = raw?.trim() ?? "";
  if (release) {
    return validateReleaseProxyUrl(trimmed);
  }
  if (trimmed) return trimmed;
  if (dev && !production) return DEFAULT_TINFOIL_PROXY_URL;
  return "";
}

/** A proxy URL safe to display: no credentials, query, fragment, or unknown scheme. */
export function displayProxyUrl(raw: string | null | undefined): string | null {
  if (!raw?.trim()) return null;

  try {
    const url = new URL(raw.trim());
    if (url.username || url.password) return "[credentials redacted]";
    if (url.search || url.hash) return "[invalid proxy URL]";
    if (url.protocol !== "http:" && url.protocol !== "https:") return "[invalid proxy URL]";

    const loopback =
      url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    if (url.protocol === "http:" && !loopback) return "[invalid proxy URL]";

    // Display only the origin: a path may carry a bearer token.
    return url.origin;
  } catch {
    return "[invalid proxy URL]";
  }
}

export function isAttestationCodeDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function shortenDigest(value: string, head = 12, tail = 8): string {
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

export function describeMeasurement(
  measurement: MeasurementJSON | undefined
): MeasurementSummary | undefined {
  if (!measurement) return undefined;

  if (measurement.platform === "sev-snp") {
    return {
      platform: "SEV-SNP",
      registers: [{ label: "Launch", value: measurement.launch ?? "any" }]
    };
  }

  if (measurement.platform === "tdx") {
    return {
      platform: "TDX",
      registers: [
        { label: "MRTD", value: measurement.mrtd ?? "any" },
        { label: "RTMR0", value: measurement.rtmr0 ?? "any" },
        { label: "RTMR1", value: measurement.rtmr1 ?? "any" },
        { label: "RTMR2", value: measurement.rtmr2 ?? "any" },
        { label: "RTMR3", value: measurement.rtmr3 ?? "any" }
      ]
    };
  }

  if (measurement.platform === "nitro") {
    return {
      platform: "Nitro",
      registers: [
        { label: "PCR0", value: measurement.pcr0 ?? "any" },
        { label: "PCR1", value: measurement.pcr1 ?? "any" },
        { label: "PCR2", value: measurement.pcr2 ?? "any" }
      ]
    };
  }

  if (measurement.platform === "dev") {
    return {
      platform: "Dev attestation",
      registers: [{ label: "Measurement", value: measurement.measurement ?? "any" }]
    };
  }

  const fallback = measurement as { platform?: string };
  return { platform: fallback.platform ?? "unknown", registers: [] };
}

/**
 * Remaining windows longer than this are summarized as simply "Fresh". The
 * fixture reports a 2099 deadline, and "Fresh for 26332 d 11 h" is noise.
 */
const FRESHNESS_DETAIL_LIMIT_MS = 30 * 24 * 60 * 60 * 1000;

export function formatRemainingDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 min";

  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;

  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day" : `${days} days`;
}

export function describeFreshness(
  expiresAt: string | undefined,
  now: Date = new Date()
): FreshnessSummary {
  if (!expiresAt) {
    return { state: "unknown", label: "No freshness deadline reported" };
  }

  const deadline = new Date(expiresAt);
  if (Number.isNaN(deadline.getTime())) {
    return {
      state: "unknown",
      label: "Freshness deadline is not a valid timestamp",
      expiresAt
    };
  }

  const remainingMs = deadline.getTime() - now.getTime();
  if (remainingMs <= 0) {
    return { state: "expired", label: "Freshness deadline passed", expiresAt };
  }

  return {
    state: "fresh",
    label:
      remainingMs > FRESHNESS_DETAIL_LIMIT_MS
        ? "Fresh"
        : `Fresh for ${formatRemainingDuration(remainingMs)}`,
    expiresAt
  };
}

function describeArtifact(
  artifact: { repo?: string; name?: string; tag?: string } | undefined
): string | undefined {
  if (!artifact) return undefined;
  const base = artifact.repo ?? artifact.name ?? "artifact";
  return artifact.tag ? `${base}@${artifact.tag}` : base;
}

function isUsableMeasurement(measurement: MeasurementJSON | undefined): boolean {
  if (!measurement || typeof measurement !== "object") return false;

  if (measurement.platform === "sev-snp") {
    return typeof measurement.launch === "string" && measurement.launch.length > 0;
  }
  if (measurement.platform === "tdx") {
    return [
      measurement.mrtd,
      measurement.rtmr0,
      measurement.rtmr1,
      measurement.rtmr2,
      measurement.rtmr3
    ].some((value) => typeof value === "string" && value.length > 0);
  }
  if (measurement.platform === "nitro") {
    return [measurement.pcr0, measurement.pcr1, measurement.pcr2].every(
      (value) => typeof value === "string" && value.length > 0
    );
  }
  if (measurement.platform === "dev") {
    return typeof measurement.measurement === "string" && measurement.measurement.length > 0;
  }
  return false;
}

export function summarizeVerificationReport(
  report: VerificationReportJSON,
  now: Date = new Date()
): AttestationReportSummary {
  const facts = report.verified_facts;
  const expected = facts ?? report.partial_facts?.expected;
  const measured = report.partial_facts?.measured;
  const freshness = describeFreshness(facts?.freshness_expires_at, now);
  const layerStatus = (layer: string) => report.steps.find((step) => step.layer === layer)?.status;
  const layersValid =
    layerStatus("envelope") === "passed" &&
    (layerStatus("provenance") === "passed" || layerStatus("provenance") === "skipped") &&
    layerStatus("quote") === "passed" &&
    layerStatus("policy") === "passed";
  const digestValid = isAttestationCodeDigest(facts?.code_digest);
  const measurementsValid =
    isUsableMeasurement(facts?.code_measurement) && isUsableMeasurement(facts?.enclave_measurement);
  const tlsKeyPresent = (facts?.crypto_material ?? []).some(
    (item) =>
      item.id === "tls" &&
      typeof item.format === "string" &&
      item.format.length > 0 &&
      typeof item.data === "string" &&
      item.data.length > 0
  );

  return {
    verified:
      facts !== undefined &&
      freshness.state === "fresh" &&
      layersValid &&
      digestValid &&
      measurementsValid &&
      tlsKeyPresent &&
      report.steps.every((step) => step.status === "passed" || step.status === "skipped"),
    host: report.metadata.host,
    verifiedAt: report.metadata.verified_at,
    verifier: report.metadata.verifier
      ? `${report.metadata.verifier.name} ${report.metadata.verifier.version}`
      : undefined,
    steps: report.steps.map((step) => ({
      layer: step.layer,
      status: step.status,
      ...(step.message ? { message: step.message } : {})
    })),
    codeDigest: facts?.code_digest,
    codeTag: facts?.code_tag,
    configRepo: expected?.config_repo,
    codeMeasurement: describeMeasurement(facts?.code_measurement ?? expected?.code_measurement),
    enclaveMeasurement: describeMeasurement(
      facts?.enclave_measurement ?? measured?.cpu_measurement
    ),
    runtime: describeArtifact(facts?.runtime),
    platform: describeArtifact(facts?.platform),
    freshness,
    cryptoMaterial: (facts?.crypto_material ?? []).map((item) => ({
      id: item.id,
      format: item.format,
      data: item.data
    })),
    ...(facts?.release === undefined ? {} : { release: facts.release })
  };
}
