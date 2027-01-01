import { expect, spyOn, test } from "bun:test";
import type { BillingPort } from "@/ports/billing";
import { createWebBillingClient } from "./billing";

type TeamClient = NonNullable<BillingPort["team"]>;
const TEAM_WORKSPACE_ID = "ws_123";
const TEAM_INVITE_TOKEN = "t".repeat(43);
const TEAM_INVITE_EXPIRES_AT = "2026-01-08T00:00:00.000Z";

type Call = { readonly url: string; readonly init: RequestInit };

function stub(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const port = createWebBillingClient({
    fetch: async (url, init = {}) => {
      calls.push({ url, init });
      return handler(url, init);
    }
  });
  return { port, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function priceSet(monthly: number, yearly: number) {
  return {
    USD: { monthlyMinor: monthly, yearlyMinor: yearly, taxIncluded: false },
    INR: {
      monthlyMinor: 353900,
      yearlyMinor: 3539900,
      baseMonthlyMinor: 299900,
      taxMonthlyMinor: 54000,
      baseYearlyMinor: 2999900,
      taxYearlyMinor: 540000,
      taxIncluded: true
    }
  };
}

function overviewBody() {
  return {
    plan: "free",
    subscription: null,
    usage: { state: "normal", resetsAt: null },
    plans: [
      { id: "free", name: "Free", tagline: "Try Cottage", models: ["GPT-OSS"], prices: null },
      {
        id: "pro",
        name: "Pro",
        tagline: "For everyday work",
        models: ["GPT-OSS", "DeepSeek V4.1 Flash"],
        usageMultiplier: 20,
        prices: priceSet(2900, 29900)
      },
      {
        id: "max",
        name: "Max",
        tagline: "For heavier work",
        models: ["GPT-OSS", "DeepSeek V4.1 Flash"],
        prices: priceSet(9900, 99900)
      },
      {
        id: "ultra",
        name: "Ultra",
        tagline: "For the largest workloads",
        models: ["GPT-OSS", "DeepSeek V4.1 Flash"],
        prices: priceSet(19900, 199900)
      }
    ],
    canPurchase: true,
    manageProvider: null,
    manageUrl: null
  };
}

test("reads the overview with cookie credentials and drops unlisted fields", async () => {
  const { port, calls } = stub(() =>
    json({
      ...overviewBody(),
      internalBudgetMicros: 123456789,
      cogsUsd: 4.2,
      plans: overviewBody().plans.map((plan) => ({
        ...plan,
        internalBudgetMicros: 123456789,
        models: plan.models
      }))
    })
  );

  const result = await port.getOverview();
  expect(result.kind).toBe("ok");
  if (result.kind !== "ok") return;
  expect(result.overview.plan).toBe("free");
  expect(result.overview.plans.map((plan) => plan.id)).toEqual(["free", "pro", "max", "ultra"]);
  expect(result.overview.plans[1]?.prices?.INR.taxYearlyMinor).toBe(540000);
  expect(result.overview.plans[1]?.usageMultiplier).toBe(20);
  expect(result.overview.plans[0]?.usageMultiplier).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain("internalBudget");
  expect(JSON.stringify(result)).not.toContain("cogsUsd");

  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe("/api/billing/overview");
  expect(calls[0]?.init.method).toBe("GET");
  expect(calls[0]?.init.credentials).toBe("include");
  expect(calls[0]?.init.cache).toBe("no-store");
});

test("maps overview failures to signed-out, network, and unknown", async () => {
  const unauthorized = stub(() => json({ error: "unauthorized" }, 401));
  expect(await unauthorized.port.getOverview()).toEqual({ kind: "unauthenticated" });

  const offline = stub(() => {
    throw new Error("offline");
  });
  expect(await offline.port.getOverview()).toEqual({ kind: "network" });

  const malformed = stub(() => json({ plan: "free" }));
  expect(await malformed.port.getOverview()).toEqual({ kind: "unknown" });

  const serverError = stub(() => json({ error: "boom" }, 500));
  expect(await serverError.port.getOverview()).toEqual({ kind: "unknown" });
});

test("posts checkout with the exact plan, cycle, and currency", async () => {
  const { port, calls } = stub(() =>
    json({ checkoutUrl: "https://checkout.example.test/session/abc" })
  );

  const result = await port.checkout({ plan: "max", cycle: "yearly", currency: "INR" });
  expect(result).toEqual({ kind: "ok", checkoutUrl: "https://checkout.example.test/session/abc" });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe("/api/billing/checkout");
  expect(calls[0]?.init.method).toBe("POST");
  expect(calls[0]?.init.credentials).toBe("include");
  expect(calls[0]?.init.cache).toBe("no-store");
  expect(new Headers(calls[0]?.init.headers).get("content-type")).toBe("application/json");
  expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
    plan: "max",
    cycle: "yearly",
    currency: "INR"
  });
});

test("checkout returns only valid public Razorpay subscription ids", async () => {
  const valid = stub(() =>
    json({
      checkoutUrl: "https://checkout.example.test/session/abc",
      razorpay: {
        keyId: "rzp_test_checkout_123",
        subscriptionId: "sub_UF123abc",
        keySecret: "must-not-leak"
      }
    })
  );
  const ok = await valid.port.checkout({ plan: "pro", cycle: "monthly", currency: "USD" });
  expect(ok).toEqual({
    kind: "ok",
    checkoutUrl: "https://checkout.example.test/session/abc",
    razorpay: {
      keyId: "rzp_test_checkout_123",
      subscriptionId: "sub_UF123abc"
    }
  });
  expect(JSON.stringify(ok)).not.toContain("must-not-leak");

  for (const razorpay of [
    null,
    { keyId: "rzp_test_ok" },
    { keyId: "rzp_test_ok", subscriptionId: "sub bad" },
    { keyId: "key secret", subscriptionId: "sub_ok" },
    { keyId: "x".repeat(129), subscriptionId: "sub_ok" }
  ]) {
    const malformed = stub(() =>
      json({ checkoutUrl: "https://checkout.example.test/session/fallback", razorpay })
    );
    expect(
      await malformed.port.checkout({ plan: "pro", cycle: "monthly", currency: "USD" })
    ).toEqual({ kind: "ok", checkoutUrl: "https://checkout.example.test/session/fallback" });
  }
});

