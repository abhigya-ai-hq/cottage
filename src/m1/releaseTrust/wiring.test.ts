import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { splitLegacyPinsForProxy, writeTrustPin } from "../trustPin";
import { initialTrustState, trustReleaseLabel, trustSurface } from "../trustStatus";

const root = resolve(import.meta.dir, "../../..");

test("every JS build, test, and Storybook script generates trust roots first", () => {
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  for (const name of [
    "dev",
    "build",
    "build:fast",
    "typecheck",
    "test",
    "storybook",
    "build-storybook"
  ]) {
    expect(pkg.scripts[name]).toStartWith("bun run trust-roots:generate && ");
  }
});

test("a clean checkout generates ignored trust-root outputs, and release without an owner file fails closed", () => {
  const tsPath = resolve(root, "src/m1/releaseTrust/trustRoots.generated.ts");
  const rsPath = resolve(root, "src-tauri/src/core_proxy/trust_roots.generated.rs");
  rmSync(tsPath, { force: true });
  rmSync(rsPath, { force: true });
  expect(existsSync(tsPath)).toBe(false);

  const generated = spawnSync("bun", ["scripts/generate-trust-roots.ts"], {
    cwd: root,
    encoding: "utf8"
  });
  expect(generated.status).toBe(0);
  expect(existsSync(tsPath)).toBe(true);
  expect(existsSync(rsPath)).toBe(true);

  const env: NodeJS.ProcessEnv = { ...process.env, COTTAGE_RELEASE_BUILD: "1" };
  delete env.COTTAGE_TRUST_ROOTS_FILE;
  const release = spawnSync("bun", ["scripts/generate-trust-roots.ts", "--release"], {
    cwd: root,
    env,
    encoding: "utf8"
  });
  expect(release.status).not.toBe(0);
  expect(release.stderr).toContain("COTTAGE_TRUST_ROOTS_FILE");

  const releaseBuild = spawnSync("bun", ["run", "build"], {
    cwd: root,
    env,
    encoding: "utf8"
  });
  expect(releaseBuild.status).not.toBe(0);
  expect(`${releaseBuild.stdout}${releaseBuild.stderr}`).toContain("COTTAGE_TRUST_ROOTS_FILE");
});

test("legacy browser pins split core records from unrelated host pins", () => {
  const values = new Map<string, string>();
  const storage = {
    get length() {
      return values.size;
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    }
  };
  const now = new Date("2026-12-01T00:00:00.000Z");
  writeTrustPin(storage, "core.example", "aa".repeat(32), now);
  writeTrustPin(storage, "router.example.test", "bb".repeat(32), now);
  expect(splitLegacyPinsForProxy(storage, "https://core.example/release")).toEqual({
    kind: "ok",
    core: [
      {
        host: "core.example",
        pin: { digest: "aa".repeat(32), acceptedAt: now.toISOString() }
      }
    ],
    unrelated: [
      {
        host: "router.example.test",
        pin: { digest: "bb".repeat(32), acceptedAt: now.toISOString() }
      }
    ]
  });
  expect(splitLegacyPinsForProxy(null, "https://core.example")).toEqual({ kind: "unreadable" });
});

test("verified release identity is shown in the trust surface and label", () => {
  const release = {
    origin: "https://core.example",
    sequence: "41",
    release_id: "core-2026-12-a",
    key_id: "core-example-2026-01-a",
    root_id: "release-root-2026-01",
    policy_sha256: "cc".repeat(32)
  };
  const trust = {
    ...initialTrustState,
    status: "verified" as const,
    digestTrust: "match" as const,
    summary: {
      verified: true,
      steps: [],
      freshness: { state: "fresh" as const, label: "Fresh" },
      cryptoMaterial: [],
      release
    }
  };
  expect(trustReleaseLabel(trust)).toBe("Release 41 · core-2026-12-a · https://core.example");
  const surface = trustSurface(trust);
  expect(surface.blocked).toBe(false);
  expect(surface.body).toContain("Release 41 (core-2026-12-a)");
  expect(surface.firstUse).toBe(false);
});
