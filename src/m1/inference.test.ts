import { expect, mock, test } from "bun:test";
import {
  AttestationError,
  MAX_BODY_BYTES,
  ReleaseTrustError,
  buildReleaseFailureReport,
  type VerificationReport
} from "./coreProxy";
import {
  ChatFailure,
  M1_CONTEXT_BUDGET_TOKENS,
  contextBudgetTokens,
  fetchM1Models,
  sendM1Chat,
  streamM1Chat,
  type AttestedClient
} from "./inference";
import {
  M1_CONTEXT_WINDOW_TOKENS,
  M1_MAX_SEND_OUTPUT_TOKENS,
  chatTimeoutMs,
  maxOutputTokens,
  sendTimeoutMs
} from "./config";
import { AuthFailure } from "@/ports/auth";
import { TokenError } from "./token";
import type { DigestStorage } from "./attestation";
import { digestGuardedFetch } from "./coreProxy";
import { DigestPinError, assertReportDigest, trustPinKey, type DigestCheck } from "./trustPin";

const report = {} as VerificationReport;
const TEST_TOKEN = `${Buffer.from(JSON.stringify({ sub: "user-1", exp: 4102444800, scope: "chat" })).toString("base64url")}.c2ln`;
const CACHE_SECRET = "0123456789abcdef".repeat(4);

/** A deterministic session token; the signature is never checked here. */
const getToken = async (): Promise<string> => TEST_TOKEN;

function send(
  client: AttestedClient,
  context: Parameters<typeof sendM1Chat>[1],
  model: string
): ReturnType<typeof sendM1Chat> {
  return sendM1Chat(client, context, model, getToken);
}

function stream(
  client: AttestedClient,
  context: Parameters<typeof streamM1Chat>[1],
  model: string,
  options: Parameters<typeof streamM1Chat>[3] = {}
): ReturnType<typeof streamM1Chat> {
  return streamM1Chat(client, context, model, { getToken, ...options });
}

function client(
  fetchImpl: typeof globalThis.fetch,
  ensureVerified: () => Promise<VerificationReport> = async () => report,
  baseURL = "http://localhost:8080/"
): AttestedClient {
  return {
    baseURL,
    fetch: fetchImpl,
    ensureVerified
  };
}

function sseResponse(chunks: readonly string[], status = 200): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      }
    }),
    {
      status,
      headers: { "Content-Type": "text/event-stream" }
    }
  );
}

function openAfter(chunk: string): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (chunk !== "") controller.enqueue(encoder.encode(chunk));
        // Keep the body open until the reader is cancelled.
      }
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

const HOST = "inference.tinfoil.sh";
const PINNED_DIGEST = "ab".repeat(32);
const OTHER_DIGEST = "cd".repeat(32);

function digestReport(digest: string): VerificationReport {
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
      metadata: { verified_at: "2026-11-30T12:00:00.000Z", host: HOST }
    })
  } as unknown as VerificationReport;
}

function pinnedStorage(digest = PINNED_DIGEST): DigestStorage {
  const values = new Map<string, string>([
    [
      trustPinKey(HOST),
      JSON.stringify({
        version: 1,
        host: HOST,
        digest,
        acceptedAt: "2026-11-30T12:00:00.000Z"
      })
    ]
  ]);
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    }
  };
}

function digestGuardFor(storage: DigestStorage) {
  return (report: VerificationReport): DigestCheck => assertReportDigest(storage, report);
}

