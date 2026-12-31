#!/usr/bin/env bun
/**
 * Select, validate, and emit the build-time release trust roots shared by the
 * TypeScript and Rust clients.
 *
 *   bun scripts/generate-trust-roots.ts
 *   COTTAGE_TRUST_ROOTS_FILE=/secure/trust-roots.json bun scripts/generate-trust-roots.ts
 *   COTTAGE_RELEASE_BUILD=1 COTTAGE_TRUST_ROOTS_FILE=/secure/trust-roots.json bun scripts/generate-trust-roots.ts
 *
 * Debug/test builds default to `services/core-proxy/release/trust-roots.dev.json`.
 * Release builds (`COTTAGE_RELEASE_BUILD=1` or `--release`) require an explicit
 * owner-supplied file and reject every fixture root ID and public-key fingerprint
 * recorded in `services/core-proxy/spec/fixtures/release-test-keys.json`.
 *
 * Generated files are deterministic build inputs and are ignored by Git:
 *   - src/m1/releaseTrust/trustRoots.generated.ts
 *   - src-tauri/src/core_proxy/trust_roots.generated.rs
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { parseStrictJson } from "../src/m1/coreProxy/strictJson.ts";

export const TRUST_ROOTS_ENV = "COTTAGE_TRUST_ROOTS_FILE";
export const RELEASE_BUILD_ENV = "COTTAGE_RELEASE_BUILD";
export const DEV_TRUST_ROOTS_PATH = "services/core-proxy/release/trust-roots.dev.json";
export const FIXTURE_KEYS_PATH = "services/core-proxy/spec/fixtures/release-test-keys.json";
export const TRUST_ROOTS_TS_PATH = "src/m1/releaseTrust/trustRoots.generated.ts";
export const TRUST_ROOTS_RS_PATH = "src-tauri/src/core_proxy/trust_roots.generated.rs";

export const IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const PUBLIC_KEY_BASE64URL_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;

export class TrustRootsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TrustRootsError";
  }
}

export type TrustRoot = {
  readonly id: string;
  readonly public_key: string;
  readonly fingerprint_sha256: string;
};

export type TrustRootsSource = "dev" | "owner";

export type ResolvedTrustRoots = {
  readonly releaseBuild: boolean;
  readonly source: TrustRootsSource;
  readonly roots: readonly TrustRoot[];
  readonly inputPath: string;
};

export type GeneratedTrustRoots = ResolvedTrustRoots & {
  readonly tsPath: string;
  readonly rsPath: string;
  readonly ts: string;
  readonly rs: string;
};

export type GenerateTrustRootsOptions = {
  readonly repoRoot: string;
  readonly release: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly write?: boolean;
};

export type FixtureRootIndex = {
  readonly ids: ReadonlySet<string>;
  readonly fingerprints: ReadonlySet<string>;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readUtf8Exact(path: string, label: string): string {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    throw new TrustRootsError(
      `${label}: cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new TrustRootsError(`${label}: file is not valid UTF-8`);
  }
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    throw new TrustRootsError(`${label}: file is not canonical UTF-8 text`);
  }
  return text;
}

function parseJsonObject(text: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = parseStrictJson(text);
  } catch (error) {
    throw new TrustRootsError(
      `${label}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (!isPlainObject(parsed)) {
    throw new TrustRootsError(`${label}: root must be a JSON object`);
  }
  return parsed;
}

function expectExactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const allowed = new Set(keys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TrustRootsError(`${label}: unknown field ${JSON.stringify(key)}`);
  }
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw new TrustRootsError(`${label}: missing required field ${JSON.stringify(key)}`);
    }
  }
}

function decodePublicKey(value: unknown, label: string): { bytes: Buffer; fingerprint: string } {
  if (typeof value !== "string") throw new TrustRootsError(`${label}: public_key must be a string`);
  if (!PUBLIC_KEY_BASE64URL_PATTERN.test(value)) {
    throw new TrustRootsError(
      `${label}: public_key must be 43 characters of unpadded base64url (32 Ed25519 bytes)`
    );
  }
  const bytes = Buffer.from(value, "base64url");
  if (bytes.byteLength !== 32 || bytes.toString("base64url") !== value) {
    throw new TrustRootsError(`${label}: public_key is not canonical base64url of 32 bytes`);
  }
  if (bytes.every((byte) => byte === 0)) {
    throw new TrustRootsError(`${label}: public_key must not be all zero`);
  }
  return { bytes, fingerprint: sha256Hex(bytes) };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function parseTrustRootsText(text: string, label: string): readonly TrustRoot[] {
  const document = parseJsonObject(text, label);
  expectExactKeys(document, ["version", "roots"], label);
  if (document.version !== 1) throw new TrustRootsError(`${label}: version must be 1`);
  if (!Array.isArray(document.roots) || document.roots.length === 0) {
    throw new TrustRootsError(`${label}: roots must be a non-empty array`);
  }
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  const seenFingerprints = new Set<string>();
  const roots: TrustRoot[] = [];
  document.roots.forEach((entry, index) => {
    const entryLabel = `${label}: roots[${index}]`;
    if (!isPlainObject(entry)) throw new TrustRootsError(`${entryLabel}: must be an object`);
    expectExactKeys(entry, ["id", "public_key"], entryLabel);
    if (typeof entry.id !== "string" || !IDENTIFIER_PATTERN.test(entry.id)) {
      throw new TrustRootsError(
        `${entryLabel}: id must match ${IDENTIFIER_PATTERN.source}`
      );
    }
    if (seenIds.has(entry.id)) throw new TrustRootsError(`${label}: duplicate root id ${JSON.stringify(entry.id)}`);
    seenIds.add(entry.id);
    const publicKeyValue = entry.public_key;
    if (typeof publicKeyValue !== "string") {
      throw new TrustRootsError(`${entryLabel}: public_key must be a string`);
    }
    const key = decodePublicKey(publicKeyValue, entryLabel);
    if (seenKeys.has(publicKeyValue) || seenFingerprints.has(key.fingerprint)) {
      throw new TrustRootsError(`${label}: duplicate root public key for ${JSON.stringify(entry.id)}`);
    }
    seenKeys.add(publicKeyValue);
    seenFingerprints.add(key.fingerprint);
    roots.push({ id: entry.id, public_key: publicKeyValue, fingerprint_sha256: key.fingerprint });
  });
  return roots;
}

/**
 * Read the test-only fixture key file and index every fixture ID and computed
 * public-key fingerprint. Only public keys and IDs are indexed; private seeds
 * are never read into generated output.
 */
