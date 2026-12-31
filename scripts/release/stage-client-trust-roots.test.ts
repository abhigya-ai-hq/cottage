import { afterAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEV_TRUST_ROOTS_PATH } from "../generate-trust-roots.ts";
import {
  STAGED_TRUST_ROOTS_DIR,
  STAGED_TRUST_ROOTS_FILE,
  StageTrustRootsError,
  TRUST_ROOTS_SECRET_ENV,
  decodeTrustRootsSecret,
  stageClientTrustRoots
} from "./stage-client-trust-roots.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "stage-trust-roots-"));
  tempDirs.push(dir);
  return dir;
}

function freshPublicKey(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  return der.subarray(der.length - 32).toString("base64url");
}

function ownerRootText(): string {
  return JSON.stringify({
    version: 1,
    roots: [{ id: "release-root-2026-01", public_key: freshPublicKey() }]
  });
}

function encode(text: string | Uint8Array): string {
  return Buffer.from(text).toString("base64");
}

function expectStageError(action: () => unknown, pattern: RegExp): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toMatch(pattern);
  if (caught instanceof StageTrustRootsError) {
    expect(caught.name).toBe("StageTrustRootsError");
  }
}

describe("client release trust-root staging", () => {
  test("decodes a valid owner file into a private runner-temp file", () => {
    const dir = tempDir();
    const outputPath = join(dir, STAGED_TRUST_ROOTS_DIR, STAGED_TRUST_ROOTS_FILE);
    const text = ownerRootText();
    const result = stageClientTrustRoots({
      repoRoot: REPO_ROOT,
      secretValue: encode(text),
      outputPath,
      env: {}
    });
    expect(result).toEqual({ outputPath, roots: 1, source: "owner" });
    expect(readFileSync(outputPath, "utf8")).toBe(text);
    if (process.platform !== "win32") {
      expect(statSync(outputPath).mode & 0o777).toBe(0o600);
    }
  });

  test("rejects missing, empty, malformed, placeholder, and non-fixture-invalid input", () => {
    const dir = tempDir();
    const outputPath = join(dir, "trust-roots.json");
    const common = { repoRoot: REPO_ROOT, outputPath, env: {} };

    for (const secret of [undefined, "", "   ", "\n\t "]) {
      expectStageError(
        () => stageClientTrustRoots({ ...common, secretValue: secret }),
        new RegExp(TRUST_ROOTS_SECRET_ENV)
      );
    }
    for (const secret of ["not base64!", "===="]) {
      expectStageError(() => stageClientTrustRoots({ ...common, secretValue: secret }), /base64/);
    }
    for (const secret of [encode(new Uint8Array(0)), encode("   \n")]) {
      expectStageError(() => stageClientTrustRoots({ ...common, secretValue: secret }), /empty/);
    }
    expectStageError(
      () => stageClientTrustRoots({ ...common, secretValue: "AAAA" }),
      /invalid JSON/
    );

    const nonUtf8 = Buffer.from([0xff, 0xfe, 0x00, 0x01]);
    expectStageError(
      () => stageClientTrustRoots({ ...common, secretValue: encode(nonUtf8) }),
      /UTF-8/
    );

    const placeholder = JSON.stringify({
      version: 1,
      roots: [{ id: "placeholder-not-a-release-key", public_key: freshPublicKey() }]
    });
    expectStageError(
      () => stageClientTrustRoots({ ...common, secretValue: encode(placeholder) }),
      /placeholder/
    );

    const unknownField = JSON.stringify({
      version: 1,
      extra: true,
      roots: [{ id: "release-root-2026-01", public_key: freshPublicKey() }]
    });
    expectStageError(
      () => stageClientTrustRoots({ ...common, secretValue: encode(unknownField) }),
      /unknown field/
    );

    const duplicateKey = `{"version":1,"version":1,"roots":[{"id":"release-root-2026-01","public_key":"${freshPublicKey()}"}]}`;
    expectStageError(
      () => stageClientTrustRoots({ ...common, secretValue: encode(duplicateKey) }),
      /duplicate key/
    );

    const trailing = `${ownerRootText()} trailing`;
    expectStageError(
      () => stageClientTrustRoots({ ...common, secretValue: encode(trailing) }),
      /trailing|invalid JSON/i
    );

    const fixtureText = readFileSync(join(REPO_ROOT, DEV_TRUST_ROOTS_PATH), "utf8");
    expectStageError(
      () => stageClientTrustRoots({ ...common, secretValue: encode(fixtureText) }),
      /fixture root id/
    );
    expect(existsSync(outputPath)).toBe(false);
  });

  test("decodes whitespace-wrapped base64 but requires canonical padding", () => {
    const text = ownerRootText();
    const padded = encode(text);
    expect(decodeTrustRootsSecret(` ${padded.slice(0, 12)}\n${padded.slice(12)} `)).toBe(text);
    expectStageError(() => decodeTrustRootsSecret(padded.replace(/=+$/, "")), /base64/);
  });

  test("CLI exports COTTAGE_TRUST_ROOTS_FILE and fails closed without the secret", () => {
    const dir = tempDir();
    const envFile = join(dir, "github-env");
    const outputFile = join(dir, "github-output");
    writeFileSync(envFile, "");
    writeFileSync(outputFile, "");
    const env = {
      ...process.env,
      RUNNER_TEMP: dir,
      GITHUB_ENV: envFile,
      GITHUB_OUTPUT: outputFile,
      [TRUST_ROOTS_SECRET_ENV]: encode(ownerRootText())
    };
    const ok = Bun.spawnSync([process.execPath, "scripts/release/stage-client-trust-roots.ts"], {
      cwd: REPO_ROOT,
      env
    });
    expect(ok.exitCode).toBe(0);
    const staged = join(dir, STAGED_TRUST_ROOTS_DIR, STAGED_TRUST_ROOTS_FILE);
    expect(existsSync(staged)).toBe(true);
    expect(readFileSync(envFile, "utf8")).toContain(`COTTAGE_TRUST_ROOTS_FILE=${staged}\n`);
    expect(readFileSync(outputFile, "utf8")).toContain(`path=${staged}\n`);

    const missingEnv: NodeJS.ProcessEnv = { ...env };
    delete missingEnv[TRUST_ROOTS_SECRET_ENV];
    const missingOutDir = tempDir();
    missingEnv.RUNNER_TEMP = missingOutDir;
    const missing = Bun.spawnSync(
      [process.execPath, "scripts/release/stage-client-trust-roots.ts"],
      { cwd: REPO_ROOT, env: missingEnv }
    );
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr.toString()).toContain(TRUST_ROOTS_SECRET_ENV);
    expect(existsSync(join(missingOutDir, STAGED_TRUST_ROOTS_DIR, STAGED_TRUST_ROOTS_FILE))).toBe(
      false
    );
  });

  test("release generator CLI fails closed without owner roots, for a nonexistent owner path, and rejects fixture roots", () => {
    const baseEnv: NodeJS.ProcessEnv = { ...process.env, COTTAGE_RELEASE_BUILD: "1" };
    delete baseEnv.COTTAGE_TRUST_ROOTS_FILE;
    const missing = Bun.spawnSync([process.execPath, "scripts/generate-trust-roots.ts"], {
      cwd: REPO_ROOT,
      env: baseEnv
    });
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr.toString()).toContain("COTTAGE_TRUST_ROOTS_FILE");

    const nonexistentPath = join(tempDir(), "does-not-exist", "trust-roots.json");
    const nonexistent = Bun.spawnSync([process.execPath, "scripts/generate-trust-roots.ts"], {
      cwd: REPO_ROOT,
      env: { ...baseEnv, COTTAGE_TRUST_ROOTS_FILE: nonexistentPath }
    });
    expect(nonexistent.exitCode).not.toBe(0);
    expect(nonexistent.stderr.toString()).toMatch(/cannot read|ENOENT/);

    const fixture = Bun.spawnSync([process.execPath, "scripts/generate-trust-roots.ts"], {
      cwd: REPO_ROOT,
      env: { ...baseEnv, COTTAGE_TRUST_ROOTS_FILE: DEV_TRUST_ROOTS_PATH }
    });
    expect(fixture.exitCode).not.toBe(0);
    expect(fixture.stderr.toString()).toMatch(/fixture root id/);
  });
});