test("a send that re-verifies to a different digest is refused before the request", async () => {
  const storage = pinnedStorage();
  const digestGuard = digestGuardFor(storage);
  const requestStarted = mock(() => {});
  const fakeFetch = mock(async () =>
    sseResponse(['data: {"choices":[{"delta":{"content":"x"}}]}'])
  );

  let caught: unknown;
  try {
    await streamM1Chat(
      client(fakeFetch as unknown as typeof globalThis.fetch, async () =>
        digestReport(OTHER_DIGEST)
      ),
      [{ role: "user", content: "not sent" }],
      "gpt-oss-120b",
      { getToken, digestGuard, onRequestStarted: requestStarted }
    );
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(ChatFailure);
  const failure = caught as ChatFailure;
  expect(failure.category).toBe("digest");
  expect(failure.digest).toEqual({
    trust: "changed",
    previousDigest: PINNED_DIGEST,
    observedDigest: OTHER_DIGEST,
    report: digestReport(OTHER_DIGEST).toJSON()
  });
  // No request, no request-started signal, and the pin is untouched.
  expect(fakeFetch).toHaveBeenCalledTimes(0);
  expect(requestStarted).toHaveBeenCalledTimes(0);
  expect(storage.getItem(trustPinKey(HOST))).toContain(PINNED_DIGEST);
  expect(storage.getItem(trustPinKey(HOST))).not.toContain(OTHER_DIGEST);
});

test("the non-streaming send applies the same digest check", async () => {
  const storage = pinnedStorage();
  const fakeFetch = mock(async () => new Response("{}", { status: 200 }));

  let caught: unknown;
  try {
    await sendM1Chat(
      client(fakeFetch as unknown as typeof globalThis.fetch, async () =>
        digestReport(OTHER_DIGEST)
      ),
      [{ role: "user", content: "not sent" }],
      "gpt-oss-120b",
      getToken,
      undefined,
      digestGuardFor(storage)
    );
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(ChatFailure);
  expect((caught as ChatFailure).category).toBe("digest");
  expect(fakeFetch).toHaveBeenCalledTimes(0);
});

test("a send whose digest matches the pin proceeds", async () => {
  const storage = pinnedStorage();
  const fakeFetch = mock(async () =>
    sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"])
  );

  const reply = await streamM1Chat(
    client(fakeFetch as unknown as typeof globalThis.fetch, async () =>
      digestReport(PINNED_DIGEST)
    ),
    [{ role: "user", content: "sent" }],
    "gpt-oss-120b",
    { getToken, digestGuard: digestGuardFor(storage) }
  );

  expect(reply.text).toBe("ok");
  expect(fakeFetch).toHaveBeenCalledTimes(1);
});

test("the transport guard refuses a sealed body under a re-verified digest", async () => {
  const storage = pinnedStorage();
  const assertDigest = digestGuardFor(storage);
  const send = mock(async () => new Response("{}", { status: 200 }));

  const rejecting = digestGuardedFetch(
    () => digestReport(OTHER_DIGEST),
    assertDigest,
    send as unknown as typeof globalThis.fetch
  );

  let caught: unknown;
  try {
    await rejecting("https://proxy.example/v1/chat/completions", {
      method: "POST",
      body: "sealed"
    });
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(DigestPinError);
  expect(caught).toBeInstanceOf(AttestationError);
  expect((caught as DigestPinError).digest).toMatchObject({
    trust: "changed",
    previousDigest: PINNED_DIGEST,
    observedDigest: OTHER_DIGEST
  });
  expect(send).toHaveBeenCalledTimes(0);

  const accepting = digestGuardedFetch(
    () => digestReport(PINNED_DIGEST),
    assertDigest,
    send as unknown as typeof globalThis.fetch
  );
  await accepting("https://proxy.example/v1/chat/completions", { method: "POST", body: "sealed" });
  expect(send).toHaveBeenCalledTimes(1);
});

test("the transport guard fails closed when it cannot name the verification", async () => {
  const send = mock(async () => new Response("{}", { status: 200 }));
  const guarded = digestGuardedFetch(
    () => undefined,
    () => ({ ok: true }),
    send as unknown as typeof globalThis.fetch
  );

  let caught: unknown;
  try {
    await guarded("https://proxy.example/v1/chat/completions", { method: "POST", body: "sealed" });
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(DigestPinError);
  expect((caught as DigestPinError).digest.trust).toBe("unreadable");
  expect(send).toHaveBeenCalledTimes(0);
});

test("sends the assembled context through the sealed client", async () => {
  const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    return new Response(
      JSON.stringify({
        model: "gpt-oss-120b",
        choices: [{ message: { content: "ZEBRAFISH" } }]
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof globalThis.fetch;
  const verify = mock(async () => report);

  const result = await send(
    client(fakeFetch, verify),
    [
      { role: "user", content: "first" },
      { role: "assistant", content: "second" }
    ],
    "gpt-oss-120b"
  );

  expect(result).toEqual({ text: "ZEBRAFISH", model: "gpt-oss-120b" });
  expect(verify).toHaveBeenCalledTimes(1);
  expect(calls).toHaveLength(1);
  expect(String(calls[0]?.input)).toBe("http://localhost:8080/v1/chat/completions");
  expect(calls[0]?.init?.method).toBe("POST");
  expect(calls[0]?.init?.headers).toMatchObject({
    "Content-Type": "application/json",
    Authorization: `Bearer ${TEST_TOKEN}`
  });
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
    model: "gpt-oss-120b",
    messages: [
      { role: "user", content: "first" },
      { role: "assistant", content: "second" }
    ],
    max_tokens: M1_MAX_SEND_OUTPUT_TOKENS
  });
});

test("leaves the reply budget and a safety margin out of the input budget", () => {
  // Even at the 16,384-token cap the input budget stays above 110,592 tokens.
  // This pins the floor, not just positivity.
  expect(M1_CONTEXT_BUDGET_TOKENS).toBeGreaterThanOrEqual(110_592);
  expect(M1_CONTEXT_WINDOW_TOKENS - maxOutputTokens("16384") - 4096).toBe(110_592);
  expect(M1_CONTEXT_BUDGET_TOKENS).toBe(
    M1_CONTEXT_WINDOW_TOKENS - M1_MAX_SEND_OUTPUT_TOKENS - 4096
  );
});

test("the input budget follows the selected model's window", () => {
  expect(contextBudgetTokens(M1_MAX_SEND_OUTPUT_TOKENS, 262_144)).toBe(
    262_144 - M1_MAX_SEND_OUTPUT_TOKENS - 4096
  );
  // A window that cannot cover the reply and the margin leaves no prompt
  // budget; it does not go negative and it does not fall back to the default.
  expect(contextBudgetTokens(M1_MAX_SEND_OUTPUT_TOKENS, 4096)).toBe(0);
  // An unusable window keeps the reviewed default's budget.
  expect(contextBudgetTokens(M1_MAX_SEND_OUTPUT_TOKENS, 0)).toBe(M1_CONTEXT_BUDGET_TOKENS);
});

test("a smaller model window trims more of the conversation", async () => {
  const bodies: string[] = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return sseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`,
      "data: [DONE]\n\n"
    ]);
  }) as typeof globalThis.fetch;

  // 16,384 - 8,192 output - 4,096 margin = 4,096 input tokens. One 20,000
  // character turn costs about 5,000, so a second cannot join it.
  const history = Array.from({ length: 8 }, () => ({
    role: "user" as const,
    content: "x".repeat(20_000)
  }));

  await stream(client(fakeFetch), history, "model", { contextWindow: 16_384 });

  const messages = (JSON.parse(bodies[0] ?? "{}") as { messages?: unknown }).messages;
  expect(messages).toHaveLength(1);
});

test("both send paths ask for the reply budget", async () => {
  const bodies: string[] = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = String(init?.body);
    bodies.push(body);
    return body.includes('"stream":true')
      ? sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"])
      : new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200
        });
  }) as typeof globalThis.fetch;

  await send(client(fakeFetch), [{ role: "user", content: "hi" }], "gpt-oss-120b");
  await stream(
    client(fakeFetch, async () => report),
    [{ role: "user", content: "hi" }],
    "gpt-oss-120b"
  );

  expect(bodies.map((body) => JSON.parse(body).max_tokens)).toEqual([
    M1_MAX_SEND_OUTPUT_TOKENS,
    M1_MAX_SEND_OUTPUT_TOKENS
  ]);
  expect(JSON.parse(bodies[1] ?? "")).toMatchObject({ stream: true });
});

test("the reply budget is reserved from the prompt, not just from max_tokens", async () => {
  const bodies: string[] = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200
    });
  }) as typeof globalThis.fetch;

  // ~120k estimated tokens: outside the 8,192-token budget's input allowance,
  // so the oldest turn is dropped and only the final user turn survives.
  const long = "x".repeat(480_000);
  const context = [
    { role: "user" as const, content: long },
    { role: "assistant" as const, content: "noted" },
    { role: "user" as const, content: "latest" }
  ];

  await send(client(fakeFetch), context, "gpt-oss-120b");
  expect(contextMessages(bodies[0] ?? "")).toHaveLength(1);
});

function contextMessages(body: string): ReadonlyArray<{ readonly role: string }> {
  return (JSON.parse(body) as { readonly messages: ReadonlyArray<{ readonly role: string }> })
    .messages;
}

test("the send deadline is derived from the reply budget", () => {
  if (import.meta.env.VITE_M1_CHAT_TIMEOUT_MS) {
    // A build-time override replaces the computed deadline.
    expect(sendTimeoutMs(M1_MAX_SEND_OUTPUT_TOKENS)).toBe(sendTimeoutMs(4096));
    return;
  }

  expect(sendTimeoutMs(M1_MAX_SEND_OUTPUT_TOKENS)).toBe(chatTimeoutMs(M1_MAX_SEND_OUTPUT_TOKENS));
});

test("the send deadline stops a stream that is still waiting", async () => {
  const error = await stream(
    client((async () => openAfter("")) as unknown as typeof globalThis.fetch),
    [],
    "model",
    { deadlineMs: 5 }
  ).catch((value: unknown) => value);

  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "timeout" });
});

test("still sends a final user turn that alone exceeds the input budget", async () => {
  const bodies: string[] = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200
    });
  }) as typeof globalThis.fetch;

  const oversized = "x".repeat((M1_CONTEXT_BUDGET_TOKENS + 1) * 4);

  await send(client(fakeFetch), [{ role: "user", content: oversized }], "gpt-oss-120b");

  const body = JSON.parse(String(bodies[0])) as {
    readonly messages: ReadonlyArray<{ readonly role: string; readonly content: string }>;
  };
  expect(body.messages).toEqual([{ role: "user", content: oversized }]);
});

test("oversized chat requests fail with 413 before verification, token mint, or inference", async () => {
  const oversized = "x".repeat(MAX_BODY_BYTES);
  const ensureVerified = mock(async (): Promise<VerificationReport> => report);
  const fetchSpy = mock(async () => new Response("{}", { status: 200 }));
  const getTokenSpy = mock(async () => TEST_TOKEN);
  const fake = client(fetchSpy as unknown as typeof globalThis.fetch, ensureVerified);

  const sendError = await sendM1Chat(
    fake,
    [{ role: "user", content: oversized }],
    "model",
    getTokenSpy
  ).catch((value: unknown) => value);
  expect(sendError).toBeInstanceOf(ChatFailure);
  expect(sendError).toMatchObject({ category: "http", status: 413 });

  const streamError = await streamM1Chat(fake, [{ role: "user", content: oversized }], "model", {
    getToken: getTokenSpy
  }).catch((value: unknown) => value);
  expect(streamError).toBeInstanceOf(ChatFailure);
  expect(streamError).toMatchObject({ category: "http", status: 413 });

  expect(ensureVerified).toHaveBeenCalledTimes(0);
  expect(getTokenSpy).toHaveBeenCalledTimes(0);
  expect(fetchSpy).toHaveBeenCalledTimes(0);
});

test("in-limit chat requests still verify, mint a token, and reach inference", async () => {
  const ensureVerified = mock(async (): Promise<VerificationReport> => report);
  const fetchSpy = mock(
    async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
        status: 200
      })
  );
  const getTokenSpy = mock(async () => TEST_TOKEN);
  const fake = client(fetchSpy as unknown as typeof globalThis.fetch, ensureVerified);

  const reply = await sendM1Chat(fake, [{ role: "user", content: "hello" }], "model", getTokenSpy);
  expect(reply.text).toBe("ok");
  expect(ensureVerified).toHaveBeenCalledTimes(1);
  expect(getTokenSpy).toHaveBeenCalledTimes(1);
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});

test("trims the oldest messages to the model's context budget", async () => {
  const bodies: string[] = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200
    });
  }) as typeof globalThis.fetch;

  // 601 messages at 1,000 characters each is roughly 152k estimated tokens,
  // well past the gpt-oss-120b window less the output budget and margin.
  const context = Array.from({ length: 601 }, (_, index) => ({
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `${String(index).padStart(4, "0")}${"x".repeat(996)}`
  }));

  await send(client(fakeFetch), context, "gpt-oss-120b");

  const body = JSON.parse(String(bodies[0])) as {
    readonly messages: ReadonlyArray<{ readonly role: string; readonly content: string }>;
  };

  expect(body.messages.length).toBeLessThan(context.length);
  expect(body.messages[0]?.role).toBe("user");
  expect(body.messages.at(-1)).toEqual(context.at(-1));
  expect(body.messages.at(-1)?.role).toBe("user");
});

test("keeps a path-mounted proxy prefix", async () => {
  let requested = "";
  const fakeFetch = (async (input: RequestInfo | URL) => {
    requested = String(input);
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200
    });
  }) as typeof globalThis.fetch;

  await send(
    client(fakeFetch, async () => report, "https://proxy.example/relay/"),
    [],
    "gpt-oss-120b"
  );

  expect(requested).toBe("https://proxy.example/relay/v1/chat/completions");
});

test("preserves the SDK attestation category through the chat failure", async () => {
  const fakeFetch = async () => {
    throw new AttestationError("peer lacks the attested key");
  };

  const error = await send(
    client(fakeFetch as unknown as typeof globalThis.fetch),
    [],
    "gpt-oss-120b"
  ).catch((value: unknown) => value);

  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "attestation" });
});

test("fails before the request when the verification is no longer valid", async () => {
  const fakeFetch = mock(async () => new Response("{}", { status: 200 }));
  const verify = mock(async () => {
    throw new Error("freshness expired");
  });

  await expect(
    send(client(fakeFetch as unknown as typeof globalThis.fetch, verify), [], "model")
  ).rejects.toThrow("freshness expired");
  expect(fakeFetch).not.toHaveBeenCalled();
});

test("reports an HTTP failure without reading the body", async () => {
  const fakeFetch = async () =>
    new Response(JSON.stringify({ error: "upstream_error" }), { status: 502 });

  const error = await send(
    client(fakeFetch as unknown as typeof globalThis.fetch),
    [{ role: "user", content: "hello" }],
    "model"
  ).catch((value: unknown) => value);

  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "http", status: 502 });
});

test("reports a response without message content", async () => {
  const fakeFetch = async () =>
    new Response(JSON.stringify({ choices: [{ message: {} }] }), { status: 200 });

  const error = await send(
    client(fakeFetch as unknown as typeof globalThis.fetch),
    [],
    "model"
  ).catch((value: unknown) => value);

  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "protocol" });
});

test("reports a non-JSON response", async () => {
  const fakeFetch = async () => new Response("not json", { status: 200 });

  const error = await send(
    client(fakeFetch as unknown as typeof globalThis.fetch),
    [],
    "model"
  ).catch((value: unknown) => value);

  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "protocol" });
});

test("streams SSE deltas across chunk boundaries and stops at [DONE]", async () => {
  const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const chunks = [
    'data: {"model":"gpt-oss-120b","choices":[{"delta":{"content":"ZEB"}}]}\n\n',
    'data: {"choices":[{"del',
    'ta":{"content":"RA"}}]}\n\ndata: {"choices":[{"delta":{"content":"FISH"}}]}\n\n',
    "data: [DONE]\n\n",
    'data: {"choices":[{"delta":{"content":"ignored after done"}}]}\n\n'
  ];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    return sseResponse(chunks);
  }) as typeof globalThis.fetch;
  const verify = mock(async () => report);
  const deltas: string[] = [];

  const result = await stream(
    client(fakeFetch, verify),
    [{ role: "user", content: "hello" }],
    "gpt-oss-120b",
    { onDelta: (delta) => deltas.push(delta) }
  );

  expect(result).toEqual({ text: "ZEBRAFISH", model: "gpt-oss-120b" });
  expect(deltas).toEqual(["ZEB", "RA", "FISH"]);
  expect(verify).toHaveBeenCalledTimes(1);
  expect(calls).toHaveLength(1);
  expect(String(calls[0]?.input)).toBe("http://localhost:8080/v1/chat/completions");
  expect(calls[0]?.init?.headers).toMatchObject({
    Accept: "text/event-stream",
    Authorization: `Bearer ${TEST_TOKEN}`
  });
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
    model: "gpt-oss-120b",
    messages: [{ role: "user", content: "hello" }],
    max_tokens: M1_MAX_SEND_OUTPUT_TOKENS,
    stream: true
  });
});

test("streams reasoning deltas beside the answer, never into it", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"reasoning_content":"Need a "}}]}\n\n',
    'data: {"choices":[{"delta":{"reasoning":"plan."}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"ZEBRA"}}]}\n\n',
    'data: {"choices":[{"delta":{"reasoning":""}}]}\n\n',
    'data: {"choices":[{"delta":{"content":null}}]}\n\n',
    "data: [DONE]\n\n"
  ];
  const fakeFetch = (async () => sseResponse(chunks)) as unknown as typeof globalThis.fetch;
  const content: string[] = [];
  const reasoning: string[] = [];

  const result = await stream(
    client(fakeFetch),
    [{ role: "user", content: "hello" }],
    "gpt-oss-120b",
    {
      onDelta: (delta) => content.push(delta),
      onReasoningDelta: (delta) => reasoning.push(delta)
    }
  );

  expect(result).toEqual({ text: "ZEBRA", model: "gpt-oss-120b" });
  expect(content).toEqual(["ZEBRA"]);
  expect(reasoning).toEqual(["Need a ", "plan."]);
});

test("sends reasoning_effort only when a thinking level was chosen", async () => {
  const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    return sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"]);
  }) as typeof globalThis.fetch;

  await stream(client(fakeFetch), [{ role: "user", content: "hello" }], "gpt-oss-120b", {
    reasoningEffort: "none"
  });

  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
    model: "gpt-oss-120b",
    messages: [{ role: "user", content: "hello" }],
    max_tokens: M1_MAX_SEND_OUTPUT_TOKENS,
    stream: true,
    reasoning_effort: "none"
  });
});

test("reports request start only after verification passes", async () => {
  const started = mock(() => {});
  const fakeFetch = async () =>
    sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"]);

  await stream(client(fakeFetch as unknown as typeof globalThis.fetch), [], "model", {
    onRequestStarted: started
  });

  expect(started).toHaveBeenCalledTimes(1);
});

test("does not report a request start when verification fails", async () => {
  const started = mock(() => {});
  const fakeFetch = mock(async () => sseResponse(["data: [DONE]\n\n"]));
  const verify = mock(async () => {
    throw new AttestationError("peer lacks the attested key");
  });

  await expect(
    stream(client(fakeFetch as unknown as typeof globalThis.fetch, verify), [], "model", {
      onRequestStarted: started
    })
  ).rejects.toBeInstanceOf(ChatFailure);

  expect(started).not.toHaveBeenCalled();
  expect(fakeFetch).not.toHaveBeenCalled();
});

test("keeps a path-mounted proxy prefix for streams", async () => {
  let requested = "";
  const fakeFetch = (async (input: RequestInfo | URL) => {
    requested = String(input);
    return sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"]);
  }) as typeof globalThis.fetch;

  await stream(
    client(fakeFetch, async () => report, "https://proxy.example/relay/"),
    [],
    "model"
  );

  expect(requested).toBe("https://proxy.example/relay/v1/chat/completions");
});

test("fails closed on a malformed SSE frame", async () => {
  const fakeFetch = async () =>
    sseResponse([
      'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
      "data: {not json}\n\n"
    ]);

  const error = await stream(
    client(fakeFetch as unknown as typeof globalThis.fetch),
    [],
    "model"
  ).catch((value: unknown) => value);

  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "protocol" });
});

test("fails closed when the stream ends without [DONE]", async () => {
  const fakeFetch = async () =>
    sseResponse(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n']);

  const error = await stream(
    client(fakeFetch as unknown as typeof globalThis.fetch),
    [],
    "model"
  ).catch((value: unknown) => value);

  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "protocol" });
});

test("fails closed when a stream reports an error or has no content", async () => {
  const errorFrame = await stream(
    client((async () =>
      sseResponse([
        'data: {"error":{"type":"server_error"}}\n\n'
      ])) as unknown as typeof globalThis.fetch),
    [],
    "model"
  ).catch((value: unknown) => value);
  expect(errorFrame).toBeInstanceOf(ChatFailure);
  expect(errorFrame).toMatchObject({ category: "protocol" });

  const empty = await stream(
    client((async () => sseResponse(["data: [DONE]\n\n"])) as unknown as typeof globalThis.fetch),
    [],
    "model"
  ).catch((value: unknown) => value);
  expect(empty).toBeInstanceOf(ChatFailure);
  expect(empty).toMatchObject({ category: "protocol" });
});

test("fails closed on a non-2xx stream response", async () => {
  const fakeFetch = async () => sseResponse(["data: [DONE]\n\n"], 503);

  const error = await stream(
    client(fakeFetch as unknown as typeof globalThis.fetch),
    [{ role: "user", content: "hello" }],
    "model"
  ).catch((value: unknown) => value);

  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "auth_unavailable", status: 503 });
});

test("fails before the stream when verification fails", async () => {
  const fakeFetch = mock(async () => sseResponse(["data: [DONE]\n\n"]));
  const verify = mock(async () => {
    throw new AttestationError("peer lacks the attested key");
  });

  const error = await stream(
    client(fakeFetch as unknown as typeof globalThis.fetch, verify),
    [],
    "model"
  ).catch((value: unknown) => value);

  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "attestation" });
  expect(fakeFetch).not.toHaveBeenCalled();
});

test("aborting mid-stream discards the partial reply", async () => {
  const controller = new AbortController();
  const delta = mock((text: string) => {
    expect(text).toBe("partial");
    controller.abort(new DOMException("stopped by user", "AbortError"));
  });

  const fakeFetch = async () =>
    openAfter('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');

  const error = await stream(client(fakeFetch as unknown as typeof globalThis.fetch), [], "model", {
    signal: controller.signal,
    onDelta: (text) => delta(text)
  }).catch((value: unknown) => value);

  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "aborted" });
  expect(delta).toHaveBeenCalledTimes(1);
});

test("times out while waiting for stream data", async () => {
  const controller = new AbortController();
  const pending = stream(
    client((async () => openAfter("")) as unknown as typeof globalThis.fetch),
    [],
    "model",
    { signal: controller.signal }
  );

  setTimeout(() => {
    controller.abort(new DOMException("timed out", "TimeoutError"));
  }, 5);

  const error = await pending.catch((value: unknown) => value);

  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "timeout" });
});

test("streams retry once after 401 with a forced token and the identical body", async () => {
  const calls: Array<{ headers: Headers; body: string }> = [];
  const forces: boolean[] = [];
  const attested = client((async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      headers: new Headers(init?.headers),
      body: String(init?.body)
    });
    if (calls.length === 1) return new Response(null, { status: 401 });
    return sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"]);
  }) as typeof globalThis.fetch);

  const tokenProvider = async (force = false): Promise<string> => {
    forces.push(force);
    return force ? "second-token" : "first-token";
  };

  const reply = await streamM1Chat(attested, [{ role: "user", content: "hello" }], "model", {
    getToken: tokenProvider
  });

  expect(reply.text).toBe("ok");
  expect(calls).toHaveLength(2);
  expect(forces).toEqual([false, true]);
  expect(calls[0]?.headers.get("Authorization")).toBe("Bearer first-token");
  expect(calls[1]?.headers.get("Authorization")).toBe("Bearer second-token");
  expect(calls[0]?.body).toBe(calls[1]?.body);
  expect(calls[0]?.body).not.toContain("first-token");
});

test("streams give up after a second 401 and cancel both rejected bodies", async () => {
  let cancelled = 0;
  const attested = client((async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("rejected"));
        controller.close();
      },
      cancel() {
        cancelled += 1;
      }
    });
    return new Response(body, { status: 401 });
  }) as unknown as typeof globalThis.fetch);

  let calls = 0;
  const error = await streamM1Chat(attested, [], "model", {
    getToken: async () => {
      calls += 1;
      return `token-${calls}`;
    }
  }).catch((value: unknown) => value);

  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "unauthenticated", status: 401 });
  expect(calls).toBe(2);
  expect(cancelled).toBe(2);
});

test("sendM1Chat retries once after 401 with a forced token", async () => {
  const calls: Array<{ headers: Headers; body: string }> = [];
  const attested = client((async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ headers: new Headers(init?.headers), body: String(init?.body) });
    if (calls.length === 1) return new Response(null, { status: 401 });
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200
    });
  }) as typeof globalThis.fetch);

  const forces: boolean[] = [];
  const reply = await sendM1Chat(attested, [], "model", async (force = false) => {
    forces.push(force);
    return force ? "second-token" : "first-token";
  });

  expect(reply.text).toBe("ok");
  expect(calls).toHaveLength(2);
  expect(forces).toEqual([false, true]);
  expect(calls[0]?.headers.get("Authorization")).toBe("Bearer first-token");
  expect(calls[1]?.headers.get("Authorization")).toBe("Bearer second-token");
  expect(calls[0]?.body).toBe(calls[1]?.body);
});

test("inference without a token provider never sends a sealed request", async () => {
  const ensureVerified = mock(async (): Promise<VerificationReport> => report);
  const streamFetch = mock(async () => sseResponse(["data: [DONE]\n\n"]));
  const streamError = await streamM1Chat(
    client(streamFetch as unknown as typeof globalThis.fetch, ensureVerified),
    [],
    "model",
    {}
  ).catch((value: unknown) => value);

  expect(streamError).toBeInstanceOf(ChatFailure);
  expect(streamError).toMatchObject({ category: "unauthenticated", status: 401 });
  expect(ensureVerified).toHaveBeenCalledTimes(1);
  expect(streamFetch).not.toHaveBeenCalled();

  const sendFetch = mock(async () => new Response("{}", { status: 200 }));
  const sendError = await sendM1Chat(
    client(sendFetch as unknown as typeof globalThis.fetch, ensureVerified),
    [],
    "model"
  ).catch((value: unknown) => value);

  expect(sendError).toBeInstanceOf(ChatFailure);
  expect(sendError).toMatchObject({ category: "unauthenticated", status: 401 });
  expect(ensureVerified).toHaveBeenCalledTimes(2);
  expect(sendFetch).not.toHaveBeenCalled();
});

test("maps 402 and 503 to explicit categories without retrying", async () => {
  for (const [status, category] of [
    [402, "entitlement"],
    [503, "auth_unavailable"]
  ] as const) {
    let calls = 0;
    const attested = client((async () => {
      calls += 1;
      return new Response(null, { status });
    }) as unknown as typeof globalThis.fetch);

    const error = await stream(attested, [], "model").catch((value: unknown) => value);

    expect(error).toBeInstanceOf(ChatFailure);
    expect(error).toMatchObject({ category, status });
    expect(calls).toBe(1);
  }
});

test("maps a busy model service to its own category without retrying", async () => {
  let calls = 0;
  const attested = client((async () => {
    calls += 1;
    return new Response(null, { status: 429 });
  }) as unknown as typeof globalThis.fetch);

  const error = await stream(attested, [], "model").catch((value: unknown) => value);

  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "busy", status: 429 });
  // The chat surface shows this message, so it names the real cause.
  expect((error as ChatFailure).message).toBe("the model service is busy");
  expect(calls).toBe(1);
});

test("a busy model service is busy on the send path too", async () => {
  const attested = client(
    (async () => new Response(null, { status: 429 })) as unknown as typeof globalThis.fetch
  );

  const error = await send(attested, [], "model").catch((value: unknown) => value);

  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "busy", status: 429 });
});

test("maps token-mint failures without sending a request", async () => {
  const cases: Array<readonly [unknown, "unauthenticated" | "auth_unavailable"]> = [
    [new AuthFailure("INVALID_EMAIL_OR_PASSWORD", 401), "unauthenticated"],
    [new AuthFailure("RATE_LIMITED", 429), "auth_unavailable"],
    [new AuthFailure("network"), "auth_unavailable"],
    [new TokenError(), "auth_unavailable"]
  ];

  for (const [mintError, category] of cases) {
    const fetchMock = mock(async () => sseResponse(["data: [DONE]\n\n"]));
    const started = mock(() => {});
    const error = await streamM1Chat(
      client(fetchMock as unknown as typeof globalThis.fetch),
      [],
      "model",
      {
        getToken: async () => {
          throw mintError;
        },
        onRequestStarted: started
      }
    ).catch((value: unknown) => value);

    expect(error).toBeInstanceOf(ChatFailure);
    expect(error).toMatchObject({ category });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(started).not.toHaveBeenCalled();
  }
});

test("a forced token-mint 401 after a rejected request is unauthenticated", async () => {
  let calls = 0;
  const attested = client((async () => {
    calls += 1;
    return new Response(null, { status: 401 });
  }) as unknown as typeof globalThis.fetch);

  const forces: boolean[] = [];
  const error = await streamM1Chat(attested, [], "model", {
    getToken: async (force = false) => {
      forces.push(force);
      if (force) throw new AuthFailure("INVALID_EMAIL_OR_PASSWORD", 401);
      return "first-token";
    }
  }).catch((value: unknown) => value);

  expect(error).toBeInstanceOf(ChatFailure);
  expect(error).toMatchObject({ category: "unauthenticated", status: 401 });
  expect(calls).toBe(1);
  expect(forces).toEqual([false, true]);
});

test("keeps the token out of the request body", async () => {
  let body = "";
  const attested = client((async (_input: RequestInfo | URL, init?: RequestInit) => {
    body = String(init?.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200
    });
  }) as typeof globalThis.fetch);

  await sendM1Chat(attested, [{ role: "user", content: "hello" }], "model", async () => {
    return "very-secret-token";
  });

  expect(body).not.toContain("very-secret-token");
  expect(JSON.parse(body)).not.toHaveProperty("token");
  expect(JSON.parse(body)).not.toHaveProperty("authorization");
});

test("a stream sends user_cache_secret only when the cache secret is non-empty", async () => {
  const bodies: string[] = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"]);
  }) as typeof globalThis.fetch;
  const messages = [{ role: "user" as const, content: "hello" }];

  await streamM1Chat(client(fakeFetch), messages, "model", {
    getToken,
    cacheSecret: CACHE_SECRET
  });
  await streamM1Chat(client(fakeFetch), messages, "model", { getToken, cacheSecret: "" });
  await streamM1Chat(client(fakeFetch), messages, "model", { getToken });

  expect(JSON.parse(bodies[0]!)).toEqual({
    model: "model",
    messages,
    max_tokens: M1_MAX_SEND_OUTPUT_TOKENS,
    stream: true,
    user_cache_secret: CACHE_SECRET
  });
  expect(JSON.parse(bodies[1]!)).toEqual({
    model: "model",
    messages,
    max_tokens: M1_MAX_SEND_OUTPUT_TOKENS,
    stream: true
  });
  expect(JSON.parse(bodies[2]!)).not.toHaveProperty("user_cache_secret");
});

test("a non-streaming send sends user_cache_secret only when non-empty", async () => {
  const bodies: string[] = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200
    });
  }) as typeof globalThis.fetch;
  const attested = client(fakeFetch);
  const messages = [{ role: "user" as const, content: "hello" }];

  await sendM1Chat(attested, messages, "model", getToken, CACHE_SECRET);
  await sendM1Chat(attested, messages, "model", getToken, "");
  await sendM1Chat(attested, messages, "model", getToken);

  expect(JSON.parse(bodies[0]!)).toEqual({
    model: "model",
    messages,
    max_tokens: M1_MAX_SEND_OUTPUT_TOKENS,
    user_cache_secret: CACHE_SECRET
  });
  expect(JSON.parse(bodies[1]!)).toEqual({
    model: "model",
    messages,
    max_tokens: M1_MAX_SEND_OUTPUT_TOKENS
  });
  expect(JSON.parse(bodies[2]!)).not.toHaveProperty("user_cache_secret");
});

test("the stream 401 retry keeps the identical body and the cache secret", async () => {
  const bodies: string[] = [];
  const attested = client((async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(String(init?.body));
    if (bodies.length === 1) return new Response(null, { status: 401 });
    return sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"]);
  }) as typeof globalThis.fetch);
  const forces: boolean[] = [];

  const reply = await streamM1Chat(attested, [{ role: "user", content: "hello" }], "model", {
    cacheSecret: CACHE_SECRET,
    getToken: async (force = false) => {
      forces.push(force);
      return force ? "second-token" : "first-token";
    }
  });

  expect(reply.text).toBe("ok");
  expect(bodies).toHaveLength(2);
  expect(forces).toEqual([false, true]);
  expect(bodies[0]).toBe(bodies[1]);
  expect(JSON.parse(bodies[0]!)).toHaveProperty("user_cache_secret", CACHE_SECRET);
});

test("the sendM1Chat 401 retry keeps the identical body and the cache secret", async () => {
  const bodies: string[] = [];
  const attested = client((async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(String(init?.body));
    if (bodies.length === 1) return new Response(null, { status: 401 });
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200
    });
  }) as typeof globalThis.fetch);
  const forces: boolean[] = [];

  const reply = await sendM1Chat(
    attested,
    [{ role: "user", content: "hello" }],
    "model",
    async (force = false) => {
      forces.push(force);
      return force ? "second-token" : "first-token";
    },
    CACHE_SECRET
  );

  expect(reply.text).toBe("ok");
  expect(bodies).toHaveLength(2);
  expect(forces).toEqual([false, true]);
  expect(bodies[0]).toBe(bodies[1]);
  expect(JSON.parse(bodies[0]!)).toHaveProperty("user_cache_secret", CACHE_SECRET);
});

test("the cache secret never appears in the URL or headers", async () => {
  let url = "";
  let headers = new Headers();
  let body = "";
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    url = String(input);
    headers = new Headers(init?.headers);
    body = String(init?.body);
    return sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"]);
  }) as typeof globalThis.fetch;

  await streamM1Chat(client(fakeFetch), [{ role: "user", content: "hello" }], "model", {
    getToken,
    cacheSecret: CACHE_SECRET
  });

  expect(body).toContain(CACHE_SECRET);
  expect(url).not.toContain(CACHE_SECRET);
  expect(JSON.stringify(Object.fromEntries(headers.entries()))).not.toContain(CACHE_SECRET);
});

test("a non-streaming send keeps the cache secret out of the URL and headers", async () => {
  let url = "";
  let headers = new Headers();
  let body = "";
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    url = String(input);
    headers = new Headers(init?.headers);
    body = String(init?.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200
    });
  }) as typeof globalThis.fetch;

  await sendM1Chat(
    client(fakeFetch),
    [{ role: "user", content: "hello" }],
    "model",
    getToken,
    CACHE_SECRET
  );

  expect(body).toContain(CACHE_SECRET);
  expect(url).not.toContain(CACHE_SECRET);
  expect(JSON.stringify(Object.fromEntries(headers.entries()))).not.toContain(CACHE_SECRET);
});

test("a malformed cache secret rejects as configuration before any fetch", async () => {
  const malformed = ["not-hex", "a".repeat(63), "AB".repeat(32)];
  const messages = [{ role: "user" as const, content: "hello" }];

  for (const cacheSecret of malformed) {
    const fakeFetch = mock(async () => new Response("{}", { status: 200 }));
    const attested = client(fakeFetch as unknown as typeof globalThis.fetch);

    const streamError = await streamM1Chat(attested, messages, "model", {
      getToken,
      cacheSecret
    }).catch((value: unknown) => value);
    expect(streamError).toBeInstanceOf(ChatFailure);
    expect(streamError).toMatchObject({ category: "configuration" });

    const sendError = await sendM1Chat(attested, messages, "model", getToken, cacheSecret).catch(
      (value: unknown) => value
    );
    expect(sendError).toBeInstanceOf(ChatFailure);
    expect(sendError).toMatchObject({ category: "configuration" });

    expect(fakeFetch).not.toHaveBeenCalled();
  }
});

test("keeps a leading system instruction when the budget drops history", async () => {
  const bodies: Array<{
    readonly messages: ReadonlyArray<{ readonly role: string; readonly content: string }>;
  }> = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as (typeof bodies)[number]);
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200
    });
  }) as typeof globalThis.fetch;

  // Enough history to overflow the real request budget. Each turn costs about
  // 1,004 estimated tokens, so the loop below drops several of the oldest.
  const turns = Math.ceil(M1_CONTEXT_BUDGET_TOKENS / 1000) + 4;
  const history = [
    { role: "system" as const, content: "PINNED INSTRUCTION" },
    ...Array.from({ length: turns }, (_, index) => ({
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: "x".repeat(4000)
    })),
    { role: "user" as const, content: "last" }
  ];

  await sendM1Chat(client(fakeFetch), history, "model", getToken);

  const messages = bodies[0]?.messages ?? [];
  expect(messages[0]).toEqual({ role: "system", content: "PINNED INSTRUCTION" });
  expect(messages.at(-1)).toEqual({ role: "user", content: "last" });
  expect(messages.length).toBeLessThan(history.length);
});

test("fetchM1Models reads the router's catalog through the verified client", async () => {
  const calls: Array<{ input: string; init?: RequestInit }> = [];
  const attested = client((async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input: String(input), init });
    return new Response(
      JSON.stringify({
        object: "list",
        data: [
          {
            id: "gpt-oss-120b",
            name: "GPT-OSS 120B",
            type: "chat",
            context_window: 131_072,
            endpoints: ["/v1/chat/completions"]
          },
          { id: "nomic-embed-text", type: "embedding" }
        ]
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof globalThis.fetch);

  const models = await fetchM1Models(attested, getToken);

  expect(models.map((model) => model.id)).toEqual(["gpt-oss-120b"]);
  expect(models[0]?.contextWindow).toBe(131_072);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.input).toBe("http://localhost:8080/v1/models");
  // The proxy accepts only POST under /v1; the router answers its catalog to
  // either method and ignores the body.
  expect(calls[0]?.init?.method).toBe("POST");
  expect(calls[0]?.init?.body).toBe("{}");
  expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe(`Bearer ${TEST_TOKEN}`);
});

test("fetchM1Models retries once after a 401 with a forced token", async () => {
  const tokens: boolean[] = [];
  let calls = 0;
  const attested = client((async () => {
    calls += 1;
    if (calls === 1) return new Response("{}", { status: 401 });
    return new Response(
      JSON.stringify({ object: "list", data: [{ id: "glm-5-3", type: "chat" }] }),
      { status: 200 }
    );
  }) as unknown as typeof globalThis.fetch);

  const models = await fetchM1Models(attested, async (force = false) => {
    tokens.push(force);
    return TEST_TOKEN;
  });

  expect(models.map((model) => model.id)).toEqual(["glm-5-3"]);
  expect(calls).toBe(2);
  expect(tokens).toEqual([false, true]);
});

test("fetchM1Models rejects a body with no chat models", async () => {
  const attested = client(
    (async () => new Response("{}", { status: 200 })) as unknown as typeof globalThis.fetch
  );

  const error = await fetchM1Models(attested, getToken).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ChatFailure);
  expect((error as ChatFailure).category).toBe("protocol");
});

test("fetchM1Models refuses a body past its cap while reading it", async () => {
  // One byte past the 512,000-byte catalog cap. The body is a stream, so this
  // fails during the read rather than after buffering the whole response.
  const attested = client(
    (async () =>
      new Response("x".repeat(512_001), { status: 200 })) as unknown as typeof globalThis.fetch
  );

  const error = await fetchM1Models(attested, getToken).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ChatFailure);
  expect((error as ChatFailure).category).toBe("protocol");
});

test("sends multimodal user content parts unchanged", async () => {
  let body: { messages?: unknown } = {};
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    body = JSON.parse(String(init?.body ?? "{}"));
    return new Response(JSON.stringify({ choices: [{ message: { content: "A receipt." } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }) as typeof globalThis.fetch;
  const parts = [
    { type: "text" as const, text: "What is this?" },
    { type: "image_url" as const, image_url: { url: "data:image/png;base64,AAAA" } }
  ];
  await send(client(fakeFetch), [{ role: "user", content: parts }], "gemma4-31b");
  expect(body.messages).toEqual([{ role: "user", content: parts }]);
});

test("preserves release error and failure report through ChatFailure", async () => {
  const error = new ReleaseTrustError("quote mismatched policy", "release-mismatch");
  error.report = buildReleaseFailureReport("release-mismatch", {
    host: "core.example",
    nowMs: Date.parse("2026-12-01T00:00:00.000Z")
  });
  const failing = client(
    (async () => new Response("{}", { status: 200 })) as unknown as typeof globalThis.fetch,
    async () => {
      throw error;
    }
  );
  const caught = await send(failing, [], "model").catch((value: unknown) => value);
  expect(caught).toBeInstanceOf(ChatFailure);
  expect((caught as ChatFailure).category).toBe("attestation");
  expect((caught as ChatFailure).releaseError).toBe("release-mismatch");
  expect((caught as ChatFailure).releaseReport?.verified_facts?.release_error).toBe(
    "release-mismatch"
  );
});
