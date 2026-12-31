/**
 * Guard for the bundled voice resources.
 *
 * The Tauri bundle lists the model files by name, and the provider scripts name
 * the files they download. Those lists drifted once: the bundle was renamed from
 * `model.int8.onnx` to `model.onnx` and the Android configuration kept the old
 * name, which only failed at build time on the phone. Neither list is compiled,
 * so nothing caught it.
 *
 * The phone carries only the bundled OCR models for scanned PDFs: composer
 * dictation and voice mode use the OS on-device recogniser, and read-aloud
 * uses the cloud voice or the platform TextToSpeech engine. No speech weights
 * ship in either mobile bundle. This test pins that truth in both directions,
 * so a speech model that creeps back into the APK fails here instead of on a
 * store upload, and a phone that stops shipping the OCR models fails here too.
 *
 * This test does not need the model files on disk.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";

const TAURI = new URL("../../src-tauri/", import.meta.url);

function readJson<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(name, TAURI), "utf8")) as T;
}

function readText(name: string): string {
  return readFileSync(new URL(name, TAURI), "utf8");
}

interface BundleConfig {
  bundle: { resources: string[] | Record<string, string> };
}

/** The 17 model and licence resources every desktop bundle carries. */
const DESKTOP_RESOURCES = [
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
  "models/kokoro/LICENSE.kokoro"
];

/**
 * The resources a phone bundle carries: the runtime's licence and the OCR
 * models for scanned PDFs. No speech recogniser, VAD gate or voice weights,
 * and no licences for files that are not in the archive.
 */
const MOBILE_RESOURCES = [
  "resources/onnxruntime/LICENSE",
  "models/ocr/det.onnx",
  "models/ocr/rec.onnx",
  "models/ocr/en_dict.txt",
  "models/ocr/LICENSE.rapidocr",
  "models/ocr/LICENSE.paddleocr"
];

/**
 * The legal and provenance files every installer carries, and the target
 * path each one gets inside the bundle's resource directory. The source paths
 * are relative to `src-tauri/`, so `../` points at the tracked repository
 * files instead of copying them into `src-tauri/resources/`.
 */
const LEGAL_RESOURCES = [
  ["../LICENSE", "legal/LICENSE"],
  ["../NOTICE", "legal/NOTICE"],
  ["../THIRD_PARTY_NOTICES.md", "legal/THIRD_PARTY_NOTICES.md"],
  ["../UPSTREAM.md", "legal/UPSTREAM.md"],
  ["../docs/data-flows.md", "legal/data-flows.md"]
] as const;
const LEGAL_SOURCES = LEGAL_RESOURCES.map(([source]) => source);

const desktop = readJson<BundleConfig>("tauri.conf.json");
const android = readJson<BundleConfig>("tauri.android.conf.json");
const ios = readJson<BundleConfig>("tauri.ios.conf.json");
const macos = readJson<BundleConfig>("tauri.macos.conf.json");
const linux = readJson<BundleConfig>("tauri.linux.conf.json");
const kokoroProvider = readText("scripts/provide-kokoro-model.sh");
const whisperProvider = readText("scripts/provide-whisper-model.sh");
const ocrProvider = readText("scripts/provide-ocr-model.sh");

/**
 * The resource entries one bundle lists.
 *
 * Tauri accepts both shapes: an array of paths, and an object map of source to
 * target. The base config uses the map so a platform overlay can add helpers
 * without replacing the model list, so this guard reads both instead of
 * pinning one shape and failing the other.
 */
function resourceEntries(config: BundleConfig): string[] {
  const { resources } = config.bundle;
  return Array.isArray(resources) ? resources : Object.keys(resources);
}

/** The source-to-target map a config declares. */
function resourceMap(config: BundleConfig): Record<string, string> {
  const { resources } = config.bundle;
  if (Array.isArray(resources)) throw new Error("expected an object resource map");
  return resources;
}

/** The file names the Kokoro provider writes, keyed by the constant it sets. */
function kokoroProvidedFiles(): Map<string, string> {
  const found = new Map<string, string>();
  for (const [, constant, value] of kokoroProvider.matchAll(
    /^(KOKORO_(?:MODEL|VOICES|TOKENS|LEXICON)_FILE)="([^"]+)"/gm
  )) {
    found.set(value, constant);
  }
  return found;
}

