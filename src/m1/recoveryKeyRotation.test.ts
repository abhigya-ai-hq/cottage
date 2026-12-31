import { describe, expect, spyOn, test } from "bun:test";
import {
  ENVELOPE_VERSION,
  deriveLocator,
  decodeRecoveryKey,
  encodeRecoveryKey,
  openEnvelope,
  sealEnvelope,
  toBase64Url,
  type RandomBytes
} from "./accountSecret";
import {
  accountSecretKey,
  accountSecretStagingKey,
  createAccountSecretStore,
  newAccountSecretRecord,
  newLinkedAccountSecretRecord,
  type AccountSecretKeyValueStore,
  type AccountSecretRecord,
  type AccountSecretStore
} from "./accountSecretStore";
import { createEnvelopeClient, type EnvelopeClient, type EnvelopeFetch } from "./envelopeClient";
import {
  RecoveryKeyRotationError,
  prepareRecoveryKeyRotation,
  resumeRecoveryKeyRotationInvalidation,
  type PreparedRotation
} from "./recoveryKeyRotation";

const USER = "user-a";
const BASES = ["https://a.example", "https://b.example"] as const;
const A = BASES[0];
const B = BASES[1];

const SECRET = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const OLD_KEY = Uint8Array.from({ length: 32 }, (_, index) => 0x20 + index);
const OLD_LOCATOR = deriveLocator(OLD_KEY);
const OLD_ENVELOPE = sealEnvelope({
  accountSecret: SECRET,
  recoveryKey: OLD_KEY,
  salt: Uint8Array.from({ length: 16 }, (_, index) => 0x40 + index),
  nonce: Uint8Array.from({ length: 24 }, (_, index) => 0x50 + index)
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function bytesResponse(bytes: Uint8Array, version: number): Response {
  return new Response(new Uint8Array(bytes).buffer, {
    status: 200,
    headers: { "x-envelope-version": String(version) }
  });
}

interface InjectedFailure {
  readonly method: "GET" | "PUT" | "DELETE";
  readonly base?: string;
  readonly status: number;
  /** Decremented per match; omitted means it fails every time. */
  remaining?: number;
}

interface RecordedRequest {
  readonly url: string;
  readonly base: string;
  readonly method: string;
  readonly locator: string;
  readonly scope: string | null;
  readonly body: Uint8Array | null;
}

function bodyBytes(body: BodyInit | null | undefined): Uint8Array | null {
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (body instanceof Uint8Array) return body;
  return null;
}

/**
 * An in-memory stand-in for one or more envelope services: one opaque envelope
 * per locator, monotonic versions, and idempotent DELETE. It records every
 * request so a test can prove what left the device.
 */
function createService(
  options: {
    readonly failures?: readonly InjectedFailure[];
    readonly transformStoredBytes?: (bytes: Uint8Array) => Uint8Array;
    /** Return false to answer the PUT as stored while keeping nothing. */
    readonly storePut?: (base: string) => boolean;
    /** Return true to answer 204/404 without removing the envelope. */
    readonly keepOnDelete?: (base: string) => boolean;
    readonly events?: string[];
  } = {}
) {
  const stores = new Map<string, Map<string, { bytes: Uint8Array; version: number }>>(
    BASES.map((base) => [base, new Map()])
  );
  const failures = (options.failures ?? []).map((failure) => ({ ...failure }));
  const requests: RecordedRequest[] = [];

  const fetchImpl: EnvelopeFetch = async (input, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const base = BASES.find((candidate) => input.startsWith(`${candidate}/envelopes/`));
    if (base === undefined) throw new Error(`unexpected envelope URL: ${input}`);
    const locator = input.slice(`${base}/envelopes/`.length);
    const headers = new Headers(init?.headers);
    const versionHeader = headers.get("x-envelope-version");
    requests.push({
      url: input,
      base,
      method,
      locator,
      scope: headers.get("x-envelope-scope"),
      body: bodyBytes(init?.body)
    });
    options.events?.push(`${method} ${locator}`);

    const failure = failures.find(
      (candidate) =>
        candidate.method === method &&
        (candidate.base === undefined || candidate.base === base) &&
        (candidate.remaining === undefined || candidate.remaining > 0)
    );
    if (failure !== undefined) {
      if (failure.remaining !== undefined) failure.remaining -= 1;
      return jsonResponse(failure.status, { error: "injected" });
    }

    const store = stores.get(base)!;
    if (method === "GET") {
      const entry = store.get(locator);
      return entry === undefined
        ? jsonResponse(404, { error: "not_found" })
        : bytesResponse(entry.bytes, entry.version);
    }
    if (method === "PUT") {
      const version = versionHeader === null ? Number.NaN : Number(versionHeader);
      const body = bodyBytes(init?.body);
      if (!Number.isInteger(version) || version < 1 || body === null) {
        return jsonResponse(400, { error: "invalid_request" });
      }
      const existing = store.get(locator);
      if (existing !== undefined && existing.version > version) {
        return jsonResponse(409, { error: "stale_version" });
      }
      const created = existing === undefined || existing.version < version;
      const bytes =
        options.transformStoredBytes === undefined
          ? new Uint8Array(body)
          : options.transformStoredBytes(new Uint8Array(body));
      if (options.storePut === undefined || options.storePut(base)) {
        store.set(locator, { bytes, version });
      }
      return new Response(null, {
        status: created ? 201 : 200,
        headers: { "x-envelope-version": String(version) }
      });
    }
    if (method === "DELETE") {
      const existed = store.has(locator);
      if (options.keepOnDelete?.(base) !== true) store.delete(locator);
      return new Response(null, { status: existed ? 204 : 404 });
    }
    return jsonResponse(400, { error: "invalid_request" });
  };

  return {
    fetchImpl,
    requests,
    seed(base: string, locator: string, bytes: Uint8Array, version: number) {
      stores.get(base)!.set(locator, { bytes: new Uint8Array(bytes), version });
    },
    envelopeAt(base: string, locator: string) {
      return stores.get(base)!.get(locator) ?? null;
    },
    hasAt(base: string, locator: string) {
      return stores.get(base)!.has(locator);
    },
    hasAnywhere(locator: string) {
      return BASES.some((base) => stores.get(base)!.has(locator));
    }
  };
}

function recordingStore(initial?: Record<string, unknown>, events?: string[]) {
  const values = new Map<string, unknown>(Object.entries(initial ?? {}));
  const writes: Array<{ key: string; value: unknown }> = [];
  const deletes: string[] = [];
  const recordWrite = (key: string, value: unknown): void => {
    writes.push({ key, value });
    values.set(key, value);
    const locator =
      typeof value === "object" && value !== null && "locator" in value
        ? (value as { readonly locator?: unknown }).locator
        : null;
    events?.push(`write ${typeof locator === "string" ? locator : "?"}`);
  };
  const kv: AccountSecretKeyValueStore = {
    async get(key) {
      return values.get(key);
    },
    async set(key, value) {
      recordWrite(key, value);
    },
    async delete(key) {
      deletes.push(key);
      values.delete(key);
    },
    async createIfAbsent(key, value) {
      if (values.get(key) !== undefined && values.get(key) !== null) return false;
      recordWrite(key, value);
      return true;
    }
  };
  return { values, writes, deletes, kv };
}

/** Counter-based so prepare still produces fresh salt, nonce and key each run. */
function seededRandom(): RandomBytes {
  let counter = 0;
  return (length) => {
    counter += 1;
    const bytes = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) {
      bytes[index] = (counter * 53 + index * 29 + 7) & 0xff;
    }
    return bytes;
  };
}

async function setup(
  serviceOptions: Parameters<typeof createService>[0] = {},
  record: AccountSecretRecord = acknowledgedRecord()
) {
  const events: string[] = [];
  const service = createService({ ...serviceOptions, events });
  service.seed(A, OLD_LOCATOR, OLD_ENVELOPE, 1);
  service.seed(B, OLD_LOCATOR, OLD_ENVELOPE, 1);
  const memory = recordingStore(undefined, events);
  const store = createAccountSecretStore(memory.kv, USER);
  await store.create(record);
  const client = createEnvelopeClient({
    urls: BASES,
    fetchImpl: service.fetchImpl,
    timeoutMs: 1000,
    attempts: 1
  });
  return { service, memory, store, client, events };
}

function acknowledgedRecord(): AccountSecretRecord {
  return {
    ...newAccountSecretRecord(SECRET, OLD_LOCATOR, 1, USER, () => new Date("2026-12-01T00:00:00Z")),
    acknowledgedAt: "2026-12-01T00:00:00.000Z"
  };
}

function prepare(
  store: AccountSecretStore,
  client: EnvelopeClient,
  record: AccountSecretRecord = acknowledgedRecord(),
  randomBytes: RandomBytes = seededRandom()
): Promise<PreparedRotation> {
  return prepareRecoveryKeyRotation({
    accountSecret: SECRET,
    record,
    store,
    envelopeClient: client,
    randomBytes
  });
}

function oldKeyStillWorks(service: ReturnType<typeof createService>): void {
  const entry = service.envelopeAt(A, OLD_LOCATOR);
  expect(entry).not.toBeNull();
  expect(openEnvelope(entry!.bytes, OLD_KEY)).toEqual(SECRET);
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Wraps `load` so a test can hold a transition inside its first await. */
function gatedLoad(store: AccountSecretStore): {
  readonly store: AccountSecretStore;
  readonly entered: Promise<void>;
  readonly release: () => void;
} {
  const gate = deferred();
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  return {
    store: {
      ...store,
      async load() {
        enter();
        await gate.promise;
        return store.load();
      }
    },
    entered,
    release: gate.resolve
  };
}

/** Wraps `delete` so a test can hold a cancel inside its first await. */
function gatedDelete(client: EnvelopeClient): {
  readonly client: EnvelopeClient;
  readonly entered: Promise<void>;
  readonly release: () => void;
} {
  const gate = deferred();
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  return {
    client: {
      ...client,
      async delete(locator) {
        enter();
        await gate.promise;
        return client.delete(locator);
      }
    },
    entered,
    release: gate.resolve
  };
}

function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    for (let index = 0; index < needle.length; index += 1) {
      if (haystack[start + index] !== needle[index]) continue outer;
    }
    return true;
  }
  return false;
}

