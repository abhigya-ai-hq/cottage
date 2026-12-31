import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  ALL_BASE_RESOURCES,
  BASE_RESOURCES,
  LEGAL_RESOURCES,
  currentOs,
  helperResourceKey,
  mergeResources,
  requiredHelpers,
  validateAssets,
  validateConfig,
  validateHelpers,
  type ResourceMap,
} from "./agent-resources.mjs";

/**
 * Fixtures for the agent resource checker.
 *
 * The checker guards two things a Tauri overlay can silently break: an array
 * resource map that replaces the base assets, and a bundle that ships
 * without the helpers its OS needs. `bun test` is rooted at `src/`, so the
 * package script runs this file by path.
 */

function baseMap() {
  return {
    ...Object.fromEntries(BASE_RESOURCES.map((key) => [key, key])),
    ...LEGAL_RESOURCES,
  };
}

function macosMap() {
  const map = baseMap();
  for (const target of requiredHelpers("macos")) {
    map[helperResourceKey(target)] = helperResourceKey(target);
  }
  return map;
}

function linuxMap() {
  const map = baseMap();
  for (const target of requiredHelpers("linux")) {
    map[helperResourceKey(target)] = helperResourceKey(target);
  }
  return map;
}

function tempRepo(): string {
  return mkdtempSync(join(tmpdir(), "cottage-agent-resources-"));
}

function writeHelper(root: string, target: string, mode: number): string {
  const dir = join(root, "src-tauri", "resources", "agent", target);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "cottage-agent");
  writeFileSync(file, `helper:${target}`);
  chmodSync(file, mode);
  return file;
}

function assetEntries(): Array<[string, string]> {
  return [
    ...BASE_RESOURCES.map((key): [string, string] => [key, `base:${key}`]),
    ...Object.keys(LEGAL_RESOURCES).map((key): [string, string] => [key, `legal:${key}`]),
  ];
}

