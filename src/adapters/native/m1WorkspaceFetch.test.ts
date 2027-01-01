import { expect, test } from "bun:test";
import { createNativeWorkspaceAccess, createNativeWorkspaceFetch } from "./m1WorkspaceFetch";
import type { NativeInvoke } from "./m1Session";
import { createWorkspaceAccessClient, type WorkspaceFetch } from "@/m1/workspaceAccess";

type Call = { command: string; args: unknown };

function queuedInvoke(
  calls: Call[],
  replies: Array<{ status: number; body: string } | Error>
): NativeInvoke {
  const queue = [...replies];
  return (async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
    const next = queue.shift();
    if (next === undefined) throw new Error("unexpected invoke");
    if (next instanceof Error || typeof next === "string") throw next;
    return next;
  }) as unknown as NativeInvoke;
}

function recordingInvoke(calls: Call[]): NativeInvoke {
  return (async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
    return { status: 200, body: "{}" };
  }) as unknown as NativeInvoke;
}

const OWNER_PUB = "A".repeat(43);
const DEVICE_ID = "B".repeat(43);
const LABEL = "MacBook Pro";

test("forwards exact request for all four endpoints and ignores extra init keys", async () => {
  const calls: Call[] = [];
  const fetchImpl = createNativeWorkspaceFetch(
    queuedInvoke(calls, [
      { status: 200, body: '{"state":"none"}' },
      { status: 201, body: '{"workspaceId":"ws-1","envelopeScope":"scope-1"}' },
      { status: 200, body: '{"status":"active","workspaceId":"ws-1","envelopeScope":"scope-1"}' },
      { status: 200, body: '{"ok":true}' }
    ])
  );

  const state = await fetchImpl("/api/workspace", {
    method: "GET",
    credentials: "include",
    headers: { authorization: "Bearer stolen", cookie: "session=stolen" },
    cache: "no-store",
    mode: "same-origin",
    redirect: "error",
    referrerPolicy: "no-referrer"
  });
  expect(state.status).toBe(200);
  expect(await state.json()).toEqual({ state: "none" });

  const claimBody = JSON.stringify({
    ownerAuthPub: OWNER_PUB,
    deviceId: DEVICE_ID,
    label: LABEL
  });
  const claim = await fetchImpl("/api/workspace/claim", {
    method: "POST",
    headers: { "content-type": "application/json", "x-extra": "no" },
    body: claimBody,
    credentials: "include"
  });
  expect(claim.status).toBe(201);
  expect(await claim.json()).toEqual({ workspaceId: "ws-1", envelopeScope: "scope-1" });

  const deviceBody = JSON.stringify({
    ownerAuthPub: OWNER_PUB,
    locator: "C".repeat(43),
    deviceId: DEVICE_ID,
    label: LABEL
  });
  const device = await fetchImpl("/api/workspace/device", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: deviceBody
  });
  expect(device.status).toBe(200);

  const reset = await fetchImpl("/api/workspace/reset", {
    method: "POST",
    credentials: "include",
    headers: { cookie: "session=stolen" }
  });
  expect(reset.status).toBe(200);

  expect(calls).toEqual([
    {
      command: "m1_workspace_fetch",
      args: { request: { method: "GET", path: "/api/workspace", body: null } }
    },
    {
      command: "m1_workspace_fetch",
      args: { request: { method: "POST", path: "/api/workspace/claim", body: claimBody } }
    },
    {
      command: "m1_workspace_fetch",
      args: { request: { method: "POST", path: "/api/workspace/device", body: deviceBody } }
    },
    {
      command: "m1_workspace_fetch",
      args: { request: { method: "POST", path: "/api/workspace/reset", body: null } }
    }
  ]);
  for (const call of calls) {
    expect(Object.keys(call.args as object)).toEqual(["request"]);
    expect(Object.keys((call.args as { request: object }).request)).toEqual([
      "method",
      "path",
      "body"
    ]);
  }
  expect(JSON.stringify(calls)).not.toContain("stolen");
});

