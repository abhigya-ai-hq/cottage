import { expect, test } from "bun:test";
import { AttestationError, type VerificationReport } from "./coreProxy";
import type { DigestStorage } from "./attestation";
import {
  DigestPinError,
  TRUST_PIN_KEY_PREFIX,
  acceptObservedDigest,
  assertReportDigest,
  checkObservedDigest,
  digestPinFailure,
  evaluateObservedDigest,
  listTrustPins,
  readTrustPin,
  reportRelease,
  splitLegacyPinsForProxy,
  trustPinKey,
  writeTrustPin
} from "./trustPin";

const HOST = "inference.tinfoil.sh";
const OTHER_HOST = "router.example.test";
const DIGEST = "ab".repeat(32);
const OTHER_DIGEST = "cd".repeat(32);
const NOW = new Date("2026-11-30T12:00:00.000Z");
const LATER = new Date("2026-12-01T09:30:00.000Z");

class MemoryStorage implements DigestStorage {
  readonly values = new Map<string, string>();
  failReads = false;
  failWrites = false;

  get length(): number {
    return this.values.size;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  getItem(key: string): string | null {
    if (this.failReads) throw new Error("storage read failed");
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failWrites) throw new Error("quota exceeded");
    this.values.set(key, value);
  }
}

function storedPin(storage: MemoryStorage, host = HOST): Record<string, unknown> {
  return JSON.parse(storage.getItem(trustPinKey(host)) ?? "{}") as Record<string, unknown>;
}

/** The part of a verified report the digest check reads. */
function reportOf(digest: string, host = HOST): VerificationReport {
  return {
    toJSON: () => ({
      schema_version: 1,
      steps: [],
      verified_facts: {
        config_repo: "tinfoilsh/confidential-model-router",
        code_digest: digest,
        enclave_measurement: { platform: "sev-snp", launch: "ef".repeat(48) },
        crypto_material: []
      },
      metadata: { verified_at: "2026-11-30T12:00:00.000Z", host }
    })
  } as unknown as VerificationReport;
}

test("namespaces the pin key by host", () => {
  expect(trustPinKey(HOST)).toBe(`${TRUST_PIN_KEY_PREFIX}${HOST}`);
  expect(TRUST_PIN_KEY_PREFIX.startsWith("cottage.m1.")).toBe(true);
  expect(trustPinKey("host with space")).toContain("host%20with%20space");
  expect(trustPinKey(HOST)).not.toBe(trustPinKey(OTHER_HOST));
});

test("first use pins the observed digest and proceeds", () => {
  const storage = new MemoryStorage();

  expect(evaluateObservedDigest(storage, HOST, DIGEST, NOW)).toEqual({
    trust: "match",
    previousDigest: null,
    pinned: true
  });
  expect(storedPin(storage)).toEqual({
    version: 1,
    host: HOST,
    digest: DIGEST,
    acceptedAt: NOW.toISOString()
  });
});

test("a matching digest proceeds without rewriting the pin", () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, DIGEST, NOW);

  expect(evaluateObservedDigest(storage, HOST, DIGEST, LATER)).toEqual({
    trust: "match",
    previousDigest: DIGEST,
    pinned: false
  });
  expect(storedPin(storage).acceptedAt).toBe(NOW.toISOString());
});

test("a different digest is blocked and never overwrites the pin", () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, DIGEST, NOW);
  const before = storage.getItem(trustPinKey(HOST));

  expect(evaluateObservedDigest(storage, HOST, OTHER_DIGEST, LATER)).toEqual({
    trust: "changed",
    previousDigest: DIGEST,
    pinned: false
  });
  expect(storage.getItem(trustPinKey(HOST))).toBe(before);
});

test("an explicit acceptance replaces the pin", () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, DIGEST, NOW);

  expect(acceptObservedDigest(storage, HOST, OTHER_DIGEST, LATER)).toBe(true);
  expect(storedPin(storage)).toEqual({
    version: 1,
    host: HOST,
    digest: OTHER_DIGEST,
    acceptedAt: LATER.toISOString()
  });
  expect(evaluateObservedDigest(storage, HOST, OTHER_DIGEST, LATER).trust).toBe("match");
});

