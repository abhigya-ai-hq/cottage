import { expect, test } from "bun:test";
import { createWorkspaceAccessClient, type WorkspaceFetch } from "./workspaceAccess";

const OWNER_PUB = "A".repeat(43);
const DEVICE_ID = "B".repeat(43);
const LOCATOR = "C".repeat(43);
const LABEL = "Chrome on macOS";

function ok(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

function err(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

interface Call {
  input: string;
  init?: RequestInit;
}

function recorder(impl: (input: string, init?: RequestInit) => Response): {
  fetch: WorkspaceFetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetch: WorkspaceFetch = (input, init) => {
    calls.push({ input, init });
    return Promise.resolve(impl(input, init));
  };
  return { fetch, calls };
}

test("getState parses none", async () => {
  const { fetch } = recorder(() => ok({ state: "none" }));
  const client = createWorkspaceAccessClient({ fetch });
  const result = await client.getState();
  expect(result.kind).toBe("ok");
  if (result.kind === "ok") expect(result.state).toEqual({ kind: "none" });
});

test("getState parses exists with device rows", async () => {
  const { fetch } = recorder(() =>
    ok({
      state: "exists",
      devices: [
        { label: "Chrome on macOS", lastSeenAt: "2026-11-12T10:00:00.000Z" },
        { label: "", lastSeenAt: "" }
      ]
    })
  );
  const client = createWorkspaceAccessClient({ fetch });
  const result = await client.getState();
  expect(result.kind).toBe("ok");
  if (result.kind === "ok" && result.state.kind === "exists") {
    expect(result.state.devices).toEqual([
      { label: "Chrome on macOS", lastSeenAt: "2026-11-12T10:00:00.000Z" }
    ]);
  }
});

test("getState parses resetting and setup_incomplete", async () => {
  const retryable = createWorkspaceAccessClient({
    fetch: recorder(() => ok({ state: "resetting", retryable: true })).fetch
  });
  const r1 = await retryable.getState();
  expect(r1.kind).toBe("ok");
  if (r1.kind === "ok") expect(r1.state).toEqual({ kind: "resetting", retryable: true });

  const nonRetryable = createWorkspaceAccessClient({
    fetch: recorder(() => ok({ state: "resetting" })).fetch
  });
  const r2 = await nonRetryable.getState();
  expect(r2.kind).toBe("ok");
  if (r2.kind === "ok") expect(r2.state).toEqual({ kind: "resetting", retryable: false });

  const incomplete = createWorkspaceAccessClient({
    fetch: recorder(() => ok({ state: "setup_incomplete" })).fetch
  });
  const r3 = await incomplete.getState();
  expect(r3.kind).toBe("ok");
  if (r3.kind === "ok") expect(r3.state).toEqual({ kind: "setup_incomplete" });
});

test("getState treats an unknown state and a 500 as malformed/unavailable", async () => {
  const unknown = createWorkspaceAccessClient({
    fetch: recorder(() => ok({ state: "definitely-not-a-state" })).fetch
  });
  const r1 = await unknown.getState();
  expect(r1.kind).toBe("error");
  if (r1.kind === "error") expect(r1.error.code).toBe("malformed");

  const serverDown = createWorkspaceAccessClient({ fetch: recorder(() => err(500, {})).fetch });
  const r2 = await serverDown.getState();
  expect(r2.kind).toBe("error");
  if (r2.kind === "error") expect(r2.error.code).toBe("unavailable");
});

test("getState maps 401 and 403 to an expired session, not a connection error", async () => {
  const unauthorized = createWorkspaceAccessClient({
    fetch: recorder(() => err(401, {})).fetch
  });
  const r1 = await unauthorized.getState();
  expect(r1.kind).toBe("error");
  if (r1.kind === "error") {
    expect(r1.error.code).toBe("expired");
    expect(r1.error.message).toBe("Your session expired. Sign in again.");
  }

  const forbidden = createWorkspaceAccessClient({
    fetch: recorder(() => err(403, { error: "unavailable" })).fetch
  });
  const r2 = await forbidden.getState();
  expect(r2.kind).toBe("error");
  if (r2.kind === "error") {
    expect(r2.error.code).toBe("expired");
    expect(r2.error.message).toBe("Your session expired. Sign in again.");
  }
});

test("claim validates input and posts the right body", async () => {
  const { fetch, calls } = recorder(() => ok({ workspaceId: "ws-1", envelopeScope: "scope-1" }));
  const client = createWorkspaceAccessClient({ fetch });

  const bad = await client.claim({ ownerAuthPub: "short", deviceId: DEVICE_ID, label: LABEL });
  expect(bad.kind).toBe("error");
  if (bad.kind === "error") expect(bad.error.code).toBe("malformed");
  expect(calls).toHaveLength(0);

  const result = await client.claim({ ownerAuthPub: OWNER_PUB, deviceId: DEVICE_ID, label: LABEL });
  expect(result.kind).toBe("ok");
  if (result.kind === "ok") {
    expect(result.workspaceId).toBe("ws-1");
    expect(result.envelopeScope).toBe("scope-1");
  }
  expect(calls[0].input).toBe("/api/workspace/claim");
  expect(calls[0].init?.credentials).toBe("include");
  const body = JSON.parse(String(calls[0].init?.body));
  expect(body).toEqual({ ownerAuthPub: OWNER_PUB, deviceId: DEVICE_ID, label: LABEL });
});

test("claim surfaces workspace_exists", async () => {
  const client = createWorkspaceAccessClient({
    fetch: recorder(() => err(409, { error: "workspace_exists" })).fetch
  });
  const result = await client.claim({ ownerAuthPub: OWNER_PUB, deviceId: DEVICE_ID, label: LABEL });
  expect(result.kind).toBe("error");
  if (result.kind === "error") expect(result.error.code).toBe("workspace_exists");
});

test("reportDevice reports active", async () => {
  const { fetch, calls } = recorder(() =>
    ok({ status: "active", workspaceId: "ws-1", envelopeScope: "scope-1" })
  );
  const client = createWorkspaceAccessClient({ fetch });
  const result = await client.reportDevice({
    ownerAuthPub: OWNER_PUB,
    locator: LOCATOR,
    deviceId: DEVICE_ID,
    label: LABEL
  });
  expect(result.kind).toBe("active");
  if (result.kind === "active") {
    expect(result.workspaceId).toBe("ws-1");
    expect(result.envelopeScope).toBe("scope-1");
  }
  const body = JSON.parse(String(calls[0].init?.body));
  expect(body).toEqual({
    ownerAuthPub: OWNER_PUB,
    locator: LOCATOR,
    deviceId: DEVICE_ID,
    label: LABEL
  });
});

test("reportDevice maps workspace_reset and 410 scope_deleted to workspace_reset", async () => {
  const explicit = createWorkspaceAccessClient({
    fetch: recorder(() => err(409, { error: "workspace_reset" })).fetch
  });
  const r1 = await explicit.reportDevice({
    ownerAuthPub: OWNER_PUB,
    locator: LOCATOR,
    deviceId: DEVICE_ID,
    label: LABEL
  });
  expect(r1.kind).toBe("workspace_reset");

  const tombstoned = createWorkspaceAccessClient({
    fetch: recorder(() => err(410, { error: "scope_deleted" })).fetch
  });
  const r2 = await tombstoned.reportDevice({
    ownerAuthPub: OWNER_PUB,
    locator: LOCATOR,
    deviceId: DEVICE_ID,
    label: LABEL
  });
  expect(r2.kind).toBe("workspace_reset");
});

test("reportDevice carries the quota retry hint", async () => {
  const client = createWorkspaceAccessClient({
    fetch: recorder(() =>
      err(429, { error: "quota_reset_limited", retryAt: "2026-12-01T00:00:00.000Z" })
    ).fetch
  });
  const result = await client.reportDevice({
    ownerAuthPub: OWNER_PUB,
    locator: LOCATOR,
    deviceId: DEVICE_ID,
    label: LABEL
  });
  expect(result.kind).toBe("error");
  if (result.kind === "error") {
    expect(result.error.code).toBe("quota_reset_limited");
    expect(result.error.retryAt).toBe("2026-12-01T00:00:00.000Z");
  }
});

test("reset succeeds and can fail with a kind", async () => {
  const okClient = createWorkspaceAccessClient({ fetch: recorder(() => ok({})).fetch });
  expect((await okClient.reset()).kind).toBe("ok");

  const failClient = createWorkspaceAccessClient({
    fetch: recorder(() => err(429, { error: "quota_reset_limited" })).fetch
  });
  const r = await failClient.reset();
  expect(r.kind).toBe("error");
  if (r.kind === "error") expect(r.error.code).toBe("quota_reset_limited");
});

test("a thrown fetch and a non-JSON body degrade to unavailable/malformed", async () => {
  const throwing = createWorkspaceAccessClient({
    fetch: async () => {
      throw new Error("offline");
    }
  });
  const r1 = await throwing.getState();
  expect(r1.kind).toBe("error");
  if (r1.kind === "error") expect(r1.error.code).toBe("unavailable");

  const nonJson = createWorkspaceAccessClient({
    fetch: () => Promise.resolve(new Response("not json", { status: 200 }))
  });
  const r2 = await nonJson.getState();
  expect(r2.kind).toBe("error");
  if (r2.kind === "error") expect(r2.error.code).toBe("malformed");
});