describe("successful rotation", () => {
  test("re-wraps the same Account Secret, then retires the old locator", async () => {
    const { service, memory, store, client } = await setup();
    const originalSecret = Uint8Array.from(SECRET);
    const rotation = await prepare(store, client);

    // prepare stores and verifies a new envelope at a new locator without
    // touching the old one.
    const newKeyText = rotation.recoveryKey;
    const newKey = decodeRecoveryKey(newKeyText);
    expect(newKeyText).not.toBe(encodeRecoveryKey(OLD_KEY));
    expect(rotation.locator).toBe(deriveLocator(newKey));
    expect(rotation.locator).not.toBe(OLD_LOCATOR);
    expect(rotation.envelopeVersion).toBe(ENVELOPE_VERSION);
    expect(rotation.replicatedEverywhere).toBe(true);
    expect(rotation.pendingBases).toEqual([]);
    expect(rotation.state).toBe("prepared");
    expect(openEnvelope(service.envelopeAt(A, rotation.locator)!.bytes, newKey)).toEqual(SECRET);
    expect(openEnvelope(service.envelopeAt(B, rotation.locator)!.bytes, newKey)).toEqual(SECRET);
    oldKeyStillWorks(service);
    expect(await store.load()).toEqual(acknowledgedRecord());
    expect(service.requests.some((request) => request.method === "DELETE")).toBe(false);

    const outcome = await rotation.confirm({ confirmedSaved: true });

    // The new key is durable before the old one is retired.
    expect(outcome).toEqual({
      locator: rotation.locator,
      envelopeVersion: 1,
      retiredLocator: OLD_LOCATOR,
      replicatedEverywhere: true,
      pendingBases: []
    });
    expect(rotation.state).toBe("committed");
    // Shown once: the module keeps no copy after the ceremony.
    expect(rotation.recoveryKey).toBe("");

    // The old key no longer resolves to an envelope on any service.
    expect(service.hasAnywhere(OLD_LOCATOR)).toBe(false);
    expect(await client.getCandidates(OLD_LOCATOR)).toEqual([]);

    // The local record moved, the Account Secret did not, and the runtime was
    // never disposed or recreated.
    const stored = await store.load();
    expect(stored).toEqual({
      ...acknowledgedRecord(),
      locator: rotation.locator,
      envelopeVersion: 1,
      pinnedEnvelopeVersion: 1
    });
    expect(stored!.accountSecret).toBe(acknowledgedRecord().accountSecret);
    expect(SECRET).toEqual(originalSecret);
    // The rotation never deletes the account record. The seal's staging copy is
    // the only key `load()` removes beside an already-sealed primary.
    expect(memory.deletes).not.toContain(accountSecretKey(USER));
    expect(memory.deletes.every((key) => key === accountSecretStagingKey(USER))).toBe(true);
    expect(memory.writes.every((write) => write.key === accountSecretKey(USER))).toBe(true);
  });

  test("writes and verifies the new envelope before moving the record, and deletes the old one last", async () => {
    const { events, store, client } = await setup();
    const rotation = await prepare(store, client);
    await rotation.confirm({ confirmedSaved: true });

    const firstPut = events.indexOf(`PUT ${rotation.locator}`);
    const write = events.indexOf(`write ${rotation.locator}`);
    const deleteOld = events.indexOf(`DELETE ${OLD_LOCATOR}`);

    expect(firstPut).toBeGreaterThan(-1);
    // The new envelope is written and read back before the record moves.
    expect(events.slice(0, write)).toContain(`PUT ${rotation.locator}`);
    expect(events.slice(0, write)).toContain(`GET ${rotation.locator}`);
    // The record move is durable before the old locator is touched.
    expect(write).toBeGreaterThan(firstPut);
    expect(events.slice(0, write)).not.toContain(`DELETE ${OLD_LOCATOR}`);
    expect(deleteOld).toBeGreaterThan(write);
  });

  test("never logs the key, stores it, or puts it in a request", async () => {
    const { service, memory, store, client } = await setup();
    const log = spyOn(console, "log");
    const info = spyOn(console, "info");
    const warn = spyOn(console, "warn");
    const error = spyOn(console, "error");
    const debug = spyOn(console, "debug");
    try {
      const rotation = await prepare(store, client);
      const keyText = rotation.recoveryKey;
      const rawKey = decodeRecoveryKey(keyText);

      // A logged rotation object cannot carry the key or the locator.
      const serialized = JSON.stringify(rotation);
      expect(serialized.includes(keyText)).toBe(false);
      expect(serialized.includes(OLD_LOCATOR)).toBe(false);
      expect(serialized.includes(rotation.locator)).toBe(false);
      expect(String(rotation)).toBe("[recovery-key-rotation]");

      // Every wire request names only a locator and carries opaque bytes.
      expect(service.requests.length).toBeGreaterThan(0);
      for (const request of service.requests) {
        expect(request.url.includes(keyText)).toBe(false);
        expect(request.body === null || !containsBytes(request.body, rawKey)).toBe(true);
      }
      expect(service.requests.some((request) => request.locator === rotation.locator)).toBe(true);

      // The stored record never contains the recovery key, in either encoding.
      const dump = JSON.stringify([...memory.values.entries()]);
      expect(dump.includes(keyText)).toBe(false);
      expect(dump.includes(toBase64Url(rawKey))).toBe(false);

      await rotation.confirm({ confirmedSaved: true });
      expect(JSON.stringify([...memory.values.entries()]).includes(keyText)).toBe(false);
      for (const spy of [log, info, warn, error, debug]) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      for (const spy of [log, info, warn, error, debug]) spy.mockRestore();
    }
  });
});