function writeAssets(root: string): void {
  for (const [key, content] of assetEntries()) {
    const file = join(root, "src-tauri", key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    chmodSync(file, 0o644);
  }
}

describe("mergeResources", () => {
  test("keeps every base entry when a platform adds helpers", () => {
    const merged = mergeResources(baseMap(), {
      [helperResourceKey("aarch64-apple-darwin")]: helperResourceKey("aarch64-apple-darwin"),
    });

    for (const key of ALL_BASE_RESOURCES) {
      expect(merged[key]).toBe(baseMap()[key]);
    }
    expect(merged[helperResourceKey("aarch64-apple-darwin")]).toBe(
      helperResourceKey("aarch64-apple-darwin"),
    );
    expect(Object.keys(merged)).toHaveLength(ALL_BASE_RESOURCES.length + 1);
  });

  test("rejects array resources", () => {
    expect(() => mergeResources(baseMap(), [...ALL_BASE_RESOURCES])).toThrow(/is an array/);
    expect(() => mergeResources([...ALL_BASE_RESOURCES], baseMap())).toThrow(/is an array/);
  });
});

describe("validateConfig", () => {
  test("accepts the shipped maps and inherits base entries for Windows", () => {
    const effective = validateConfig({ base: baseMap(), macos: macosMap(), linux: linuxMap() });

    expect(Object.keys(effective.macos)).toHaveLength(ALL_BASE_RESOURCES.length + 4);
    expect(Object.keys(effective.linux)).toHaveLength(ALL_BASE_RESOURCES.length + 2);
    expect(Object.keys(effective.windows)).toHaveLength(ALL_BASE_RESOURCES.length);
    expect(effective.windows).toEqual(effective.base);
  });

  test("the shipped config files validate with 22 base, 26 macOS, 24 Linux, and 22 Windows entries", () => {
    const read = (name: string): ResourceMap => {
      const file = new URL(`../src-tauri/${name}`, import.meta.url);
      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        bundle: { resources: ResourceMap };
      };
      return parsed.bundle.resources;
    };
    const windowsFile = new URL("../src-tauri/tauri.windows.conf.json", import.meta.url);
    const windowsConfig = JSON.parse(readFileSync(windowsFile, "utf8")) as {
      bundle?: { resources?: ResourceMap };
    };

    const effective = validateConfig({
      base: read("tauri.conf.json"),
      macos: read("tauri.macos.conf.json"),
      linux: read("tauri.linux.conf.json"),
      windows: windowsConfig.bundle?.resources,
    });

    expect(Object.keys(effective.base)).toHaveLength(22);
    expect(Object.keys(effective.macos)).toHaveLength(26);
    expect(Object.keys(effective.linux)).toHaveLength(24);
    expect(Object.keys(effective.windows)).toHaveLength(22);
    expect(effective.windows).toEqual(effective.base);
  });

  test("accepts a partial Windows overlay and inherits omitted base entries", () => {
    const effective = validateConfig({
      base: baseMap(),
      macos: macosMap(),
      linux: linuxMap(),
      windows: { [BASE_RESOURCES[0]]: BASE_RESOURCES[0] }
    });

    expect(Object.keys(effective.windows)).toHaveLength(ALL_BASE_RESOURCES.length);
    expect(effective.windows).toEqual(effective.base);
  });

  test("rejects a Windows overlay that changes a base target", () => {
    const windows = baseMap();
    windows["models/kokoro/model.onnx"] = "models/kokoro/model-renamed.onnx";

    expect(() =>
      validateConfig({ base: baseMap(), macos: macosMap(), linux: linuxMap(), windows })
    ).toThrow(/tauri\.windows\.conf\.json.*must stay identical/);
  });

  test("rejects an unknown Windows helper target when no helper is defined", () => {
    const windows = {
      ...baseMap(),
      "resources/agent/x86_64-pc-windows-msvc/cottage-agent":
        "resources/agent/x86_64-pc-windows-msvc/cottage-agent"
    };

    expect(() =>
      validateConfig({ base: baseMap(), macos: macosMap(), linux: linuxMap(), windows })
    ).toThrow(/unknown helper target "x86_64-pc-windows-msvc"/);
  });

  test("fails when a base key is missing", () => {
    const base = baseMap();
    delete base[ALL_BASE_RESOURCES[0]];

    expect(() => validateConfig({ base, macos: macosMap(), linux: linuxMap() })).toThrow(
      /missing 1 base entry/,
    );
  });

  test("fails when a platform drops a base key", () => {
    const macos = macosMap();
    delete macos["models/kokoro/model.onnx"];

    expect(() => validateConfig({ base: baseMap(), macos, linux: linuxMap() })).toThrow(
      /tauri\.macos\.conf\.json bundle\.resources drops 1 base entry: models\/kokoro\/model\.onnx/,
    );
  });

  test("fails when a platform changes a base target", () => {
    const linux = linuxMap();
    linux["models/kokoro/model.onnx"] = "models/kokoro/model-renamed.onnx";

    expect(() => validateConfig({ base: baseMap(), macos: macosMap(), linux })).toThrow(
      /must stay identical/,
    );
  });

  test("fails when a required helper key is missing", () => {
    const macos = macosMap();
    delete macos[helperResourceKey("x86_64-unknown-linux-gnu")];

    expect(() => validateConfig({ base: baseMap(), macos, linux: linuxMap() })).toThrow(
      /missing the macos helper resources\/agent\/x86_64-unknown-linux-gnu\/cottage-agent/,
    );
  });

  test("fails on an unknown helper target", () => {
    const linux = linuxMap();
    linux["resources/agent/x86_64-pc-windows-msvc/cottage-agent"] =
      "resources/agent/x86_64-pc-windows-msvc/cottage-agent";

    expect(() => validateConfig({ base: baseMap(), macos: macosMap(), linux })).toThrow(
      /unknown helper target "x86_64-pc-windows-msvc"/,
    );
  });

  test("fails on a helper entry that is not a helper path", () => {
    const linux = linuxMap();
    linux["resources/agent/notes.txt"] = "resources/agent/notes.txt";

    expect(() => validateConfig({ base: baseMap(), macos: macosMap(), linux })).toThrow(
      /is not a helper path/,
    );
  });
});

describe("requiredHelpers", () => {
  test("macOS carries four helpers", () => {
    expect(requiredHelpers("macos")).toHaveLength(4);
    expect(requiredHelpers("macos")).toContain("aarch64-apple-darwin");
    expect(requiredHelpers("macos")).toContain("x86_64-apple-darwin");
  });

  test("Linux carries two helpers", () => {
    expect(requiredHelpers("linux")).toHaveLength(2);
    expect(requiredHelpers("linux")).not.toContain("aarch64-apple-darwin");
  });

  test("Windows requires no helpers, including the win32 platform alias", () => {
    expect(requiredHelpers("windows")).toEqual([]);
    expect(requiredHelpers("win32")).toEqual([]);
  });

  test("rejects an unknown OS", () => {
    expect(() => requiredHelpers("solaris")).toThrow(/unknown OS/);
  });
});

