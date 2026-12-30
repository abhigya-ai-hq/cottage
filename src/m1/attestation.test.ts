import { expect, test } from "bun:test";
import type { MeasurementJSON, VerificationReportJSON } from "./coreProxy";
import {
  DEFAULT_TINFOIL_PROXY_URL,
  configuredTinfoilProxyUrl,
  displayProxyUrl,
  describeFreshness,
  describeMeasurement,
  formatRemainingDuration,
  isAttestationCodeDigest,
  shortenDigest,
  summarizeVerificationReport,
  validateReleaseProxyUrl
} from "./attestation";

const CODE_DIGEST = "ab".repeat(32);
const CODE_MEASUREMENT = "cd".repeat(48);
const ENCLAVE_MEASUREMENT = "ef".repeat(48);
const NOW = new Date("2026-11-27T13:00:00.000Z");

function verifiedReport(): VerificationReportJSON {
  return {
    schema_version: 1,
    steps: [
      { layer: "envelope", status: "passed" },
      { layer: "provenance", status: "passed" },
      { layer: "quote", status: "passed" },
      { layer: "policy", status: "passed" }
    ],
    verified_facts: {
      config_repo: "tinfoilsh/confidential-model-router",
      code_digest: CODE_DIGEST,
      code_tag: "v2.0.0",
      code_measurement: {
        platform: "sev-snp",
        launch: CODE_MEASUREMENT
      },
      enclave_measurement: {
        platform: "sev-snp",
        launch: ENCLAVE_MEASUREMENT
      },
      runtime: {
        source: "endorsement",
        repo: "tinfoilsh/confidential-model-router",
        tag: "v2.0.0",
        digest: CODE_DIGEST
      },
      crypto_material: [
        {
          id: "hpke",
          format: "application/vnd.tinfoil.key.x25519-hpke.v1",
          data: "12".repeat(32)
        },
        {
          id: "tls",
          format: "application/vnd.tinfoil.key.spki-sha256.v1",
          data: "34".repeat(32)
        }
      ],
      freshness_expires_at: "2026-11-28T12:00:00.000Z"
    },
    metadata: {
      verified_at: "2026-11-27T12:00:00.000Z",
      verifier: {
        name: "@tinfoilsh/verifier",
        version: "2.0.0-rc.6"
      },
      host: "inference.tinfoil.sh"
    }
  };
}

function partialReport(): VerificationReportJSON {
  return {
    schema_version: 1,
    steps: [
      { layer: "envelope", status: "passed" },
      { layer: "provenance", status: "passed" },
      {
        layer: "quote",
        status: "failed",
        message: "the hardware measurement does not match the expected enclave measurement"
      },
      { layer: "policy", status: "not_run" }
    ],
    partial_facts: {
      expected: {
        config_repo: "tinfoilsh/confidential-model-router",
        artifact: {
          source: "endorsement",
          repo: "tinfoilsh/confidential-model-router",
          tag: "v2.0.0",
          digest: CODE_DIGEST
        },
        code_measurement: {
          platform: "sev-snp",
          launch: CODE_MEASUREMENT
        }
      },
      measured: {
        cpu_measurement: {
          platform: "sev-snp",
          launch: ENCLAVE_MEASUREMENT
        }
      }
    },
    metadata: {
      verified_at: "2026-11-27T12:00:00.000Z",
      verifier: {
        name: "@tinfoilsh/verifier",
        version: "2.0.0-rc.6"
      },
      host: "inference.tinfoil.sh"
    }
  };
}

test("describes SEV-SNP and TDX measurements with explicit unconstrained registers", () => {
  expect(describeMeasurement({ platform: "sev-snp", launch: CODE_MEASUREMENT })).toEqual({
    platform: "SEV-SNP",
    registers: [{ label: "Launch", value: CODE_MEASUREMENT }]
  });

  expect(
    describeMeasurement({
      platform: "tdx",
      mrtd: CODE_MEASUREMENT,
      rtmr0: ENCLAVE_MEASUREMENT
    })
  ).toEqual({
    platform: "TDX",
    registers: [
      { label: "MRTD", value: CODE_MEASUREMENT },
      { label: "RTMR0", value: ENCLAVE_MEASUREMENT },
      { label: "RTMR1", value: "any" },
      { label: "RTMR2", value: "any" },
      { label: "RTMR3", value: "any" }
    ]
  });

  expect(describeMeasurement(undefined)).toBeUndefined();
});