/** The file names the OCR provider writes, keyed by the constant it sets. */
function ocrProvidedFiles(): Map<string, string> {
  const found = new Map<string, string>();
  for (const [, constant, value] of ocrProvider.matchAll(
    /^(OCR_(?:DET|REC|DICT|RAPIDOCR_LICENSE|PADDLEOCR_LICENSE)_FILE)="([^"]+)"/gm
  )) {
    found.set(value, constant);
  }
  return found;
}

/**
 * The file names the desktop dictation provider writes: the recogniser, both
 * licence texts and the gate. Phones ship no speech model. The recogniser's
 * name is a constant in `whisper-model-pins.sh` and the licences are literal
 * path fragments in the provider, so both are read rather than restated here.
 */
function whisperProvidedFiles(): string[] {
  const pins = readText("scripts/whisper-model-pins.sh");
  const name = (text: string, pattern: RegExp): string => {
    const found = pattern.exec(text)?.[1];
    if (found === undefined) throw new Error(`no name matched ${pattern}`);
    return found;
  };
  const licences = new Map<string, string>();
  for (const [, key, file] of whisperProvider.matchAll(
    /^(RUNTIME_LICENSE_PATH|WEIGHTS_LICENSE_PATH|VAD_LICENSE_PATH)="\$\{MODEL_DIR\}\/([^"]+)"/gm
  )) {
    licences.set(key, file);
  }

  const gate = [
    name(whisperProvider, /^VAD_MODEL_FILE="([^"]+)"/m),
    licences.get("VAD_LICENSE_PATH") as string
  ];
  return [
    name(pins, /^WHISPER_MODEL_FILE="([^"]+)"/m),
    licences.get("RUNTIME_LICENSE_PATH") as string,
    licences.get("WEIGHTS_LICENSE_PATH") as string,
    ...gate
  ].sort();
}

/** The resources under `models/`, which is where every model file lives. */
function modelResources(config: BundleConfig): string[] {
  return resourceEntries(config).filter((entry) => entry.startsWith("models/"));
}

test("the base bundle lists exactly the seventeen model and licence resources and five legal documents", () => {
  expect(resourceEntries(desktop).sort()).toEqual([...DESKTOP_RESOURCES, ...LEGAL_SOURCES].sort());
});

test("the macOS overlay keeps every base resource and adds four helpers", () => {
  const entries = resourceEntries(macos);
  for (const key of [...DESKTOP_RESOURCES, ...LEGAL_SOURCES]) {
    expect(entries).toContain(key);
  }
  expect(entries).toHaveLength(DESKTOP_RESOURCES.length + LEGAL_SOURCES.length + 4);
  for (const target of [
    "aarch64-apple-darwin",
    "x86_64-apple-darwin",
    "x86_64-unknown-linux-gnu",
    "aarch64-unknown-linux-gnu"
  ]) {
    expect(entries).toContain(`resources/agent/${target}/cottage-agent`);
  }
});

test("the Linux overlay keeps every base resource and adds two helpers", () => {
  const entries = resourceEntries(linux);
  for (const key of [...DESKTOP_RESOURCES, ...LEGAL_SOURCES]) {
    expect(entries).toContain(key);
  }
  expect(entries).toHaveLength(DESKTOP_RESOURCES.length + LEGAL_SOURCES.length + 2);
  for (const target of ["x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"]) {
    expect(entries).toContain(`resources/agent/${target}/cottage-agent`);
  }
});

test("the Android and iOS bundles list the runtime licence, OCR models, and legal documents", () => {
  expect(resourceEntries(android).sort()).toEqual([...MOBILE_RESOURCES, ...LEGAL_SOURCES].sort());
  expect(resourceEntries(ios).sort()).toEqual([...MOBILE_RESOURCES, ...LEGAL_SOURCES].sort());
});

test("every desktop and mobile bundle maps the legal sources to legal/ targets", () => {
  for (const config of [desktop, macos, linux, android, ios]) {
    const resources = resourceMap(config);
    for (const [source, target] of LEGAL_RESOURCES) {
      expect(resources[source]).toBe(target);
    }
  }
});

test("the Windows overlay inherits the base resources including legal notices", () => {
  const windows = readJson<Partial<BundleConfig>>("tauri.windows.conf.json");
  expect(windows.bundle?.resources).toBeUndefined();
});

