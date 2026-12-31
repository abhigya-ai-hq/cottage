import { describe, expect, test } from "bun:test";
import {
  ENVELOPE_MAX_RESPONSE_BYTES,
  EnvelopeClientError,
  createEnvelopeClient,
  openHighestEnvelope,
  parseEnvelopeVersion
} from "./envelopeClient";
import { AccountSecretError, ENVELOPE_VERSION, sealEnvelope } from "./accountSecret";

const LOCATOR = "HISM9XsS8K-bEcoptsYpliUjI7xY16w6AtXMWb81WO8";
const ENVELOPE = sealEnvelope({
  accountSecret: Uint8Array.from({ length: 32 }, (_, index) => index),
  recoveryKey: Uint8Array.from({ length: 32 }, (_, index) => 0x20 + index),
  salt: Uint8Array.from({ length: 16 }, (_, index) => 0x40 + index),
  nonce: Uint8Array.from({ length: 24 }, (_, index) => 0x50 + index)
});

function response(
  status: number,
  body: BodyInit | null = null,
  headers: Record<string, string> = {}
): Response {
  return new Response(body, { status, headers });
}

function jsonResponse(status: number, body: unknown): Response {
  return response(status, JSON.stringify(body), { "content-type": "application/json" });
}

function bytesBody(bytes: Uint8Array): ArrayBuffer {
  return new Uint8Array(bytes).buffer;
}

function sequenceFetch(responses: Array<() => Response>): {
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  calls: Array<{ url: string; init: RequestInit | undefined }>;
} {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const next = responses.shift();
      if (next === undefined) throw new Error("unexpected request");
      return next();
    }
  };
}

function client(
  responses: Array<() => Response>,
  options: { readonly urls?: readonly string[]; readonly maxResponseBytes?: number } = {}
) {
  const fetch = sequenceFetch(responses);
  return {
    calls: fetch.calls,
    envelope: createEnvelopeClient({
      urls: options.urls ?? ["https://envelope.example"],
      fetchImpl: fetch.fetchImpl,
      timeoutMs: 1000,
      maxResponseBytes: options.maxResponseBytes
    })
  };
}