export function readFixtureRootIndex(repoRoot: string): FixtureRootIndex {
  const path = resolve(repoRoot, FIXTURE_KEYS_PATH);
  const document = parseJsonObject(readUtf8Exact(path, "release fixture keys"), "release fixture keys");
  if (document.non_production !== true) {
    throw new TrustRootsError("release fixture keys: non_production must be true");
  }
  const ids = new Set<string>();
  const fingerprints = new Set<string>();
  const entries: unknown[] = [];
  for (const key of ["roots", "release_keys"]) {
    const list = document[key];
    if (!Array.isArray(list)) throw new TrustRootsError(`release fixture keys: ${key} must be an array`);
    entries.push(...list);
  }
  entries.forEach((entry, index) => {
    const label = `release fixture keys entry ${index}`;
    if (!isPlainObject(entry)) throw new TrustRootsError(`${label}: must be an object`);
    const id = entry.id ?? entry.key_id;
    if (typeof id !== "string" || !IDENTIFIER_PATTERN.test(id)) {
      throw new TrustRootsError(`${label}: id or key_id must be a valid identifier`);
    }
    const key = decodePublicKey(entry.public_key, label);
    if (entry.public_key_fingerprint_sha256 !== key.fingerprint) {
      throw new TrustRootsError(`${label}: recorded public-key fingerprint does not match public_key`);
    }
    ids.add(id);
    fingerprints.add(key.fingerprint);
  });
  if (fingerprints.size === 0) throw new TrustRootsError("release fixture keys: no fixture keys found");
  return { ids, fingerprints };
}

export function rejectFixtureRoots(
  roots: readonly TrustRoot[],
  fixtures: FixtureRootIndex,
  label: string
): void {
  for (const root of roots) {
    if (fixtures.ids.has(root.id)) {
      throw new TrustRootsError(
        `${label}: fixture root id ${JSON.stringify(root.id)} is not allowed; supply an owner trust-root file without test fixtures`
      );
    }
    if (fixtures.fingerprints.has(root.fingerprint_sha256)) {
      throw new TrustRootsError(
        `${label}: root ${JSON.stringify(root.id)} uses fixture public-key fingerprint ${root.fingerprint_sha256}; supply an owner trust-root file without test fixtures`
      );
    }
  }
}

