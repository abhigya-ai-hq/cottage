/**
 * Agent helper resource checker.
 *
 * The desktop bundle ships model and licence assets plus one `cottage-agent`
 * binary per platform. Tauri merges the base `tauri.conf.json` with a
 * per-platform overlay, and `bundle.resources` is an object map so an overlay
 * can add helpers without replacing the shared list. Treating an overlay as an
 * array would silently drop every base asset, so this checker reads the
 * effective maps and asserts that the 17 model and licence entries and the
 * legal notices survive alongside the helpers the current OS needs. Windows
 * inherits the base resource map unchanged and requires no helpers. Release
 * checks also verify the model, licence, and legal source files themselves,
 * including their modes and SHA-256 hashes.
 *
 * Importable API plus a CLI:
 *
 *   node scripts/agent-resources.mjs --check
 *   node scripts/agent-resources.mjs --check --helpers
 *   node scripts/agent-resources.mjs --hashes
 *   node scripts/agent-resources.mjs --release
 */

import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The 17 model and licence resources every desktop bundle carries. */
export const BASE_RESOURCES = [
  "resources/onnxruntime/LICENSE",
  "models/ggml-base-q5_1.bin",
  "models/LICENSE.whisper.cpp",
  "models/LICENSE.openai-whisper",
  "models/ggml-silero-v5.1.2.bin",
  "models/LICENSE.silero-vad",
  "models/ocr/det.onnx",
  "models/ocr/rec.onnx",
  "models/ocr/en_dict.txt",
  "models/ocr/LICENSE.rapidocr",
  "models/ocr/LICENSE.paddleocr",
  "models/kokoro/model.onnx",
  "models/kokoro/voices.bin",
  "models/kokoro/tokens.txt",
  "models/kokoro/lexicon-us-en.txt",
  "models/kokoro/LICENSE.sherpa-onnx-model",
  "models/kokoro/LICENSE.kokoro",
];

/** Legal and provenance files every desktop bundle carries, keyed by source. */
export const LEGAL_RESOURCES = {
  "../LICENSE": "legal/LICENSE",
  "../NOTICE": "legal/NOTICE",
  "../THIRD_PARTY_NOTICES.md": "legal/THIRD_PARTY_NOTICES.md",
  "../UPSTREAM.md": "legal/UPSTREAM.md",
  "../docs/data-flows.md": "legal/data-flows.md",
};

/** Every resource key the base desktop configuration must carry. */
export const ALL_BASE_RESOURCES = [...BASE_RESOURCES, ...Object.keys(LEGAL_RESOURCES)];

/** Every helper target a bundle may carry. */
export const ALL_HELPER_TARGETS = [
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu",
];

/** The helper target prefix inside `bundle.resources`. */
const HELPER_PREFIX = "resources/agent/";

/** The helper file every target directory holds. */
const HELPER_FILE = "cottage-agent";

/** The one file mode a bundled helper may have. */
const HELPER_MODE = 0o700;

/** The mode model, licence, and legal files carry in the bundle. */
const ASSET_MODE = 0o644;

/**
 * The targets a desktop bundle must carry for `os`.
 *
 * macOS ships both Darwin helpers (Apple silicon and Intel) and both Linux
 * helpers; a Linux bundle ships only the two Linux helpers. Windows requires
 * no helper targets:
 * its overlay inherits the base resource map unless a Windows helper is added
 * to ALL_HELPER_TARGETS later.
 */
export function requiredHelpers(os) {
  switch (os) {
    case "macos":
      return [...ALL_HELPER_TARGETS];
    case "linux":
      return ["x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"];
    case "windows":
    case "win32":
      return [];
    default:
      throw new Error(
        `unknown OS "${os}"; expected "macos", "linux", or "windows" (the desktop bundle targets)`,
      );
  }
}