test("maps checkout errors and rejects non-http checkout URLs", async () => {
  const conflict = stub(() => json({ error: "already_subscribed" }, 409));
  expect(await conflict.port.checkout({ plan: "pro", cycle: "monthly", currency: "USD" })).toEqual({
    kind: "already-subscribed"
  });

  const unavailable = stub(() => json({ error: "billing_unavailable" }, 503));
  expect(
    await unavailable.port.checkout({ plan: "pro", cycle: "monthly", currency: "USD" })
  ).toEqual({ kind: "unavailable" });

  const invalid = stub(() => json({ error: "invalid_request" }, 400));
  expect(await invalid.port.checkout({ plan: "pro", cycle: "monthly", currency: "USD" })).toEqual({
    kind: "invalid"
  });

  const unauth = stub(() => json({ error: "unauthorized" }, 401));
  expect(await unauth.port.checkout({ plan: "pro", cycle: "monthly", currency: "USD" })).toEqual({
    kind: "unauthenticated"
  });

  const offline = stub(() => {
    throw new Error("offline");
  });
  expect(await offline.port.checkout({ plan: "pro", cycle: "monthly", currency: "USD" })).toEqual({
    kind: "network"
  });

  const scriptUrl = stub(() => json({ checkoutUrl: "javascript:alert(1)" }));
  expect(await scriptUrl.port.checkout({ plan: "pro", cycle: "monthly", currency: "USD" })).toEqual(
    { kind: "unknown" }
  );
});

test("rejects a checkout request outside the public plan set before fetching", async () => {
  const { port, calls } = stub(() => json({ checkoutUrl: "https://example.test" }));
  const invalid = { plan: "free", cycle: "monthly", currency: "USD" } as unknown as Parameters<
    typeof port.checkout
  >[0];
  expect(await port.checkout(invalid)).toEqual({ kind: "invalid" });
  expect(calls).toHaveLength(0);
});

function teamCatalog() {
  return {
    enabled: true as const,
    minSeats: 2,
    usageMultiplier: 20,
    prices: priceSet(2900, 29900)
  };
}

function teamDetailExpected() {
  return {
    workspace: {
      id: TEAM_WORKSPACE_ID,
      name: "Acme",
      role: "owner" as const,
      createdAt: "2026-01-01T00:00:00.000Z"
    },
    subscription: {
      plan: "team" as const,
      status: "active" as const,
      seatCount: 3,
      billingCycle: "monthly" as const,
      currency: "USD" as const,
      perSeatMinor: 2900,
      amountMinor: 8700,
      baseMinor: 8700,
      taxMinor: 0,
      taxIncluded: false,
      currentPeriodEnd: "2026-02-01T00:00:00.000Z",
      cancelAtPeriodEnd: false,
      trialEndsAt: null
    },
    members: [
      {
        userId: "user_1",
        email: "owner@example.com",
        name: "Owner",
        role: "owner" as const,
        joinedAt: "2026-01-01T00:00:00.000Z"
      }
    ],
    invites: [
      {
        id: "inv_1",
        email: "member@example.com",
        role: "member" as const,
        status: "pending" as const,
        createdAt: "2026-01-02T00:00:00.000Z",
        expiresAt: TEAM_INVITE_EXPIRES_AT
      }
    ],
    seats: { purchased: 3, occupied: 1, pendingInvites: 1, available: 1 }
  };
}

function teamDetailFixture() {
  const expected = teamDetailExpected();
  return {
    workspace: { ...expected.workspace, internalBudgetMicros: 123 },
    subscription: {
      ...expected.subscription,
      providerSubscriptionId: "sub_secret",
      providerRaw: { secret: true }
    },
    members: [{ ...expected.members[0], providerRaw: { email_verified: true } }],
    invites: [{ ...expected.invites[0], tokenHash: "secret-hash" }],
    seats: { ...expected.seats, cogsUsd: 1.2 },
    internalBudgetMicros: 999,
    cogsUsd: 4.2
  };
}

function inviteExpected() {
  return {
    id: "inv_2",
    email: "new@example.com",
    role: "admin" as const,
    status: "pending" as const,
    createdAt: "2026-01-03T00:00:00.000Z",
    expiresAt: TEAM_INVITE_EXPIRES_AT
  };
}

function previewExpected() {
  return {
    workspaceId: TEAM_WORKSPACE_ID,
    workspaceName: "Acme",
    role: "member" as const,
    expiresAt: TEAM_INVITE_EXPIRES_AT
  };
}

function expectSafety(init: RequestInit) {
  expect(init.credentials).toBe("include");
  expect(init.cache).toBe("no-store");
  expect(init.mode).toBe("same-origin");
  expect(init.redirect).toBe("error");
  expect(init.referrerPolicy).toBe("no-referrer");
}

function teamOps() {
  return {
    switch: (team: TeamClient) => team.switchWorkspace(TEAM_WORKSPACE_ID),
    checkout: (team: TeamClient) =>
      team.createCheckout({
        name: "  Acme  ",
        seats: 3,
        billingCycle: "monthly",
        currency: "USD"
      }),
    detail: (team: TeamClient) => team.getTeam(TEAM_WORKSPACE_ID),
    invite: (team: TeamClient) =>
      team.inviteMember({
        workspaceId: TEAM_WORKSPACE_ID,
        email: "  New@Example.com ",
        role: "admin"
      }),
    revoke: (team: TeamClient) =>
      team.revokeInvite({ workspaceId: TEAM_WORKSPACE_ID, inviteId: "inv_1" }),
    preview: (team: TeamClient) => team.previewInvite(TEAM_INVITE_TOKEN),
    accept: (team: TeamClient) => team.acceptInvite(TEAM_INVITE_TOKEN),
    role: (team: TeamClient) =>
      team.updateMemberRole({
        workspaceId: TEAM_WORKSPACE_ID,
        userId: "user_2",
        role: "admin"
      }),
    remove: (team: TeamClient) =>
      team.removeMember({ workspaceId: TEAM_WORKSPACE_ID, userId: "user_2" }),
    leave: (team: TeamClient) => team.leaveTeam(TEAM_WORKSPACE_ID),
    transfer: (team: TeamClient) =>
      team.transferOwnership({ workspaceId: TEAM_WORKSPACE_ID, userId: "user_2" }),
    seats: (team: TeamClient) => team.updateSeats({ workspaceId: TEAM_WORKSPACE_ID, seats: 4 }),
    cancel: (team: TeamClient) => team.cancelTeam(TEAM_WORKSPACE_ID)
  };
}

