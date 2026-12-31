#!/usr/bin/env bun
/**
 * Decode the protected release environment's base64 trust-root file into a
 * runner-temp file and validate it with the release trust-root generator.
 *
 * Required input:
 *   COTTAGE_TRUST_ROOTS_B64  standard base64 of one owner trust-root JSON file
 *
 * Output:
 *   $RUNNER_TEMP/cottage-release-trust-roots/trust-roots.json (mode 0600)
 *
 * The staged file is a build input only. It is never committed, and release
 * builds still require COTTAGE_TRUST_ROOTS_FILE to name it.
 */
import { appendFileSync, chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { TRUST_ROOTS_ENV, TrustRootsError, generateTrustRoots } from "../generate-trust-roots.ts";

export const TRUST_ROOTS_SECRET_ENV = "COTTAGE_TRUST_ROOTS_B64";
export const STAGED_TRUST_ROOTS_DIR = "cottage-release-trust-roots";
export const STAGED_TRUST_ROOTS_FILE = "trust-roots.json";
const PLACEHOLDER_MARKER = /(placeholder|test-only|synthetic|non_production)/i;

export class StageTrustRootsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StageTrustRootsError";
  }
}

export function defaultStagedTrustRootsPath(
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  const base = env.RUNNER_TEMP?.trim() || tmpdir();
  return join(base, STAGED_TRUST_ROOTS_DIR, STAGED_TRUST_ROOTS_FILE);
}

export function decodeTrustRootsSecret(value: string | undefined): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new StageTrustRootsError(
      `${TRUST_ROOTS_SECRET_ENV} is missing or empty; refusing to build without owner-supplied release trust roots`
    );
  }
  const compact = value.replace(/\s+/g, "");
  if (compact.length === 0 || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new StageTrustRootsError(`${TRUST_ROOTS_SECRET_ENV} is not valid standard base64`);
  }
  const bytes = Buffer.from(compact, "base64");
  if (bytes.byteLength === 0 || bytes.toString("base64") !== compact) {
    throw new StageTrustRootsError(`${TRUST_ROOTS_SECRET_ENV} is not canonical standard base64`);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new StageTrustRootsError(`${TRUST_ROOTS_SECRET_ENV} does not decode to UTF-8 text`);
  }
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    throw new StageTrustRootsError(`${TRUST_ROOTS_SECRET_ENV} does not decode to canonical UTF-8`);
  }
  if (text.trim().length === 0) {
    throw new StageTrustRootsError(`${TRUST_ROOTS_SECRET_ENV} decoded to an empty file`);
  }
  if (PLACEHOLDER_MARKER.test(text)) {
    throw new StageTrustRootsError(
      `${TRUST_ROOTS_SECRET_ENV} contains a placeholder, test-only, synthetic, or non-production marker`
    );
  }
  return text;
}

export type StageClientTrustRootsOptions = {
  readonly repoRoot: string;
  readonly secretValue?: string;
  readonly outputPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
};

export type StagedClientTrustRoots = {
  readonly outputPath: string;
  readonly roots: number;
  readonly source: "owner";
};

export function stageClientTrustRoots(
  options: StageClientTrustRootsOptions
): StagedClientTrustRoots {
  const env = options.env ?? process.env;
  const text = decodeTrustRootsSecret(options.secretValue ?? env[TRUST_ROOTS_SECRET_ENV]);
  const outputPath = resolve(options.outputPath ?? defaultStagedTrustRootsPath(env));
  mkdirSync(dirname(outputPath), { recursive: true });
  const tempPath = `${outputPath}.tmp-${process.pid}`;
  try {
    writeFileSync(tempPath, text, { mode: 0o600, flag: "wx" });
    const validated = generateTrustRoots({
      repoRoot: options.repoRoot,
      release: true,
      env: { [TRUST_ROOTS_ENV]: tempPath },
      write: false
    });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, outputPath);
    return { outputPath, roots: validated.roots.length, source: "owner" };
  } catch (error) {
    rmSync(tempPath, { force: true });
    if (error instanceof StageTrustRootsError || error instanceof TrustRootsError) throw error;
    throw new StageTrustRootsError(
      `failed to stage owner release trust roots: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

if (import.meta.main) {
  try {
    const result = stageClientTrustRoots({
      repoRoot: resolve(import.meta.dir, "../.."),
      env: process.env
    });
    if (process.env.GITHUB_ENV) {
      appendFileSync(process.env.GITHUB_ENV, `${TRUST_ROOTS_ENV}=${result.outputPath}\n`);
    }
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `path=${result.outputPath}\n`);
    }
    console.log(
      `stage-client-trust-roots: staged ${result.roots} owner root(s) at ${result.outputPath}`
    );
  } catch (error) {
    console.error(
      `stage-client-trust-roots FAILED: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  }
}
