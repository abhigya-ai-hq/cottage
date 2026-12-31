import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const PACKAGE_PATH = resolve(REPO_ROOT, "package.json");
const CLIENT_WORKFLOW_PATH = resolve(REPO_ROOT, ".github/workflows/release-client.yml");
const PROXY_WORKFLOW_PATH = resolve(REPO_ROOT, ".github/workflows/release-proxy.yml");

const trustRootsSecret = ["COTTAGE", "TRUST", "ROOTS", "B64"].join("_");
const trustRootsFileEnv = ["COTTAGE", "TRUST", "ROOTS", "FILE"].join("_");
const releaseBuildEnv = ["COTTAGE", "RELEASE", "BUILD"].join("_");
const measurementManifestSecret = ["COTTAGE", "MEASUREMENT", "MANIFEST", "B64"].join("_");

const deletedPaths = [
  ["scripts", `${["client", "pins"].join("-")}.ts`].join("/"),
  ["scripts", `${["check", "client", "pins"].join("-")}.ts`].join("/"),
  ["scripts", `${["generate", "client", "pins"].join("-")}.ts`].join("/"),
  ["src/m1/coreProxy", `${["pinned", "Manifest"].join("")}.generated.ts`].join("/"),
  ["services/core-proxy/scripts", `${["lib", "release", "pin"].join("-")}.sh`].join("/"),
  ["services/core-proxy/scripts", `${["prepare", "release", "pin"].join("-")}.sh`].join("/"),
  ["services/core-proxy/scripts", `${["verify", "release", "pin"].join("-")}.sh`].join("/"),
  ["services/core-proxy/scripts", `${["test", "release", "pin", "guards"].join("-")}.sh`].join("/"),
  ["scripts/release", `${["stage", "client", "release", "pin"].join("-")}.sh`].join("/")
];

const forbiddenTokens = [
  ["client", "pins"].join("-"),
  ["pinned", "Manifest"].join(""),
  ["lib", "release", "pin"].join("-"),
  ["prepare", "release", "pin"].join("-"),
  ["verify", "release", "pin"].join("-"),
  ["test", "release", "pin", "guards"].join("-"),
  ["stage", "client", "release", "pin"].join("-"),
  ["pins", "generate"].join(":"),
  ["pins", "check"].join(":"),
  ["COTTAGE", "NITRO", "MANIFEST"].join("_"),
  ["COTTAGE", "RELEASE", "PUBLIC", "KEY"].join("_"),
  ["COTTAGE", "RELEASE", "ALLOW", "PIN"].join("_"),
  ["signed", "client", "pin"].join("-"),
  ["pin", "artifact"].join("-")
];

function read(path: string): string {
  return readFileSync(path, "utf8");
}

function listRepoFiles(): string[] {
  const result = Bun.spawnSync(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: REPO_ROOT }
  );
  expect(result.exitCode).toBe(0);
  return result.stdout
    .toString()
    .split("\0")
    .filter((path) => path.length > 0 && existsSync(resolve(REPO_ROOT, path)));
}