test("parses optional workspace and Team catalog overview fields and strips internal fields", async () => {
  const expectedCatalog = teamCatalog();
  const expectedWorkspaces = [
    {
      id: "personal",
      kind: "personal" as const,
      name: "Personal",
      role: null,
      seatCount: null,
      active: true
    },
    {
      id: TEAM_WORKSPACE_ID,
      kind: "team" as const,
      name: "Acme",
      role: "owner" as const,
      seatCount: 3,
      active: false
    }
  ];
  const { port } = stub(() =>
    json({
      ...overviewBody(),
      activeWorkspaceId: "personal",
      workspaces: [
        { ...expectedWorkspaces[0], internalBudgetMicros: 11, cogsUsd: 0.1 },
        { ...expectedWorkspaces[1], providerSubscriptionId: "sub_secret" }
      ],
      team: { ...expectedCatalog, internalBudgetMicros: 22, cogsUsd: 0.2 },
      internalBudgetMicros: 333,
      cogsUsd: 9.9,
      provider: { secret: "must-not-leak" }
    })
  );
  const result = await port.getOverview();
  expect(result).toEqual({
    kind: "ok",
    overview: {
      ...overviewBody(),
      activeWorkspaceId: "personal",
      workspaces: expectedWorkspaces,
      team: expectedCatalog
    }
  } as never);
  const serialized = JSON.stringify(result);
  for (const hidden of [
    "internalBudgetMicros",
    "cogsUsd",
    "providerSubscriptionId",
    "must-not-leak"
  ]) {
    expect(serialized).not.toContain(hidden);
  }
});

test("keeps optional workspace fields undefined when absent and accepts a null Team catalog", async () => {
  const { port } = stub(() => json(overviewBody()));
  const missing = await port.getOverview();
  expect(missing.kind).toBe("ok");
  if (missing.kind !== "ok") return;
  expect(missing.overview.activeWorkspaceId).toBeUndefined();
  expect(missing.overview.workspaces).toBeUndefined();
  expect(missing.overview.team).toBeUndefined();

  const nullTeam = stub(() =>
    json({
      ...overviewBody(),
      activeWorkspaceId: "personal",
      workspaces: [],
      team: null
    })
  );
  const disabled = await nullTeam.port.getOverview();
  expect(disabled.kind).toBe("ok");
  if (disabled.kind !== "ok") return;
  expect(disabled.overview.team).toBeNull();
  expect(disabled.overview.workspaces).toEqual([]);
});

test("rejects malformed present workspace and Team catalog overview fields", async () => {
  const catalog = teamCatalog();
  const validPersonal = {
    id: "personal",
    kind: "personal",
    name: "Personal",
    role: null,
    seatCount: null,
    active: true
  };
  const validTeam = {
    id: TEAM_WORKSPACE_ID,
    kind: "team",
    name: "Acme",
    role: "owner",
    seatCount: 3,
    active: false
  };
  const malformed: Array<Record<string, unknown>> = [
    { activeWorkspaceId: "bad id!" },
    { activeWorkspaceId: 42 },
    { activeWorkspaceId: "x".repeat(129) },
    { activeWorkspaceId: null },
    { workspaces: null },
    { workspaces: {} },
    { workspaces: [null] },
    { workspaces: [{ ...validTeam, id: "bad id!" }] },
    { workspaces: [{ ...validTeam, kind: "unknown" }] },
    { workspaces: [{ ...validTeam, role: null }] },
    { workspaces: [{ ...validTeam, seatCount: -1 }] },
    { workspaces: [{ ...validTeam, active: "yes" }] },
    { workspaces: [{ ...validTeam, name: "" }] },
    { workspaces: [{ ...validPersonal, role: "owner" }] },
    { workspaces: [{ ...validPersonal, seatCount: 3 }] },
    { team: false },
    { team: "enabled" },
    { team: { ...catalog, enabled: false } },
    { team: { ...catalog, minSeats: 1 } },
    { team: { ...catalog, minSeats: 51 } },
    { team: { ...catalog, usageMultiplier: 0 } },
    { team: { ...catalog, usageMultiplier: 1.5 } },
    { team: { ...catalog, prices: null } },
    { team: { ...catalog, prices: { USD: catalog.prices.USD } } },
    {
      team: {
        ...catalog,
        prices: {
          ...catalog.prices,
          INR: { monthlyMinor: 353900, yearlyMinor: 3539900, taxIncluded: true }
        }
      }
    }
  ];
  for (const override of malformed) {
    const { port } = stub(() => json({ ...overviewBody(), ...override }));
    expect(await port.getOverview()).toEqual({ kind: "unknown" });
  }
});