test("summarizes a verified report without treating the host as attested", () => {
  const summary = summarizeVerificationReport(verifiedReport(), NOW);

  expect(summary.verified).toBe(true);
  expect(summary.host).toBe("inference.tinfoil.sh");
  expect(summary.verifiedAt).toBe("2026-11-27T12:00:00.000Z");
  expect(summary.verifier).toBe("@tinfoilsh/verifier 2.0.0-rc.6");
  expect(summary.codeDigest).toBe(CODE_DIGEST);
  expect(summary.codeTag).toBe("v2.0.0");
  expect(summary.configRepo).toBe("tinfoilsh/confidential-model-router");
  expect(summary.runtime).toBe("tinfoilsh/confidential-model-router@v2.0.0");
  expect(summary.platform).toBeUndefined();
  expect(summary.codeMeasurement).toEqual({
    platform: "SEV-SNP",
    registers: [{ label: "Launch", value: CODE_MEASUREMENT }]
  });
  expect(summary.enclaveMeasurement).toEqual({
    platform: "SEV-SNP",
    registers: [{ label: "Launch", value: ENCLAVE_MEASUREMENT }]
  });
  expect(summary.freshness).toEqual({
    state: "fresh",
    label: "Fresh for 23 h",
    expiresAt: "2026-11-28T12:00:00.000Z"
  });
  expect(summary.cryptoMaterial).toHaveLength(2);
  expect(summary.steps).toEqual([
    { layer: "envelope", status: "passed" },
    { layer: "provenance", status: "passed" },
    { layer: "quote", status: "passed" },
    { layer: "policy", status: "passed" }
  ]);
});

test("requires fresh facts and the mandatory verification layers", () => {
  const report = verifiedReport();
  const withoutFreshness: VerificationReportJSON = {
    ...report,
    verified_facts: { ...report.verified_facts!, freshness_expires_at: undefined }
  };
  const skippedProvenance: VerificationReportJSON = {
    ...report,
    steps: report.steps.map((step) =>
      step.layer === "provenance" ? { ...step, status: "skipped" as const } : step
    )
  };
  const skippedPolicy: VerificationReportJSON = {
    ...report,
    steps: report.steps.map((step) =>
      step.layer === "policy" ? { ...step, status: "skipped" as const } : step
    )
  };
  const missingProvenance: VerificationReportJSON = {
    ...report,
    steps: report.steps.filter((step) => step.layer !== "provenance")
  };
  const invalidDigest: VerificationReportJSON = {
    ...report,
    verified_facts: { ...report.verified_facts!, code_digest: "not-a-digest" }
  };
  const missingMeasurement: VerificationReportJSON = {
    ...report,
    verified_facts: {
      ...report.verified_facts!,
      enclave_measurement: undefined as unknown as MeasurementJSON
    }
  };
  const noCryptoMaterial: VerificationReportJSON = {
    ...report,
    verified_facts: { ...report.verified_facts!, crypto_material: [] }
  };
  const badKeyMaterial: VerificationReportJSON = {
    ...report,
    verified_facts: {
      ...report.verified_facts!,
      crypto_material: [{ id: "not-a-key", format: "bogus", data: "x" }]
    }
  };
  const malformedMeasurement: VerificationReportJSON = {
    ...report,
    verified_facts: {
      ...report.verified_facts!,
      code_measurement: { platform: "sev-snp" } as MeasurementJSON
    }
  };

  expect(summarizeVerificationReport(withoutFreshness, NOW).verified).toBe(false);
  expect(summarizeVerificationReport(withoutFreshness, NOW).freshness.state).toBe("unknown");
  expect(summarizeVerificationReport(skippedProvenance, NOW).verified).toBe(true);
  expect(summarizeVerificationReport(skippedPolicy, NOW).verified).toBe(false);
  expect(summarizeVerificationReport(missingProvenance, NOW).verified).toBe(false);
  expect(summarizeVerificationReport(invalidDigest, NOW).verified).toBe(false);
  expect(summarizeVerificationReport(missingMeasurement, NOW).verified).toBe(false);
  expect(summarizeVerificationReport(noCryptoMaterial, NOW).verified).toBe(false);
  expect(summarizeVerificationReport(badKeyMaterial, NOW).verified).toBe(false);
  expect(summarizeVerificationReport(malformedMeasurement, NOW).verified).toBe(false);
});

