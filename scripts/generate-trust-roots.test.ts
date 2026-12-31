import { afterAll, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  DEV_TRUST_ROOTS_PATH,
  FIXTURE_KEYS_PATH,
  TRUST_ROOTS_ENV,
  TRUST_ROOTS_RS_PATH,
  TRUST_ROOTS_TS_PATH,
  TrustRootsError,
  generateTrustRoots,
  parseTrustRootsText,
  readFixtureRootIndex,
  resolveTrustRoots
} from "./generate-trust-roots.ts";
import { parseStrictJson } from "../src/m1/coreProxy/strictJson.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const PUBLISHED_DEV_ROOT_ID = "release-root-dev-2026-01";
const PUBLISHED_DEV_ROOT_PUBLIC_KEY = "JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0";
const PUBLISHED_DEV_ROOT_SEED = "QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8";
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "trust-roots-"));
  tempDirs.push(dir);
  for (const relative of [DEV_TRUST_ROOTS_PATH, FIXTURE_KEYS_PATH]) {
    const target = join(dir, relative);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(REPO_ROOT, relative), target);
  }
  return dir;
}

function freshPublicKey(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  return der.subarray(der.length - 32).toString("base64url");
}

function fingerprint(publicKey: string): string {
  return createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex");
}

function writeOwnerFile(dir: string, name: string, document: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(document));
  return path;
}

function rootsDocument(roots: readonly { id: string; public_key: string }[]): unknown {
  return { version: 1, roots };
}

function fixtureRoots(): { id: string; public_key: string }[] {
  const fixture = JSON.parse(readFileSync(join(REPO_ROOT, FIXTURE_KEYS_PATH), "utf8")) as {
    roots: { id: string; public_key: string }[];
  };
  return fixture.roots;
}

function expectTrustRootsError(action: () => unknown, pattern: RegExp): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TrustRootsError);
  expect((caught as Error).message).toMatch(pattern);
}

