/**
 * Native relay-pass transport.
 *
 * The relay pass source runs in the webview, but the session token lives in
 * Rust. This adapter forwards only the two pass paths to a narrow Rust command
 * that attaches the bearer; it is not a general authenticated fetch.
 */

import type { NativeInvoke } from "./m1Session";

const PASS_PATHS = new Set(["/api/relay/pass", "/api/relay/pass/challenge"]);
const BASE = "https://native.invalid";

export type PassFetchReply = {
  readonly status: number;
  readonly body: string;
};

export type PassFetch = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

export function createNativePassFetch(invoke: NativeInvoke): PassFetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    let url: URL;
    try {
      url = new URL(raw, BASE);
    } catch {
      throw new TypeError("The relay pass URL is invalid.");
    }
    if (!PASS_PATHS.has(url.pathname) || url.search !== "" || url.hash !== "") {
      throw new TypeError("The relay pass transport only serves the pass endpoints.");
    }

    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") {
      throw new TypeError("The relay pass transport only serves GET and POST.");
    }
    let body: string | null = null;
    if (method === "POST") {
      if (typeof init?.body !== "string") {
        throw new TypeError("The relay pass POST body must be JSON text.");
      }
      body = init.body;
    }

    const reply = await invoke<PassFetchReply>("m1_pass_fetch", {
      request: { method, path: url.pathname, body }
    });
    if (!Number.isInteger(reply.status) || reply.status < 100 || reply.status > 599) {
      throw new TypeError("The relay pass service returned an invalid status.");
    }
    return new Response(reply.body, {
      status: reply.status,
      headers: { "content-type": "application/json" }
    });
  };
}