describe("failure keeps the old key working", () => {
  test("a failed new-envelope write leaves the old envelope and record intact", async () => {
    const { service, store, client } = await setup({
      failures: [{ method: "PUT", status: 503 }]
    });

    await expect(prepare(store, client)).rejects.toMatchObject({ code: "prepare-failed" });

    // No invalidation was attempted, so the old key still opens the workspace.
    expect(service.requests.some((request) => request.method === "DELETE")).toBe(false);
    oldKeyStillWorks(service);
    expect(await store.load()).toEqual(acknowledgedRecord());
  });

  test("a failed seal sends nothing and leaves the old key working", async () => {
    const { service, store, client } = await setup();

    await expect(
      prepare(store, client, acknowledgedRecord(), () => new Uint8Array(8))
    ).rejects.toMatchObject({ code: "prepare-failed" });

    expect(service.requests).toHaveLength(0);
    oldKeyStillWorks(service);
    expect(await store.load()).toEqual(acknowledgedRecord());
  });

  test("a read-back that does not open aborts and removes the new envelope", async () => {
    const { service, store, client } = await setup({
      transformStoredBytes: () => Uint8Array.of(0)
    });

    await expect(prepare(store, client)).rejects.toMatchObject({ code: "verification-failed" });

    // The unconfirmed envelope is cleaned up and the old one is untouched.
    const written = service.requests.filter((request) => request.method === "PUT");
    const newLocator = written[0]!.locator;
    expect(newLocator).not.toBe(OLD_LOCATOR);
    expect(service.hasAnywhere(newLocator)).toBe(false);
    expect(
      service.requests.some(
        (request) => request.method === "DELETE" && request.locator === OLD_LOCATOR
      )
    ).toBe(false);
    oldKeyStillWorks(service);
    expect(await store.load()).toEqual(acknowledgedRecord());
  });

  test("a local write failure leaves the old record and key in place", async () => {
    const { service, store, client } = await setup();
    const failing: AccountSecretStore = {
      ...store,
      async save() {
        throw new Error("IndexedDB write failed");
      }
    };
    const rotation = await prepare(failing, client);
    const newLocator = rotation.locator;

    await expect(rotation.confirm({ confirmedSaved: true })).rejects.toMatchObject({
      code: "local-write-failed"
    });

    expect(rotation.state).toBe("failed");
    expect(rotation.recoveryKey).toBe("");
    oldKeyStillWorks(service);
    expect(await store.load()).toEqual(acknowledgedRecord());
    expect(service.hasAnywhere(newLocator)).toBe(false);
    expect(
      service.requests.some(
        (request) => request.method === "DELETE" && request.locator === OLD_LOCATOR
      )
    ).toBe(false);
  });
});