test("a malformed stored value fails closed instead of re-pinning", () => {
  const malformed = [
    "{not json",
    "null",
    "[]",
    JSON.stringify({ version: 2, host: HOST, digest: DIGEST, acceptedAt: NOW.toISOString() }),
    JSON.stringify({ version: 1, host: OTHER_HOST, digest: DIGEST, acceptedAt: NOW.toISOString() }),
    JSON.stringify({
      version: 1,
      host: HOST,
      digest: "not-a-digest",
      acceptedAt: NOW.toISOString()
    }),
    JSON.stringify({ version: 1, host: HOST, digest: DIGEST, acceptedAt: "not-a-time" }),
    JSON.stringify({ version: 1, host: HOST, digest: DIGEST })
  ];

  for (const raw of malformed) {
    const storage = new MemoryStorage();
    storage.setItem(trustPinKey(HOST), raw);

    expect(evaluateObservedDigest(storage, HOST, DIGEST, LATER)).toEqual({
      trust: "unreadable",
      previousDigest: null,
      pinned: false
    });
    expect(storage.getItem(trustPinKey(HOST))).toBe(raw);
    expect(readTrustPin(storage, HOST)).toEqual({ kind: "invalid" });
  }
});

test("an unreadable store fails closed", () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, DIGEST, NOW);
  storage.failReads = true;

  expect(readTrustPin(storage, HOST)).toEqual({ kind: "unavailable" });
  expect(evaluateObservedDigest(storage, HOST, DIGEST, LATER)).toEqual({
    trust: "unreadable",
    previousDigest: null,
    pinned: false
  });
});

test("no pin store and a failed first write proceed without claiming a pin", () => {
  expect(evaluateObservedDigest(null, HOST, DIGEST, NOW)).toEqual({
    trust: "unstored",
    previousDigest: null,
    pinned: false
  });
  expect(evaluateObservedDigest(undefined, HOST, DIGEST, NOW).trust).toBe("unstored");

  const storage = new MemoryStorage();
  storage.failWrites = true;
  expect(evaluateObservedDigest(storage, HOST, DIGEST, NOW)).toEqual({
    trust: "unstored",
    previousDigest: null,
    pinned: false
  });
  // An explicit acceptance is recorded, or reported as failed; it never
  // pretends the pin moved.
  expect(acceptObservedDigest(storage, HOST, DIGEST, NOW)).toBe(false);
  expect(storage.values.size).toBe(0);
});

test("a missing host fails closed instead of proceeding", () => {
  const storage = new MemoryStorage();

  expect(evaluateObservedDigest(storage, "", DIGEST, NOW)).toEqual({
    trust: "unreadable",
    previousDigest: null,
    pinned: false
  });
  expect(evaluateObservedDigest(storage, "   ", DIGEST, NOW).trust).toBe("unreadable");
  expect(storage.values.size).toBe(0);
  expect(checkObservedDigest(storage, "", DIGEST)).toEqual({
    ok: false,
    trust: "unreadable",
    previousDigest: null
  });
});

test("a write that is silently dropped is not reported as a pin", () => {
  const storage: DigestStorage = {
    getItem: () => null,
    setItem: () => {
      // A privacy mode that accepts the call and stores nothing.
    }
  };

  expect(writeTrustPin(storage, HOST, DIGEST, NOW)).toBe(false);
  expect(acceptObservedDigest(storage, HOST, DIGEST, NOW)).toBe(false);
  expect(evaluateObservedDigest(storage, HOST, DIGEST, NOW)).toEqual({
    trust: "unstored",
    previousDigest: null,
    pinned: false
  });
});

test("a non-canonical acceptedAt is not a pin this client trusts", () => {
  for (const acceptedAt of [
    "2026-11-30",
    "2026-11-30T12:00:00+00:00",
    "2026-11-30T12:00:00.0000Z"
  ]) {
    const storage = new MemoryStorage();
    storage.setItem(
      trustPinKey(HOST),
      JSON.stringify({ version: 1, host: HOST, digest: DIGEST, acceptedAt })
    );

    expect(readTrustPin(storage, HOST)).toEqual({ kind: "invalid" });
    expect(evaluateObservedDigest(storage, HOST, DIGEST, NOW).trust).toBe("unreadable");
  }
});

test("the send-time check reads the pin and never writes", () => {
  const storage = new MemoryStorage();

  expect(checkObservedDigest(storage, HOST, DIGEST)).toEqual({
    ok: false,
    trust: "unreadable",
    previousDigest: null
  });
  expect(storage.values.size).toBe(0);

  writeTrustPin(storage, HOST, DIGEST, NOW);
  const stored = storage.getItem(trustPinKey(HOST));

  expect(checkObservedDigest(storage, HOST, DIGEST)).toEqual({ ok: true });
  expect(checkObservedDigest(storage, HOST, OTHER_DIGEST)).toEqual({
    ok: false,
    trust: "changed",
    previousDigest: DIGEST
  });
  expect(checkObservedDigest(null, HOST, OTHER_DIGEST)).toEqual({ ok: true });
  expect(storage.getItem(trustPinKey(HOST))).toBe(stored);
});