test("sends every web Team operation to the exact contract route, method, and body", async () => {
  const detail = teamDetailExpected();
  const invite = inviteExpected();
  const preview = previewExpected();
  const operations = [
    {
      name: "switchWorkspace",
      call: (team: TeamClient) => teamOps().switch(team),
      method: "POST",
      path: "/api/billing/workspaces/active",
      body: { workspaceId: TEAM_WORKSPACE_ID },
      status: 200,
      response: { activeWorkspaceId: TEAM_WORKSPACE_ID, secret: "drop-me" },
      expected: { kind: "ok", activeWorkspaceId: TEAM_WORKSPACE_ID }
    },
    {
      name: "createCheckout",
      call: (team: TeamClient) => teamOps().checkout(team),
      method: "POST",
      path: "/api/billing/team/checkout",
      body: {
        name: "Acme",
        seats: 3,
        billingCycle: "monthly",
        currency: "USD"
      },
      status: 200,
      response: {
        workspaceId: TEAM_WORKSPACE_ID,
        checkoutUrl: "https://checkout.example.test/team/session",
        razorpay: {
          keyId: "rzp_test_team_123",
          subscriptionId: "sub_Team123",
          keySecret: "must-not-leak"
        },
        internalBudgetMicros: 42,
        cogsUsd: 1.5
      },
      expected: {
        kind: "ok",
        workspaceId: TEAM_WORKSPACE_ID,
        checkoutUrl: "https://checkout.example.test/team/session",
        razorpay: { keyId: "rzp_test_team_123", subscriptionId: "sub_Team123" }
      }
    },
    {
      name: "getTeam",
      call: (team: TeamClient) => teamOps().detail(team),
      method: "GET",
      path: `/api/billing/team/${TEAM_WORKSPACE_ID}`,
      body: undefined,
      status: 200,
      response: teamDetailFixture(),
      expected: { kind: "ok", detail }
    },
    {
      name: "inviteMember",
      call: (team: TeamClient) => teamOps().invite(team),
      method: "POST",
      path: "/api/billing/team/invites",
      body: { workspaceId: TEAM_WORKSPACE_ID, email: "new@example.com", role: "admin" },
      status: 200,
      response: { invite: { ...invite, tokenHash: "secret" } },
      expected: { kind: "ok", invite }
    },
    {
      name: "revokeInvite",
      call: (team: TeamClient) => teamOps().revoke(team),
      method: "POST",
      path: "/api/billing/team/invites/revoke",
      body: { workspaceId: TEAM_WORKSPACE_ID, inviteId: "inv_1" },
      status: 200,
      response: { ok: true, token: "secret" },
      expected: { kind: "ok" }
    },
    {
      name: "previewInvite",
      call: (team: TeamClient) => teamOps().preview(team),
      method: "POST",
      path: "/api/billing/team/invites/preview",
      body: { token: TEAM_INVITE_TOKEN },
      status: 200,
      response: { ...preview, token: "secret", email: "leak@example.com" },
      expected: { kind: "ok", invite: preview }
    },
    {
      name: "acceptInvite",
      call: (team: TeamClient) => teamOps().accept(team),
      method: "POST",
      path: "/api/billing/team/invites/accept",
      body: { token: TEAM_INVITE_TOKEN },
      status: 200,
      response: { workspaceId: TEAM_WORKSPACE_ID, role: "member", token: "secret" },
      expected: { kind: "ok", workspaceId: TEAM_WORKSPACE_ID, role: "member" }
    },
    {
      name: "updateMemberRole",
      call: (team: TeamClient) => teamOps().role(team),
      method: "POST",
      path: "/api/billing/team/members/role",
      body: { workspaceId: TEAM_WORKSPACE_ID, userId: "user_2", role: "admin" },
      status: 200,
      response: { ok: true },
      expected: { kind: "ok" }
    },
    {
      name: "removeMember",
      call: (team: TeamClient) => teamOps().remove(team),
      method: "POST",
      path: "/api/billing/team/members/remove",
      body: { workspaceId: TEAM_WORKSPACE_ID, userId: "user_2" },
      status: 200,
      response: { ok: true },
      expected: { kind: "ok" }
    },
    {
      name: "leaveTeam",
      call: (team: TeamClient) => teamOps().leave(team),
      method: "POST",
      path: "/api/billing/team/leave",
      body: { workspaceId: TEAM_WORKSPACE_ID },
      status: 200,
      response: { ok: true },
      expected: { kind: "ok" }
    },
    {
      name: "transferOwnership",
      call: (team: TeamClient) => teamOps().transfer(team),
      method: "POST",
      path: "/api/billing/team/transfer",
      body: { workspaceId: TEAM_WORKSPACE_ID, userId: "user_2" },
      status: 200,
      response: { ok: true },
      expected: { kind: "ok" }
    },
    {
      name: "updateSeats",
      call: (team: TeamClient) => teamOps().seats(team),
      method: "POST",
      path: "/api/billing/team/seats",
      body: { workspaceId: TEAM_WORKSPACE_ID, seats: 4 },
      status: 202,
      response: { ok: true },
      expected: { kind: "ok" }
    },
    {
      name: "cancelTeam",
      call: (team: TeamClient) => teamOps().cancel(team),
      method: "POST",
      path: "/api/billing/team/cancel",
      body: { workspaceId: TEAM_WORKSPACE_ID },
      status: 202,
      response: { ok: true },
      expected: { kind: "ok" }
    }
  ];

  for (const operation of operations) {
    const { port, calls } = stub(() => json(operation.response, operation.status));
    const result = await operation.call(port.team!);
    expect(result).toEqual(operation.expected as never);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(operation.path);
    expect(call.init.method).toBe(operation.method);
    expectSafety(call.init);
    if (operation.body === undefined) {
      expect(call.init.body).toBeUndefined();
    } else {
      expect(JSON.parse(String(call.init.body))).toEqual(operation.body);
      expect(new Headers(call.init.headers).get("content-type")).toBe("application/json");
    }
    const serialized = JSON.stringify(result);
    for (const hidden of [
      "inner",
      "internalBudgetMicros",
      "cogsUsd",
      "providerSubscriptionId",
      "providerRaw",
      "tokenHash",
      "token",
      "must-not-leak",
      "keySecret",
      "drop-me",
      "secret"
    ]) {
      expect(serialized).not.toContain(hidden);
    }
  }
});

