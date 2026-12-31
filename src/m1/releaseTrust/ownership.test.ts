import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dir, "../../..");
const TMP_PREFIX = "cottage-release-ownership-";

function allJsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...allJsFiles(path));
    else if (/\.(?:m?js)$/.test(name)) out.push(path);
  }
  return out;
}

function buildBundle(tauri: boolean): string {
  const outDir = mkdtempSync(join(tmpdir(), TMP_PREFIX));
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.COTTAGE_RELEASE_BUILD;
  if (tauri) env.TAURI_ENV_PLATFORM = "darwin";
  else delete env.TAURI_ENV_PLATFORM;
  try {
    const result = spawnSync("bun", ["run", "build:fast", "--", "--outDir", outDir], {
      cwd: root,
      env,
      encoding: "utf8"
    });
    expect(result.status).toBe(0);
    return allJsFiles(outDir)
      .map((path) => readFileSync(path, "utf8"))
      .join("\n");
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

test("Tauri build omits IndexedDB admission and browser build omits native admission", () => {
  const tauriBundle = buildBundle(true);
  expect(tauriBundle).toContain("release_floor_admit");
  expect(tauriBundle).not.toContain("cottage-release-trust-v1");
  expect(tauriBundle).not.toContain("IndexedDB is unavailable");

  const browserBundle = buildBundle(false);
  expect(browserBundle).toContain("cottage-release-trust-v1");
  expect(browserBundle).toContain("IndexedDB is unavailable");
  expect(browserBundle).not.toContain("release_floor_admit");
}, 120_000);