test("rejects invalid paths, methods, and bodies before invoking", async () => {
  const calls: Call[] = [];
  const fetchImpl = createNativeWorkspaceFetch(recordingInvoke(calls));
  const validBody = JSON.stringify({ ownerAuthPub: OWNER_PUB, deviceId: DEVICE_ID, label: LABEL });

  await expect(fetchImpl("https://app.cottage.abhigya.ai/api/workspace")).rejects.toThrow();
  await expect(fetchImpl("/api/workspace?x=1")).rejects.toThrow();
  await expect(fetchImpl("/api/workspace#frag")).rejects.toThrow();
  await expect(fetchImpl("/api/workspace/")).rejects.toThrow();
  await expect(fetchImpl("/api/auth/get-session")).rejects.toThrow();
  await expect(fetchImpl("//evil.example/api/workspace")).rejects.toThrow();
  await expect(fetchImpl("/api/workspace", { method: "POST" })).rejects.toThrow();
  await expect(fetchImpl("/api/workspace", { method: "get" })).rejects.toThrow();
  await expect(fetchImpl("/api/workspace", { method: "GET", body: "{}" })).rejects.toThrow();
  await expect(fetchImpl("/api/workspace/claim", { method: "GET" })).rejects.toThrow();
  await expect(fetchImpl("/api/workspace/claim", { method: "POST" })).rejects.toThrow();
  await expect(
    fetchImpl("/api/workspace/claim", { method: "POST", body: "   " })
  ).rejects.toThrow();
  await expect(
    fetchImpl("/api/workspace/claim", {
      method: "POST",
      body: new URLSearchParams({ a: "b" }) as unknown as BodyInit
    })
  ).rejects.toThrow();
  await expect(
    fetchImpl("/api/workspace/claim", { method: "POST", body: { a: "b" } as unknown as string })
  ).rejects.toThrow();
  await expect(
    fetchImpl("/api/workspace/device", {
      method: "POST",
      body: JSON.stringify({ label: "é".repeat(4097) })
    })
  ).rejects.toThrow();
  await expect(
    fetchImpl("/api/workspace/reset", { method: "POST", body: "{}" })
  ).rejects.toThrow();
  await expect(fetchImpl("/api/workspace/reset", { method: "GET" })).rejects.toThrow();
  expect(calls).toHaveLength(0);

  await fetchImpl("/api/workspace/claim", { method: "POST", body: validBody });
  expect(calls).toHaveLength(1);
});

test("returns Responses, maps signed-out to 401, and rejects malformed replies", async () => {
  const signedOutCalls: Call[] = [];
  const fetchImpl = createNativeWorkspaceFetch(
    queuedInvoke(signedOutCalls, ["signed-out" as unknown as Error])
  );
  const signedOut = await fetchImpl("/api/workspace", { method: "GET" });
  expect(signedOut.status).toBe(401);
  expect(await signedOut.json()).toEqual({ error: "unauthorized" });

  const errorSignedOutCalls: Call[] = [];
  const errorSignedOut = createNativeWorkspaceFetch(
    queuedInvoke(errorSignedOutCalls, [new Error("signed-out")])
  );
  expect((await errorSignedOut("/api/workspace")).status).toBe(401);

  for (const status of [204, 205, 304]) {
    const calls: Call[] = [];
    const fetchImpl = createNativeWorkspaceFetch(
      queuedInvoke(calls, [{ status, body: "" }])
    );
    const response = await fetchImpl("/api/workspace", { method: "GET" });
    expect(response.status).toBe(status);
    expect(response.body).toBeNull();
  }

  const malformed: unknown[] = [
    null,
    "{}",
    [],
    {},
    { status: 200 },
    { status: "200", body: "{}" },
    { status: 200.5, body: "{}" },
    { status: 100, body: "{}" },
    { status: 199, body: "{}" },
    { status: 600, body: "{}" },
    { status: 200, body: 7 },
    { status: 200, body: null },
    { status: 204, body: "not empty" },
    { status: 205, body: "{}" },
    { status: 304, body: "x" }
  ];
  for (const reply of malformed) {
    const calls: Call[] = [];
    const fetchImpl = createNativeWorkspaceFetch(
      queuedInvoke(calls, [reply as { status: number; body: string }])
    );
    await expect(fetchImpl("/api/workspace", { method: "GET" })).rejects.toThrow();
  }

  const transport = createNativeWorkspaceFetch(
    queuedInvoke([], ["signed-out" as unknown as Error])
  );
  expect(transport).toBeDefined();
});