test("maps web Team status and fixed error codes to fixed kinds without backend text", async () => {
  const ops = teamOps();
  const err = (error: string) => ({
    error,
    message: "backend text secret",
    internalBudgetMicros: 42,
    token: "secret"
  });
  const cases: Array<{
    name: string;
    status?: number;
    body?: unknown;
    rawBody?: string;
    network?: boolean;
    call: (team: TeamClient) => Promise<unknown>;
    expected: unknown;
  }> = [
    {
      name: "switch invalid",
      status: 400,
      body: err("invalid_request"),
      call: ops.switch,
      expected: { kind: "invalid" }
    },
    {
      name: "switch not-found",
      status: 404,
      body: err("workspace_not_found"),
      call: ops.switch,
      expected: { kind: "not-found" }
    },
    {
      name: "switch unauth",
      status: 401,
      body: err("unauthorized"),
      call: ops.switch,
      expected: { kind: "unauthenticated" }
    },
    {
      name: "switch unknown code",
      status: 404,
      body: err("other_code"),
      call: ops.switch,
      expected: { kind: "unknown" }
    },
    {
      name: "switch malformed success",
      status: 200,
      body: {},
      call: ops.switch,
      expected: { kind: "unknown" }
    },
    { name: "switch network", network: true, call: ops.switch, expected: { kind: "network" } },
    {
      name: "checkout invalid",
      status: 400,
      body: err("invalid_request"),
      call: ops.checkout,
      expected: { kind: "invalid" }
    },
    {
      name: "checkout already",
      status: 409,
      body: err("already_subscribed"),
      call: ops.checkout,
      expected: { kind: "already-subscribed" }
    },
    {
      name: "checkout conflict",
      status: 409,
      body: err("conflict"),
      call: ops.checkout,
      expected: { kind: "already-subscribed" }
    },
    {
      name: "checkout team unavailable",
      status: 503,
      body: err("team_unavailable"),
      call: ops.checkout,
      expected: { kind: "team-unavailable" }
    },
    {
      name: "checkout billing unavailable",
      status: 503,
      body: err("billing_unavailable"),
      call: ops.checkout,
      expected: { kind: "unavailable" }
    },
    {
      name: "checkout unauth",
      status: 401,
      body: err("unauthorized"),
      call: ops.checkout,
      expected: { kind: "unauthenticated" }
    },
    {
      name: "checkout unknown",
      status: 503,
      body: err("other_code"),
      call: ops.checkout,
      expected: { kind: "unknown" }
    },
    {
      name: "checkout malformed success",
      status: 200,
      body: { workspaceId: TEAM_WORKSPACE_ID, checkoutUrl: "javascript:alert(1)" },
      call: ops.checkout,
      expected: { kind: "unknown" }
    },
    { name: "checkout network", network: true, call: ops.checkout, expected: { kind: "network" } },
    {
      name: "detail not-found",
      status: 404,
      body: err("workspace_not_found"),
      call: ops.detail,
      expected: { kind: "not-found" }
    },
    {
      name: "detail unauth",
      status: 401,
      body: err("unauthorized"),
      call: ops.detail,
      expected: { kind: "unauthenticated" }
    },
    {
      name: "detail 400 is unknown",
      status: 400,
      body: err("invalid_request"),
      call: ops.detail,
      expected: { kind: "unknown" }
    },
    {
      name: "detail 503 is unknown",
      status: 503,
      body: err("team_unavailable"),
      call: ops.detail,
      expected: { kind: "unknown" }
    },
    {
      name: "detail malformed success",
      status: 200,
      body: { workspace: {} },
      call: ops.detail,
      expected: { kind: "unknown" }
    },
    { name: "detail network", network: true, call: ops.detail, expected: { kind: "network" } },
    {
      name: "invite forbidden",
      status: 403,
      body: err("forbidden"),
      call: ops.invite,
      expected: { kind: "forbidden" }
    },
    {
      name: "invite member exists",
      status: 409,
      body: err("member_exists"),
      call: ops.invite,
      expected: { kind: "conflict" }
    },
    {
      name: "invite exists",
      status: 409,
      body: err("invite_exists"),
      call: ops.invite,
      expected: { kind: "conflict" }
    },
    {
      name: "invite team not active",
      status: 409,
      body: err("team_not_active"),
      call: ops.invite,
      expected: { kind: "conflict" }
    },
    {
      name: "invite team full",
      status: 409,
      body: err("team_full"),
      call: ops.invite,
      expected: { kind: "conflict" }
    },
    {
      name: "invite conflict",
      status: 409,
      body: err("conflict"),
      call: ops.invite,
      expected: { kind: "conflict" }
    },
    {
      name: "invite not-found",
      status: 404,
      body: err("workspace_not_found"),
      call: ops.invite,
      expected: { kind: "not-found" }
    },
    {
      name: "invite delivery failed",
      status: 503,
      body: err("invite_delivery_failed"),
      call: ops.invite,
      expected: { kind: "unavailable" }
    },
    {
      name: "invite team unavailable",
      status: 503,
      body: err("team_unavailable"),
      call: ops.invite,
      expected: { kind: "unavailable" }
    },
    {
      name: "invite invalid",
      status: 400,
      body: err("invalid_request"),
      call: ops.invite,
      expected: { kind: "invalid" }
    },
    {
      name: "invite unauth",
      status: 401,
      body: err("unauthorized"),
      call: ops.invite,
      expected: { kind: "unauthenticated" }
    },
    {
      name: "invite unknown code",
      status: 409,
      body: err("other_code"),
      call: ops.invite,
      expected: { kind: "unknown" }
    },
    {
      name: "invite malformed success",
      status: 200,
      body: { invite: {} },
      call: ops.invite,
      expected: { kind: "unknown" }
    },
    { name: "invite network", network: true, call: ops.invite, expected: { kind: "network" } },
    {
      name: "preview email unverified",
      status: 403,
      body: err("email_unverified"),
      call: ops.preview,
      expected: { kind: "email-unverified" }
    },
    {
      name: "preview mismatch",
      status: 403,
      body: err("invite_email_mismatch"),
      call: ops.preview,
      expected: { kind: "forbidden" }
    },
    {
      name: "preview forbidden",
      status: 403,
      body: err("forbidden"),
      call: ops.preview,
      expected: { kind: "forbidden" }
    },
    {
      name: "preview not-found",
      status: 404,
      body: err("invite_not_found"),
      call: ops.preview,
      expected: { kind: "not-found" }
    },
    {
      name: "preview expired",
      status: 410,
      body: err("invite_expired"),
      call: ops.preview,
      expected: { kind: "expired" }
    },
    {
      name: "preview invalid",
      status: 400,
      body: err("invalid_request"),
      call: ops.preview,
      expected: { kind: "invalid" }
    },
    {
      name: "preview unauth",
      status: 401,
      body: err("unauthorized"),
      call: ops.preview,
      expected: { kind: "unauthenticated" }
    },
    {
      name: "preview unavailable",
      status: 503,
      body: err("team_unavailable"),
      call: ops.preview,
      expected: { kind: "unavailable" }
    },
    {
      name: "preview unknown code",
      status: 403,
      body: err("other_code"),
      call: ops.preview,
      expected: { kind: "unknown" }
    },
    {
      name: "preview malformed success",
      status: 200,
      body: {},
      call: ops.preview,
      expected: { kind: "unknown" }
    },
    { name: "preview network", network: true, call: ops.preview, expected: { kind: "network" } },
    {
      name: "accept team not active",
      status: 409,
      body: err("team_not_active"),
      call: ops.accept,
      expected: { kind: "conflict" }
    },
    {
      name: "accept team full",
      status: 409,
      body: err("team_full"),
      call: ops.accept,
      expected: { kind: "conflict" }
    },
    {
      name: "accept member exists",
      status: 409,
      body: err("member_exists"),
      call: ops.accept,
      expected: { kind: "conflict" }
    },
    {
      name: "accept email unverified",
      status: 403,
      body: err("email_unverified"),
      call: ops.accept,
      expected: { kind: "email-unverified" }
    },
    {
      name: "accept mismatch",
      status: 403,
      body: err("invite_email_mismatch"),
      call: ops.accept,
      expected: { kind: "forbidden" }
    },
    {
      name: "accept not-found",
      status: 404,
      body: err("invite_not_found"),
      call: ops.accept,
      expected: { kind: "not-found" }
    },
    {
      name: "accept expired",
      status: 410,
      body: err("invite_expired"),
      call: ops.accept,
      expected: { kind: "expired" }
    },
    {
      name: "accept unauth",
      status: 401,
      body: err("unauthorized"),
      call: ops.accept,
      expected: { kind: "unauthenticated" }
    },
    {
      name: "accept unavailable",
      status: 503,
      body: err("billing_unavailable"),
      call: ops.accept,
      expected: { kind: "unavailable" }
    },
    {
      name: "accept malformed success",
      status: 200,
      body: { workspaceId: TEAM_WORKSPACE_ID, role: "owner" },
      call: ops.accept,
      expected: { kind: "unknown" }
    },
    { name: "accept network", network: true, call: ops.accept, expected: { kind: "network" } },
    {
      name: "revoke ok",
      status: 200,
      body: { ok: true },
      call: ops.revoke,
      expected: { kind: "ok" }
    },
    {
      name: "revoke not-found",
      status: 404,
      body: err("invite_not_found"),
      call: ops.revoke,
      expected: { kind: "not-found" }
    },
    {
      name: "revoke forbidden",
      status: 403,
      body: err("forbidden"),
      call: ops.revoke,
      expected: { kind: "forbidden" }
    },
    {
      name: "revoke malformed success",
      status: 200,
      body: { ok: false },
      call: ops.revoke,
      expected: { kind: "unknown" }
    },
    {
      name: "role cannot change owner",
      status: 409,
      body: err("cannot_change_owner"),
      call: ops.role,
      expected: { kind: "conflict" }
    },
    {
      name: "role conflict",
      status: 409,
      body: err("conflict"),
      call: ops.role,
      expected: { kind: "conflict" }
    },
    {
      name: "role forbidden",
      status: 403,
      body: err("forbidden"),
      call: ops.role,
      expected: { kind: "forbidden" }
    },
    {
      name: "role invalid",
      status: 400,
      body: err("invalid_request"),
      call: ops.role,
      expected: { kind: "invalid" }
    },
    {
      name: "role unauth",
      status: 401,
      body: err("unauthorized"),
      call: ops.role,
      expected: { kind: "unauthenticated" }
    },
    {
      name: "remove cannot remove owner",
      status: 409,
      body: err("cannot_remove_owner"),
      call: ops.remove,
      expected: { kind: "conflict" }
    },
    {
      name: "remove forbidden",
      status: 403,
      body: err("forbidden"),
      call: ops.remove,
      expected: { kind: "forbidden" }
    },
    {
      name: "leave owner must transfer",
      status: 409,
      body: err("owner_must_transfer"),
      call: ops.leave,
      expected: { kind: "conflict" }
    },
    {
      name: "leave not-found",
      status: 404,
      body: err("workspace_not_found"),
      call: ops.leave,
      expected: { kind: "not-found" }
    },
    {
      name: "transfer forbidden",
      status: 403,
      body: err("forbidden"),
      call: ops.transfer,
      expected: { kind: "forbidden" }
    },
    {
      name: "transfer conflict",
      status: 409,
      body: err("conflict"),
      call: ops.transfer,
      expected: { kind: "conflict" }
    },
    {
      name: "transfer unavailable",
      status: 503,
      body: err("team_unavailable"),
      call: ops.transfer,
      expected: { kind: "unavailable" }
    },
    {
      name: "seats ok 202",
      status: 202,
      body: { ok: true },
      call: ops.seats,
      expected: { kind: "ok" }
    },
    {
      name: "seats below usage",
      status: 409,
      body: err("seats_below_usage"),
      call: ops.seats,
      expected: { kind: "conflict" }
    },
    {
      name: "seats team not active",
      status: 409,
      body: err("team_not_active"),
      call: ops.seats,
      expected: { kind: "conflict" }
    },
    {
      name: "seats billing unavailable",
      status: 503,
      body: err("billing_unavailable"),
      call: ops.seats,
      expected: { kind: "unavailable" }
    },
    { name: "seats network", network: true, call: ops.seats, expected: { kind: "network" } },
    {
      name: "cancel ok 202",
      status: 202,
      body: { ok: true },
      call: ops.cancel,
      expected: { kind: "ok" }
    },
    {
      name: "cancel team not active",
      status: 409,
      body: err("team_not_active"),
      call: ops.cancel,
      expected: { kind: "conflict" }
    },
    {
      name: "cancel billing unavailable",
      status: 503,
      body: err("billing_unavailable"),
      call: ops.cancel,
      expected: { kind: "unavailable" }
    },
    {
      name: "cancel unauth",
      status: 401,
      body: err("unauthorized"),
      call: ops.cancel,
      expected: { kind: "unauthenticated" }
    },
    {
      name: "cancel unknown",
      status: 500,
      rawBody: "{not json",
      call: ops.cancel,
      expected: { kind: "unknown" }
    }
  ];

  for (const item of cases) {
    const { port } = stub(() => {
      if (item.network) throw new Error("offline secret");
      if (item.rawBody !== undefined) return new Response(item.rawBody, { status: item.status });
      return json(item.body, item.status);
    });
    const result = await item.call(port.team!);
    expect(result).toEqual(item.expected as never);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("backend text");
    expect(serialized).not.toContain("internalBudget");
    expect(serialized).not.toContain("token");
  }
});