describe("envelope GET", () => {
  test("reads every relay and returns the highest version first", async () => {
    const fetchImpl = async (input: string): Promise<Response> => {
      if (input.startsWith("https://a.example")) {
        return response(200, bytesBody(ENVELOPE), { "x-envelope-version": "2" });
      }
      return response(200, bytesBody(ENVELOPE), { "x-envelope-version": "1" });
    };
    const envelope = createEnvelopeClient({
      urls: ["https://a.example", "https://b.example"],
      fetchImpl
    });
    const candidates = await envelope.getCandidates(LOCATOR);
    expect(candidates.map((candidate) => candidate.version)).toEqual([2, 1]);
    expect(candidates[0]?.bytes).toEqual(ENVELOPE);
  });

  test("the highest valid version opens without a tamper signal", () => {
    const opened = openHighestEnvelope(
      [
        { base: "a", version: 2, bytes: ENVELOPE },
        { base: "a", version: 1, bytes: ENVELOPE }
      ],
      () => new Uint8Array(32).fill(7)
    );
    expect(opened.candidate.version).toBe(2);
    expect(opened.accountSecret).toEqual(new Uint8Array(32).fill(7));
    expect(opened.tampered).toBe(false);
    expect(opened.failedVersion).toBeNull();
  });

  test("a higher invalid version yields tampered=true and opens the lower valid one", () => {
    const opened = openHighestEnvelope(
      [
        { base: "a", version: 3, bytes: new Uint8Array([0]) },
        { base: "a", version: 2, bytes: ENVELOPE }
      ],
      (bytes) => {
        if (bytes.length !== ENVELOPE.length) throw new Error("invalid");
        return new Uint8Array(32).fill(7);
      }
    );
    expect(opened.candidate.version).toBe(2);
    expect(opened.accountSecret).toEqual(new Uint8Array(32).fill(7));
    expect(opened.tampered).toBe(true);
    expect(opened.failedVersion).toBe(3);
  });

  test("a pinned higher version rejects lower-only candidates", () => {
    let opened = false;
    try {
      openHighestEnvelope(
        [{ base: "a", version: 2, bytes: ENVELOPE }],
        () => {
          opened = true;
          return new Uint8Array(32).fill(7);
        },
        5
      );
      throw new Error("expected a rollback error");
    } catch (error) {
      expect(error).toBeInstanceOf(EnvelopeClientError);
      expect((error as EnvelopeClientError).code).toBe("rollback");
    }
    expect(opened).toBe(false);
  });

  test("a pin never falls back below the pinned version after a higher failure", () => {
    let opened = false;
    expect(() =>
      openHighestEnvelope(
        [
          { base: "a", version: 4, bytes: new Uint8Array([0]) },
          { base: "a", version: 2, bytes: ENVELOPE }
        ],
        (bytes) => {
          if (bytes.length !== ENVELOPE.length) throw new Error("invalid");
          opened = true;
          return new Uint8Array(32).fill(7);
        },
        3
      )
    ).toThrow();
    expect(opened).toBe(false);
  });

  test("a pin does not block a higher valid version", () => {
    const opened = openHighestEnvelope(
      [{ base: "a", version: 4, bytes: ENVELOPE }],
      () => new Uint8Array(32).fill(7),
      2
    );
    expect(opened.candidate.version).toBe(4);
    expect(opened.tampered).toBe(false);
  });

  test("404 means no envelope, not a thrown transport error", async () => {
    const { envelope } = client([
      () => jsonResponse(404, { error: "not_found" }),
      () => jsonResponse(404, { error: "not_found" })
    ]);
    expect(await envelope.get(LOCATOR)).toBeNull();
    expect(await envelope.getCandidates(LOCATOR)).toEqual([]);
  });

  test("maps 421 to misdirected and 503 to retried unavailability", async () => {
    const misdirected = client([() => jsonResponse(421, { error: "misdirected" })]);
    await expect(misdirected.envelope.get(LOCATOR)).rejects.toMatchObject({ code: "misdirected" });

    const unavailable = client([
      () => jsonResponse(503, { error: "unavailable" }),
      () => jsonResponse(503, { error: "unavailable" })
    ]);
    await expect(unavailable.envelope.get(LOCATOR)).rejects.toMatchObject({ code: "unavailable" });
    expect(unavailable.calls).toHaveLength(2);
  });

  test("retries 429 once before surfacing rate-limited", async () => {
    const { envelope, calls } = client([
      () => jsonResponse(429, { error: "rate_limited" }),
      () => jsonResponse(429, { error: "rate_limited" })
    ]);
    await expect(envelope.get(LOCATOR)).rejects.toMatchObject({ code: "rate-limited" });
    expect(calls).toHaveLength(2);
  });

  test("caps the response body", async () => {
    const { envelope } = client(
      [
        () =>
          response(200, bytesBody(new Uint8Array(ENVELOPE_MAX_RESPONSE_BYTES + 1)), {
            "x-envelope-version": "1"
          })
      ],
      { maxResponseBytes: ENVELOPE_MAX_RESPONSE_BYTES }
    );
    await expect(envelope.get(LOCATOR)).rejects.toMatchObject({ code: "payload-too-large" });
  });

  test("a missing or invalid version header is a bad response", async () => {
    const missing = client([() => response(200, bytesBody(ENVELOPE))]);
    await expect(missing.envelope.get(LOCATOR)).rejects.toMatchObject({ code: "bad-response" });
  });
});

describe("envelope PUT and DELETE", () => {
  test("sends the exact version header and opaque bytes", async () => {
    const { envelope, calls } = client([() => response(201, null, { "x-envelope-version": "1" })]);
    const result = await envelope.put(LOCATOR, ENVELOPE, 1);
    expect(result).toEqual({ version: 1, created: true });
    expect(calls[0]?.url).toBe(`https://envelope.example/envelopes/${LOCATOR}`);
    expect(calls[0]?.init?.method).toBe("PUT");
    expect((calls[0]?.init?.headers as Record<string, string>)["x-envelope-version"]).toBe("1");
    expect(Array.from(new Uint8Array(calls[0]?.init?.body as ArrayBuffer))).toEqual(
      Array.from(ENVELOPE)
    );
  });

  test("sends x-envelope-scope only when a scope is provided", async () => {
    const { envelope: withScope, calls: scopeCalls } = client([
      () => response(201, null, { "x-envelope-version": "1" })
    ]);
    await withScope.put(LOCATOR, ENVELOPE, 1, "scope-abc");
    expect((scopeCalls[0]?.init?.headers as Record<string, string>)["x-envelope-scope"]).toBe(
      "scope-abc"
    );

    const { envelope: noScope, calls: plainCalls } = client([
      () => response(201, null, { "x-envelope-version": "1" })
    ]);
    await noScope.put(LOCATOR, ENVELOPE, 1);
    expect(
      (plainCalls[0]?.init?.headers as Record<string, string>)["x-envelope-scope"]
    ).toBeUndefined();
  });

  test("maps 410 to the scope-deleted error", async () => {
    const gone = client([() => jsonResponse(410, { error: "scope_deleted" })]);
    await expect(gone.envelope.put(LOCATOR, ENVELOPE, 1, "scope-dead")).rejects.toMatchObject({
      code: "scope-deleted"
    });
  });

  test("maps 409 stale_version and conflict distinctly", async () => {
    const stale = client([() => jsonResponse(409, { error: "stale_version" })]);
    await expect(stale.envelope.put(LOCATOR, ENVELOPE, 1)).rejects.toMatchObject({
      code: "stale-version"
    });

    const conflict = client([() => jsonResponse(409, { error: "conflict" })]);
    await expect(conflict.envelope.put(LOCATOR, ENVELOPE, 1)).rejects.toMatchObject({
      code: "conflict"
    });
  });

  test("maps PUT 404 to not-found and DELETE remains idempotent", async () => {
    const missing = client([() => jsonResponse(404, { error: "not_found" })]);
    await expect(missing.envelope.put(LOCATOR, ENVELOPE, 1)).rejects.toMatchObject({
      code: "not-found"
    });

    const deleted = client([() => response(204)]);
    await deleted.envelope.delete(LOCATOR);
    expect(deleted.calls[0]?.init?.method).toBe("DELETE");

    // A repeat delete answers 404 and is still success.
    const alreadyGone = client([() => jsonResponse(404, { error: "not_found" })]);
    await alreadyGone.envelope.delete(LOCATOR);
    expect(alreadyGone.calls[0]?.init?.method).toBe("DELETE");
  });

  test("rejects a malformed locator, version or envelope before a request", async () => {
    const { envelope, calls } = client([]);
    await expect(envelope.put("short", ENVELOPE, 1)).rejects.toMatchObject({
      code: "invalid-request"
    });
    await expect(envelope.put(LOCATOR, ENVELOPE, 0)).rejects.toMatchObject({
      code: "invalid-request"
    });
    await expect(envelope.put(LOCATOR, new Uint8Array(131), 1)).rejects.toBeInstanceOf(
      AccountSecretError
    );
    expect(calls).toHaveLength(0);
  });
});

