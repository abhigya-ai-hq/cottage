import { describe, expect, test } from "bun:test";
import {
  LINK_POLL_INTERVAL_MS,
  LinkClientError,
  createLinkClient,
  type LinkClient,
  type LinkClientErrorCode,
  type LinkStatusResult
} from "./client";

const SESSION_ID = "AAECAwQFBgcICQoLDA0ODw";
const OTHER_SESSION_ID = "AQECAwQFBgcICQoLDA0ODw";
const INITIATOR_PUB = new Uint8Array(32).fill(1);
const JOINER_PUB = new Uint8Array(32).fill(2);
const NONCE = new Uint8Array(24).fill(3);
const CIPHERTEXT = new Uint8Array(48).fill(4);
const EXPIRES_AT = "2026-11-29T12:02:00.000Z";
const EXPIRES_MS = Date.parse(EXPIRES_AT);

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function json(body: unknown, status = 200): Response {
  const withSession =
    body !== null &&
    typeof body === "object" &&
    !Array.isArray(body) &&
    "status" in body &&
    !("sessionId" in body)
      ? { sessionId: SESSION_ID, ...body }
      : body;
  return new Response(JSON.stringify(withSession), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function noContent(status = 204): Response {
  return new Response(null, { status });
}

interface Call {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

function fakeFetch(handler: (call: Call) => Response | Promise<Response>): {
  readonly fetchImpl: typeof fetch;
  readonly calls: Call[];
} {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const call = { url: String(input), body };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function clientWith(
  handler: (call: Call) => Response | Promise<Response>,
  options: Partial<Parameters<typeof createLinkClient>[0]> = {}
): { readonly client: LinkClient; readonly calls: Call[] } {
  const { fetchImpl, calls } = fakeFetch(handler);
  return {
    client: createLinkClient({
      baseUrl: "/relay",
      fetchImpl,
      sleep: async () => {},
      now: () => 1_000_000,
      ...options
    }),
    calls
  };
}

describe("link client endpoints", () => {
  test("createSession posts initiatorPub and code and parses the session", async () => {
    const { client, calls } = clientWith(() =>
      json({ sessionId: SESSION_ID, expiresAt: EXPIRES_AT })
    );

    const session = await client.createSession({ initiatorPub: INITIATOR_PUB, code: "482913" });

    expect(calls).toEqual([
      {
        url: "/relay/link/sessions",
        body: { initiatorPub: base64Url(INITIATOR_PUB), code: "482913", pairVersion: 2 }
      }
    ]);
    expect(session).toEqual({ sessionId: SESSION_ID, expiresAt: EXPIRES_MS, pairVersion: 1 });
    expect(calls[0]!.url).not.toContain("482913");
  });

  test("lookup posts only the code and returns initiatorPub bytes", async () => {
    const { client, calls } = clientWith(() =>
      json({
        sessionId: SESSION_ID,
        initiatorPub: base64Url(INITIATOR_PUB),
        expiresAt: EXPIRES_AT
      })
    );

    const lookup = await client.lookup("000042");

    expect(calls).toEqual([{ url: "/relay/link/lookup", body: { code: "000042" } }]);
    expect(lookup.sessionId).toBe(SESSION_ID);
    expect(lookup.initiatorPub).toEqual(INITIATOR_PUB);
    expect(lookup.expiresAt).toBe(EXPIRES_MS);
  });

  test("join posts sessionId and joinerPub in the body", async () => {
    const { client, calls } = clientWith(() => noContent());

    await client.join(SESSION_ID, JOINER_PUB);

    expect(calls).toEqual([
      {
        url: "/relay/link/join",
        body: { sessionId: SESSION_ID, joinerPub: base64Url(JOINER_PUB) }
      }
    ]);
  });

  test("sendSecret posts sessionId, nonce, and ciphertext in the body", async () => {
    const { client, calls } = clientWith(() => noContent());

    await client.sendSecret(SESSION_ID, NONCE, CIPHERTEXT);

    expect(calls).toEqual([
      {
        url: "/relay/link/secret",
        body: {
          sessionId: SESSION_ID,
          nonce: base64Url(NONCE),
          ciphertext: base64Url(CIPHERTEXT)
        }
      }
    ]);
  });

  test("getStatus posts the session id and parses every optional field", async () => {
    const { client, calls } = clientWith(() =>
      json({
        status: "completed",
        initiatorPub: base64Url(INITIATOR_PUB),
        joinerPub: base64Url(JOINER_PUB),
        nonce: base64Url(NONCE),
        ciphertext: base64Url(CIPHERTEXT),
        expiresAt: EXPIRES_AT
      })
    );

    const status = await client.getStatus(SESSION_ID);

    expect(calls).toEqual([{ url: "/relay/link/status", body: { sessionId: SESSION_ID } }]);
    expect(status.status).toBe("completed");
    expect(status.initiatorPub).toEqual(INITIATOR_PUB);
    expect(status.joinerPub).toEqual(JOINER_PUB);
    expect(status.nonce).toEqual(NONCE);
    expect(status.ciphertext).toEqual(CIPHERTEXT);
    expect(status.expiresAt).toBe(EXPIRES_MS);
  });

  test("an open status has null payload fields", async () => {
    const { client } = clientWith(() =>
      json({ status: "open", initiatorPub: base64Url(INITIATOR_PUB), expiresAt: EXPIRES_AT })
    );

    const status = await client.getStatus(SESSION_ID);
    expect(status.joinerPub).toBeNull();
    expect(status.nonce).toBeNull();
    expect(status.ciphertext).toBeNull();
  });

  test("rejects a status response for a different session", async () => {
    const { client } = clientWith(() =>
      json({
        sessionId: OTHER_SESSION_ID,
        status: "open",
        initiatorPub: base64Url(INITIATOR_PUB),
        expiresAt: EXPIRES_AT
      })
    );
    try {
      await client.getStatus(SESSION_ID);
      throw new Error("expected a rejection");
    } catch (error) {
      expect((error as LinkClientError).code).toBe("invalid-response");
    }
  });

  test("rejects a status response without a session id", async () => {
    const { client } = clientWith(() =>
      json({
        sessionId: null,
        status: "open",
        initiatorPub: base64Url(INITIATOR_PUB),
        expiresAt: EXPIRES_AT
      })
    );
    try {
      await client.getStatus(SESSION_ID);
      throw new Error("expected a rejection");
    } catch (error) {
      expect((error as LinkClientError).code).toBe("invalid-response");
    }
  });

  test("rejects payload fields outside the completed state", async () => {
    const { client } = clientWith(() =>
      json({
        status: "open",
        initiatorPub: base64Url(INITIATOR_PUB),
        nonce: base64Url(NONCE),
        expiresAt: EXPIRES_AT
      })
    );
    try {
      await client.getStatus(SESSION_ID);
      throw new Error("expected a rejection");
    } catch (error) {
      expect((error as LinkClientError).code).toBe("invalid-response");
    }
  });

  test("rejects completed without a sealed payload", async () => {
    const { client } = clientWith(() =>
      json({
        status: "completed",
        initiatorPub: base64Url(INITIATOR_PUB),
        joinerPub: base64Url(JOINER_PUB),
        expiresAt: EXPIRES_AT
      })
    );
    try {
      await client.getStatus(SESSION_ID);
      throw new Error("expected a rejection");
    } catch (error) {
      expect((error as LinkClientError).code).toBe("invalid-response");
    }
  });
});

describe("link client polling and errors", () => {
  test("waitForStatus polls at one second until the predicate matches", async () => {
    let time = 1_000_000;
    const sleeps: number[] = [];
    let polls = 0;
    const { client, calls } = clientWith(
      () => {
        polls += 1;
        return polls < 3
          ? json({ status: "open", initiatorPub: base64Url(INITIATOR_PUB), expiresAt: EXPIRES_AT })
          : json({
              status: "joined",
              initiatorPub: base64Url(INITIATOR_PUB),
              joinerPub: base64Url(JOINER_PUB),
              expiresAt: EXPIRES_AT
            });
      },
      {
        now: () => time,
        sleep: async (milliseconds) => {
          sleeps.push(milliseconds);
          time += milliseconds;
        }
      }
    );

    const status = await client.waitForStatus({
      sessionId: SESSION_ID,
      until: (value) => value.joinerPub !== null
    });

    expect(status.status).toBe("joined");
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([LINK_POLL_INTERVAL_MS, LINK_POLL_INTERVAL_MS]);
  });

  test("waitForStatus times out after the two-minute budget", async () => {
    let time = 0;
    const { client } = clientWith(
      () => json({ status: "open", initiatorPub: base64Url(INITIATOR_PUB), expiresAt: EXPIRES_AT }),
      {
        timeoutMs: 3_000,
        pollIntervalMs: 1_000,
        now: () => time,
        sleep: async (milliseconds) => {
          time += milliseconds;
        }
      }
    );

    try {
      await client.waitForStatus({
        sessionId: SESSION_ID,
        until: (value) => value.joinerPub !== null
      });
      throw new Error("expected a timeout");
    } catch (error) {
      expect(error).toBeInstanceOf(LinkClientError);
      expect((error as LinkClientError).code).toBe("timeout");
    }
  });

  test("an expired status fails before the predicate", async () => {
    const { client } = clientWith(() =>
      json({
        status: "expired",
        initiatorPub: base64Url(INITIATOR_PUB),
        expiresAt: EXPIRES_AT
      })
    );

    try {
      await client.waitForStatus({
        sessionId: SESSION_ID,
        until: () => true
      });
      throw new Error("expected an expiry");
    } catch (error) {
      expect((error as LinkClientError).code).toBe("expired");
    }
  });

  test("404, 409, 429, and 500 map to typed errors", async () => {
    const cases: Array<[number, LinkClientErrorCode]> = [
      [404, "not-found"],
      [409, "conflict"],
      [429, "rate-limited"],
      [500, "unavailable"]
    ];
    for (const [status, code] of cases) {
      const { client } = clientWith(() => json({ error: "no details" }, status));
      try {
        await client.lookup("482913");
        throw new Error(`expected ${code}`);
      } catch (error) {
        expect(error).toBeInstanceOf(LinkClientError);
        expect((error as LinkClientError).code).toBe(code);
        expect((error as LinkClientError).status).toBe(status);
        expect((error as LinkClientError).message).not.toContain("482913");
        expect((error as LinkClientError).message).not.toContain(SESSION_ID);
      }
    }
  });

  test("a malformed response is rejected without echoing it", async () => {
    const { client } = clientWith(() =>
      json({ sessionId: SESSION_ID, initiatorPub: "not-a-key", expiresAt: EXPIRES_AT })
    );

    try {
      await client.lookup("482913");
      throw new Error("expected an invalid response");
    } catch (error) {
      expect((error as LinkClientError).code).toBe("invalid-response");
      expect((error as LinkClientError).message).not.toContain("not-a-key");
    }
  });

  test("a pre-aborted wait stops before any request", async () => {
    const { client, calls } = clientWith(() =>
      json({ status: "open", initiatorPub: base64Url(INITIATOR_PUB), expiresAt: EXPIRES_AT })
    );
    const controller = new AbortController();
    controller.abort();

    try {
      await client.waitForStatus({
        sessionId: SESSION_ID,
        until: () => true,
        signal: controller.signal
      });
      throw new Error("expected an abort");
    } catch (error) {
      expect((error as LinkClientError).code).toBe("aborted");
      expect(calls).toHaveLength(0);
    }
  });

  test("a hung request times out without exposing the payload", async () => {
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    }) as typeof fetch;
    const client = createLinkClient({
      baseUrl: "/relay",
      fetchImpl,
      requestTimeoutMs: 10
    });

    try {
      await client.lookup("482913");
      throw new Error("expected a timeout");
    } catch (error) {
      expect((error as LinkClientError).code).toBe("timeout");
      expect((error as LinkClientError).message).not.toContain("482913");
    }
  });

  test("the same client works for the second configured relay base", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json({ error: "missing" }, 404));
    const client = createLinkClient({ baseUrl: "/relay-b", fetchImpl });
    try {
      await client.lookup("123456");
    } catch {
      // Expected 404; only the target matters.
    }
    expect(calls[0]!.url).toBe("/relay-b/link/lookup");
  });

  test("waitForStatus returns the matching status object", async () => {
    const expected: LinkStatusResult = {
      sessionId: OTHER_SESSION_ID,
      status: "joined",
      initiatorPub: INITIATOR_PUB,
      joinerPub: JOINER_PUB,
      nonce: null,
      ciphertext: null,
      pairVersion: 1,
      scannerMode: null,
      joinProof: null,
      keyConfirm: null,
      presenterConfirm: null,
      expiresAt: EXPIRES_MS
    };
    const { client } = clientWith(() =>
      json({
        sessionId: OTHER_SESSION_ID,
        status: expected.status,
        initiatorPub: base64Url(expected.initiatorPub),
        joinerPub: base64Url(expected.joinerPub!),
        expiresAt: EXPIRES_AT
      })
    );
    const status = await client.waitForStatus({
      sessionId: OTHER_SESSION_ID,
      until: (value) => value.joinerPub !== null
    });
    expect(status).toEqual(expected);
  });
});