test("abort rejects pre-aborted requests without invoking", async () => {
  const calls: Call[] = [];
  const fetchImpl = createNativeWorkspaceFetch(recordingInvoke(calls));
  const controller = new AbortController();
  controller.abort();
  await expect(
    fetchImpl("/api/workspace", { method: "GET", signal: controller.signal })
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toHaveLength(0);
});

test("abort rejects mid-flight immediately, removes the listener, and ignores late results", async () => {
  const calls: Call[] = [];
  let resolveInvoke: (reply: { status: number; body: string }) => void = () => {};
  const invoke = ((command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
    return new Promise<{ status: number; body: string }>((resolve) => {
      resolveInvoke = resolve;
    });
  }) as unknown as NativeInvoke;

  let aborted = false;
  const listeners = new Set<() => void>();
  let added = 0;
  let removed = 0;
  const signal = {
    get aborted() {
      return aborted;
    },
    addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
      added += 1;
      listeners.add(listener as () => void);
    },
    removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
      removed += 1;
      listeners.delete(listener as () => void);
    }
  } as unknown as AbortSignal;

  const fetchImpl = createNativeWorkspaceFetch(invoke);
  const pending = fetchImpl("/api/workspace", { method: "GET", signal });
  expect(calls).toHaveLength(1);
  expect(added).toBe(1);
  expect(listeners.size).toBe(1);

  aborted = true;
  for (const listener of [...listeners]) listener();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(removed).toBe(1);
  expect(listeners.size).toBe(0);

  resolveInvoke({ status: 200, body: '{"state":"none"}' });
  await Promise.resolve();
  expect(calls).toHaveLength(1);
});

test("normal settlement removes the abort listener", async () => {
  let removed = 0;
  let added = 0;
  const signal = {
    aborted: false,
    addEventListener: () => {
      added += 1;
    },
    removeEventListener: () => {
      removed += 1;
    }
  } as unknown as AbortSignal;
  const fetchImpl = createNativeWorkspaceFetch(
    queuedInvoke([], [{ status: 200, body: "{}" }])
  );
  const response = await fetchImpl("/api/workspace", { method: "GET", signal });
  expect(response.status).toBe(200);
  expect(added).toBe(1);
  expect(removed).toBe(1);
});