describe("release trust-root generator selection", () => {
  test("debug/test build without an owner path selects the committed dev root", () => {
    const repoRoot = makeTempRepo();
    const result = generateTrustRoots({ repoRoot, release: false, env: {}, write: true });
    expect(result.releaseBuild).toBe(false);
    expect(result.source).toBe("dev");
    expect(result.roots).toEqual([
      {
        id: PUBLISHED_DEV_ROOT_ID,
        public_key: PUBLISHED_DEV_ROOT_PUBLIC_KEY,
        fingerprint_sha256: fingerprint(PUBLISHED_DEV_ROOT_PUBLIC_KEY)
      }
    ]);
    expect(existsSync(join(repoRoot, TRUST_ROOTS_TS_PATH))).toBe(true);
    expect(existsSync(join(repoRoot, TRUST_ROOTS_RS_PATH))).toBe(true);
    expect(result.ts).toContain("export const TRUST_ROOTS_RELEASE_BUILD = false;");
    expect(result.ts).toContain('export const TRUST_ROOTS_SOURCE = "dev" as const;');
    expect(result.ts).toContain(result.roots[0]!.id);
    expect(result.ts).toContain(result.roots[0]!.public_key);
    expect(result.rs).toContain("pub const TRUST_ROOTS_RELEASE_BUILD: bool = false;");
    expect(result.rs).toContain('pub const TRUST_ROOTS_SOURCE: &str = "dev";');
    expect(result.rs).toContain(`("${result.roots[0]!.id}", "${result.roots[0]!.public_key}")`);

    // Repeated generation is byte-for-byte deterministic.
    const again = generateTrustRoots({ repoRoot, release: false, env: {}, write: false });
    expect(again.ts).toBe(result.ts);
    expect(again.rs).toBe(result.rs);
    expect(readFileSync(join(repoRoot, TRUST_ROOTS_TS_PATH), "utf8")).toBe(result.ts);
    expect(readFileSync(join(repoRoot, TRUST_ROOTS_RS_PATH), "utf8")).toBe(result.rs);

    // No fixture private seed is emitted.
    const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_KEYS_PATH), "utf8")) as {
      roots: { seed_b64url: string }[];
    };
    for (const root of fixture.roots) {
      expect(result.ts).not.toContain(root.seed_b64url);
      expect(result.rs).not.toContain(root.seed_b64url);
    }
  });

  test("release build requires an explicit owner path and rejects the committed dev roots", () => {
    const repoRoot = makeTempRepo();
    expectTrustRootsError(
      () => resolveTrustRoots({ repoRoot, release: true, env: {} }),
      new RegExp(TRUST_ROOTS_ENV)
    );
    expectTrustRootsError(
      () => resolveTrustRoots({ repoRoot, release: true, env: { [TRUST_ROOTS_ENV]: "  " } }),
      new RegExp(TRUST_ROOTS_ENV)
    );
    expectTrustRootsError(
      () =>
        resolveTrustRoots({
          repoRoot,
          release: true,
          env: { [TRUST_ROOTS_ENV]: join(repoRoot, DEV_TRUST_ROOTS_PATH) }
        }),
      /fixture root id/
    );
  });

  test("release build selects a validated owner file deterministically", () => {
    const repoRoot = makeTempRepo();
    const ownerPath = writeOwnerFile(
      repoRoot,
      "owner-roots.json",
      rootsDocument([
        { id: "release-root-2026-01", public_key: freshPublicKey() },
        { id: "release-root-2026-02", public_key: freshPublicKey() }
      ])
    );
    const result = generateTrustRoots({
      repoRoot,
      release: true,
      env: { [TRUST_ROOTS_ENV]: ownerPath },
      write: true
    });
    expect(result.releaseBuild).toBe(true);
    expect(result.source).toBe("owner");
    expect(result.inputPath).toBe(ownerPath);
    expect(result.roots.map((root) => root.id)).toEqual([
      "release-root-2026-01",
      "release-root-2026-02"
    ]);
    expect(result.ts).toContain("export const TRUST_ROOTS_RELEASE_BUILD = true;");
    expect(result.ts).toContain('export const TRUST_ROOTS_SOURCE = "owner" as const;');
    expect(result.rs).toContain("pub const TRUST_ROOTS_RELEASE_BUILD: bool = true;");
    expect(result.rs).toContain('pub const TRUST_ROOTS_SOURCE: &str = "owner";');
    expect(result.ts).not.toContain(ownerPath);
    expect(result.rs).not.toContain(ownerPath);
    const again = generateTrustRoots({
      repoRoot,
      release: true,
      env: { [TRUST_ROOTS_ENV]: ownerPath },
      write: false
    });
    expect(again.ts).toBe(result.ts);
    expect(again.rs).toBe(result.rs);
  });

  test("debug/test build also accepts an explicit owner file with no fixtures", () => {
    const repoRoot = makeTempRepo();
    const ownerPath = writeOwnerFile(
      repoRoot,
      "owner-roots.json",
      rootsDocument([{ id: "release-root-2026-01", public_key: freshPublicKey() }])
    );
    const result = resolveTrustRoots({
      repoRoot,
      release: false,
      env: { [TRUST_ROOTS_ENV]: ownerPath }
    });
    expect(result.releaseBuild).toBe(false);
    expect(result.source).toBe("owner");
    expect(result.roots).toHaveLength(1);
  });

  test("rejects duplicate root IDs, duplicate root keys, and malformed input", () => {
    const key = freshPublicKey();
    expectTrustRootsError(
      () =>
        parseTrustRootsText(
          JSON.stringify(
            rootsDocument([
              { id: "release-root-2026-01", public_key: key },
              { id: "release-root-2026-01", public_key: freshPublicKey() }
            ])
          ),
          "owner trust roots"
        ),
      /duplicate root id/
    );
    expectTrustRootsError(
      () =>
        parseTrustRootsText(
          JSON.stringify(
            rootsDocument([
              { id: "release-root-2026-01", public_key: key },
              { id: "release-root-2026-02", public_key: key }
            ])
          ),
          "owner trust roots"
        ),
      /duplicate root public key/
    );

    const zeroKey = Buffer.alloc(32).toString("base64url");
    const malformed: [string, RegExp][] = [
      ["not json", /invalid JSON/],
      ["[]", /JSON object/],
      [JSON.stringify({ version: 2, roots: [{ id: "release-root-2026-01", public_key: key }] }), /version must be 1/],
      [JSON.stringify({ version: 1, roots: [] }), /non-empty array/],
      [
        JSON.stringify({ version: 1, extra: true, roots: [{ id: "release-root-2026-01", public_key: key }] }),
        /unknown field/
      ],
      [
        `${JSON.stringify({ version: 1, roots: [{ id: "release-root-2026-01", public_key: key }] })} trailing`,
        /trailing|invalid JSON/i
      ],
      [
        JSON.stringify({ version: 1, roots: [{ id: "Release-Root", public_key: key }] }),
        /id must match/
      ],
      [
        JSON.stringify({ version: 1, roots: [{ id: "release-root-2026-01", public_key: key, extra: 1 }] }),
        /unknown field/
      ],
      [
        JSON.stringify({ version: 1, roots: [{ id: "release-root-2026-01", public_key: key.replace(/.$/, "") }] }),
        /43 characters|canonical base64url/
      ],
      [
        JSON.stringify({ version: 1, roots: [{ id: "release-root-2026-01", public_key: `${key}=` }] }),
        /43 characters|canonical base64url/
      ],
      [
        JSON.stringify({ version: 1, roots: [{ id: "release-root-2026-01", public_key: zeroKey }] }),
        /all zero/
      ],
      [
        // Duplicate JSON keys are rejected before JSON.parse can keep the last value.
        `{"version":1,"version":1,"roots":[{"id":"release-root-2026-01","public_key":"${key}"}]}`,
        /duplicate key/
      ],
      [
        `{"version":1,"roots":[{"id":"release-root-2026-01","public_key":"${key}","public_key":"${key}"}]}`,
        /duplicate key/
      ]
    ];
    for (const [text, pattern] of malformed) {
      expectTrustRootsError(() => parseTrustRootsText(text, "owner trust roots"), pattern);
    }

    // A non-canonical base64url with non-zero trailing bits is rejected.
    const canonical = Buffer.from(key, "base64url");
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const lastIndex = alphabet.indexOf(key[key.length - 1]!);
    const nonCanonical =
      key.slice(0, -1) + alphabet[(lastIndex & 0x3c) | 1];
    expect(Buffer.from(nonCanonical, "base64url").equals(canonical)).toBe(true);
    expectTrustRootsError(
      () =>
        parseTrustRootsText(
          JSON.stringify({ version: 1, roots: [{ id: "release-root-2026-01", public_key: nonCanonical }] }),
          "owner trust roots"
        ),
      /canonical base64url/
    );
  });

  test("rejects fixture root IDs and fixture public-key fingerprints in owner input and release mode", () => {
    const repoRoot = makeTempRepo();
    const [fixtureRoot] = fixtureRoots();
    expect(fixtureRoot).toBeDefined();
    expect(fingerprint(fixtureRoot!.public_key)).toMatch(/^[0-9a-f]{64}$/);
    expect(readFixtureRootIndex(repoRoot).ids.has(fixtureRoot!.id)).toBe(true);
    expect(readFixtureRootIndex(repoRoot).fingerprints.has(fingerprint(fixtureRoot!.public_key))).toBe(true);

    const fixtureIdPath = writeOwnerFile(
      repoRoot,
      "fixture-id.json",
      rootsDocument([{ id: fixtureRoot!.id, public_key: freshPublicKey() }])
    );
    expectTrustRootsError(
      () => resolveTrustRoots({ repoRoot, release: true, env: { [TRUST_ROOTS_ENV]: fixtureIdPath } }),
      /fixture root id/
    );

    const fixtureKeyPath = writeOwnerFile(
      repoRoot,
      "fixture-key.json",
      rootsDocument([{ id: "release-root-2026-01", public_key: fixtureRoot!.public_key }])
    );
    expectTrustRootsError(
      () => resolveTrustRoots({ repoRoot, release: true, env: { [TRUST_ROOTS_ENV]: fixtureKeyPath } }),
      /fixture public-key fingerprint/
    );
    expectTrustRootsError(
      () => resolveTrustRoots({ repoRoot, release: false, env: { [TRUST_ROOTS_ENV]: fixtureKeyPath } }),
      /fixture public-key fingerprint/
    );

    // Every fixture root is rejected by ID in release mode.
    for (const root of fixtureRoots()) {
      const path = writeOwnerFile(
        repoRoot,
        `fixture-${root.id}.json`,
        rootsDocument([{ id: root.id, public_key: freshPublicKey() }])
      );
      expectTrustRootsError(
        () => resolveTrustRoots({ repoRoot, release: true, env: { [TRUST_ROOTS_ENV]: path } }),
        /fixture root id/
      );
    }

    // Tampered fixture fingerprint metadata fails closed.
    const tampered = JSON.parse(readFileSync(join(repoRoot, FIXTURE_KEYS_PATH), "utf8")) as {
      roots: { public_key_fingerprint_sha256: string }[];
    };
    tampered.roots[0]!.public_key_fingerprint_sha256 = "0".repeat(64);
    writeFileSync(join(repoRoot, FIXTURE_KEYS_PATH), JSON.stringify(tampered));
    expectTrustRootsError(() => readFixtureRootIndex(repoRoot), /fingerprint does not match/);
  });
});

