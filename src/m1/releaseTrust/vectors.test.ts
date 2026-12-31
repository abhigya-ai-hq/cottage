import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  canonicalOrigin,
  evaluateAdmission,
  fetchReleaseBundle,
  parseFloorRecord,
  type FloorRecord,
  type ReleaseRoot
} from "./verify";
import { ReleaseTrustError } from "../coreProxy/errors";

type Vector = {
  readonly id: string;
  readonly kind: string;
  readonly mode: string;
  readonly bundle_raw: string;
  readonly quote: { origin: string; pcrs: { "0": string; "1": string; "2": string } };
  readonly prior_floor: FloorRecord | null;
  readonly legacy?: { pending_digests: string[] } | null;
  readonly trust_roots?: { version: number; roots: ReleaseRoot[] } | null;
  readonly expected: {
    readonly result: string;
    readonly code?: string;
    readonly floor?: FloorRecord;
    readonly release?: Record<string, string>;
    readonly matched_release_id?: string;
    readonly legacy_matches?: unknown;
  };
};

const vectors = JSON.parse(
  readFileSync(
    new URL("../../../services/core-proxy/spec/release-trust-vectors.json", import.meta.url),
    "utf8"
  )
) as {
  readonly trust_roots: { readonly roots: readonly ReleaseRoot[] };
  readonly valid: readonly Vector[];
  readonly invalid: readonly Vector[];
};

const encoder = new TextEncoder();

test("valid shared vectors admit and match expected floor, release, and legacy encodings", () => {
  for (const vector of vectors.valid) {
    const roots = (vector.trust_roots ?? vectors.trust_roots).roots;
    const outcome = evaluateAdmission({
      bundleBytes: encoder.encode(vector.bundle_raw),
      roots,
      quote: vector.quote,
      priorFloor: vector.prior_floor,
      pendingDigests: vector.legacy?.pending_digests ?? [],
      releaseBuild: vector.mode === "release"
    });
    expect(outcome.result).toBe("admit");
    expect(outcome.floor).toEqual(vector.expected.floor!);
    expect(outcome.release).toEqual(vector.expected.release as never);
    expect(outcome.matched_release_id).toBe(vector.expected.matched_release_id!);
    if (vector.expected.legacy_matches !== undefined) {
      expect(outcome.legacy_matches).toEqual(vector.expected.legacy_matches as never);
    }
  }
});

test("invalid shared admission vectors fail with the declared shared error code", () => {
  for (const vector of vectors.invalid) {
    if (vector.kind !== "admission") continue;
    const roots = (vector.trust_roots ?? vectors.trust_roots).roots;
    let caught: unknown;
    try {
      evaluateAdmission({
        bundleBytes: encoder.encode(vector.bundle_raw),
        roots,
        quote: vector.quote,
        priorFloor: vector.prior_floor,
        pendingDigests: vector.legacy?.pending_digests ?? [],
        releaseBuild: vector.mode === "release"
      });
    } catch (error) {
      caught = error;
    }
    expect(caught, vector.id).toBeInstanceOf(ReleaseTrustError);
    expect((caught as ReleaseTrustError).code, vector.id).toBe(vector.expected.code as never);
  }
});

test("canonical origins accept documented forms and reject ambiguous or non-canonical forms", () => {
  for (const origin of [
    "https://core.example",
    "https://core.example:8443",
    "http://127.0.0.1:8080",
    "https://[2001:db8::1]:8443"
  ]) {
    expect(canonicalOrigin(origin), origin).toBe(origin);
  }
  for (const origin of [
    "https://Core.example",
    "HTTPS://core.example",
    "https://core.example/",
    "https://core.example/path",
    "https://core.example.",
    "https://user@core.example",
    "https://core.example:443",
    "http://core.example:80",
    "https://core.example%2e",
    "https://core.example?x=1",
    "https://0x7f.1",
    "https://127.000.0.1",
    "https://foo.123",
    "https://2130706433",
    "https://0x7f000001",
    "https://127.1",
    "https://foo.0x1"
  ]) {
    expect(canonicalOrigin(origin), origin).toBeNull();
  }
});

test("floor records require exact canonical fields", () => {
  const good = { version: 1, sequence: "41", policy_sha256: "ab".repeat(32) };
  expect(parseFloorRecord(good)).toEqual(good as never);
  expect(parseFloorRecord({ ...good, extra: true })).toBeNull();
  expect(parseFloorRecord({ ...good, sequence: "041" })).toBeNull();
  expect(parseFloorRecord({ ...good, version: 2 })).toBeNull();
  expect(parseFloorRecord("raw")).toBeNull();
});

test("bundle fetch rejects redirects, oversized bodies, and missing release data", async () => {
  const ok = encoder.encode("{}");
  const response = (body: Uint8Array, init: ResponseInit = { status: 200 }) =>
    new Response(body.slice().buffer, init);
  const origin = "https://core.example";
  const fetchOk = async () => response(ok);
  expect(await fetchReleaseBundle(fetchOk, origin)).toEqual(ok);

  await expect(
    fetchReleaseBundle(async () => {
      const res = response(ok);
      Object.defineProperty(res, "redirected", { value: true });
      return res;
    }, origin)
  ).rejects.toMatchObject({ code: "release-missing" });
  await expect(
    fetchReleaseBundle(async () => response(new Uint8Array(16385)), origin)
  ).rejects.toMatchObject({ code: "release-missing" });
  await expect(
    fetchReleaseBundle(async () => response(new Uint8Array(0), { status: 503 }), origin)
  ).rejects.toMatchObject({ code: "release-missing" });
  let seen: RequestInit | undefined;
  await fetchReleaseBundle(async (_input, init) => {
    seen = init;
    return response(ok);
  }, origin);
  expect(seen?.cache).toBe("no-store");
  expect(seen?.redirect).toBe("error");
});