test("rejects invalid web Team inputs locally without fetching", async () => {
  const ops = teamOps();
  const invalidCalls: Array<{
    name: string;
    call: (team: TeamClient) => Promise<unknown>;
    expected: unknown;
  }> = [
    {
      name: "switch bad id",
      call: (team) => team.switchWorkspace("bad id!"),
      expected: { kind: "invalid" }
    },
    {
      name: "switch long id",
      call: (team) => team.switchWorkspace("x".repeat(129)),
      expected: { kind: "invalid" }
    },
    {
      name: "checkout empty name",
      call: (team) =>
        team.createCheckout({ name: "   ", seats: 2, billingCycle: "monthly", currency: "USD" }),
      expected: { kind: "invalid" }
    },
    {
      name: "checkout long name",
      call: (team) =>
        team.createCheckout({
          name: "x".repeat(81),
          seats: 2,
          billingCycle: "monthly",
          currency: "USD"
        }),
      expected: { kind: "invalid" }
    },
    {
      name: "checkout control name",
      call: (team) =>
        team.createCheckout({
          name: "Acme\nCorp",
          seats: 2,
          billingCycle: "monthly",
          currency: "USD"
        }),
      expected: { kind: "invalid" }
    },
    {
      name: "checkout seats low",
      call: (team) =>
        team.createCheckout({ name: "Acme", seats: 1, billingCycle: "monthly", currency: "USD" }),
      expected: { kind: "invalid" }
    },
    {
      name: "checkout seats high",
      call: (team) =>
        team.createCheckout({ name: "Acme", seats: 51, billingCycle: "monthly", currency: "USD" }),
      expected: { kind: "invalid" }
    },
    {
      name: "checkout seats fractional",
      call: (team) =>
        team.createCheckout({ name: "Acme", seats: 2.5, billingCycle: "monthly", currency: "USD" }),
      expected: { kind: "invalid" }
    },
    {
      name: "checkout cycle",
      call: (team) =>
        team.createCheckout({
          name: "Acme",
          seats: 2,
          billingCycle: "weekly" as never,
          currency: "USD"
        }),
      expected: { kind: "invalid" }
    },
    {
      name: "checkout currency",
      call: (team) =>
        team.createCheckout({
          name: "Acme",
          seats: 2,
          billingCycle: "monthly",
          currency: "EUR" as never
        }),
      expected: { kind: "invalid" }
    },
    {
      name: "detail bad id",
      call: (team) => team.getTeam("bad id!"),
      expected: { kind: "unknown" }
    },
    {
      name: "invite bad email",
      call: (team) =>
        team.inviteMember({
          workspaceId: TEAM_WORKSPACE_ID,
          email: "not-an-email",
          role: "member"
        }),
      expected: { kind: "invalid" }
    },
    {
      name: "invite bad domain",
      call: (team) =>
        team.inviteMember({ workspaceId: TEAM_WORKSPACE_ID, email: "a@b", role: "member" }),
      expected: { kind: "invalid" }
    },
    {
      name: "invite owner role",
      call: (team) =>
        team.inviteMember({
          workspaceId: TEAM_WORKSPACE_ID,
          email: "new@example.com",
          role: "owner" as never
        }),
      expected: { kind: "invalid" }
    },
    {
      name: "revoke bad invite id",
      call: (team) => team.revokeInvite({ workspaceId: TEAM_WORKSPACE_ID, inviteId: "bad id" }),
      expected: { kind: "invalid" }
    },
    {
      name: "preview short token",
      call: (team) => team.previewInvite("t".repeat(31)),
      expected: { kind: "invalid" }
    },
    {
      name: "preview long token",
      call: (team) => team.previewInvite("t".repeat(129)),
      expected: { kind: "invalid" }
    },
    {
      name: "preview bad token char",
      call: (team) => team.previewInvite(`${TEAM_INVITE_TOKEN}/`),
      expected: { kind: "invalid" }
    },
    {
      name: "accept short token",
      call: (team) => team.acceptInvite("short"),
      expected: { kind: "invalid" }
    },
    {
      name: "role bad user id",
      call: (team) =>
        team.updateMemberRole({ workspaceId: TEAM_WORKSPACE_ID, userId: "bad id", role: "admin" }),
      expected: { kind: "invalid" }
    },
    {
      name: "role owner target",
      call: (team) =>
        team.updateMemberRole({
          workspaceId: TEAM_WORKSPACE_ID,
          userId: "user_2",
          role: "owner" as never
        }),
      expected: { kind: "invalid" }
    },
    {
      name: "remove bad user id",
      call: (team) =>
        team.removeMember({ workspaceId: TEAM_WORKSPACE_ID, userId: "x".repeat(129) }),
      expected: { kind: "invalid" }
    },
    { name: "leave bad id", call: (team) => team.leaveTeam(""), expected: { kind: "invalid" } },
    {
      name: "transfer bad user id",
      call: (team) => team.transferOwnership({ workspaceId: TEAM_WORKSPACE_ID, userId: "bad id" }),
      expected: { kind: "invalid" }
    },
    {
      name: "seats low",
      call: (team) => team.updateSeats({ workspaceId: TEAM_WORKSPACE_ID, seats: 1 }),
      expected: { kind: "invalid" }
    },
    {
      name: "seats high",
      call: (team) => team.updateSeats({ workspaceId: TEAM_WORKSPACE_ID, seats: 51 }),
      expected: { kind: "invalid" }
    },
    {
      name: "seats fractional",
      call: (team) => team.updateSeats({ workspaceId: TEAM_WORKSPACE_ID, seats: 3.5 }),
      expected: { kind: "invalid" }
    },
    {
      name: "cancel bad id",
      call: (team) => team.cancelTeam("bad id!"),
      expected: { kind: "invalid" }
    }
  ];
  for (const entry of invalidCalls) {
    const { port, calls } = stub(() => json({ ok: true }));
    expect(await entry.call(port.team!)).toEqual(entry.expected as never);
    expect(calls).toHaveLength(0);
  }
  expect(ops.switch).toBeDefined();
});