describe("shared release-trust vectors shape lint", () => {
  const vectorText = readFileSync(join(REPO_ROOT, "services/core-proxy/spec/release-trust-vectors.json"), "utf8");
  const vectors = parseStrictJson(vectorText) as {
    version: number;
    domain_prefixes: { certificate: string; policy: string };
    failure_classes: string[];
    shared_error_codes: string[];
    trust_roots: { version: number; roots: { id: string; public_key: string }[] };
    fixture_root_ids: string[];
    fixture_public_key_fingerprints: string[];
    valid: Record<string, unknown>[];
    invalid: Record<string, unknown>[];
  };

  test("has exact domain prefixes, documented failure classes, and unique vector IDs", () => {
    expect(vectors.version).toBe(1);
    expect(vectors.domain_prefixes).toEqual({
      certificate: "cottage-core-release-key-v1\u0000",
      policy: "cottage-core-release-policy-v1\u0000"
    });
    expect(vectors.shared_error_codes).toEqual([
      "release-missing",
      "release-untrusted",
      "release-mismatch",
      "release-downgrade",
      "release-conflict",
      "release-migration-required",
      "release-storage"
    ]);
    const all = [...vectors.valid, ...vectors.invalid];
    const ids = all.map((vector) => vector.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(vectors.valid.length).toBeGreaterThanOrEqual(8);
    expect(vectors.invalid.length).toBeGreaterThanOrEqual(30);

    const used = new Set(
      vectors.invalid.map((vector) => (vector.expected as { failure_class: string }).failure_class)
    );
    expect([...used].sort()).toEqual([...vectors.failure_classes].sort());
  });

  test("fixtures and trust roots record only public keys and known fingerprints", () => {
    const fixtureText = readFileSync(join(REPO_ROOT, FIXTURE_KEYS_PATH), "utf8");
    const fixture = parseStrictJson(fixtureText) as {
      non_production: boolean;
      roots: {
        id: string;
        role?: string;
        seed_b64url: string;
        public_key: string;
        public_key_fingerprint_sha256: string;
      }[];
      release_keys: { key_id: string; public_key: string; public_key_fingerprint_sha256: string }[];
    };
    expect(fixture.non_production).toBe(true);
    const fixtureIds = new Set<string>();
    const fixtureFingerprints = new Set<string>();
    for (const key of [...fixture.roots, ...fixture.release_keys]) {
      const id = "id" in key ? key.id : key.key_id;
      fixtureIds.add(id);
      fixtureFingerprints.add(fingerprint(key.public_key));
      expect(key.public_key_fingerprint_sha256).toBe(fingerprint(key.public_key));
    }
    expect(vectors.fixture_root_ids).toEqual(fixture.roots.map((root) => root.id));
    expect(new Set(vectors.fixture_public_key_fingerprints)).toEqual(fixtureFingerprints);

    expect(vectors.trust_roots.version).toBe(1);
    expect(vectors.trust_roots.roots).toHaveLength(2);
    expect(new Set(vectors.trust_roots.roots.map((root) => root.id)).size).toBe(2);
    expect(new Set(vectors.trust_roots.roots.map((root) => root.public_key)).size).toBe(2);
    expect(vectors.trust_roots.roots.every((root) => fixtureIds.has(root.id))).toBe(true);
    expect(vectors.fixture_root_ids).toContain(PUBLISHED_DEV_ROOT_ID);

    // The canonical dev root is the existing published test root from
    // spec/vectors/dev-attestation.json, not a newly invented root.
    const published = parseStrictJson(
      readFileSync(join(REPO_ROOT, "services/core-proxy/spec/vectors/dev-attestation.json"), "utf8")
    ) as { root_seed_b64url: string; root_public_key_b64: string };
    expect(published.root_public_key_b64).toBe(PUBLISHED_DEV_ROOT_PUBLIC_KEY);
    expect(published.root_seed_b64url).toBe(PUBLISHED_DEV_ROOT_SEED);
    const canonicalFixtureRoot = fixture.roots.find((root) => root.id === PUBLISHED_DEV_ROOT_ID);
    expect(canonicalFixtureRoot).toBeDefined();
    expect(canonicalFixtureRoot!.public_key).toBe(PUBLISHED_DEV_ROOT_PUBLIC_KEY);
    expect(canonicalFixtureRoot!.seed_b64url).toBe(PUBLISHED_DEV_ROOT_SEED);
    expect(canonicalFixtureRoot!.public_key_fingerprint_sha256).toBe(
      fingerprint(PUBLISHED_DEV_ROOT_PUBLIC_KEY)
    );
    expect(canonicalFixtureRoot!.role).toBe("published_dev_root_test_only");
    for (const root of fixture.roots.filter((entry) => entry.id !== PUBLISHED_DEV_ROOT_ID)) {
      expect(root.role).toMatch(/^test_only_(rotation_root_never_dev|untrusted_negative_root)$/);
    }
    expect(vectors.fixture_root_ids).not.toContain("dev-release-root-2026-01");
    expect(vectors.fixture_root_ids).not.toContain("dev-release-root-2026-02");
    expect(fixtureText).not.toContain("dev-release-root-2026-01");
    expect(fixtureText).not.toContain("Xqg18FlVVIrREhJTsl8jIX-2bobLfRfqnYyL2MeOxt4");
    expect(vectorText).not.toContain("dev-release-root-2026-01");
    expect(vectorText).not.toContain("dev-release-root-2026-02");
    expect(vectorText).not.toContain("Xqg18FlVVIrREhJTsl8jIX-2bobLfRfqnYyL2MeOxt4");

    const devRoots = parseTrustRootsText(
      readFileSync(join(REPO_ROOT, DEV_TRUST_ROOTS_PATH), "utf8"),
      "dev trust roots"
    );
    expect(devRoots).toHaveLength(1);
    expect(devRoots[0]!.id).toBe(PUBLISHED_DEV_ROOT_ID);
    expect(devRoots[0]!.public_key).toBe(PUBLISHED_DEV_ROOT_PUBLIC_KEY);
    expect(devRoots[0]!.fingerprint_sha256).toBe(fingerprint(PUBLISHED_DEV_ROOT_PUBLIC_KEY));
    expect(devRoots[0]!.public_key).toBe(vectors.trust_roots.roots[0]!.public_key);
  });

  test("rotation fixture root has a valid pinned vector and an unpinned rejection", () => {
    const rotationRootID = "release-root-fixture-rotation-2026-02";
    expect(vectors.trust_roots.roots.map((root) => root.id)).toEqual([
      "release-root-dev-2026-01",
      rotationRootID
    ]);

    const validRotation = vectors.valid.find(
      (vector) => vector.id === "valid-two-pinned-roots-rotation"
    ) as
      | {
          bundle_raw: string;
          expected: {
            result: string;
            release: { root_id: string; key_id: string; sequence: string };
            floor: { sequence: string; policy_sha256: string };
          };
          trust_roots?: unknown;
        }
      | undefined;
    expect(validRotation).toBeDefined();
    // Accepts under the default two-root pin set (canonical dev root + rotation fixture).
    expect(validRotation!.trust_roots).toBeUndefined();
    const rotationBundle = parseStrictJson(validRotation!.bundle_raw) as {
      root_id: string;
      certificate: string;
    };
    expect(rotationBundle.root_id).toBe(rotationRootID);
    const rotationCertificate = parseStrictJson(
      Buffer.from(rotationBundle.certificate, "base64url").toString("utf8")
    ) as { root_id: string; key_id: string };
    expect(rotationCertificate.root_id).toBe(rotationRootID);
    expect(rotationCertificate.key_id).toBe("core-example-rotation-01-a");
    expect(validRotation!.expected.result).toBe("admit");
    expect(validRotation!.expected.release.root_id).toBe(rotationRootID);
    expect(validRotation!.expected.release.key_id).toBe("core-example-rotation-01-a");
    expect(validRotation!.expected.release.sequence).toBe("41");
    expect(validRotation!.expected.floor.sequence).toBe("41");

    const unpinned = vectors.invalid.find((vector) => vector.id === "invalid-rotation-root-unpinned") as
      | {
          bundle_raw: string;
          trust_roots: { version: number; roots: { id: string; public_key: string }[] };
          expected: { result: string; failure_class: string; code: string };
        }
      | undefined;
    expect(unpinned).toBeDefined();
    // Rejects the same chain when only the canonical dev root is pinned.
    expect(unpinned!.trust_roots.roots.map((root) => root.id)).toEqual([
      "release-root-dev-2026-01"
    ]);
    const unpinnedBundle = parseStrictJson(unpinned!.bundle_raw) as {
      root_id: string;
      certificate: string;
    };
    expect(unpinnedBundle.root_id).toBe(rotationRootID);
    const unpinnedCertificate = parseStrictJson(
      Buffer.from(unpinnedBundle.certificate, "base64url").toString("utf8")
    ) as { root_id: string };
    expect(unpinnedCertificate.root_id).toBe(rotationRootID);
    expect(unpinned!.expected).toEqual({
      result: "reject",
      failure_class: "untrusted-root",
      code: "release-untrusted"
    });
  });

  test("numeric WHATWG-ambiguous host vectors are rejected as bad origins", () => {
    const expectedIds = [
      "invalid-origin-numeric-hex-shorthand",
      "invalid-origin-numeric-leading-zero-ipv4",
      "invalid-origin-numeric-dns-last-label",
      "invalid-origin-numeric-integer",
      "invalid-origin-numeric-hex-integer",
      "invalid-origin-numeric-short-ipv4",
      "invalid-origin-numeric-hex-last-label"
    ];
    for (const id of expectedIds) {
      const vector = vectors.invalid.find((entry) => entry.id === id);
      expect(vector).toBeDefined();
      expect((vector!.expected as { failure_class: string }).failure_class).toBe("bad-origin");
      expect((vector!.expected as { code: string }).code).toBe("release-untrusted");
    }
  });

  test("valid vectors cover the required positive scenarios with consistent identity and floor", () => {
    const ids = vectors.valid.map((vector) => vector.id);
    for (const required of [
      "valid-first-use",
      "valid-roll-two-entries",
      "valid-repeat-identical-policy",
      "valid-disjoint-sequential-certificates",
      "valid-min-sequence-endpoint",
      "valid-max-sequence-endpoint",
      "valid-two-pinned-roots",
      "valid-two-pinned-roots-rotation",
      "valid-legacy-migration-old-new-entries"
    ]) {
      expect(ids).toContain(required);
    }
    const sequence = /^[1-9][0-9]{0,15}$/;
    for (const vector of vectors.valid) {
      expect(vector.kind).toBe("admission");
      expect(vector.mode).toBe("test");
      expect(typeof vector.description).toBe("string");
      expect(typeof vector.bundle_raw).toBe("string");
      expect(Buffer.byteLength(vector.bundle_raw as string)).toBeLessThanOrEqual(16384);
      const parsedBundle = parseStrictJson(vector.bundle_raw as string) as Record<string, unknown>;
      expect(Object.keys(parsedBundle).sort()).toEqual(
        ["certificate", "certificate_signature", "policy", "policy_signature", "root_id", "version"].sort()
      );
      // Every valid bundle except the explicit rotation-vector case uses the
      // canonical published dev root; the rotation vector uses the second
      // pinned fixture root. No valid fixture uses an invented or removed root.
      const expectedRootID =
        vector.id === "valid-two-pinned-roots-rotation"
          ? "release-root-fixture-rotation-2026-02"
          : PUBLISHED_DEV_ROOT_ID;
      expect(parsedBundle.root_id).toBe(expectedRootID);
      const decodedCertificate = parseStrictJson(
        Buffer.from(parsedBundle.certificate as string, "base64url").toString("utf8")
      ) as { root_id: string };
      expect(decodedCertificate.root_id).toBe(expectedRootID);
      const quote = vector.quote as { origin: string; pcrs: Record<string, string> };
      expect(typeof quote.origin).toBe("string");
      expect(Object.keys(quote.pcrs)).toEqual(["0", "1", "2"]);
      for (const pcr of Object.values(quote.pcrs)) expect(pcr).toMatch(/^[0-9a-f]{96}$/);
      const expected = vector.expected as {
        result: string;
        release: {
          origin: string;
          sequence: string;
          release_id: string;
          key_id: string;
          root_id: string;
          policy_sha256: string;
        };
        floor: { version: number; sequence: string; policy_sha256: string };
        matched_release_id: string;
      };
      expect(expected.result).toBe("admit");
      expect(expected.release.sequence).toMatch(sequence);
      expect(expected.release.policy_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(expected.release.origin).toBe(quote.origin);
      expect(expected.floor).toEqual({
        version: 1,
        sequence: expected.release.sequence,
        policy_sha256: expected.release.policy_sha256
      });
      expect(expected.matched_release_id).toBe(expected.release.release_id);
      if (vector.prior_floor !== null) {
        const prior = vector.prior_floor as { sequence: string; policy_sha256: string };
        expect(prior.sequence).toMatch(sequence);
        expect(prior.policy_sha256).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });

  test("invalid vectors document one failure class and valid rejection context", () => {
    const known = new Set(vectors.failure_classes);
    const codes = new Set(vectors.shared_error_codes);
    for (const vector of vectors.invalid) {
      expect(typeof vector.id).toBe("string");
      expect(typeof vector.description).toBe("string");
      const expected = vector.expected as { result: string; failure_class: string; code?: string };
      expect(expected.result).toBe("reject");
      expect(known.has(expected.failure_class)).toBe(true);
      if (expected.code !== undefined) expect(codes.has(expected.code)).toBe(true);

      if (vector.kind === "certification") {
        expect(vector.id).toBe("invalid-overlapping-certificate-range");
        expect(expected.failure_class).toBe("overlapping-certificate-range");
        const cert = vector.certification as Record<string, string>;
        expect(cert.origin).toBe("https://core.example");
        expect(BigInt(cert.min_sequence!)).toBeLessThanOrEqual(BigInt(cert.prior_max_sequence!));
        continue;
      }

      expect(vector.kind).toBe("admission");
      expect(vector.mode).toBe(
        expected.failure_class === "fixture-root-in-release-mode" ? "release" : "test"
      );
      expect(typeof vector.bundle_raw).toBe("string");
      const size = Buffer.byteLength(vector.bundle_raw as string);
      if (expected.failure_class === "oversized-bundle") expect(size).toBeGreaterThan(16384);
      else expect(size).toBeLessThanOrEqual(16384);
      const quote = vector.quote as { origin: string; pcrs: Record<string, string> } | undefined;
      expect(quote).toBeDefined();
      expect(Object.keys(quote!.pcrs)).toEqual(["0", "1", "2"]);
      if (vector.prior_floor !== null) {
        const prior = vector.prior_floor as { sequence: string; policy_sha256: string };
        expect(prior.sequence).toMatch(/^[1-9][0-9]{0,15}$/);
        expect(prior.policy_sha256).toMatch(/^[0-9a-f]{64}$/);
      }
      expect(vector.trust_roots === undefined || typeof vector.trust_roots === "object").toBe(true);
    }
  });
});
