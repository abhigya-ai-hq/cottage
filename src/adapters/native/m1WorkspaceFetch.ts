/**
 * Native workspace transport.
 *
 * The workspace client runs in the webview, but the session token lives in
 * Rust and never crosses IPC. This adapter forwards only the four workspace
 * paths to the narrow `m1_workspace_fetch` command, which attaches the bearer
 * and enforces the same path, method, and body contract.
 *
 * Browser `RequestInit` keys other than `method`, `body`, and `signal` are
 * ignored: credentials, cookies, headers, and redirects never reach the
 * command.
 */

import { createWorkspaceAccessClient, type WorkspaceAccess } from "@/m1/workspaceAccess";
import type { NativeInvoke } from "./m1Session";

const WORKSPACE_MAX_BODY_BYTES = 8 * 1024;
/** Slightly above the Rust 10-second budget so the command deadline settles first. */
export const NATIVE_WORKSPACE_TIMEOUT_MS = 15_000;

type WorkspacePath =
  | "/api/workspace"
  | "/api/workspace/claim"
  | "/api/workspace/device"
  | "/api/workspace/reset";

type WorkspaceEndpoint = {
  readonly method: "GET" | "POST";
  readonly body: "none" | "json";
};

const WORKSPACE_ENDPOINTS: Readonly<Record<WorkspacePath, WorkspaceEndpoint>> = {
  "/api/workspace": { method: "GET", body: "none" },
  "/api/workspace/claim": { method: "POST", body: "json" },
  "/api/workspace/device": { method: "POST", body: "json" },
  "/api/workspace/reset": { method: "POST", body: "none" }
};

export type WorkspaceFetchReply = {
  readonly status: number;
  readonly body: string;
};

export type WorkspaceFetch = (input: string, init?: RequestInit) => Promise<Response>;

function isWorkspacePath(value: unknown): value is WorkspacePath {
  return (
    typeof value === "string" && Object.prototype.hasOwnProperty.call(WORKSPACE_ENDPOINTS, value)
  );
}

function abortError(): Error {
  if (typeof DOMException === "function") {
    return new DOMException("The workspace request was aborted.", "AbortError");
  }
  const error = new Error("The workspace request was aborted.");
  error.name = "AbortError";
  return error;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function isSignedOut(error: unknown): boolean {
  return error === "signed-out" || (error instanceof Error && error.message === "signed-out");
}

function responseForReply(reply: unknown): Response {
  if (typeof reply !== "object" || reply === null || Array.isArray(reply)) {
    throw new TypeError("The workspace service returned an invalid reply.");
  }
  const record = reply as { readonly status?: unknown; readonly body?: unknown };
  if (
    typeof record.status !== "number" ||
    !Number.isInteger(record.status) ||
    record.status < 200 ||
    record.status > 599
  ) {
    throw new TypeError("The workspace service returned an invalid status.");
  }
  if (typeof record.body !== "string") {
    throw new TypeError("The workspace service returned an invalid body.");
  }
  const status = record.status;
  if (status === 204 || status === 205 || status === 304) {
    if (record.body !== "") {
      throw new TypeError("The workspace service returned an invalid body for its status.");
    }
    return new Response(null, { status });
  }
  return new Response(record.body, {
    status,
    headers: { "content-type": "application/json" }
  });
}

export function createNativeWorkspaceFetch(invoke: NativeInvoke): WorkspaceFetch {
  return (input: string, init?: RequestInit): Promise<Response> => {
    try {
      if (!isWorkspacePath(input)) {
        throw new TypeError("The workspace transport only serves the workspace paths.");
      }
      const endpoint = WORKSPACE_ENDPOINTS[input];

      const rawMethod: unknown = init?.method ?? "GET";
      if (typeof rawMethod !== "string" || rawMethod !== endpoint.method) {
        throw new TypeError("The workspace transport only serves the route's method.");
      }
      const method = endpoint.method;

      const rawBody: unknown = init?.body;
      let body: string | null = null;
      if (endpoint.body === "json") {
        if (typeof rawBody !== "string" || rawBody.trim() === "") {
          throw new TypeError("The workspace POST body must be JSON text.");
        }
        if (byteLength(rawBody) > WORKSPACE_MAX_BODY_BYTES) {
          throw new TypeError("The workspace request body is too large.");
        }
        body = rawBody;
      } else if (rawBody !== undefined && rawBody !== null) {
        throw new TypeError("The workspace route does not accept a body.");
      }

      const signal = init?.signal ?? null;
      if (signal !== null && signal.aborted) {
        return Promise.reject(abortError());
      }

      return new Promise<Response>((resolve, reject) => {
        let settled = false;
        const cleanup = (): void => {
          signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(abortError());
        };
        if (signal !== null) {
          signal.addEventListener("abort", onAbort, { once: true });
        }

        invoke<WorkspaceFetchReply>("m1_workspace_fetch", {
          request: { method, path: input, body }
        }).then(
          (reply) => {
            if (settled) return;
            settled = true;
            cleanup();
            try {
              resolve(responseForReply(reply));
            } catch (error) {
              reject(error);
            }
          },
          (error: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (isSignedOut(error)) {
              resolve(
                new Response(JSON.stringify({ error: "unauthorized" }), {
                  status: 401,
                  headers: { "content-type": "application/json" }
                })
              );
              return;
            }
            reject(new TypeError("The workspace service could not be reached."));
          }
        );
      });
    } catch (error) {
      return Promise.reject(error);
    }
  };
}

/** One native workspace client for every native shell, sharing the Rust budget. */
export function createNativeWorkspaceAccess(invoke: NativeInvoke): WorkspaceAccess {
  return createWorkspaceAccessClient({
    fetch: createNativeWorkspaceFetch(invoke),
    timeoutMs: NATIVE_WORKSPACE_TIMEOUT_MS
  });
}