test("the send-time check applies the report's host and digest", () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, DIGEST, NOW);

  expect(assertReportDigest(storage, reportOf(DIGEST))).toEqual({ ok: true });
  expect(assertReportDigest(storage, reportOf(OTHER_DIGEST))).toEqual({
    ok: false,
    trust: "changed",
    previousDigest: DIGEST
  });
  // A pin for one host never authorizes another host's report.
  expect(assertReportDigest(storage, reportOf(DIGEST, OTHER_HOST))).toEqual({
    ok: false,
    trust: "unreadable",
    previousDigest: null
  });
  expect(assertReportDigest(storage, reportOf("not-a-digest"))).toEqual({
    ok: false,
    trust: "unreadable",
    previousDigest: null
  });
});

test("a rejected send carries the observed digest without persisting the report", () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, DIGEST, NOW);
  const check = assertReportDigest(storage, reportOf(OTHER_DIGEST));
  if (check.ok) throw new Error("expected a block");

  const failure = digestPinFailure(reportOf(OTHER_DIGEST), check);
  expect(failure).toEqual({
    trust: "changed",
    previousDigest: DIGEST,
    observedDigest: OTHER_DIGEST,
    report: reportOf(OTHER_DIGEST).toJSON()
  });

  const error = new DigestPinError(failure);
  expect(error).toBeInstanceOf(AttestationError);
  expect(error.digest).toBe(failure);
  expect(storage.values.size).toBe(1);
  expect(storage.getItem(trustPinKey(HOST))).not.toContain(OTHER_DIGEST);
});

test("the pin is scoped per host", () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, OTHER_HOST, OTHER_DIGEST, NOW);

  expect(readTrustPin(storage, HOST)).toEqual({ kind: "none" });
  expect(evaluateObservedDigest(storage, HOST, DIGEST, LATER)).toEqual({
    trust: "match",
    previousDigest: null,
    pinned: true
  });
  expect(storedPin(storage, OTHER_HOST).digest).toBe(OTHER_DIGEST);
  expect(storedPin(storage, HOST).digest).toBe(DIGEST);
});

test("the observed digest cannot be accepted while it is malformed", () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, DIGEST, NOW);

  expect(acceptObservedDigest(storage, HOST, "not-a-digest", LATER)).toBe(false);
  expect(storedPin(storage).digest).toBe(DIGEST);
  expect(writeTrustPin(storage, "", DIGEST, LATER)).toBe(false);
  expect(writeTrustPin(storage, HOST, DIGEST, new Date(Number.NaN))).toBe(false);
});

test("every accepted pin is listed by host", () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, DIGEST, NOW);
  writeTrustPin(storage, OTHER_HOST, OTHER_DIGEST, LATER);

  expect(listTrustPins(storage)).toEqual({
    kind: "ok",
    pins: [
      { host: HOST, pin: { digest: DIGEST, acceptedAt: NOW.toISOString() } },
      { host: OTHER_HOST, pin: { digest: OTHER_DIGEST, acceptedAt: LATER.toISOString() } }
    ]
  });
});

test("an enumerable store with no trust keys is first use", () => {
  const storage = new MemoryStorage();
  storage.setItem("cottage.m1.tinfoil.theme", "dark");

  expect(listTrustPins(storage)).toEqual({ kind: "ok", pins: [] });
});

test("a malformed record makes the store unreadable and is never rewritten", () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, DIGEST, NOW);
  storage.setItem(trustPinKey(OTHER_HOST), "{not json");
  storage.setItem("cottage.m1.tinfoil.theme", "dark");
  const malformed = storage.getItem(trustPinKey(OTHER_HOST));

  expect(listTrustPins(storage)).toEqual({ kind: "unreadable" });
  expect(storage.getItem(trustPinKey(OTHER_HOST))).toBe(malformed);
});

test("a record for another host makes the store unreadable", () => {
  const storage = new MemoryStorage();
  // A value copied from another host's key is not a pin for this one.
  storage.setItem(
    trustPinKey(OTHER_HOST),
    JSON.stringify({ version: 1, host: HOST, digest: OTHER_DIGEST, acceptedAt: NOW.toISOString() })
  );

  expect(listTrustPins(storage)).toEqual({ kind: "unreadable" });
});

