import { describe, expect, test } from "bun:test";
import type { FeedbackInput, FeedbackSubmitResult } from "@/ports/feedback";
import { createWebFeedbackClient, resultForFeedbackStatus } from "./feedback";

const VALID_INPUT: FeedbackInput = {
  kind: "bug",
  title: "Sign-in fails",
  details: "It fails after the update.",
  platform: "web",
  appVersion: "1.2.3"
};

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function harness(handler: (url: string, init: RequestInit | undefined) => Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { port: createWebFeedbackClient(fetchImpl), calls };
}

describe("createWebFeedbackClient", () => {
  test("posts the exact input to /api/feedback with same-origin credentials", async () => {
    const { port, calls } = harness(async () => new Response("{}", { status: 201 }));

    const result = await port.submit(VALID_INPUT);

    expect(result).toEqual({ kind: "ok" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/feedback");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.credentials).toBe("same-origin");
    expect(calls[0]?.init?.headers).toEqual({ "content-type": "application/json" });
    expect(calls[0]?.init?.body).toBe(JSON.stringify(VALID_INPUT));
  });

  test("maps every status to its result variant", async () => {
    const expected: readonly (readonly [number, FeedbackSubmitResult["kind"]])[] = [
      [201, "ok"],
      [400, "invalid"],
      [413, "invalid"],
      [401, "unauthenticated"],
      [403, "unavailable"],
      [503, "unavailable"],
      [429, "rate_limited"],
      [500, "unknown"],
      [204, "unknown"]
    ];
    for (const [status, kind] of expected) {
      const { port } = harness(async () => new Response("", { status }));
      expect(await port.submit(VALID_INPUT)).toEqual({ kind });
      expect(resultForFeedbackStatus(status)).toEqual({ kind });
    }
    expect(resultForFeedbackStatus(0)).toEqual({ kind: "unknown" });
    expect(resultForFeedbackStatus(418)).toEqual({ kind: "unknown" });
  });

  test("maps a rejected fetch to network", async () => {
    const { port } = harness(async () => {
      throw new TypeError("Failed to fetch");
    });

    expect(await port.submit(VALID_INPUT)).toEqual({ kind: "network" });
  });

  test("never reads the response body and resolves only the status variant", async () => {
    let read = false;
    const response = {
      status: 429,
      get body() {
        read = true;
        throw new Error("body must not be read");
      },
      text: async () => {
        read = true;
        throw new Error("body must not be read");
      },
      json: async () => {
        read = true;
        throw new Error("body must not be read");
      }
    } as unknown as Response;
    const { port } = harness(async () => response);

    const result = await port.submit(VALID_INPUT);

    expect(result).toEqual({ kind: "rate_limited" });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(read).toBe(false);
  });

  test("a 429 with a server error body exposes none of the body text", async () => {
    const { port } = harness(
      async () => new Response(JSON.stringify({ error: "secret detail" }), { status: 429 })
    );

    const result = await port.submit(VALID_INPUT);

    expect(result).toEqual({ kind: "rate_limited" });
    expect(JSON.stringify(result)).not.toContain("secret detail");
  });
});