describe("confirmation and cancellation", () => {
  test("does not invalidate anything without the explicit save confirmation", async () => {
    const { service, store, client } = await setup();
    const rotation = await prepare(store, client);

    await expect(rotation.confirm({ confirmedSaved: false })).rejects.toMatchObject({
      code: "confirmation-required"
    });

    expect(rotation.state).toBe("prepared");
    expect(service.requests.some((request) => request.method === "DELETE")).toBe(false);
    oldKeyStillWorks(service);
    expect(await store.load()).toEqual(acknowledgedRecord());
  });

  test("abandoning leaves the old envelope intact and cancel removes only the new one", async () => {
    const { service, memory, store, client } = await setup();
    const rotation = await prepare(store, client);
    const newLocator = rotation.locator;

    // Abandoned without confirm or cancel: the old key still works and nothing
    // local moved. Only the unconfirmed new envelope exists.
    oldKeyStillWorks(service);
    expect(await store.load()).toEqual(acknowledgedRecord());
    expect(service.hasAnywhere(newLocator)).toBe(true);

    const cancelled = await rotation.cancel();
    expect(cancelled).toEqual({ removedNewEnvelope: true, remainingBases: [] });
    expect(rotation.state).toBe("cancelled");
    expect(rotation.recoveryKey).toBe("");
    expect(service.hasAnywhere(newLocator)).toBe(false);
    expect(
      service.requests.some(
        (request) => request.method === "DELETE" && request.locator === OLD_LOCATOR
      )
    ).toBe(false);
    oldKeyStillWorks(service);
    expect(await store.load()).toEqual(acknowledgedRecord());
    expect(memory.writes).toHaveLength(1);
    // Cancelling leaves the account record in place; only the seal's staging
    // copy is cleared when `load()` sees an already-sealed primary.
    expect(memory.deletes).not.toContain(accountSecretKey(USER));
    expect(memory.deletes.every((key) => key === accountSecretStagingKey(USER))).toBe(true);
  });
});

