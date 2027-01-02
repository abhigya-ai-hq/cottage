import { describe, expect, test } from "bun:test";
import type { FeedbackInput, FeedbackPort, FeedbackSubmitResult } from "@/ports/feedback";
import type { PlatformRealm } from "@/platform/platform";
import { resolveFeedbackPort } from "./resolveFeedbackPort";

const INPUT: FeedbackInput = {
  kind: "bug",
  title: "Broken",
  details: "Something broke.",
  platform: "web",
  appVersion: "1.0.0"
};

const REALMS: readonly PlatformRealm[] = ["web", "desktop", "ios", "android", "unsupported"];

function suppliedPort(result: FeedbackSubmitResult): FeedbackPort {
  return {
    submit: async () => result
  };
}

describe("resolveFeedbackPort", () => {
  test("returns a supplied port unchanged in every realm", () => {
    const supplied = suppliedPort({ kind: "ok" });
    for (const realm of REALMS) {
      for (const nativeWebview of [false, true]) {
        for (const hasWindow of [false, true]) {
          expect(resolveFeedbackPort({ supplied, realm, nativeWebview, hasWindow })).toBe(supplied);
        }
      }
    }
  });

  test("returns a native client for a native webview without a supplied port", async () => {
    const originalFetch = globalThis.fetch;
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return new Response("{}", { status: 201 });
    }) as unknown as typeof fetch;
    try {
      const port = resolveFeedbackPort({
        realm: "desktop",
        nativeWebview: true,
        hasWindow: true
      });
      expect(port).not.toBeNull();
      const result = await port?.submit(INPUT);
      expect(result).toEqual({ kind: "unknown" });
      expect(fetched).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("returns null when there is no window and not native", () => {
    expect(
      resolveFeedbackPort({ realm: "web", nativeWebview: false, hasWindow: false })
    ).toBeNull();
  });

  test("returns null for the unsupported realm without a supplied port", () => {
    expect(
      resolveFeedbackPort({ realm: "unsupported", nativeWebview: false, hasWindow: true })
    ).toBeNull();
    expect(
      resolveFeedbackPort({ realm: "unsupported", nativeWebview: true, hasWindow: true })
    ).toBeNull();
  });

  test("returns a web client for a browser", async () => {
    const originalFetch = globalThis.fetch;
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response("{}", { status: 201 });
    }) as unknown as typeof fetch;
    try {
      const port = resolveFeedbackPort({
        realm: "web",
        nativeWebview: false,
        hasWindow: true
      });
      expect(port).not.toBeNull();
      expect(await port?.submit(INPUT)).toEqual({ kind: "ok" });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe("/api/feedback");
      expect(calls[0]?.init?.method).toBe("POST");
      expect(calls[0]?.init?.credentials).toBe("same-origin");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