test("does not treat an expired report as verified", () => {
  const report = verifiedReport();
  const expired: VerificationReportJSON = {
    ...report,
    verified_facts: {
      ...report.verified_facts!,
      freshness_expires_at: "2026-11-26T12:00:00.000Z"
    }
  };

  const summary = summarizeVerificationReport(expired, NOW);

  expect(summary.verified).toBe(false);
  expect(summary.freshness.state).toBe("expired");
  expect(summary.codeDigest).toBe(CODE_DIGEST);
});

test("does not treat a report with an unrun step as verified", () => {
  const report = verifiedReport();
  const summary = summarizeVerificationReport(
    {
      ...report,
      steps: report.steps.map((step) =>
        step.layer === "policy" ? { ...step, status: "not_run" as const } : step
      )
    },
    NOW
  );

  expect(summary.verified).toBe(false);
});

test("summarizes a rejected report as untrusted partial facts", () => {
  const summary = summarizeVerificationReport(partialReport(), NOW);

  expect(summary.verified).toBe(false);
  expect(summary.codeDigest).toBeUndefined();
  expect(summary.codeTag).toBeUndefined();
  expect(summary.configRepo).toBe("tinfoilsh/confidential-model-router");
  expect(summary.codeMeasurement).toEqual({
    platform: "SEV-SNP",
    registers: [{ label: "Launch", value: CODE_MEASUREMENT }]
  });
  expect(summary.enclaveMeasurement).toEqual({
    platform: "SEV-SNP",
    registers: [{ label: "Launch", value: ENCLAVE_MEASUREMENT }]
  });
  expect(summary.freshness.state).toBe("unknown");
  expect(summary.cryptoMaterial).toEqual([]);
  expect(summary.steps[2]).toEqual({
    layer: "quote",
    status: "failed",
    message: "the hardware measurement does not match the expected enclave measurement"
  });
  expect(summary.steps[3]).toEqual({ layer: "policy", status: "not_run" });
});

test("formats freshness states against a supplied clock", () => {
  expect(describeFreshness(undefined, NOW)).toEqual({
    state: "unknown",
    label: "No freshness deadline reported"
  });

  expect(describeFreshness("not-a-date", NOW)).toEqual({
    state: "unknown",
    label: "Freshness deadline is not a valid timestamp",
    expiresAt: "not-a-date"
  });

  expect(describeFreshness("2026-11-27T13:30:00.000Z", NOW)).toEqual({
    state: "fresh",
    label: "Fresh for 30 min",
    expiresAt: "2026-11-27T13:30:00.000Z"
  });

  expect(describeFreshness("2026-11-27T12:00:00.000Z", NOW)).toEqual({
    state: "expired",
    label: "Freshness deadline passed",
    expiresAt: "2026-11-27T12:00:00.000Z"
  });

  expect(describeFreshness("2026-11-30T12:00:00.000Z", NOW)).toEqual({
    state: "fresh",
    label: "Fresh for 2 days",
    expiresAt: "2026-11-30T12:00:00.000Z"
  });

  // Long fixture windows stay a human phrase instead of "Fresh for 26332 d 11 h".
  expect(describeFreshness("2099-01-01T00:00:00.000Z", NOW)).toEqual({
    state: "fresh",
    label: "Fresh",
    expiresAt: "2099-01-01T00:00:00.000Z"
  });
});

test("formats coarse remaining durations", () => {
  expect(formatRemainingDuration(50 * 60_000)).toBe("50 min");
  expect(formatRemainingDuration(90 * 60_000)).toBe("1 h");
  expect(formatRemainingDuration(36 * 3_600_000)).toBe("1 day");
  expect(formatRemainingDuration(60 * 3_600_000)).toBe("2 days");
  expect(formatRemainingDuration(0)).toBe("0 min");
});