test("version headers are canonical positive integers", () => {
  expect(parseEnvelopeVersion("1")).toBe(ENVELOPE_VERSION);
  expect(() => parseEnvelopeVersion("01")).toThrow(EnvelopeClientError);
  expect(() => parseEnvelopeVersion("0")).toThrow(EnvelopeClientError);
  expect(() => parseEnvelopeVersion(null)).toThrow(EnvelopeClientError);
});

test("a two-service put succeeds on one acceptance and retries only the failed replica", async () => {
  const calls: string[] = [];
  let bAttempts = 0;
  const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
    calls.push(`${init?.method ?? "GET"} ${input}`);
    if (input.startsWith("https://a.example")) {
      return response(201, null, { "x-envelope-version": "1" });
    }
    bAttempts += 1;
    return bAttempts === 1
      ? jsonResponse(503, { error: "unavailable" })
      : response(201, null, { "x-envelope-version": "1" });
  };
  const envelope = createEnvelopeClient({
    urls: ["https://a.example", "https://b.example"],
    fetchImpl,
    attempts: 1
  });

  const first = await envelope.put(LOCATOR, ENVELOPE, 1);
  expect(first).toEqual({
    version: 1,
    created: true,
    partial: true,
    failedBases: ["https://b.example"]
  });
  expect(envelope.pendingBases).toEqual(["https://b.example"]);

  const retry = await envelope.put(LOCATOR, ENVELOPE, 1);
  expect(retry).toEqual({ version: 1, created: true });
  expect(envelope.pendingBases).toEqual([]);
  expect(calls).toEqual([
    `PUT https://a.example/envelopes/${LOCATOR}`,
    `PUT https://b.example/envelopes/${LOCATOR}`,
    `PUT https://b.example/envelopes/${LOCATOR}`
  ]);
});

test("a two-service put fails closed when every replica refuses it", async () => {
  const fetchImpl = async (): Promise<Response> => jsonResponse(503, { error: "unavailable" });
  const envelope = createEnvelopeClient({
    urls: ["https://a.example", "https://b.example"],
    fetchImpl,
    attempts: 1
  });
  await expect(envelope.put(LOCATOR, ENVELOPE, 1)).rejects.toMatchObject({
    code: "unavailable"
  });
  expect(envelope.pendingBases).toEqual(["https://a.example", "https://b.example"]);
});

test("GET uses the healthy replica when the other returns 404", async () => {
  const fetchImpl = async (input: string): Promise<Response> => {
    if (input.startsWith("https://a.example")) return jsonResponse(404, { error: "not_found" });
    return response(200, bytesBody(ENVELOPE), { "x-envelope-version": "1" });
  };
  const envelope = createEnvelopeClient({
    urls: ["https://a.example", "https://b.example"],
    fetchImpl,
    attempts: 1
  });
  const candidates = await envelope.getCandidates(LOCATOR);
  expect(candidates.map((candidate) => candidate.base)).toEqual(["https://b.example"]);
});