describe("transitions are exclusive", () => {
  test("cancel during an in-flight confirm is refused and the record points at a live envelope", async () => {
    const { service, store, client } = await setup();
    const pending = gatedLoad(store);
    const rotation = await prepare(pending.store, client);
    const newKey = decodeRecoveryKey(rotation.recoveryKey);

    const confirming = rotation.confirm({ confirmedSaved: true });
    await pending.entered;
    // The old code checked `prepared` before `store.load()` and entered
    // `confirming` after it, so this cancel won the window and deleted the new
    // envelope while confirm went on to delete the old one.
    await expect(rotation.cancel()).rejects.toMatchObject({ code: "state" });

    pending.release();
    const outcome = await confirming;
    expect(outcome.locator).toBe(rotation.locator);
    expect(rotation.state).toBe("committed");

    // The invariant: the record never points at a locator with no envelope, and
    // at least the new envelope survives.
    const stored = await store.load();
    expect(stored?.locator).toBe(rotation.locator);
    expect(stored?.retiredLocator).toBeUndefined();
    expect(service.hasAnywhere(rotation.locator)).toBe(true);
    expect(service.hasAnywhere(OLD_LOCATOR)).toBe(false);
    expect(openEnvelope(service.envelopeAt(A, rotation.locator)!.bytes, newKey)).toEqual(SECRET);
    expect(
      service.requests.some(
        (request) => request.method === "DELETE" && request.locator === rotation.locator
      )
    ).toBe(false);
  });

  test("confirm after a cancel has started is refused", async () => {
    const { service, store, client } = await setup();
    const pending = gatedDelete(client);
    const rotation = await prepare(store, pending.client);

    const cancelling = rotation.cancel();
    await pending.entered;
    await expect(rotation.confirm({ confirmedSaved: true })).rejects.toMatchObject({
      code: "state"
    });

    pending.release();
    await expect(cancelling).resolves.toEqual({
      removedNewEnvelope: true,
      remainingBases: []
    });
    expect(rotation.state).toBe("cancelled");
    expect(service.hasAnywhere(rotation.locator)).toBe(false);
    oldKeyStillWorks(service);
    expect(await store.load()).toEqual(acknowledgedRecord());
  });

  test("a second confirm while one is in flight is refused", async () => {
    const { service, store, client } = await setup();
    const pending = gatedLoad(store);
    const rotation = await prepare(pending.store, client);

    const first = rotation.confirm({ confirmedSaved: true });
    await pending.entered;
    await expect(rotation.confirm({ confirmedSaved: true })).rejects.toMatchObject({
      code: "state"
    });

    pending.release();
    await first;
    expect(rotation.state).toBe("committed");
    expect(
      service.requests.filter(
        (request) => request.method === "PUT" && request.locator === rotation.locator
      )
    ).toHaveLength(BASES.length);
    expect(
      service.requests.filter(
        (request) => request.method === "DELETE" && request.locator === OLD_LOCATOR
      )
    ).toHaveLength(BASES.length);
  });

  test("a replication retry is not re-entered and blocks cancel while it runs", async () => {
    const { store, client } = await setup({
      failures: [{ method: "PUT", base: B, status: 503, remaining: 1 }]
    });
    const gate = deferred();
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let armed = false;
    const slow: EnvelopeClient = {
      ...client,
      async put(locator, envelope, version) {
        if (armed) {
          enter();
          await gate.promise;
        }
        return client.put(locator, envelope, version);
      }
    };
    const rotation = await prepare(store, slow);
    armed = true;

    const retrying = rotation.retryReplication();
    await entered;
    await expect(rotation.retryReplication()).rejects.toMatchObject({ code: "state" });
    await expect(rotation.cancel()).rejects.toMatchObject({ code: "state" });
    gate.resolve();
    await expect(retrying).resolves.toEqual({ replicatedEverywhere: true, pendingBases: [] });
  });
});