test("shortens digests only when they are longer than the preserved ends", () => {
  expect(shortenDigest(CODE_DIGEST)).toBe(`${CODE_DIGEST.slice(0, 12)}…${CODE_DIGEST.slice(-8)}`);
  expect(shortenDigest("abc")).toBe("abc");
  expect(shortenDigest("0123456789abcdef", 4, 4)).toBe("0123…cdef");
});

test("accepts only a lowercase 64-character hex code digest", () => {
  expect(isAttestationCodeDigest(CODE_DIGEST)).toBe(true);
  expect(isAttestationCodeDigest(CODE_DIGEST.toUpperCase())).toBe(false);
  expect(isAttestationCodeDigest(CODE_DIGEST.slice(0, -1))).toBe(false);
  expect(isAttestationCodeDigest(null)).toBe(false);
});

test("resolves the proxy URL differently for release, production, and development", () => {
  const dev = { release: false, production: false, dev: true };
  const production = { release: false, production: true, dev: false };
  const release = { release: true, production: true, dev: false };

  // Development keeps the loopback default when no proxy was configured.
  expect(configuredTinfoilProxyUrl(undefined, dev)).toBe(DEFAULT_TINFOIL_PROXY_URL);
  expect(configuredTinfoilProxyUrl("", dev)).toBe(DEFAULT_TINFOIL_PROXY_URL);
  expect(configuredTinfoilProxyUrl("   ", dev)).toBe(DEFAULT_TINFOIL_PROXY_URL);
  expect(configuredTinfoilProxyUrl(" https://proxy.example/ ", dev)).toBe(
    "https://proxy.example/"
  );

  // Non-release production builds leave the proxy unset instead of dialing
  // localhost; requests fail with the existing not-configured error.
  expect(configuredTinfoilProxyUrl(undefined, production)).toBe("");
  expect(configuredTinfoilProxyUrl("", production)).toBe("");
  expect(configuredTinfoilProxyUrl("   ", production)).toBe("");
  expect(configuredTinfoilProxyUrl(" https://proxy.example/ ", production)).toBe(
    "https://proxy.example/"
  );

  // Release builds require an explicit strict HTTPS origin and never fall back.
  expect(() => configuredTinfoilProxyUrl(undefined, release)).toThrow(/requires VITE_PROXY_URL/);
  expect(() => configuredTinfoilProxyUrl("   ", release)).toThrow(/requires VITE_PROXY_URL/);
  expect(configuredTinfoilProxyUrl(" https://proxy.example/ ", release)).toBe(
    "https://proxy.example"
  );
  expect(configuredTinfoilProxyUrl("https://proxy.example:443/", release)).toBe(
    "https://proxy.example"
  );
  for (const rejected of [
    "http://proxy.example/",
    "https://localhost:8443/",
    "https://127.0.0.1/",
    "https://[::]/",
    "https://[::ffff:127.0.0.1]/",
    "https://[::ffff:7f00:1]/",
    "https://proxy.example/path",
    "https://user:pass@proxy.example/",
    "https://proxy.example/?x=1",
    "https://proxy.example/#frag",
    "not a url"
  ]) {
    expect(() => validateReleaseProxyUrl(rejected)).toThrow();
  }
});

test("does not render proxy credentials or invalid proxy URLs", () => {
  expect(displayProxyUrl("https://proxy.example/")).toBe("https://proxy.example");
  expect(displayProxyUrl("https://proxy.example/secret-token/")).toBe("https://proxy.example");
  expect(displayProxyUrl("https://user:secret@proxy.example/")).toBe("[credentials redacted]");
  expect(displayProxyUrl("https://proxy.example/?token=secret")).toBe("[invalid proxy URL]");
  expect(displayProxyUrl("http://proxy.example/")).toBe("[invalid proxy URL]");
  expect(displayProxyUrl("http://localhost:8080/")).toBe("http://localhost:8080");
  expect(displayProxyUrl("not a url")).toBe("[invalid proxy URL]");
  expect(displayProxyUrl(null)).toBeNull();
});