describe("completed-session retention", () => {
  test("a completed payload is accepted after the original session TTL", async () => {
    const { client } = clientWith(
      () =>
        json({
          status: "completed",
          initiatorPub: base64Url(INITIATOR_PUB),
          joinerPub: base64Url(JOINER_PUB),
          nonce: base64Url(NONCE),
          ciphertext: base64Url(CIPHERTEXT),
          expiresAt: EXPIRES_AT
        }),
      { now: () => EXPIRES_MS + 30_000 }
    );

    const status = await client.waitForStatus({
      sessionId: SESSION_ID,
      until: (value) => value.nonce !== null && value.ciphertext !== null
    });
    expect(status.status).toBe("completed");
    expect(status.ciphertext).toEqual(CIPHERTEXT);
  });

  test("a joined status without a secret still expires at the TTL", async () => {
    const { client } = clientWith(
      () =>
        json({
          status: "joined",
          initiatorPub: base64Url(INITIATOR_PUB),
          joinerPub: base64Url(JOINER_PUB),
          expiresAt: EXPIRES_AT
        }),
      { now: () => EXPIRES_MS + 1 }
    );

    try {
      await client.waitForStatus({
        sessionId: SESSION_ID,
        until: (value) => value.nonce !== null && value.ciphertext !== null
      });
      throw new Error("expected an expiry");
    } catch (error) {
      expect((error as LinkClientError).code).toBe("expired");
    }
  });
});