test("every bundled legal source exists in the repository and is non-empty", () => {
  for (const [source] of LEGAL_RESOURCES) {
    const file = new URL(source, TAURI);
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).size).toBeGreaterThan(0);
  }
});

test("the legal sources are not duplicated as copies under src-tauri/resources", () => {
  expect(existsSync(new URL("resources/legal", TAURI))).toBe(false);
});

test("the mobile bundles ship no speech or voice model", () => {
  for (const config of [android, ios]) {
    const models = modelResources(config).sort();
    const expected = MOBILE_RESOURCES.filter((entry) => entry.startsWith("models/")).sort();
    expect(models).toEqual(expected);
    expect(models.some((entry) => entry.includes("ggml"))).toBe(false);
    expect(models.some((entry) => entry.includes("kokoro"))).toBe(false);
  }
});

test("the desktop bundle still ships the recogniser and the voice", () => {
  const entries = resourceEntries(desktop);
  expect(entries).toContain("models/ggml-base-q5_1.bin");
  expect(entries).toContain("models/kokoro/model.onnx");
});

test("the Android bundle ships only the OCR models", () => {
  expect(modelResources(android).sort()).toEqual(
    [
      "models/ocr/det.onnx",
      "models/ocr/rec.onnx",
      "models/ocr/en_dict.txt",
      "models/ocr/LICENSE.rapidocr",
      "models/ocr/LICENSE.paddleocr"
    ].sort()
  );
});

test("the desktop dictation provider still writes every file the bundle lists", () => {
  const provided = whisperProvidedFiles();
  expect(provided).toEqual([
    "LICENSE.openai-whisper",
    "LICENSE.silero-vad",
    "LICENSE.whisper.cpp",
    "ggml-base-q5_1.bin",
    "ggml-silero-v5.1.2.bin"
  ]);
  for (const name of provided) {
    expect(modelResources(desktop)).toContain(`models/${name}`);
  }
});

test("every listed Kokoro file is one the provider script writes", () => {
  const provided = kokoroProvidedFiles();
  expect(provided.size).toBe(4);

  const licences = ["LICENSE.sherpa-onnx-model", "LICENSE.kokoro"];
  for (const entry of modelResources(desktop)) {
    if (!entry.startsWith("models/kokoro/")) continue;
    const name = entry.slice("models/kokoro/".length);
    if (licences.includes(name)) continue;
    expect(provided.has(name)).toBe(true);
  }
});

test("every listed OCR file is one the provider script writes", () => {
  const provided = ocrProvidedFiles();
  expect(provided.size).toBe(5);

  for (const entry of modelResources(desktop)) {
    if (!entry.startsWith("models/ocr/")) continue;
    expect(provided.has(entry.slice("models/ocr/".length))).toBe(true);
  }
});

test("every file the OCR provider writes is listed in every native bundle", () => {
  for (const name of ocrProvidedFiles().keys()) {
    for (const config of [desktop, android, ios]) {
      expect(modelResources(config)).toContain(`models/ocr/${name}`);
    }
  }
});

test("every file the Kokoro provider writes is listed in the desktop bundle", () => {
  for (const name of kokoroProvidedFiles().keys()) {
    expect(modelResources(desktop)).toContain(`models/kokoro/${name}`);
  }
});

test("the Android docs and the Android bundle agree on what ships", () => {
  // The docs name the files a phone carries. A resource added or removed in
  // one place and not the other leaves the docs claiming a model the APK does
  // not contain, which is exactly the drift this file exists to stop.
  const voice = readText("../docs/voice.md");
  const input = readText("../docs/voice-input.md");

  for (const doc of [voice, input]) {
    expect(doc).not.toContain("sherpa-stt");
    expect(doc).not.toContain("zipformer");
  }
  const section = /^### What ships on Android$([\s\S]*?)^- \*\*/m.exec(voice)?.[1];
  if (section === undefined) throw new Error("docs/voice.md has no Android section");

  const documented = [...section.matchAll(/^\| `([^`]+)`/gm)].map((match) => match[1]);
  const shipped = modelResources(android).map((entry) => entry.slice("models/".length));
  expect(documented.sort()).toEqual(shipped.sort());
  expect(documented).toEqual([
    "ocr/LICENSE.paddleocr",
    "ocr/LICENSE.rapidocr",
    "ocr/det.onnx",
    "ocr/en_dict.txt",
    "ocr/rec.onnx"
  ]);
});