describe("currentOs", () => {
  test("maps platform names to provider OS keys", () => {
    expect(currentOs("darwin")).toBe("macos");
    expect(currentOs("linux")).toBe("linux");
    expect(currentOs("win32")).toBe("windows");
    expect(() => currentOs("aix")).toThrow(/macOS, Linux, and Windows/);
  });
});

describe("validateHelpers", () => {
  test("hashes every helper for the OS", () => {
    const root = tempRepo();
    try {
      for (const target of requiredHelpers("linux")) {
        writeHelper(root, target, 0o700);
      }

      const hashes = validateHelpers(root, "linux");
      expect(Object.keys(hashes).sort()).toEqual([...requiredHelpers("linux")].sort());
      for (const hash of Object.values(hashes)) {
        expect(hash).toMatch(/^[0-9a-f]{64}$/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails when a helper is missing", () => {
    const root = tempRepo();
    try {
      writeHelper(root, "aarch64-apple-darwin", 0o700);

      expect(() => validateHelpers(root, "macos")).toThrow(
        /missing helper .*x86_64-unknown-linux-gnu\/cottage-agent/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails when a helper mode is not 700", () => {
    const root = tempRepo();
    try {
      for (const target of requiredHelpers("linux")) {
        writeHelper(root, target, 0o755);
      }

      expect(() => validateHelpers(root, "linux")).toThrow(/has mode 755, expected 700/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails when a helper is not executable", () => {
    const root = tempRepo();
    try {
      for (const target of requiredHelpers("linux")) {
        writeHelper(root, target, 0o600);
      }

      expect(() => validateHelpers(root, "linux")).toThrow(/is not executable/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails when the helper path is a directory", () => {
    const root = tempRepo();
    try {
      for (const target of requiredHelpers("linux")) {
        const dir = join(root, "src-tauri", "resources", "agent", target, "cottage-agent");
        mkdirSync(dir, { recursive: true });
      }

      expect(() => validateHelpers(root, "linux")).toThrow(/is not a regular file/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Windows helpers are not required", () => {
    const root = tempRepo();
    try {
      expect(validateHelpers(root, "windows")).toEqual({});
      expect(validateHelpers(root, "win32")).toEqual({});
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("validateAssets", () => {
  test("hashes every base and legal source file", () => {
    const root = tempRepo();
    try {
      writeAssets(root);

      const hashes = validateAssets(root);
      expect(Object.keys(hashes.base).sort()).toEqual([...BASE_RESOURCES].sort());
      expect(Object.keys(hashes.legal).sort()).toEqual(Object.keys(LEGAL_RESOURCES).sort());
      for (const [key, content] of assetEntries()) {
        const group = key in LEGAL_RESOURCES ? hashes.legal : hashes.base;
        expect(group[key]).toBe(createHash("sha256").update(content).digest("hex"));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails when a base resource is missing", () => {
    const root = tempRepo();
    try {
      writeAssets(root);
      rmSync(join(root, "src-tauri", BASE_RESOURCES[1]));

      expect(() => validateAssets(root)).toThrow(
        new RegExp(`missing base resource ${BASE_RESOURCES[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*model:provide`)
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails when a legal source is missing", () => {
    const root = tempRepo();
    try {
      writeAssets(root);
      rmSync(join(root, "src-tauri", "../NOTICE"));

      expect(() => validateAssets(root)).toThrow(/missing legal resource \.\.\/NOTICE/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails when a resource is not a regular file", () => {
    const root = tempRepo();
    try {
      writeAssets(root);
      const file = join(root, "src-tauri", BASE_RESOURCES[0]);
      rmSync(file);
      mkdirSync(file);

      expect(() => validateAssets(root)).toThrow(/is not a regular file/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails when a resource has the wrong mode", () => {
    if (process.platform === "win32") return;
    const root = tempRepo();
    try {
      writeAssets(root);
      const file = join(root, "src-tauri", "../LICENSE");
      chmodSync(file, 0o600);

      expect(() => validateAssets(root)).toThrow(/has mode 600, expected 644/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