describe("lookup cancellation", () => {
  test("an aborted lookup makes no request", async () => {
    const { client, calls } = clientWith(() => json({ error: "unused" }, 500));
    const controller = new AbortController();
    controller.abort();

    try {
      await client.lookup("482913", { signal: controller.signal });
      throw new Error("expected an abort");
    } catch (error) {
      expect((error as LinkClientError).code).toBe("aborted");
      expect(calls).toHaveLength(0);
    }
  });
});

describe("presenter confirmation transport", () => {
  const PRESENTER_CONFIRM = new Uint8Array(32).fill(9);
  const KEY_CONFIRM = new Uint8Array(32).fill(7);

  function v2Status(scannerMode: "qr" | "code", presenterConfirm: unknown) {
    return {
      status: "joined",
      initiatorPub: base64Url(INITIATOR_PUB),
      joinerPub: base64Url(JOINER_PUB),
      pairVersion: 2,
      scannerMode,
      ...(scannerMode === "qr" ? { joinProof: base64Url(KEY_CONFIRM) } : {}),
      keyConfirm: base64Url(KEY_CONFIRM),
      presenterConfirm,
      expiresAt: EXPIRES_AT
    };
  }

  function legacyStatus(presenterConfirm: unknown) {
    return {
      status: "joined",
      initiatorPub: base64Url(INITIATOR_PUB),
      joinerPub: base64Url(JOINER_PUB),
      presenterConfirm,
      expiresAt: EXPIRES_AT
    };
  }

  async function rejects(run: () => Promise<unknown>, code: LinkClientErrorCode): Promise<void> {
    try {
      await run();
      throw new Error("expected a rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(LinkClientError);
      expect((error as LinkClientError).code).toBe(code);
    }
  }

  test("confirmPresenter posts canonical base64url to /link/confirm", async () => {
    const { client, calls } = clientWith(() => noContent());
    const encoded = base64Url(PRESENTER_CONFIRM);

    await client.confirmPresenter(SESSION_ID, PRESENTER_CONFIRM);

    expect(calls).toEqual([
      { url: "/relay/link/confirm", body: { sessionId: SESSION_ID, presenterConfirm: encoded } }
    ]);
    expect(calls[0]!.body.presenterConfirm).toBe(encoded);
    expect(encoded).not.toContain("=");
    expect(calls[0]!.url).not.toContain(SESSION_ID);
  });

  test("confirmPresenter rejects a wrong-length value before any request", async () => {
    const { client, calls } = clientWith(() => noContent());

    for (const value of [
      PRESENTER_CONFIRM.slice(0, 31),
      PRESENTER_CONFIRM.slice(0, 16),
      new Uint8Array(33).fill(9),
      null as unknown as Uint8Array,
      "not bytes" as unknown as Uint8Array
    ]) {
      await rejects(() => client.confirmPresenter(SESSION_ID, value), "invalid-request");
    }
    expect(calls).toHaveLength(0);
  });

  test("confirmPresenter rejects a malformed session id before any request", async () => {
    const { client, calls } = clientWith(() => noContent());

    await rejects(
      () => client.confirmPresenter("not a session id", PRESENTER_CONFIRM),
      "invalid-request"
    );
    expect(calls).toHaveLength(0);
  });

  test("status reads a presenter confirmation for a v2 mode", async () => {
    const { client } = clientWith(() => json(v2Status("code", base64Url(PRESENTER_CONFIRM))));

    expect((await client.getStatus(SESSION_ID)).presenterConfirm).toEqual(PRESENTER_CONFIRM);
  });

  test("status accepts a null presenter confirmation before the presenter posts", async () => {
    for (const scannerMode of ["qr", "code"] as const) {
      const { client } = clientWith(() => json(v2Status(scannerMode, null)));
      const status = await client.getStatus(SESSION_ID);

      expect(status.scannerMode).toBe(scannerMode);
      expect(status.presenterConfirm).toBeNull();
    }
  });

  test("status rejects a wrong-length presenter confirmation", async () => {
    for (const value of [
      base64Url(PRESENTER_CONFIRM.slice(0, 31)),
      base64Url(new Uint8Array(33).fill(9)),
      `${base64Url(PRESENTER_CONFIRM)}=`,
      "not base64url!"
    ]) {
      const { client } = clientWith(() => json(v2Status("code", value)));
      await rejects(() => client.getStatus(SESSION_ID), "invalid-response");
    }
  });

  test("status rejects a presenter confirmation with a null mode", async () => {
    const { client } = clientWith(() => json(legacyStatus(base64Url(PRESENTER_CONFIRM))));

    await rejects(() => client.getStatus(SESSION_ID), "invalid-response");
  });

  test("status accepts a null mode with a null presenter confirmation", async () => {
    const { client } = clientWith(() => json(legacyStatus(null)));

    const status = await client.getStatus(SESSION_ID);
    expect(status.pairVersion).toBe(1);
    expect(status.scannerMode).toBeNull();
    expect(status.presenterConfirm).toBeNull();
  });
});

describe("pairing v2 transport", () => {
  const PROOF = new Uint8Array(32).fill(5);
  const OTHER_PROOF = new Uint8Array(32).fill(6);
  const KEY_CONFIRM = new Uint8Array(32).fill(7);

  test("createSession sends pairVersion 2 and reads it back", async () => {
    const { client, calls } = clientWith(() =>
      json({ sessionId: SESSION_ID, expiresAt: EXPIRES_AT, pairVersion: 2 })
    );

    const session = await client.createSession({ initiatorPub: INITIATOR_PUB, code: "482913" });

    expect(calls[0]!.body).toEqual({
      initiatorPub: base64Url(INITIATOR_PUB),
      code: "482913",
      pairVersion: 2
    });
    expect(session.pairVersion).toBe(2);
  });

  test("createSession defaults a missing pairVersion to 1", async () => {
    const { client } = clientWith(() => json({ sessionId: SESSION_ID, expiresAt: EXPIRES_AT }));

    const session = await client.createSession({ initiatorPub: INITIATOR_PUB, code: "482913" });
    expect(session.pairVersion).toBe(1);
    expect(session.pairVersion).not.toBe(2);
  });

  test("a qr join sends scannerMode, join proof, and key confirmation", async () => {
    const { client, calls } = clientWith(() => noContent());

    await client.join(SESSION_ID, JOINER_PUB, {
      mode: "qr",
      proof: PROOF,
      keyConfirm: KEY_CONFIRM
    });

    expect(calls).toEqual([
      {
        url: "/relay/link/join",
        body: {
          sessionId: SESSION_ID,
          joinerPub: base64Url(JOINER_PUB),
          scannerMode: "qr",
          joinProof: base64Url(PROOF),
          keyConfirm: base64Url(KEY_CONFIRM)
        }
      }
    ]);
  });

  test("a code join sends scannerMode and key confirmation and omits joinProof", async () => {
    const { client, calls } = clientWith(() => noContent());

    await client.join(SESSION_ID, JOINER_PUB, { mode: "code", keyConfirm: KEY_CONFIRM });

    expect(calls).toEqual([
      {
        url: "/relay/link/join",
        body: {
          sessionId: SESSION_ID,
          joinerPub: base64Url(JOINER_PUB),
          scannerMode: "code",
          keyConfirm: base64Url(KEY_CONFIRM)
        }
      }
    ]);
    expect(Object.prototype.hasOwnProperty.call(calls[0]!.body, "joinProof")).toBe(false);
  });

  test("a legacy join sends neither mode nor confirmation", async () => {
    const { client, calls } = clientWith(() => noContent());

    await client.join(SESSION_ID, JOINER_PUB);

    expect(calls).toEqual([
      {
        url: "/relay/link/join",
        body: { sessionId: SESSION_ID, joinerPub: base64Url(JOINER_PUB) }
      }
    ]);
  });

  test("rejects a qr join without a proof and a code join with one", async () => {
    const { client, calls } = clientWith(() => noContent());

    const invalidInputs: unknown[] = [
      { mode: "qr", keyConfirm: KEY_CONFIRM },
      { mode: "qr", proof: PROOF.slice(0, 31), keyConfirm: KEY_CONFIRM },
      { mode: "code", proof: PROOF, keyConfirm: KEY_CONFIRM },
      { mode: "qr", proof: PROOF },
      { mode: "qr", proof: PROOF, keyConfirm: KEY_CONFIRM.slice(0, 31) },
      { mode: "code" },
      { mode: "code", keyConfirm: KEY_CONFIRM.slice(0, 16) },
      { mode: "nfc", keyConfirm: KEY_CONFIRM }
    ];
    for (const input of invalidInputs) {
      try {
        await client.join(SESSION_ID, JOINER_PUB, input as never);
        throw new Error("expected a rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(LinkClientError);
        expect((error as LinkClientError).code).toBe("invalid-request");
      }
    }
    expect(calls).toHaveLength(0);
  });

  test("lookup returns pairVersion and defaults it to 1", async () => {
    const legacy = clientWith(() =>
      json({ sessionId: SESSION_ID, initiatorPub: base64Url(INITIATOR_PUB), expiresAt: EXPIRES_AT })
    );
    const current = clientWith(() =>
      json({
        sessionId: SESSION_ID,
        initiatorPub: base64Url(INITIATOR_PUB),
        expiresAt: EXPIRES_AT,
        pairVersion: 2
      })
    );

    expect((await legacy.client.lookup("482913")).pairVersion).toBe(1);
    expect((await current.client.lookup("482913")).pairVersion).toBe(2);
    expect(current.calls[0]!.body).toEqual({ code: "482913" });
  });

  test("status reads a qr scanner mode, proof, and confirmation", async () => {
    const { client } = clientWith(() =>
      json({
        status: "joined",
        initiatorPub: base64Url(INITIATOR_PUB),
        joinerPub: base64Url(JOINER_PUB),
        pairVersion: 2,
        scannerMode: "qr",
        joinProof: base64Url(PROOF),
        keyConfirm: base64Url(KEY_CONFIRM),
        expiresAt: EXPIRES_AT
      })
    );

    const status = await client.getStatus(SESSION_ID);
    expect(status.pairVersion).toBe(2);
    expect(status.scannerMode).toBe("qr");
    expect(status.joinProof).toEqual(PROOF);
    expect(status.keyConfirm).toEqual(KEY_CONFIRM);
  });

  test("status reads a code scanner mode and confirmation without a proof", async () => {
    const { client } = clientWith(() =>
      json({
        status: "joined",
        initiatorPub: base64Url(INITIATOR_PUB),
        joinerPub: base64Url(JOINER_PUB),
        pairVersion: 2,
        scannerMode: "code",
        joinProof: null,
        keyConfirm: base64Url(KEY_CONFIRM),
        expiresAt: EXPIRES_AT
      })
    );

    const status = await client.getStatus(SESSION_ID);
    expect(status.scannerMode).toBe("code");
    expect(status.joinProof).toBeNull();
    expect(status.keyConfirm).toEqual(KEY_CONFIRM);
  });

  test("status accepts a legacy or not-yet-joined null mode as null", async () => {
    for (const state of [
      { status: "open" as const, initiatorPub: base64Url(INITIATOR_PUB) },
      {
        status: "joined" as const,
        initiatorPub: base64Url(INITIATOR_PUB),
        joinerPub: base64Url(JOINER_PUB)
      }
    ]) {
      const { client } = clientWith(() => json({ ...state, expiresAt: EXPIRES_AT }));
      const status = await client.getStatus(SESSION_ID);
      expect(status.pairVersion).toBe(1);
      expect(status.scannerMode).toBeNull();
      expect(status.joinProof).toBeNull();
      expect(status.keyConfirm).toBeNull();
    }
  });

  test("status rejects mismatched or malformed mode, proof, and confirmation", async () => {
    const invalid = [
      {
        status: "joined",
        joinerPub: base64Url(JOINER_PUB),
        scannerMode: "qr",
        joinProof: null,
        keyConfirm: base64Url(KEY_CONFIRM)
      },
      {
        status: "joined",
        joinerPub: base64Url(JOINER_PUB),
        scannerMode: "qr",
        joinProof: base64Url(PROOF.slice(0, 31)),
        keyConfirm: base64Url(KEY_CONFIRM)
      },
      {
        status: "joined",
        joinerPub: base64Url(JOINER_PUB),
        scannerMode: "qr",
        joinProof: base64Url(OTHER_PROOF.slice(0, 16)),
        keyConfirm: base64Url(KEY_CONFIRM)
      },
      {
        status: "joined",
        joinerPub: base64Url(JOINER_PUB),
        scannerMode: "qr",
        joinProof: base64Url(PROOF),
        keyConfirm: null
      },
      {
        status: "joined",
        joinerPub: base64Url(JOINER_PUB),
        scannerMode: "qr",
        joinProof: base64Url(PROOF)
      },
      {
        status: "joined",
        joinerPub: base64Url(JOINER_PUB),
        scannerMode: "qr",
        joinProof: base64Url(PROOF),
        keyConfirm: base64Url(KEY_CONFIRM.slice(0, 31))
      },
      {
        status: "joined",
        joinerPub: base64Url(JOINER_PUB),
        scannerMode: "code",
        joinProof: base64Url(PROOF),
        keyConfirm: base64Url(KEY_CONFIRM)
      },
      {
        status: "joined",
        joinerPub: base64Url(JOINER_PUB),
        scannerMode: "code",
        keyConfirm: null
      },
      {
        status: "joined",
        joinerPub: base64Url(JOINER_PUB),
        scannerMode: "nfc",
        joinProof: null,
        keyConfirm: base64Url(KEY_CONFIRM)
      },
      {
        status: "joined",
        joinerPub: base64Url(JOINER_PUB),
        joinProof: base64Url(PROOF),
        keyConfirm: base64Url(KEY_CONFIRM)
      },
      {
        status: "joined",
        joinerPub: base64Url(JOINER_PUB),
        joinProof: null,
        keyConfirm: base64Url(KEY_CONFIRM)
      },
      {
        status: "open",
        scannerMode: "qr",
        joinProof: base64Url(PROOF),
        keyConfirm: base64Url(KEY_CONFIRM)
      }
    ];
    for (const body of invalid) {
      const { client } = clientWith(() =>
        json({
          initiatorPub: base64Url(INITIATOR_PUB),
          expiresAt: EXPIRES_AT,
          pairVersion: 2,
          ...body
        })
      );
      try {
        await client.getStatus(SESSION_ID);
        throw new Error("expected a rejection");
      } catch (error) {
        expect((error as LinkClientError).code).toBe("invalid-response");
      }
    }
  });

  test("rejects a non-numeric or non-positive pairVersion", async () => {
    for (const pairVersion of ["2", 0, -1, 1.5, null]) {
      const { client } = clientWith(() =>
        json({
          status: "open",
          initiatorPub: base64Url(INITIATOR_PUB),
          expiresAt: EXPIRES_AT,
          pairVersion
        })
      );
      try {
        await client.getStatus(SESSION_ID);
        throw new Error("expected a rejection");
      } catch (error) {
        expect((error as LinkClientError).code).toBe("invalid-response");
      }
    }
  });
});