test("a trust key whose record is missing makes the store unreadable", () => {
  // A custom store that lists a key but returns nothing for it.
  const listing: DigestStorage & { length: number; key: (index: number) => string | null } = {
    get length() {
      return 1;
    },
    key: () => trustPinKey(HOST),
    getItem: () => null,
    setItem: () => {}
  };

  expect(listTrustPins(listing)).toEqual({ kind: "unreadable" });
});

test("a store that cannot be enumerated is unreadable", () => {
  const plain: DigestStorage = { getItem: () => null, setItem: () => {} };

  expect(listTrustPins(plain)).toEqual({ kind: "unreadable" });
  expect(listTrustPins(null)).toEqual({ kind: "unreadable" });
  expect(listTrustPins(undefined)).toEqual({ kind: "unreadable" });
  expect(listTrustPins({ ...plain, length: Number.NaN })).toEqual({ kind: "unreadable" });
  expect(listTrustPins({ ...plain, length: -1 })).toEqual({ kind: "unreadable" });
  expect(listTrustPins({ ...plain, length: 2 })).toEqual({ kind: "unreadable" });
});

test("a throwing store is unreadable instead of throwing", () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, DIGEST, NOW);
  storage.failReads = true;
  expect(listTrustPins(storage)).toEqual({ kind: "unreadable" });

  const throwingLength = {
    getItem: () => null,
    setItem: () => {},
    get length(): number {
      throw new Error("storage is blocked");
    }
  };
  expect(listTrustPins(throwingLength)).toEqual({ kind: "unreadable" });

  const throwingKey = {
    getItem: () => null,
    setItem: () => {},
    length: 1,
    key: () => {
      throw new Error("storage is blocked");
    }
  };
  expect(listTrustPins(throwingKey)).toEqual({ kind: "unreadable" });
});

test("a non-canonical pin key makes the store unreadable", () => {
  const storage = new MemoryStorage();
  // Decodes to the same host, but is not the key this client writes.
  storage.setItem(
    `${TRUST_PIN_KEY_PREFIX}%69nference.tinfoil.sh`,
    JSON.stringify({ version: 1, host: HOST, digest: DIGEST, acceptedAt: NOW.toISOString() })
  );

  expect(listTrustPins(storage)).toEqual({ kind: "unreadable" });
});

test("the same host listed twice makes the store unreadable", () => {
  const pin = JSON.stringify({
    version: 1,
    host: HOST,
    digest: DIGEST,
    acceptedAt: NOW.toISOString()
  });
  const duplicated = {
    get length() {
      return 2;
    },
    key: () => trustPinKey(HOST),
    getItem: () => pin,
    setItem: () => {}
  };

  expect(listTrustPins(duplicated)).toEqual({ kind: "unreadable" });
});

test("legacy pins split core records from unrelated host pins", () => {
  const storage = new MemoryStorage();
  const core = new MemoryStorage();
  writeTrustPin(core, "core.example", DIGEST, NOW);
  writeTrustPin(storage, "core.example", DIGEST, NOW);
  writeTrustPin(storage, OTHER_HOST, OTHER_DIGEST, NOW);
  const split = splitLegacyPinsForProxy(storage, "https://core.example/release");
  expect(split).toEqual({
    kind: "ok",
    core: [{ host: "core.example", pin: { digest: DIGEST, acceptedAt: NOW.toISOString() } }],
    unrelated: [{ host: OTHER_HOST, pin: { digest: OTHER_DIGEST, acceptedAt: NOW.toISOString() } }]
  });
  expect(splitLegacyPinsForProxy(null, "https://core.example")).toEqual({ kind: "unreadable" });
  expect(splitLegacyPinsForProxy(storage, "not a url")).toEqual({ kind: "unreadable" });
  expect(readTrustPin(core, "core.example").kind).toBe("pinned");
});

test("a report carrying a release identity is recognized as release-owned", () => {
  const report = {
    toJSON: () => ({
      schema_version: 1,
      steps: [],
      verified_facts: {
        release: {
          origin: "https://core.example",
          sequence: "41",
          release_id: "core-2026-11-a",
          key_id: "core-example-2026-01-a",
          root_id: "release-root-dev-2026-01",
          policy_sha256: "aa".repeat(32)
        }
      },
      metadata: { verified_at: "2026-12-01T00:00:00.000Z", host: "core.example" }
    })
  } as unknown as VerificationReport;
  expect(reportRelease(report)).toBe(true);
  expect(reportRelease(reportOf(DIGEST))).toBe(false);
});
