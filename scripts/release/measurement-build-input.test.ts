import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const SCRIPT = resolve(REPO_ROOT, "services/core-proxy/scripts/check-measurement-build-input.sh");
const FIXTURE_MANIFEST = resolve(
  REPO_ROOT,
  "services/core-proxy/measurements/test-vectors/nitro-manifest.test-release.json"
);
const PLACEHOLDER_MANIFEST = resolve(
  REPO_ROOT,
  "services/core-proxy/measurements/nitro-manifest.json"
);
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "measurement-build-input-"));
  tempDirs.push(dir);
  return dir;
}

function fixtureManifest(): Record<string, unknown> {
  return JSON.parse(readFileSync(FIXTURE_MANIFEST, "utf8")) as Record<string, unknown>;
}

function positiveManifest(): Record<string, unknown> {
  const manifest = fixtureManifest();
  manifest.measurement = "nitro-release-2026-01";
  return manifest;
}

function writeManifest(dir: string, name: string, manifest: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return path;
}

function runCheck(
  manifestPath: string,
  inspectOut?: string
): { exitCode: number; stdout: string; stderr: string } {
  const args = [SCRIPT, "--manifest", manifestPath];
  if (inspectOut !== undefined) args.push("--inspect-out", inspectOut);
  const result = Bun.spawnSync(["bash", ...args], { cwd: REPO_ROOT });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString()
  };
}

describe("proxy measurement build-input guard", () => {
  test("accepts a clean non-placeholder measurement manifest and writes inspect output", () => {
    const dir = tempDir();
    const manifest = writeManifest(dir, "release.json", positiveManifest());
    const inspectOut = join(dir, "nested", "manifest.inspect");
    const result = runCheck(manifest, inspectOut);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("ok: measurement manifest is non-placeholder");
    const inspect = readFileSync(inspectOut, "utf8");
    expect(inspect).toContain("placeholder=false\n");
    expect(inspect).toContain("measurement=nitro-release-2026-01\n");
    expect(inspect).toContain("source_tag=core-proxy-v0.1.0\n");
  });

  test("rejects placeholder manifests and missing manifest paths", () => {
    const dir = tempDir();
    const placeholder = runCheck(PLACEHOLDER_MANIFEST);
    expect(placeholder.exitCode).not.toBe(0);
    expect(placeholder.stderr).toMatch(/placeholder/i);

    const missing = runCheck(join(dir, "absent.json"));
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr).toMatch(/missing/i);
  });

  test("rejects placeholder/dev/test/synthetic/fixture marker classes in all inspected fields", () => {
    const dir = tempDir();
    const fixtureVector = runCheck(FIXTURE_MANIFEST);
    expect(fixtureVector.exitCode).not.toBe(0);
    expect(fixtureVector.stderr).toMatch(/field measurement.*marker/i);

    const markerMeasurements: [string, string, RegExp][] = [
      ["placeholder", "release-placeholder", /field measurement.*marker/i],
      ["dev prefix", "dev-measurement-v1", /field measurement.*marker/i],
      ["dev suffix", "measurement-dev", /field measurement.*marker/i],
      ["synthetic", "synthetic-release", /field measurement.*marker/i],
      ["test-only", "test-only-release", /field measurement.*marker/i],
      ["non-production", "non_production", /field measurement.*marker/i],
      ["fixture", "fixture-release", /field measurement.*marker/i]
    ];
    for (const [label, measurement, pattern] of markerMeasurements) {
      const manifest = positiveManifest();
      manifest.measurement = measurement;
      const path = writeManifest(dir, `${label.replace(/\s+/g, "-")}.json`, manifest);
      const result = runCheck(path);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toMatch(pattern);
    }

    const devTag = positiveManifest();
    devTag.source_tag = "core-proxy-v0.1.0-dev";
    const devTagPath = writeManifest(dir, "dev-tag.json", devTag);
    const devTagResult = runCheck(devTagPath);
    expect(devTagResult.exitCode).not.toBe(0);
    expect(devTagResult.stderr).toMatch(/field source_tag.*marker/i);

    const fixtureRaw = positiveManifest();
    fixtureRaw.lockfile_hashes = {
      ...(fixtureRaw.lockfile_hashes as Record<string, string>),
      "fixtures/non_production.lock": "00".repeat(32)
    };
    const fixtureRawPath = writeManifest(dir, "fixture-raw.json", fixtureRaw);
    const fixtureRawResult = runCheck(fixtureRawPath);
    expect(fixtureRawResult.exitCode).not.toBe(0);
    expect(fixtureRawResult.stderr).toMatch(/known placeholder\/test\/synthetic\/fixture marker/i);
  }, 60000);
});