describe("the old key after success", () => {
  test("a service that refuses deletion is reported and can be retried", async () => {
    const { service, store, client } = await setup({
      failures: [{ method: "DELETE", base: B, status: 503, remaining: 1 }]
    });
    const rotation = await prepare(store, client);

    await expect(rotation.confirm({ confirmedSaved: true })).rejects.toMatchObject({
      code: "old-key-not-invalidated",
      remainingBases: [B]
    });

    // Never reported as success while the old key still resolves.
    expect(rotation.state).toBe("incomplete");
    expect(rotation.recoveryKey).not.toBe("");
    expect(service.envelopeAt(B, OLD_LOCATOR)).not.toBeNull();
    expect(openEnvelope(service.envelopeAt(B, OLD_LOCATOR)!.bytes, OLD_KEY)).toEqual(SECRET);

    // The new key is already the durable local one, so retry finishes the job.
    expect((await store.load())?.locator).toBe(rotation.locator);
    const outcome = await rotation.retryInvalidation();
    expect(outcome.retiredLocator).toBe(OLD_LOCATOR);
    expect(rotation.state).toBe("committed");
    expect(rotation.recoveryKey).toBe("");
    expect(service.hasAnywhere(OLD_LOCATOR)).toBe(false);
    expect(await client.getCandidates(OLD_LOCATOR)).toEqual([]);
  });

  test("after success the old key resolves to nothing on every service", async () => {
    const { service, store, client } = await setup();
    const rotation = await prepare(store, client);
    await rotation.confirm({ confirmedSaved: true });

    // A fresh device restoring with the old key would find no envelope at all;
    // there is no service that still answers for the retired locator.
    for (const base of BASES) {
      expect(service.hasAt(base, OLD_LOCATOR)).toBe(false);
    }
    expect(await client.getCandidates(OLD_LOCATOR)).toEqual([]);
  });

  test("a service that answers 204 without deleting is incomplete, not success", async () => {
    let keep = true;
    const { service, store, client } = await setup({ keepOnDelete: () => keep });
    const rotation = await prepare(store, client);

    const failure = await rotation.confirm({ confirmedSaved: true }).catch((reason) => reason);
    expect(failure).toBeInstanceOf(RecoveryKeyRotationError);
    expect(failure.code).toBe("old-key-not-invalidated");
    expect([...failure.remainingBases].sort()).toEqual([A, B].sort());
    expect(rotation.state).toBe("incomplete");

    // The record names the new locator and that envelope is still readable: a
    // 204 was not treated as proof of deletion.
    const stored = await store.load();
    expect(stored?.locator).toBe(rotation.locator);
    expect(stored?.retiredLocator).toBe(OLD_LOCATOR);
    expect(service.hasAnywhere(stored!.locator!)).toBe(true);
    oldKeyStillWorks(service);

    await expect(rotation.retryInvalidation()).rejects.toMatchObject({
      code: "old-key-not-invalidated"
    });
    expect(rotation.state).toBe("incomplete");

    // Once the service actually deletes, the same rotation finishes.
    keep = false;
    const outcome = await rotation.retryInvalidation();
    expect(outcome.retiredLocator).toBe(OLD_LOCATOR);
    expect(rotation.state).toBe("committed");
    expect(service.hasAnywhere(OLD_LOCATOR)).toBe(false);
    expect((await store.load())?.retiredLocator).toBeUndefined();
  });
});

describe("resuming an incomplete invalidation", () => {
  test("a restart finishes the recorded retirement instead of orphaning the old key", async () => {
    const { service, store, client } = await setup({
      failures: [{ method: "DELETE", base: B, status: 503, remaining: 1 }]
    });
    const rotation = await prepare(store, client);

    await expect(rotation.confirm({ confirmedSaved: true })).rejects.toMatchObject({
      code: "old-key-not-invalidated"
    });
    const incomplete = await store.load();
    expect(incomplete?.locator).toBe(rotation.locator);
    expect(incomplete?.retiredLocator).toBe(OLD_LOCATOR);
    // The working replica of the old key is the one whose DELETE failed.
    const surviving = service.envelopeAt(B, OLD_LOCATOR);
    expect(surviving).not.toBeNull();
    expect(openEnvelope(surviving!.bytes, OLD_KEY)).toEqual(SECRET);

    // Simulate a restart: only the record and the services survive.
    const resumed = await resumeRecoveryKeyRotationInvalidation({ store, envelopeClient: client });
    expect(resumed).toEqual({ status: "invalidated", retiredLocator: OLD_LOCATOR });
    expect(service.hasAnywhere(OLD_LOCATOR)).toBe(false);

    const settled = await store.load();
    expect(settled?.locator).toBe(rotation.locator);
    expect(settled?.retiredLocator).toBeUndefined();
  });

  test("a failed resume keeps the marker so the next start retries", async () => {
    let refuse = true;
    const { service, store, client } = await setup({ keepOnDelete: () => refuse });
    const rotation = await prepare(store, client);
    await expect(rotation.confirm({ confirmedSaved: true })).rejects.toMatchObject({
      code: "old-key-not-invalidated"
    });

    await expect(
      resumeRecoveryKeyRotationInvalidation({ store, envelopeClient: client })
    ).rejects.toMatchObject({ code: "old-key-not-invalidated" });
    expect((await store.load())?.retiredLocator).toBe(OLD_LOCATOR);
    oldKeyStillWorks(service);

    refuse = false;
    await expect(
      resumeRecoveryKeyRotationInvalidation({ store, envelopeClient: client })
    ).resolves.toEqual({ status: "invalidated", retiredLocator: OLD_LOCATOR });
    expect((await store.load())?.retiredLocator).toBeUndefined();
    expect(service.hasAnywhere(OLD_LOCATOR)).toBe(false);
  });

  test("nothing to resume sends no requests", async () => {
    const { service, store, client } = await setup();
    await expect(
      resumeRecoveryKeyRotationInvalidation({ store, envelopeClient: client })
    ).resolves.toEqual({ status: "none" });
    expect(service.requests).toHaveLength(0);
  });

  test("a pending retirement blocks a new rotation before any request", async () => {
    const pendingLocator = deriveLocator(new Uint8Array(32).fill(0xab));
    const pending = { ...acknowledgedRecord(), retiredLocator: pendingLocator };
    const { service, store, client } = await setup({}, pending);

    await expect(prepare(store, client, pending)).rejects.toMatchObject({
      code: "pending-invalidation"
    });
    expect(service.requests).toHaveLength(0);
    oldKeyStillWorks(service);
  });

  test("a marker written after prepare is refused and keeps the prepared key usable", async () => {
    const { service, store, client } = await setup();
    const rotation = await prepare(store, client);
    const pendingLocator = deriveLocator(new Uint8Array(32).fill(0xac));
    await store.save({ ...acknowledgedRecord(), retiredLocator: pendingLocator });

    await expect(rotation.confirm({ confirmedSaved: true })).rejects.toMatchObject({
      code: "pending-invalidation"
    });
    // The rotation is not lost: its envelope stays and the key stays shown.
    expect(rotation.state).toBe("prepared");
    expect(rotation.recoveryKey).not.toBe("");
    expect(service.hasAnywhere(rotation.locator)).toBe(true);
    oldKeyStillWorks(service);

    await resumeRecoveryKeyRotationInvalidation({ store, envelopeClient: client });
    const outcome = await rotation.confirm({ confirmedSaved: true });
    expect(outcome.locator).toBe(rotation.locator);
    expect(service.hasAnywhere(OLD_LOCATOR)).toBe(false);
  });
});

