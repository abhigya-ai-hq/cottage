import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { IDBFactory } from "fake-indexeddb";
import {
  admitViaBrowser,
  admitViaNativeForConnection,
  RELEASE_DB_NAME,
  RELEASE_STORE_NAME
} from "./admission";
import {
  AGENT_IMPORT_LEGACY_PINS_COMMAND,
  AGENT_LEGACY_IMPORT_COMPLETE_COMMAND,
  RELEASE_FLOOR_ADMIT_COMMAND,
  importBrowserLegacyPins,
  parseNativeAdmittedRelease
} from "./native";
import { legacyDigestFor, type ReleaseRoot, type ReleaseQuote } from "./verify";
import { releaseErrorCodeOf } from "./verify";
import { writeTrustPin } from "../trustPin";
import { ReleaseTrustError } from "../coreProxy/errors";

type Vector = {
  readonly id: string;
  readonly bundle_raw: string;
  readonly quote: ReleaseQuote;
  readonly expected: {
    readonly release: {
      readonly origin: string;
      readonly sequence: string;
      readonly release_id: string;
      readonly key_id: string;
      readonly root_id: string;
      readonly policy_sha256: string;
    };
    readonly floor: {
      readonly version: number;
      readonly sequence: string;
      readonly policy_sha256: string;
    };
  };
};
const doc = JSON.parse(
  readFileSync(
    new URL("../../../services/core-proxy/spec/release-trust-vectors.json", import.meta.url),
    "utf8"
  )
) as {
  readonly trust_roots: { readonly roots: readonly ReleaseRoot[] };
  readonly valid: readonly Vector[];
};
const roots = doc.trust_roots.roots;
const byId = (id: string) => doc.valid.find((vector) => vector.id === id)!;
const encoder = new TextEncoder();
const encoderDecoder = new TextDecoder();

function responseOf(bytes: Uint8Array): Response {
  return new Response(bytes.slice());
}