test("integration with the real client forwards exact invoke args and maps outcomes", async () => {
  const calls: Call[] = [];
  const fetchImpl: WorkspaceFetch = createNativeWorkspaceFetch(
    queuedInvoke(calls, [
      { status: 200, body: JSON.stringify({ state: "none" }) },
      {
        status: 201,
        body: JSON.stringify({ workspaceId: "ws-1", envelopeScope: "scope-1" })
      },
      {
        status: 200,
        body: JSON.stringify({ status: "active", workspaceId: "ws-1", envelopeScope: "scope-2" })
      },
      { status: 410, body: JSON.stringify({ error: "workspace_reset" }) },
      { status: 429, body: JSON.stringify({ error: "quota_reset_limited", retryAt: "2030-01-01T00:00:00.000Z" }) },
      { status: 200, body: JSON.stringify({ ok: true }) },
      "signed-out" as unknown as Error,
      { status: 403, body: JSON.stringify({ error: "forbidden" }) }
    ])
  );
  const client = createWorkspaceAccessClient({ fetch: fetchImpl, timeoutMs: 15_000 });

  expect(await client.getState()).toEqual({ kind: "ok", state: { kind: "none" } });
  expect(
    await client.claim({ ownerAuthPub: OWNER_PUB, deviceId: DEVICE_ID, label: LABEL })
  ).toEqual({ kind: "ok", workspaceId: "ws-1", envelopeScope: "scope-1" });
  expect(
    await client.reportDevice({ ownerAuthPub: OWNER_PUB, deviceId: DEVICE_ID, label: LABEL })
  ).toEqual({ kind: "active", workspaceId: "ws-1", envelopeScope: "scope-2" });
  expect(
    await client.reportDevice({ ownerAuthPub: OWNER_PUB, deviceId: DEVICE_ID, label: LABEL })
  ).toEqual({ kind: "workspace_reset" });

  const quota = await client.reportDevice({
    ownerAuthPub: OWNER_PUB,
    deviceId: DEVICE_ID,
    label: LABEL
  });
  expect(quota.kind).toBe("error");
  if (quota.kind === "error") {
    expect(quota.error.code).toBe("quota_reset_limited");
    expect(quota.error.retryAt).toBe("2030-01-01T00:00:00.000Z");
  }

  expect(await client.reset()).toEqual({ kind: "ok" });

  const expired = await client.getState();
  expect(expired.kind).toBe("error");
  if (expired.kind === "error") expect(expired.error.code).toBe("expired");

  // The backend answers 403 for an unentitled account; the existing client maps
  // both 401 and 403 to `expired`. Normal users are stopped earlier by the
  // entitlement gate before the workspace gate runs.
  const forbidden = await client.getState();
  expect(forbidden.kind).toBe("error");
  if (forbidden.kind === "error") expect(forbidden.error.code).toBe("expired");

  const claimBody = JSON.stringify({
    ownerAuthPub: OWNER_PUB,
    deviceId: DEVICE_ID,
    label: LABEL
  });
  expect(calls.map((call) => call.args)).toEqual([
    { request: { method: "GET", path: "/api/workspace", body: null } },
    { request: { method: "POST", path: "/api/workspace/claim", body: claimBody } },
    {
      request: {
        method: "POST",
        path: "/api/workspace/device",
        body: JSON.stringify({ ownerAuthPub: OWNER_PUB, deviceId: DEVICE_ID, label: LABEL })
      }
    },
    {
      request: {
        method: "POST",
        path: "/api/workspace/device",
        body: JSON.stringify({ ownerAuthPub: OWNER_PUB, deviceId: DEVICE_ID, label: LABEL })
      }
    },
    {
      request: {
        method: "POST",
        path: "/api/workspace/device",
        body: JSON.stringify({ ownerAuthPub: OWNER_PUB, deviceId: DEVICE_ID, label: LABEL })
      }
    },
    { request: { method: "POST", path: "/api/workspace/reset", body: null } },
    { request: { method: "GET", path: "/api/workspace", body: null } },
    { request: { method: "GET", path: "/api/workspace", body: null } }
  ]);
  for (const call of calls) {
    expect(call.command).toBe("m1_workspace_fetch");
    expect(Object.keys(call.args as object)).toEqual(["request"]);
  }
});

test("createNativeWorkspaceAccess wires one client through the invoke bridge", async () => {
  const calls: Call[] = [];
  const access = createNativeWorkspaceAccess(
    queuedInvoke(calls, [
      { status: 200, body: JSON.stringify({ state: "exists", devices: [] }) }
    ])
  );
  const result = await access.getState();
  expect(result).toEqual({ kind: "ok", state: { kind: "exists", devices: [] } });
  expect(calls).toEqual([
    {
      command: "m1_workspace_fetch",
      args: { request: { method: "GET", path: "/api/workspace", body: null } }
    }
  ]);
});