test("never logs Team request payloads, tokens, or backend errors", async () => {
  const spies = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {})
  ];
  try {
    const { port } = stub((url) => {
      if (url.includes("invites")) {
        return json({ error: "secret_code", message: "private backend text" }, 409);
      }
      return json({ ok: false, message: "private backend text" }, 200);
    });
    await port.team!.inviteMember({
      workspaceId: TEAM_WORKSPACE_ID,
      email: "new@example.com",
      role: "member"
    });
    await port.team!.acceptInvite(TEAM_INVITE_TOKEN);
    await port.team!.previewInvite(TEAM_INVITE_TOKEN);
    expect(spies.reduce((total, spy) => total + spy.mock.calls.length, 0)).toBe(0);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

function priceDisplay(currency: "USD" | "INR") {
  if (currency === "USD") {
    return {
      monthlyPrice: "$29",
      yearlyPrice: "$299",
      monthlyPeriod: "/ month",
      yearlyPeriod: "/ year",
      taxLabel: null,
      yearlyApprox: "≈ $24.92 / month",
      yearlySave: "Save $49 a year"
    };
  }
  return {
    monthlyPrice: "Rs. 2,999",
    yearlyPrice: "Rs. 29,999",
    monthlyPeriod: "/ month",
    yearlyPeriod: "/ year",
    taxLabel: "+ 18% GST",
    yearlyApprox: "≈ Rs. 2,500 / month + 18% GST",
    yearlySave: "Save Rs. 7,069 a year"
  };
}

function planDisplay() {
  return { USD: priceDisplay("USD"), INR: priceDisplay("INR") };
}

function pricingPageBody() {
  return {
    lead: "Every plan includes end-to-end encryption",
    annualBadge: "Save up to 17%",
    compare: {
      title: "Compare plans",
      hint: "Scroll sideways to see every plan",
      columns: ["Free", "Pro", "Max", "Ultra"],
      groups: [
        {
          label: "Usage",
          rows: [
            {
              label: "Usage allowance",
              values: ["Limited usage", "Higher usage", "4× Pro", "3× Max"]
            }
          ]
        },
        {
          label: "Models",
          rows: [{ label: "GPT-OSS", values: [true, true, true, true] }]
        }
      ]
    },
    enterprise: {
      name: "Enterprises",
      note: "Contact our sales team to discuss enterprise pricing",
      ctaLabel: "Contact Sales",
      email: "sales@abhigya.ai",
      subject: "cottage Enterprise"
    },
    referrals: {
      heading: "Invite a friend and both of you get free Pro",
      nameColumn: "Your friend choose",
      rewardColumn: "Both of you get",
      rewards: [
        { plan: "Pro", reward: "15 days of Pro" },
        { plan: "Max", reward: "1 month of Pro" },
        { plan: "Ultra", reward: "2 months of Pro" }
      ]
    }
  };
}

test("parses optional plan, Teams catalog, and pricingPage metadata and strips unknown fields", async () => {
  const display = planDisplay();
  const features = [
    { label: "Chat, connected tools, image & doc upload, web search", included: true },
    { label: "Voice", included: false }
  ];
  const catalogDisplay = planDisplay();
  const body = overviewBody();
  body.plans[0] = {
    ...body.plans[0],
    tagline: "Try cottage",
    trialNote: { label: "1-week Pro trial", detail: "after adding a payment method" },
    features,
    display,
    internalBudgetMicros: 1
  } as never;
  body.plans[1] = {
    ...body.plans[1],
    addedModels: ["DeepSeek V4.1 Flash 1214", "Gemma 4"],
    usageHeadline: "Higher Usage",
    usageCompareLabel: "Higher usage",
    features,
    trialNote: null,
    display,
    internalBudgetMicros: 2
  } as never;
  const { port } = stub(() =>
    json({
      ...body,
      team: {
        ...teamCatalog(),
        name: "Teams",
        tagline: "For teams, priced per user",
        usageHeadline: "2× Pro usage per member",
        features,
        display: catalogDisplay,
        internalBudgetMicros: 3
      },
      pricingPage: { ...pricingPageBody(), internalBudgetMicros: 4 },
      internalBudgetMicros: 99
    })
  );
  const result = await port.getOverview();
  expect(result.kind).toBe("ok");
  if (result.kind !== "ok") return;
  const free = result.overview.plans[0];
  const pro = result.overview.plans[1];
  expect(free?.tagline).toBe("Try cottage");
  expect(free?.trialNote).toEqual({
    label: "1-week Pro trial",
    detail: "after adding a payment method"
  });
  expect(free?.features).toEqual(features);
  expect(free?.display).toEqual(display);
  expect(pro?.addedModels).toEqual(["DeepSeek V4.1 Flash 1214", "Gemma 4"]);
  expect(pro?.usageHeadline).toBe("Higher Usage");
  expect(pro?.usageCompareLabel).toBe("Higher usage");
  expect(pro?.trialNote).toBeNull();
  expect(result.overview.team).toEqual({
    ...teamCatalog(),
    name: "Teams",
    tagline: "For teams, priced per user",
    usageHeadline: "2× Pro usage per member",
    features,
    display: catalogDisplay
  });
  expect(result.overview.pricingPage).toEqual(pricingPageBody());
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain("internalBudget");
});

test("keeps optional plan, catalog, and pricingPage metadata undefined when absent", async () => {
  const { port } = stub(() => json(overviewBody()));
  const result = await port.getOverview();
  expect(result.kind).toBe("ok");
  if (result.kind !== "ok") return;
  for (const plan of result.overview.plans) {
    expect(plan.addedModels).toBeUndefined();
    expect(plan.usageHeadline).toBeUndefined();
    expect(plan.usageCompareLabel).toBeUndefined();
    expect(plan.features).toBeUndefined();
    expect(plan.trialNote).toBeUndefined();
    expect(plan.display).toBeUndefined();
  }
  expect(result.overview.pricingPage).toBeUndefined();
});

test("rejects malformed present plan metadata", async () => {
  const valid = overviewBody().plans[1]!;
  const display = planDisplay();
  const malformed: unknown[] = [
    { ...valid, addedModels: "DeepSeek" },
    { ...valid, addedModels: [1] },
    { ...valid, addedModels: [""] },
    { ...valid, usageHeadline: 42 },
    { ...valid, usageHeadline: "" },
    { ...valid, usageCompareLabel: 42 },
    { ...valid, usageCompareLabel: "   " },
    { ...valid, features: "Voice" },
    { ...valid, features: [{ label: "Voice" }] },
    { ...valid, features: [{ label: "", included: true }] },
    { ...valid, features: [{ label: "Voice", included: "yes" }] },
    { ...valid, trialNote: "1-week Pro trial" },
    { ...valid, trialNote: { label: "1-week Pro trial" } },
    { ...valid, trialNote: { label: "1-week Pro trial", detail: "" } },
    { ...valid, display: null },
    { ...valid, display: { USD: display.USD } },
    { ...valid, display: { USD: { ...display.USD, monthlyPrice: 29 }, INR: display.INR } },
    { ...valid, display: { USD: { ...display.USD, taxLabel: 5 }, INR: display.INR } },
    { ...valid, display: { USD: display.USD, INR: { ...display.INR, yearlySave: "" } } }
  ];
  for (const plan of malformed) {
    const body = overviewBody();
    body.plans[1] = plan as never;
    const { port } = stub(() => json(body));
    expect(await port.getOverview()).toEqual({ kind: "unknown" });
  }
});

test("rejects malformed present Teams catalog metadata", async () => {
  const catalog = teamCatalog();
  const display = planDisplay();
  const malformed: unknown[] = [
    { ...catalog, name: 5 },
    { ...catalog, name: "" },
    { ...catalog, tagline: "" },
    { ...catalog, usageHeadline: 9 },
    { ...catalog, features: [{ label: "Everything in Pro" }] },
    { ...catalog, features: "Everything in Pro" },
    { ...catalog, display: { USD: display.USD } },
    { ...catalog, display: { USD: { ...display.USD, monthlyPeriod: "" }, INR: display.INR } }
  ];
  for (const team of malformed) {
    const { port } = stub(() => json({ ...overviewBody(), team }));
    expect(await port.getOverview()).toEqual({ kind: "unknown" });
  }
});

test("rejects malformed present pricingPage data", async () => {
  const page = pricingPageBody();
  const malformed: unknown[] = [
    null,
    "pricing",
    { ...page, lead: "" },
    { ...page, annualBadge: 17 },
    { ...page, compare: null },
    { ...page, compare: { ...page.compare, title: "" } },
    { ...page, compare: { ...page.compare, hint: "" } },
    { ...page, compare: { ...page.compare, columns: [] } },
    { ...page, compare: { ...page.compare, columns: ["Free", 4] } },
    { ...page, compare: { ...page.compare, groups: "Usage" } },
    { ...page, compare: { ...page.compare, groups: [{ label: "", rows: [] }] } },
    {
      ...page,
      compare: {
        ...page.compare,
        groups: [
          {
            label: "Usage",
            rows: [{ label: "Usage allowance", values: ["Limited usage", true] }]
          }
        ]
      }
    },
    {
      ...page,
      compare: {
        ...page.compare,
        groups: [{ label: "Usage", rows: [{ label: "Usage allowance", values: [1, 2, 3, 4] }] }]
      }
    },
    { ...page, enterprise: null },
    { ...page, enterprise: { ...page.enterprise, email: "not-an-email" } },
    { ...page, enterprise: { ...page.enterprise, ctaLabel: "" } },
    { ...page, enterprise: { ...page.enterprise, subject: "" } },
    { ...page, referrals: null },
    { ...page, referrals: { ...page.referrals, rewards: null } },
    { ...page, referrals: { ...page.referrals, rewards: [{ plan: "Pro" }] } },
    { ...page, referrals: { ...page.referrals, rewards: [{ plan: "", reward: "15 days of Pro" }] } }
  ];
  for (const pricingPage of malformed) {
    const { port } = stub(() => json({ ...overviewBody(), pricingPage }));
    expect(await port.getOverview()).toEqual({ kind: "unknown" });
  }
});