describe("guards", () => {
  test("a linked device cannot rotate a key it never had", async () => {
    const linked = newLinkedAccountSecretRecord(SECRET, USER);
    const { service, store, client } = await setup({}, linked);

    await expect(prepare(store, client, linked)).rejects.toMatchObject({ code: "no-envelope" });
    expect(service.requests).toHaveLength(0);
  });

  test("refuses an Account Secret that is not the stored one", async () => {
    const { service, store, client } = await setup();

    await expect(
      prepareRecoveryKeyRotation({
        accountSecret: new Uint8Array(32).fill(9),
        record: acknowledgedRecord(),
        store,
        envelopeClient: client
      })
    ).rejects.toMatchObject({ code: "account-secret-mismatch" });
    expect(service.requests).toHaveLength(0);
    expect(await store.load()).toEqual(acknowledgedRecord());
  });

  test("a repeated key never targets the current locator", async () => {
    const { service, store, client } = await setup();

    await expect(
      prepare(store, client, acknowledgedRecord(), () => Uint8Array.from(OLD_KEY))
    ).rejects.toMatchObject({ code: "key-collision" });
    expect(service.requests).toHaveLength(0);
    oldKeyStillWorks(service);
  });

  test("a record moved by another tab is not overwritten", async () => {
    const { service, store, client } = await setup();
    const rotation = await prepare(store, client);
    const otherLocator = deriveLocator(new Uint8Array(32).fill(0xee));
    const moved = { ...acknowledgedRecord(), locator: otherLocator };
    await store.save(moved);

    await expect(rotation.confirm({ confirmedSaved: true })).rejects.toMatchObject({
      code: "record-changed"
    });

    expect(rotation.state).toBe("failed");
    expect(rotation.recoveryKey).toBe("");
    expect(service.hasAnywhere(rotation.locator)).toBe(false);
    expect((await store.load())?.locator).toBe(otherLocator);
    oldKeyStillWorks(service);
  });
});