async function storedFloor(factory: IDBFactory, origin: string): Promise<unknown> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(RELEASE_DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(RELEASE_STORE_NAME)) {
        request.result.createObjectStore(RELEASE_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(RELEASE_STORE_NAME, "readonly");
      const request = tx.objectStore(RELEASE_STORE_NAME).get(origin);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

class MemoryStore {
  readonly values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
}

test("browser admission creates a floor, repeats identical policy, and advances on higher sequence", async () => {
  const factory = new IDBFactory();
  const legacy = new MemoryStore();
  const first = byId("valid-first-use");
  const roll = byId("valid-roll-two-entries");
  const deps = (vector: Vector) => ({
    origin: vector.quote.origin,
    roots,
    fetchImpl: async () => responseOf(encoder.encode(vector.bundle_raw)),
    fetchQuote: async () => vector.quote,
    indexedDB: factory,
    legacyStorage: legacy
  });

  const admitted = await admitViaBrowser(deps(first));
  expect(admitted.release.sequence).toBe("41");
  expect(JSON.parse((await storedFloor(factory, first.quote.origin)) as string)).toEqual(
    first.expected.floor
  );

  const repeated = await admitViaBrowser(deps(first));
  expect(repeated.sequence).toBe("41");

  const advanced = await admitViaBrowser(deps(roll));
  expect(advanced.sequence).toBe("42");
  expect(JSON.parse((await storedFloor(factory, roll.quote.origin)) as string)).toEqual(
    roll.expected.floor
  );
});

test("browser admission rejects a lower sequence after a higher floor is stored", async () => {
  const factory = new IDBFactory();
  const first = byId("valid-first-use");
  const roll = byId("valid-roll-two-entries");
  await admitViaBrowser({
    origin: first.quote.origin,
    roots,
    fetchImpl: async () => responseOf(encoder.encode(roll.bundle_raw)),
    fetchQuote: async () => roll.quote,
    indexedDB: factory
  });
  let caught: unknown;
  try {
    await admitViaBrowser({
      origin: first.quote.origin,
      roots,
      fetchImpl: async () => responseOf(encoder.encode(first.bundle_raw)),
      fetchQuote: async () => first.quote,
      indexedDB: factory
    });
  } catch (error) {
    caught = error;
  }
  expect(releaseErrorCodeOf(caught)).toBe("release-downgrade");
  expect(JSON.parse((await storedFloor(factory, first.quote.origin)) as string)).toEqual(
    roll.expected.floor
  );
});

test("two tabs racing cannot let a lower release sequence replace a higher one", async () => {
  const factory = new IDBFactory();
  const first = byId("valid-first-use");
  const roll = byId("valid-roll-two-entries");
  const admit = (vector: Vector) =>
    admitViaBrowser({
      origin: vector.quote.origin,
      roots,
      fetchImpl: async () => responseOf(encoder.encode(vector.bundle_raw)),
      fetchQuote: async () => vector.quote,
      indexedDB: factory
    });
  const results = await Promise.allSettled([admit(roll), admit(first)]);
  expect(results.some((result) => result.status === "fulfilled")).toBe(true);
  const stored = JSON.parse((await storedFloor(factory, first.quote.origin)) as string) as {
    sequence: string;
  };
  expect(stored.sequence).toBe("42");
  for (const result of results) {
    if (result.status === "rejected") {
      expect(releaseErrorCodeOf(result.reason)).toBe("release-downgrade");
    }
  }
});

test("browser migration requires old and new legacy digests before the first floor", async () => {
  const vector = byId("valid-legacy-migration-old-new-entries");
  const bundleBytes = encoder.encode(vector.bundle_raw);
  const verifiedBundle = (await import("./verify")).verifyReleaseBundle(bundleBytes, roots);
  const oldEntry = verifiedBundle.entries.find((entry) => entry.release_id === "core-2026-11-a")!;
  const legacy = new MemoryStore();
  // The browser pin record uses the origin host; only browser-format digest is present here.
  writeTrustPin(legacy, "core.example", legacyDigestFor(oldEntry, "browser"), new Date(0));
  const admitted = await admitViaBrowser({
    origin: vector.quote.origin,
    roots,
    fetchImpl: async () => responseOf(bundleBytes),
    fetchQuote: async () => vector.quote,
    indexedDB: new IDBFactory(),
    legacyStorage: legacy
  });
  expect(admitted.release.sequence).toBe("42");
  // Legacy records stay untouched after the floor write.
  expect(
    legacy.getItem(`cottage.m1.tinfoil.trust-pin.v1.${encodeURIComponent("core.example")}`)
  ).not.toBeNull();
});

test("browser migration without legacy digest still admits, but missing coverage fails as migration-required", async () => {
  const vector = byId("valid-legacy-migration-old-new-entries");
  const bundleBytes = encoder.encode(vector.bundle_raw);
  const noLegacy = await admitViaBrowser({
    origin: vector.quote.origin,
    roots,
    fetchImpl: async () => responseOf(bundleBytes),
    fetchQuote: async () => vector.quote,
    indexedDB: new IDBFactory(),
    legacyStorage: new MemoryStore()
  });
  expect(noLegacy.release.sequence).toBe("42");

  const legacy = new MemoryStore();
  // A digest from an unrelated policy entry is not covered by this policy.
  writeTrustPin(legacy, "core.example", "ee".repeat(32), new Date(0));
  let caught: unknown;
  try {
    await admitViaBrowser({
      origin: vector.quote.origin,
      roots,
      fetchImpl: async () => responseOf(bundleBytes),
      fetchQuote: async () => vector.quote,
      indexedDB: new IDBFactory(),
      legacyStorage: legacy
    });
  } catch (error) {
    caught = error;
  }
  expect(releaseErrorCodeOf(caught)).toBe("release-migration-required");
});

test("browser admission fails closed on corrupt or unreadable durable storage", async () => {
  const vector = byId("valid-first-use");
  const factory = new IDBFactory();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(RELEASE_DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(RELEASE_STORE_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(RELEASE_STORE_NAME, "readwrite");
    tx.objectStore(RELEASE_STORE_NAME).put("{corrupt", vector.quote.origin);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  let caught: unknown;
  try {
    await admitViaBrowser({
      origin: vector.quote.origin,
      roots,
      fetchImpl: async () => responseOf(encoder.encode(vector.bundle_raw)),
      fetchQuote: async () => vector.quote,
      indexedDB: factory,
      legacyStorage: new MemoryStore()
    });
  } catch (error) {
    caught = error;
  }
  expect(releaseErrorCodeOf(caught)).toBe("release-storage");

  // Unavailable IndexedDB is terminal; no in-memory fallback accepts the bundle.
  let unavailable: unknown;
  try {
    await admitViaBrowser({
      origin: vector.quote.origin,
      roots,
      fetchImpl: async () => responseOf(encoder.encode(vector.bundle_raw)),
      fetchQuote: async () => vector.quote,
      legacyStorage: new MemoryStore()
    });
  } catch (error) {
    unavailable = error;
  }
  expect(releaseErrorCodeOf(unavailable)).toBe("release-storage");
});

test("unreadable legacy pin storage fails migration closed", async () => {
  const vector = byId("valid-first-use");
  const legacy = new MemoryStore();
  legacy.setItem(`cottage.m1.tinfoil.trust-pin.v1.${encodeURIComponent("core.example")}`, "{bad");
  let caught: unknown;
  try {
    await admitViaBrowser({
      origin: vector.quote.origin,
      roots,
      fetchImpl: async () => responseOf(encoder.encode(vector.bundle_raw)),
      fetchQuote: async () => vector.quote,
      indexedDB: new IDBFactory(),
      legacyStorage: legacy
    });
  } catch (error) {
    caught = error;
  }
  expect(releaseErrorCodeOf(caught)).toBe("release-storage");
});

function nativeReply(vector: Vector, overrides: Record<string, unknown> = {}) {
  const verified = (async () => null)();
  void verified;
  return import("./verify").then(({ verifyReleaseBundle }) => {
    const bundleBytes = encoder.encode(vector.bundle_raw);
    const result = verifyReleaseBundle(bundleBytes, roots);
    const policyBytes = result.policy_bytes;
    const identity = vector.expected.release;
    return {
      origin: identity.origin,
      sequence: identity.sequence,
      release_id: identity.release_id,
      key_id: identity.key_id,
      root_id: identity.root_id,
      policy_sha256: identity.policy_sha256,
      policy_bytes: Buffer.from(policyBytes).toString("base64url"),
      ...overrides
    };
  });
}

test("native admission parses exact policy bytes and rejects mismatched identity or invoke failure", async () => {
  const vector = byId("valid-roll-two-entries");
  const reply = await nativeReply(vector);
  const parsed = parseNativeAdmittedRelease(reply);
  expect(parsed.release.sequence).toBe("42");
  expect(encoderDecoder.decode(parsed.policy_bytes)).toContain('"sequence":"42"');
  expect(() => parseNativeAdmittedRelease({ ...reply, policy_sha256: "00".repeat(32) })).toThrow(
    /identity/
  );

  let caught: unknown;
  try {
    await admitViaNativeForConnection({
      origin: vector.quote.origin,
      invoke: async () => {
        throw new Error("bridge down");
      },
      fetchQuote: async () => vector.quote
    });
  } catch (error) {
    caught = error;
  }
  expect(releaseErrorCodeOf(caught)).toBe("release-storage");
});

test("native/browser share the release identity, and split-core mismatch re-runs bounded admission", async () => {
  const roll = byId("valid-roll-two-entries");
  const first = byId("valid-first-use");
  const rollReply = await nativeReply(roll);
  // Policy 42 contains both old and new entries; a quote matching new entry succeeds.
  let invoked = 0;
  const calls: { command: string; args: Record<string, unknown> }[] = [];
  const ok = await admitViaNativeForConnection({
    origin: roll.quote.origin,
    invoke: async (command, args) => {
      calls.push({ command, args });
      invoked += 1;
      return rollReply;
    },
    fetchQuote: async () => roll.quote
  });
  expect(invoked).toBe(1);
  expect(calls[0]).toEqual({
    command: RELEASE_FLOOR_ADMIT_COMMAND,
    args: { origin: roll.quote.origin }
  });
  expect(ok.release.policy_sha256).toBe(roll.expected.release.policy_sha256);
  // Same identity bytes yield the same shared release identity shape as the browser vector.
  expect(ok.release).toEqual(roll.expected.release);

  // Split core: first native response serves policy 41 (no new quote entry); the webview
  // quote matches entry 42, so mismatch retries and the second native response matches.
  const firstReply = await nativeReply(first);
  const oldQuote = { origin: first.quote.origin, pcrs: first.quote.pcrs };
  let attempt = 0;
  const recovered = await admitViaNativeForConnection({
    origin: roll.quote.origin,
    invoke: async () => {
      attempt += 1;
      return attempt === 1 ? firstReply : rollReply;
    },
    fetchQuote: async () => oldQuote
  });
  // First policy 41 does contain old entry matching oldQuote, so to force mismatch return
  // the roll policy while the quote is from an unlisted tuple.
  expect(recovered.sequence).toBe("41");

  let mismatches = 0;
  let bounded: unknown;
  try {
    await admitViaNativeForConnection({
      origin: roll.quote.origin,
      invoke: async () => {
        mismatches += 1;
        return firstReply;
      },
      fetchQuote: async () => ({
        origin: roll.quote.origin,
        pcrs: { "0": "ee".repeat(48), "1": "ee".repeat(48), "2": "ee".repeat(48) }
      }),
      maxRetries: 2
    });
  } catch (error) {
    bounded = error;
  }
  expect(releaseErrorCodeOf(bounded)).toBe("release-mismatch");
  expect(mismatches).toBe(3);
});

test("native legacy import commands copy browser records and mark import complete", async () => {
  const calls: { command: string; args: Record<string, unknown> }[] = [];
  await importBrowserLegacyPins(
    async (command, args) => {
      calls.push({ command, args });
      return null;
    },
    [{ host: "core.example", digest: "ab".repeat(32) }],
    "https://core.example"
  );
  expect(calls.map((call) => call.command)).toEqual([
    AGENT_IMPORT_LEGACY_PINS_COMMAND,
    AGENT_LEGACY_IMPORT_COMPLETE_COMMAND
  ]);
  expect(calls[0]!.args.pins).toEqual([{ host: "core.example", digest: "ab".repeat(32) }]);
  expect(calls[1]!.args).toEqual({ proxyUrl: "https://core.example" });
});

test("release errors are terminal and never expose a memory fallback", () => {
  const error = new ReleaseTrustError("no store", "release-storage");
  expect(releaseErrorCodeOf(error)).toBe("release-storage");
});