export function resolveTrustRoots(options: {
  readonly repoRoot: string;
  readonly release: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): ResolvedTrustRoots {
  const env = options.env ?? process.env;
  const ownerPath = env[TRUST_ROOTS_ENV];
  const hasOwnerPath = typeof ownerPath === "string" && ownerPath.trim().length > 0;

  if (options.release) {
    if (!hasOwnerPath) {
      throw new TrustRootsError(
        `release build requires ${TRUST_ROOTS_ENV} to name an owner-supplied trust-root file; ${DEV_TRUST_ROOTS_PATH} is debug/test only`
      );
    }
    const inputPath = isAbsolute(ownerPath) ? ownerPath : resolve(options.repoRoot, ownerPath);
    const label = "owner trust roots";
    const roots = parseTrustRootsText(readUtf8Exact(inputPath, label), label);
    rejectFixtureRoots(roots, readFixtureRootIndex(options.repoRoot), label);
    return { releaseBuild: true, source: "owner", roots, inputPath };
  }

  if (hasOwnerPath) {
    const inputPath = isAbsolute(ownerPath) ? ownerPath : resolve(options.repoRoot, ownerPath);
    const label = "owner trust roots";
    const roots = parseTrustRootsText(readUtf8Exact(inputPath, label), label);
    rejectFixtureRoots(roots, readFixtureRootIndex(options.repoRoot), label);
    return { releaseBuild: false, source: "owner", roots, inputPath };
  }

  const inputPath = resolve(options.repoRoot, DEV_TRUST_ROOTS_PATH);
  const label = "dev trust roots";
  const roots = parseTrustRootsText(readUtf8Exact(inputPath, label), label);
  return { releaseBuild: false, source: "dev", roots, inputPath };
}

export function renderTrustRootsTs(input: ResolvedTrustRoots): string {
  const entries = input.roots
    .map(
      (root) =>
        `  { id: ${JSON.stringify(root.id)}, public_key: ${JSON.stringify(root.public_key)} }`
    )
    .join(",\n");
  return [
    "// Generated by scripts/generate-trust-roots.ts from the selected trust-root file.",
    "// Do not edit by hand. Run `bun scripts/generate-trust-roots.ts`.",
    `export const TRUST_ROOTS_RELEASE_BUILD = ${input.releaseBuild ? "true" : "false"};`,
    `export const TRUST_ROOTS_SOURCE = ${JSON.stringify(input.source)} as const;`,
    "export const TRUST_ROOTS: readonly { readonly id: string; readonly public_key: string }[] = [",
    entries,
    "];",
    ""
  ].join("\n");
}

export function renderTrustRootsRs(input: ResolvedTrustRoots): string {
  const entries = input.roots
    .map((root) => `    (${JSON.stringify(root.id)}, ${JSON.stringify(root.public_key)}),`)
    .join("\n");
  return [
    "// Generated by scripts/generate-trust-roots.ts from the selected trust-root file.",
    "// Do not edit by hand. Run `bun scripts/generate-trust-roots.ts`.",
    `pub const TRUST_ROOTS_RELEASE_BUILD: bool = ${input.releaseBuild ? "true" : "false"};`,
    `pub const TRUST_ROOTS_SOURCE: &str = ${JSON.stringify(input.source)};`,
    "pub const TRUST_ROOTS: &[(&str, &str)] = &[",
    entries,
    "];",
    ""
  ].join("\n");
}

export function generateTrustRoots(options: GenerateTrustRootsOptions): GeneratedTrustRoots {
  const resolved = resolveTrustRoots(options);
  const ts = renderTrustRootsTs(resolved);
  const rs = renderTrustRootsRs(resolved);
  const tsPath = resolve(options.repoRoot, TRUST_ROOTS_TS_PATH);
  const rsPath = resolve(options.repoRoot, TRUST_ROOTS_RS_PATH);
  if (options.write !== false) {
    mkdirSync(dirname(tsPath), { recursive: true });
    mkdirSync(dirname(rsPath), { recursive: true });
    writeFileSync(tsPath, ts);
    writeFileSync(rsPath, rs);
  }
  return { ...resolved, tsPath, rsPath, ts, rs };
}

if (import.meta.main) {
  const release =
    process.env[RELEASE_BUILD_ENV] === "1" || process.argv.includes("--release");
  try {
    const result = generateTrustRoots({
      repoRoot: resolve(import.meta.dir, ".."),
      release,
      env: process.env,
      write: true
    });
    console.log(
      `trust roots: wrote ${result.roots.length} root(s) from ${result.source} input (${TRUST_ROOTS_TS_PATH}, ${TRUST_ROOTS_RS_PATH})`
    );
  } catch (error) {
    console.error(`trust roots: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