/** The resource key a helper target must use. */
export function helperResourceKey(target) {
  return `${HELPER_PREFIX}${target}/${HELPER_FILE}`;
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNoArrays(value, path) {
  if (Array.isArray(value)) {
    throw new Error(
      `bundle.resources at ${path} is an array. Use an object map so a platform overlay can add entries without replacing the base list.`,
    );
  }
  if (!isPlainObject(value)) {
    throw new Error(
      `bundle.resources at ${path} is ${value === null ? "null" : typeof value}, expected an object map of source to target.`,
    );
  }
  for (const [key, child] of Object.entries(value)) {
    if (Array.isArray(child)) {
      throw new Error(
        `bundle.resources["${path}.${key}"] is an array. Resource maps must hold strings, not lists.`,
      );
    }
    if (isPlainObject(child)) {
      assertNoArrays(child, `${path}.${key}`);
    } else if (typeof child !== "string") {
      throw new Error(
        `bundle.resources["${path}.${key}"] is ${child === null ? "null" : typeof child}, expected a target path string.`,
      );
    }
  }
}

/**
 * Recursively merges a platform resource map over the base map.
 *
 * Tauri treats a later map entry as an override, so the merge replaces values
 * key by key and keeps every base entry the platform does not mention. Arrays
 * are rejected: an array overlay replaces the base list outright.
 */
export function mergeResources(base, platform) {
  assertNoArrays(base, "base");
  assertNoArrays(platform, "platform");
  return mergeObjects(base, platform);
}

function mergeObjects(base, platform) {
  const merged = { ...base };
  for (const [key, value] of Object.entries(platform)) {
    const existing = merged[key];
    if (isPlainObject(value)) {
      merged[key] = isPlainObject(existing)
        ? mergeObjects(existing, value)
        : mergeObjects({}, value);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function describe(map) {
  const keys = Object.keys(map);
  return keys.length === 0 ? "no entries" : keys.join(", ");
}

/**
 * Validates the base and per-platform resource maps.
 *
 * Returns the effective merged maps. Throws on the first failure with a message
 * that names the file and the missing or unexpected key.
 */
export function validateConfig({ base, macos, linux, windows }) {
  assertNoArrays(base, "base");

  const expected = new Set(ALL_BASE_RESOURCES);
  const baseKeys = Object.keys(base);
  const missingBase = ALL_BASE_RESOURCES.filter((key) => !(key in base));
  if (missingBase.length > 0) {
    throw new Error(
      `tauri.conf.json bundle.resources is missing ${missingBase.length} base entr${missingBase.length === 1 ? "y" : "ies"}: ${missingBase.join(", ")}`,
    );
  }
  const extraBase = baseKeys.filter((key) => !expected.has(key));
  if (extraBase.length > 0) {
    throw new Error(
      `tauri.conf.json bundle.resources has ${extraBase.length} unexpected entr${extraBase.length === 1 ? "y" : "ies"}: ${extraBase.join(", ")}. Helpers belong in the per-platform overlay.`,
    );
  }
  for (const key of BASE_RESOURCES) {
    if (base[key] !== key) {
      throw new Error(
        `tauri.conf.json bundle.resources["${key}"] maps to "${base[key]}"; base resources keep their path (source and target identical).`,
      );
    }
  }
  for (const [key, target] of Object.entries(LEGAL_RESOURCES)) {
    if (base[key] !== target) {
      throw new Error(
        `tauri.conf.json bundle.resources["${key}"] maps to "${base[key]}"; legal notices map to "${target}".`,
      );
    }
  }

  const platforms = [
    ["macos", "tauri.macos.conf.json", macos, true],
    ["linux", "tauri.linux.conf.json", linux, true],
    // Windows inherits the base map when its overlay omits bundle.resources;
    // an explicit Windows overlay map may add helpers but must preserve any
    // base entries it mentions.
    ["windows", "tauri.windows.conf.json", windows, false],
  ];

  for (const [os, file, map, mustRepeatBase] of platforms) {
    if ((map === undefined || map === null) && mustRepeatBase) {
      throw new Error(`missing resource map for ${file}`);
    }
    const overlay = map ?? {};
    assertNoArrays(overlay, file);

    if (mustRepeatBase) {
      const missing = ALL_BASE_RESOURCES.filter((key) => !(key in overlay));
      if (missing.length > 0) {
        throw new Error(
          `${file} bundle.resources drops ${missing.length} base entr${missing.length === 1 ? "y" : "ies"}: ${missing.join(", ")}. A platform overlay must repeat the base entries.`,
        );
      }
    }
    for (const key of ALL_BASE_RESOURCES) {
      if (!(key in overlay)) continue;
      if (overlay[key] !== base[key]) {
        throw new Error(
          `${file} bundle.resources["${key}"] is "${overlay[key]}" but the base map has "${base[key]}"; the model and licence entries must stay identical.`,
        );
      }
    }

    const required = requiredHelpers(os);
    const helperKeys = Object.keys(overlay).filter((key) => key.startsWith(HELPER_PREFIX));

    for (const key of helperKeys) {
      const parts = key.slice(HELPER_PREFIX.length).split("/");
      const target = parts[0];
      if (parts.length !== 2 || parts[1] !== HELPER_FILE) {
        throw new Error(
          `${file} bundle.resources["${key}"] is not a helper path; expected ${HELPER_PREFIX}<target>/${HELPER_FILE}.`,
        );
      }
      if (!ALL_HELPER_TARGETS.includes(target)) {
        throw new Error(
          `${file} bundle.resources["${key}"] names unknown helper target "${target}"; expected one of: ${ALL_HELPER_TARGETS.join(", ")}.`,
        );
      }
      if (overlay[key] !== key) {
        throw new Error(
          `${file} bundle.resources["${key}"] maps to "${overlay[key]}"; helper source and target are both ${key}.`,
        );
      }
    }

    for (const target of required) {
      const key = helperResourceKey(target);
      if (!(key in overlay)) {
        throw new Error(
          `${file} bundle.resources is missing the ${os} helper ${key}. Available entries: ${describe(overlay)}.`,
        );
      }
    }
  }

  return {
    base: { ...base },
    macos: mergeResources(base, macos),
    linux: mergeResources(base, linux),
    windows: mergeResources(base, windows ?? {}),
  };
}

/** Reads one file mode as an octal string, for messages. */
function modeOf(stats) {
  return (stats.mode & 0o777).toString(8).padStart(3, "0");
}

/**
 * Validates the built helpers for `os` under `root`.
 *
 * A helper must exist, be a regular file, be executable, and have mode 700.
 * Returns the SHA-256 of each helper, keyed by target.
 */
export function validateHelpers(root, os) {
  const hashes = {};
  const failures = [];

  for (const target of requiredHelpers(os)) {
    const file = join(root, "src-tauri", "resources", "agent", target, HELPER_FILE);
    let stats;
    try {
      stats = statSync(file);
    } catch {
      failures.push(
        `missing helper ${file}; build it with: bash scripts/provide-agent-helper.sh build ${target}`,
      );
      continue;
    }
    if (!stats.isFile()) {
      failures.push(`${file} is not a regular file`);
      continue;
    }
    if ((stats.mode & 0o111) === 0) {
      failures.push(
        `${file} is not executable; fix it with: chmod 700 ${file}`,
      );
      continue;
    }
    if ((stats.mode & 0o777) !== HELPER_MODE) {
      failures.push(
        `${file} has mode ${modeOf(stats)}, expected 700; fix it with: chmod 700 ${file}`,
      );
      continue;
    }
    try {
      accessSync(file, constants.X_OK);
    } catch {
      failures.push(
        `${file} is not executable by this process; fix it with: chmod 700 ${file}`,
      );
      continue;
    }
    hashes[target] = createHash("sha256").update(readFileSync(file)).digest("hex");
  }

  if (failures.length > 0) {
    throw new Error(failures.join("\n"));
  }
  return hashes;
}

/**
 * Validates the model, licence, and legal source files for `root`.
 *
 * Every BASE_RESOURCES file lives under `src-tauri/`; every LEGAL_RESOURCES
 * key is a source path relative to `src-tauri/` (so `../LICENSE` resolves to
 * the repository root). Each must exist as a regular file with mode 644 on
 * POSIX (or readable bits on Windows, whose stat mode does not map to Unix
 * permissions), be readable, and hash as SHA-256. Returns the hashes keyed by
 * resource key under `base` and `legal`.
 */
export function validateAssets(root) {
  const hashes = { base: {}, legal: {} };
  const failures = [];

  const groups = [
    ["base", BASE_RESOURCES],
    ["legal", Object.keys(LEGAL_RESOURCES)],
  ];

  for (const [kind, keys] of groups) {
    for (const key of keys) {
      const file = resolve(root, "src-tauri", key);
      let stats;
      try {
        stats = statSync(file);
      } catch {
        const hint = kind === "base" ? "; fetch it with: bun run model:provide" : "";
        failures.push(`missing ${kind} resource ${key} at ${file}${hint}`);
        continue;
      }
      if (!stats.isFile()) {
        failures.push(`${file} is not a regular file`);
        continue;
      }
      if ((stats.mode & 0o444) === 0) {
        failures.push(`${file} has mode ${modeOf(stats)}; resources must be readable`);
        continue;
      }
      if (process.platform !== "win32" && (stats.mode & 0o777) !== ASSET_MODE) {
        failures.push(
          `${file} has mode ${modeOf(stats)}, expected 644; fix it with: chmod 644 ${file}`,
        );
        continue;
      }
      try {
        accessSync(file, constants.R_OK);
      } catch {
        failures.push(`${file} is not readable by this process; fix it with: chmod 644 ${file}`);
        continue;
      }
      try {
        hashes[kind][key] = createHash("sha256").update(readFileSync(file)).digest("hex");
      } catch (error) {
        failures.push(`could not read ${file}: ${error.message}`);
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(failures.join("\n"));
  }
  return hashes;
}

/** Resolves the repository root from this script's location. */
function repoRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

function readConfig(root, name) {
  const file = join(root, "src-tauri", name);
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`could not read ${file}: ${error.message}`);
  }
}

function resourcesOf(config, file) {
  const resources = config?.bundle?.resources;
  if (resources === undefined) {
    throw new Error(`${file} has no bundle.resources map`);
  }
  return resources;
}

function optionalResourcesOf(config) {
  const resources = config?.bundle?.resources;
  return resources === undefined ? undefined : resources;
}

/** Maps a Node platform name to the desktop provider OS key. */
export function currentOs(platform = process.platform) {
  switch (platform) {
    case "darwin":
      return "macos";
    case "linux":
      return "linux";
    case "win32":
      return "windows";
    default:
      throw new Error(
        `the desktop bundle targets macOS, Linux, and Windows, not "${platform}"`,
      );
  }
}

/** Runs the CLI. Returns the exit code. */
export function main(argv) {
  const flags = new Set(argv);
  const known = new Set(["--check", "--helpers", "--hashes", "--release"]);
  const unknown = [...flags].filter((flag) => !known.has(flag));
  if (unknown.length > 0) {
    process.stderr.write(
      `error: unknown option${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}\nusage: node scripts/agent-resources.mjs [--check [--helpers]] [--hashes] [--release]\n`,
    );
    return 1;
  }
  if (flags.size === 0) {
    process.stderr.write(
      "usage: node scripts/agent-resources.mjs [--check [--helpers]] [--hashes] [--release]\n",
    );
    return 1;
  }
  if (flags.has("--helpers") && !flags.has("--check") && !flags.has("--release")) {
    process.stderr.write("error: --helpers requires --check or --release\n");
    return 1;
  }

  const root = repoRoot();

  try {
    const baseFile = "tauri.conf.json";
    const macosFile = "tauri.macos.conf.json";
    const linuxFile = "tauri.linux.conf.json";
    const windowsFile = "tauri.windows.conf.json";

    const base = resourcesOf(readConfig(root, baseFile), baseFile);
    const macos = resourcesOf(readConfig(root, macosFile), macosFile);
    const linux = resourcesOf(readConfig(root, linuxFile), linuxFile);
    const windows = optionalResourcesOf(readConfig(root, windowsFile));

    const effective = validateConfig({ base, macos, linux, windows });
    process.stdout.write(
      `config OK: ${ALL_BASE_RESOURCES.length} base resources, ${ALL_HELPER_TARGETS.length} macOS helpers, 2 Linux helpers, 0 Windows helpers\n`,
    );

    const os = currentOs();

    if (flags.has("--release")) {
      const assets = validateAssets(root);
      process.stdout.write(
        `assets OK: ${Object.keys(assets.base).length} base and ${Object.keys(assets.legal).length} legal resources exist, have readable mode 644, and hash cleanly\n`,
      );
    }

    if (flags.has("--hashes") || flags.has("--release")) {
      const hashes = validateHelpers(root, os);
      for (const target of requiredHelpers(os)) {
        process.stdout.write(`${hashes[target]} ${target}\n`);
      }
    } else if (flags.has("--helpers")) {
      const hashes = validateHelpers(root, os);
      process.stdout.write(
        `helpers OK: ${Object.keys(hashes).length} ${os} helper${Object.keys(hashes).length === 1 ? "" : "s"} present, mode 700\n`,
      );
    }

    if (flags.has("--release")) {
      const map = effective[os];
      process.stdout.write(`release resources OK: ${Object.keys(map).length} entries for ${os}\n`);
    }

    return 0;
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