describe("replication", () => {
  test("a partial write blocks confirm until it is retried", async () => {
    const { service, store, client } = await setup({
      failures: [{ method: "PUT", base: B, status: 503, remaining: 1 }]
    });
    const rotation = await prepare(store, client);

    expect(rotation.envelopeVersion).toBe(1);
    expect(rotation.replicatedEverywhere).toBe(false);
    expect(rotation.pendingBases).toEqual([B]);
    expect(service.hasAt(A, rotation.locator)).toBe(true);
    expect(service.hasAt(B, rotation.locator)).toBe(false);

    // The DELETE is not reached while a service is missing the new envelope.
    await expect(rotation.confirm({ confirmedSaved: true })).rejects.toMatchObject({
      code: "replication-incomplete"
    });
    expect(rotation.state).toBe("prepared");
    expect(rotation.recoveryKey).not.toBe("");
    oldKeyStillWorks(service);
    expect(
      service.requests.some(
        (request) => request.method === "DELETE" && request.locator === OLD_LOCATOR
      )
    ).toBe(false);

    const retried = await rotation.retryReplication();
    expect(retried).toEqual({ replicatedEverywhere: true, pendingBases: [] });
    expect(service.hasAt(B, rotation.locator)).toBe(true);

    const outcome = await rotation.confirm({ confirmedSaved: true });
    expect(outcome.replicatedEverywhere).toBe(true);
    expect(service.hasAnywhere(OLD_LOCATOR)).toBe(false);
  });

  test("a 200 that stores nothing is missing from the read-back, not replicated", async () => {
    let silent = true;
    const { service, store, client } = await setup({
      storePut: (base) => base !== B || !silent
    });
    const rotation = await prepare(store, client);

    // The PUT answered 201 on both services; only the read-back can tell that
    // one of them keeps nothing.
    expect(rotation.replicatedEverywhere).toBe(false);
    expect(rotation.pendingBases).toEqual([B]);
    expect(service.hasAt(A, rotation.locator)).toBe(true);
    expect(service.hasAt(B, rotation.locator)).toBe(false);

    await expect(rotation.confirm({ confirmedSaved: true })).rejects.toMatchObject({
      code: "replication-incomplete"
    });
    oldKeyStillWorks(service);

    silent = false;
    expect(await rotation.retryReplication()).toEqual({
      replicatedEverywhere: true,
      pendingBases: []
    });
    expect(service.hasAt(B, rotation.locator)).toBe(true);
    const outcome = await rotation.confirm({ confirmedSaved: true });
    expect(outcome.replicatedEverywhere).toBe(true);
    expect(service.hasAnywhere(OLD_LOCATOR)).toBe(false);
  });
});

test("rotation errors are typed and never carry key material", () => {
  const error = new RecoveryKeyRotationError("prepare-failed", "Safe copy.");
  expect(error.name).toBe("RecoveryKeyRotationError");
  expect(error.code).toBe("prepare-failed");
  expect(error.remainingBases).toEqual([]);
});

test("rotation keeps the workspace scope on prepare, retryReplication and the moved record", async () => {
  let allowSecond = false;
  const { service, store } = await setup({
    storePut: (base) => base === A || allowSecond
  });
  const record: AccountSecretRecord = {
    ...acknowledgedRecord(),
    envelopeScope: "scope-rotation"
  };
  const memory = recordingStore();
  await memory.kv.set(accountSecretKey(USER), record);
  // Replace the store the setup created with one holding the scoped record.
  const scopedStore = createAccountSecretStore(memory.kv, USER);
  const client = createEnvelopeClient({
    urls: BASES,
    fetchImpl: service.fetchImpl,
    timeoutMs: 1000,
    attempts: 1
  });
  const rotation = await prepare(scopedStore, client, record);
  const preparePuts = service.requests.filter(
    (request) => request.method === "PUT" && request.locator === rotation.locator
  );
  expect(preparePuts.length).toBeGreaterThanOrEqual(1);
  expect(preparePuts.every((request) => request.scope === "scope-rotation")).toBe(true);
  expect(rotation.replicatedEverywhere).toBe(false);

  allowSecond = true;
  await rotation.retryReplication();
  const retryPuts = service.requests.filter(
    (request) => request.method === "PUT" && request.locator === rotation.locator
  );
  expect(retryPuts.some((request) => request.scope === "scope-rotation")).toBe(true);
  await rotation.confirm({ confirmedSaved: true });
  const moved = await scopedStore.load();
  expect(moved?.envelopeScope).toBe("scope-rotation");
  expect(moved?.locator).toBe(rotation.locator);
  const deletes = service.requests.filter((request) => request.method === "DELETE");
  expect(deletes.length).toBeGreaterThan(0);
  expect(deletes.every((request) => request.scope === null)).toBe(true);
  expect(await store.load()).not.toBeNull();
});

test("legacy rotation without a stored scope still uses unscoped PUTs", async () => {
  const { service, store, client } = await setup();
  const rotation = await prepare(store, client, acknowledgedRecord());
  const puts = service.requests.filter(
    (request) => request.method === "PUT" && request.locator === rotation.locator
  );
  expect(puts.length).toBeGreaterThan(0);
  expect(puts.every((request) => request.scope === null)).toBe(true);
  await rotation.confirm({ confirmedSaved: true });
  expect((await store.load())?.envelopeScope).toBeUndefined();
});

test("an explicit envelopeScope input overrides a legacy record without changing it", async () => {
  const { service, store, client } = await setup();
  const record = acknowledgedRecord();
  const rotation = await prepareRecoveryKeyRotation({
    accountSecret: SECRET,
    record,
    store,
    envelopeClient: client,
    envelopeScope: "scope-supplied",
    randomBytes: seededRandom()
  });
  const puts = service.requests.filter(
    (request) => request.method === "PUT" && request.locator === rotation.locator
  );
  expect(puts.length).toBeGreaterThan(0);
  expect(puts.every((request) => request.scope === "scope-supplied")).toBe(true);
  await rotation.confirm({ confirmedSaved: true });
  expect((await store.load())?.envelopeScope).toBeUndefined();
});
