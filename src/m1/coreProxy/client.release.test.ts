import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { IDBFactory } from "fake-indexeddb";
import { CoreProxyClient } from "./client";
import { buildReleaseFailureReport } from "./attestation";
import { RELEASE_ERROR_CODES, ReleaseTrustError } from "./errors";
import type { ReleasePolicyContext } from "./attestation";
import type { VerificationReport, VerifiedAttestation } from "./types";
import { releaseErrorCodeOf } from "../releaseTrust/verify";
import { RELEASE_DB_NAME, RELEASE_STORE_NAME } from "../releaseTrust/admission";

type Vector = {
  readonly id: string;
  readonly bundle_raw: string;
  readonly quote: {
    readonly origin: string;
    readonly pcrs: { "0": string; "1": string; "2": string };
  };
  readonly expected: { readonly release: Record<string, string> };
};
const doc = JSON.parse(
  readFileSync(
    new URL("../../../services/core-proxy/spec/release-trust-vectors.json", import.meta.url),
    "utf8"
  )
) as { readonly valid: readonly Vector[] };
const byId = (id: string) => doc.valid.find((vector) => vector.id === id)!;
const encoder = new TextEncoder();

const originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
function setGlobalIndexedDB(value: unknown): void {
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, writable: true, value });
}
function restoreGlobalIndexedDB(): void {
  if (originalIndexedDB === undefined) {
    delete (globalThis as { indexedDB?: unknown }).indexedDB;
  } else {
    Object.defineProperty(globalThis, "indexedDB", originalIndexedDB);
  }
}

function reportFor(policy: ReleasePolicyContext, rawText: string): VerificationReport {
  const pcrs =
    rawText === "new"
      ? { "0": "d3".repeat(48), "1": "e4".repeat(48), "2": "f5".repeat(48) }
      : { "0": "a0".repeat(48), "1": "b1".repeat(48), "2": "c2".repeat(48) };
  const entry = policy.entries.find(
    (candidate) =>
      candidate.pcrs["0"] === pcrs["0"] &&
      candidate.pcrs["1"] === pcrs["1"] &&
      candidate.pcrs["2"] === pcrs["2"]
  );
  if (entry === undefined) {
    throw new ReleaseTrustError(
      "quote PCR tuple matches no release policy entry",
      "release-mismatch"
    );
  }
  const json = {
    schema_version: 1,
    steps: [
      { layer: "envelope", status: "passed" },
      { layer: "provenance", status: "passed" },
      { layer: "quote", status: "passed" },
      { layer: "policy", status: "passed" }
    ],
    verified_facts: {
      code_digest: "ab".repeat(32),
      code_measurement: { platform: "nitro", pcr0: pcrs["0"], pcr1: pcrs["1"], pcr2: pcrs["2"] },
      enclave_measurement: {
        platform: "nitro",
        pcr0: pcrs["0"],
        pcr1: pcrs["1"],
        pcr2: pcrs["2"]
      },
      crypto_material: [{ id: "tls", format: "test", data: "cd".repeat(32) }],
      freshness_expires_at: "2099-01-01T00:00:00.000Z",
      release: {
        origin: policy.origin,
        sequence: policy.sequence,
        release_id: entry.release_id,
        key_id: policy.release.key_id,
        root_id: policy.release.root_id,
        policy_sha256: policy.policy_sha256
      }
    },
    metadata: {
      verified_at: "2026-12-01T00:00:00.000Z",
      verifier: { name: "confide-core-proxy", version: "1" },
      host: "core.example"
    }
  };
  return {
    metadata: {
      verifiedAt: json.metadata.verified_at,
      host: "core.example",
      verifier: json.metadata.verifier
    },
    toJSON: () => json
  } as VerificationReport;
}

function wireClient(options: { bundles: () => string; quote: () => "old" | "new" }): {
  client: CoreProxyClient;
  bundleGets: () => number;
} {
  let bundleGets = 0;
  const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    );
    if (url.pathname === "/release/v1/bundle") {
      bundleGets += 1;
      return new Response(encoder.encode(options.bundles()));
    }
    throw new Error(`unexpected fetch ${url.toString()}`);
  };
  const client = new CoreProxyClient({
    proxyUrl: "https://core.example/",
    fetchImpl,
    legacyStorage: null,
    now: () => Date.parse("2026-12-01T00:00:00.000Z")
  });
  const privateClient = client as unknown as {
    fetchAttestationRaw: () => Promise<{ text: string; nonce: Uint8Array }>;
    classifyQuote: () => Promise<"nitro">;
    fetchQuoteForAdmission: (origin: string) => Promise<{
      origin: string;
      pcrs: { "0": string; "1": string; "2": string };
    }>;
    verifyRaw: (
      raw: { text: string; nonce: Uint8Array },
      policy?: ReleasePolicyContext
    ) => Promise<VerifiedAttestation>;
  };
  privateClient.fetchAttestationRaw = async () => ({
    text: options.quote(),
    nonce: new Uint8Array(32)
  });
  privateClient.classifyQuote = async () => "nitro";
  privateClient.fetchQuoteForAdmission = async (origin) => ({
    origin,
    pcrs:
      options.quote() === "new"
        ? { "0": "d3".repeat(48), "1": "e4".repeat(48), "2": "f5".repeat(48) }
        : { "0": "a0".repeat(48), "1": "b1".repeat(48), "2": "c2".repeat(48) }
  });
  privateClient.verifyRaw = async (raw, policy) => {
    if (policy === undefined) throw new Error("expected nitro policy");
    const report = reportFor(policy, raw.text);
    return {
      mode: "nitro",
      sessionId: new Uint8Array(16),
      sessionPublicKey: new Uint8Array(32),
      expiresAt: 4102444800,
      documentExpiresAt: 4102444800,
      measurement: "core-release",
      pcr0: "a0".repeat(48),
      pcr1: "b1".repeat(48),
      pcr2: "c2".repeat(48),
      report
    };
  };
  return { client, bundleGets: () => bundleGets };
}