describe("release pipeline cleanup guards", () => {
  test("package scripts carry no deleted pin scripts and keep trust-root generation wired", () => {
    const pkg = JSON.parse(read(PACKAGE_PATH)) as { scripts: Record<string, string> };
    const scripts = pkg.scripts;
    for (const token of forbiddenTokens) {
      expect(JSON.stringify(scripts)).not.toContain(token);
    }
    expect(scripts[["pins", "generate"].join(":")]).toBeUndefined();
    expect(scripts[["pins", "check"].join(":")]).toBeUndefined();

    for (const name of [
      "dev",
      "build",
      "build:fast",
      "trust-roots:generate",
      "typecheck",
      "test",
      "test:coverage",
      "storybook",
      "build-storybook"
    ]) {
      expect(scripts[name]).toBeDefined();
      if (name === "trust-roots:generate") {
        expect(scripts[name]).toContain("scripts/generate-trust-roots.ts");
      } else {
        expect(scripts[name]).toContain("trust-roots:generate");
      }
    }
    expect(scripts.build).toContain("tsc -b");
    expect(scripts.build).toContain("vite build");

    const tauri = JSON.parse(read(resolve(REPO_ROOT, "src-tauri/tauri.conf.json"))) as {
      build: { beforeBuildCommand: string; beforeDevCommand: string };
    };
    expect(tauri.build.beforeBuildCommand).toContain("bun run build");
    expect(tauri.build.beforeDevCommand).toContain("bun dev");
  });

  test("client release workflow stages owner trust roots and never the old manifest pin", () => {
    const workflow = read(CLIENT_WORKFLOW_PATH);
    expect(workflow).toContain(`secrets.${trustRootsSecret}`);
    expect(workflow).toContain("scripts/release/stage-client-trust-roots.ts");
    expect(workflow).toContain(trustRootsFileEnv);
    expect(workflow).toContain(`steps.stage_trust_roots.outputs.path`);
    expect(workflow).toContain(`${releaseBuildEnv}: "1"`);
    expect(workflow).toContain("bun run trust-roots:generate");
    expect(workflow).not.toContain("nitro-manifest");
    expect(workflow).not.toContain("signed Nitro");
    expect(workflow).not.toContain("release-public-key");
    expect(workflow).not.toContain("stage-client-release");

    for (const token of forbiddenTokens) {
      expect(workflow).not.toContain(token);
    }

    const buildSteps = [...workflow.matchAll(/bunx tauri build\b/g)];
    expect(buildSteps.length).toBe(2);
    for (const match of buildSteps) {
      const buildIndex = match.index ?? -1;
      expect(buildIndex).toBeGreaterThan(0);
      const stageIndex = workflow.lastIndexOf(
        "- name: Stage owner release trust roots",
        buildIndex
      );
      expect(stageIndex).toBeGreaterThan(0);
      const segment = workflow.slice(stageIndex, buildIndex);
      expect(segment).toContain("bun scripts/release/stage-client-trust-roots.ts");
      expect(segment).toContain("bun run trust-roots:generate");
      expect(segment).toContain(`${releaseBuildEnv}: "1"`);
      expect(segment).toContain(
        `${trustRootsFileEnv}: \${{ steps.stage_trust_roots.outputs.path }}`
      );
      const testIndex = workflow.lastIndexOf("- name: Test", stageIndex);
      expect(testIndex).toBeGreaterThan(0);
      expect(testIndex).toBeLessThan(stageIndex);
    }
    expect([...workflow.matchAll(/Stage owner release trust roots/g)].length).toBe(2);
  });

  test("proxy release workflow stays measurement-only and wires marker rejection", () => {
    const workflow = read(PROXY_WORKFLOW_PATH);
    expect(workflow).toContain(`secrets.${measurementManifestSecret}`);
    expect(workflow).toContain("measurement-manifest.json");
    expect(workflow).toContain("scripts/check-measurement-build-input.sh");
    expect(workflow).not.toContain("go run ./measurements/tool inspect");
    expect(workflow).toContain("scripts/verify-release-images.sh");
    expect(workflow).toContain("not a client trust anchor");
    expect(workflow).not.toContain("nitro-manifest");
    expect(workflow).not.toContain("release-public-key.hex");
    expect(workflow).not.toContain("signed Nitro manifest");
    for (const token of forbiddenTokens) {
      expect(workflow).not.toContain(token);
    }
  });

  test("deleted scripts and old pin inputs have no repository references", () => {
    const files = listRepoFiles();
    for (const deletedPath of deletedPaths) {
      expect(existsSync(resolve(REPO_ROOT, deletedPath))).toBe(false);
      expect(files).not.toContain(deletedPath);
    }
    const findings: string[] = [];
    for (const relative of files) {
      const bytes = readFileSync(resolve(REPO_ROOT, relative));
      if (bytes.includes(0)) continue;
      const text = bytes.toString("utf8");
      const pathHit = forbiddenTokens.find((token) => relative.includes(token));
      if (pathHit) findings.push(`${relative}: path contains ${pathHit}`);
      for (const token of forbiddenTokens) {
        if (text.includes(token)) findings.push(`${relative}: contains ${token}`);
      }
    }
    expect(findings).toEqual([]);
  });

  test("remaining measurement fixture names are confined to measurement-only tooling/docs", () => {
    const manifestSidecar = ["nitro-manifest", "sig", "json"].join(".");
    const publicKeyFixture = ["release-public-key", "hex"].join(".");
    const fixtureTokens = [manifestSidecar, publicKeyFixture];
    const allowedPrefixes = [
      "services/core-proxy/measurements/",
      "services/core-proxy/scripts/sign-manifest.sh",
      "services/core-proxy/scripts/verify-manifest.sh",
      "services/core-proxy/README.md",
      "src-tauri/src/core_proxy/attestation.rs",
      "src/m1/coreProxy/attestation.test.ts"
    ];
    const offenders: string[] = [];
    for (const relative of listRepoFiles()) {
      const bytes = readFileSync(resolve(REPO_ROOT, relative));
      if (bytes.includes(0)) continue;
      const text = bytes.toString("utf8");
      if (!fixtureTokens.some((token) => relative.includes(token) || text.includes(token)))
        continue;
      if (relative === "scripts/release/release-pipeline-guards.test.ts") continue;
      if (!allowedPrefixes.some((prefix) => relative === prefix || relative.startsWith(prefix))) {
        offenders.push(relative);
      }
    }
    expect(offenders).toEqual([]);

    const measurementsDoc = read(resolve(REPO_ROOT, "services/core-proxy/measurements/README.md"));
    expect(measurementsDoc).toContain("not a client trust anchor");
    expect(measurementsDoc).toMatch(/not\*\* a required client\s+or proxy release pin/);
    expect(measurementsDoc).toContain("COTTAGE_MEASUREMENT_MANIFEST_B64");
    expect(measurementsDoc).toContain(trustRootsFileEnv);
    expect(measurementsDoc).toContain("check-measurement-build-input.sh");
    const testVectorsDoc = read(
      resolve(REPO_ROOT, "services/core-proxy/measurements/test-vectors/README.md")
    );
    expect(testVectorsDoc).toContain("not client trust anchors");
    expect(testVectorsDoc).toContain("accept this public test-vector key");
    const checkRelease = read(resolve(REPO_ROOT, "services/core-proxy/scripts/check-release.sh"));
    expect(checkRelease).not.toContain(["lib", "release", "pin"].join("-"));
    expect(checkRelease).toContain("docs/release-trust.md");
  });
});