async function storedFloor(factory: IDBFactory): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const request = factory.open(RELEASE_DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(RELEASE_STORE_NAME)) {
        request.result.createObjectStore(RELEASE_STORE_NAME);
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(RELEASE_STORE_NAME, "readonly");
      const get = tx.objectStore(RELEASE_STORE_NAME).get("https://core.example");
      get.onsuccess = () => {
        db.close();
        resolve(typeof get.result === "string" ? get.result : null);
      };
      get.onerror = () => {
        db.close();
        reject(get.error);
      };
    };
    request.onerror = () => reject(request.error);
  });
}

test("browser CoreProxyClient uses global indexedDB without an injected factory and rotates on a fresh quote", async () => {
  const factory = new IDBFactory();
  setGlobalIndexedDB(factory);
  try {
    const first = byId("valid-first-use");
    const roll = byId("valid-roll-two-entries");
    let bundle = first.bundle_raw;
    let quote: "old" | "new" = "old";
    const { client, bundleGets } = wireClient({
      bundles: () => bundle,
      quote: () => quote
    });

    const initial = await client.ensureVerified();
    expect(initial.toJSON().verified_facts?.release).toMatchObject({
      origin: "https://core.example",
      sequence: "41",
      release_id: "core-2026-11-a"
    });
    expect(JSON.parse((await storedFloor(factory))!)).toMatchObject({
      version: 1,
      sequence: "41"
    });

    // The next request gets a fresh quote from the new entry while the
    // session still pins policy 41; the owner re-admits the current roll.
    bundle = roll.bundle_raw;
    quote = "new";
    const rotated = await client.ensureVerified();
    expect(rotated.toJSON().verified_facts?.release).toMatchObject({
      origin: "https://core.example",
      sequence: "42",
      release_id: "core-2026-12-a"
    });
    expect(JSON.parse((await storedFloor(factory))!)).toMatchObject({
      version: 1,
      sequence: "42"
    });
    expect(bundleGets()).toBe(2);
  } finally {
    restoreGlobalIndexedDB();
  }
});

test("browser CoreProxyClient bounds re-admission on quote/policy mismatch and emits release_error", async () => {
  const factory = new IDBFactory();
  setGlobalIndexedDB(factory);
  try {
    const first = byId("valid-first-use");
    const { client, bundleGets } = wireClient({
      bundles: () => first.bundle_raw,
      quote: () => "new"
    });
    let caught: unknown;
    try {
      await client.ensureVerified();
    } catch (error) {
      caught = error;
    }
    expect(releaseErrorCodeOf(caught)).toBe("release-mismatch");
    expect(bundleGets()).toBe(3);
    expect(client.currentVerification()?.toJSON().verified_facts?.release_error).toBe(
      "release-mismatch"
    );
    expect(client.currentVerification()?.toJSON().verified_facts?.release).toBeUndefined();
  } finally {
    restoreGlobalIndexedDB();
  }
});

test("browser CoreProxyClient fails closed with release-storage when global IDB is absent or corrupt", async () => {
  setGlobalIndexedDB(undefined);
  try {
    const vector = byId("valid-first-use");
    const { client } = wireClient({
      bundles: () => vector.bundle_raw,
      quote: () => "old"
    });
    let caught: unknown;
    try {
      await client.ensureVerified();
    } catch (error) {
      caught = error;
    }
    expect(releaseErrorCodeOf(caught)).toBe("release-storage");
    expect(client.currentVerification()?.toJSON().verified_facts?.release_error).toBe(
      "release-storage"
    );
  } finally {
    restoreGlobalIndexedDB();
  }

  const factory = new IDBFactory();
  setGlobalIndexedDB(factory);
  try {
    await new Promise<void>((resolve, reject) => {
      const request = factory.open(RELEASE_DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(RELEASE_STORE_NAME);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(RELEASE_STORE_NAME, "readwrite");
        tx.objectStore(RELEASE_STORE_NAME).put("{corrupt", "https://core.example");
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
    });
    const vector = byId("valid-first-use");
    const { client } = wireClient({ bundles: () => vector.bundle_raw, quote: () => "old" });
    let caught: unknown;
    try {
      await client.ensureVerified();
    } catch (error) {
      caught = error;
    }
    expect(releaseErrorCodeOf(caught)).toBe("release-storage");
  } finally {
    restoreGlobalIndexedDB();
  }
});

test("failure reports carry verified_facts.release_error for every shared code", () => {
  for (const code of RELEASE_ERROR_CODES) {
    const report = buildReleaseFailureReport(code, {
      host: "core.example",
      nowMs: Date.parse("2026-12-01T00:00:00.000Z")
    });
    const json = report.toJSON();
    expect(json.verified_facts?.release_error).toBe(code);
    expect(json.verified_facts?.release).toBeUndefined();
    expect(json.metadata.host).toBe("core.example");
    expect(json.steps.some((step) => step.status === "failed")).toBe(true);
  }
});
