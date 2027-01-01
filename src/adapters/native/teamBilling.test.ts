import { describe, expect, spyOn, test } from "bun:test";
import type { BillingPort } from "@/ports/billing";
import { createWebBillingClient, parseBillingOverviewBody } from "@/adapters/web/billing";
import { createNativeBillingClient, type NativeBillingInvoke } from "./billing";
import { createDesktopBillingClient, type DesktopBillingInvoke } from "./desktopBilling";
import {
  createTeamBillingClient,
  TEAM_BILLING_COMMAND,
  type TeamBillingInvoke
} from "./teamBilling";

type TeamClient = NonNullable<BillingPort["team"]>;
type Call = { readonly command: string; readonly args: unknown };
type Failure = { readonly __failure: unknown };

const TEAM_WORKSPACE_ID = "ws_123";
const TEAM_INVITE_TOKEN = "t".repeat(43);
const TEAM_CREATED_AT = "2026-01-01T00:00:00.000Z";
const TEAM_INVITE_EXPIRES_AT = "2026-01-08T00:00:00.000Z";

function failure(error: unknown): Failure {
  return { __failure: error };
}

function isFailure(value: unknown): value is Failure {
  return value !== null && typeof value === "object" && "__failure" in value;
}

function reply(status: number, body: unknown) {
  return {
    status,
    body: typeof body === "string" ? body : JSON.stringify(body)
  };
}

function harness(handler: (request: Record<string, unknown>, index: number) => unknown) {
  const calls: Call[] = [];
  const invoke = (async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ command, args });
    const request =
      args !== null &&
      typeof args === "object" &&
      args.request !== null &&
      typeof args.request === "object"
        ? (args.request as Record<string, unknown>)
        : {};
    const outcome = handler(request, calls.length - 1);
    if (isFailure(outcome)) throw outcome.__failure;
    return (await outcome) as T;
  }) as TeamBillingInvoke;
  return { team: createTeamBillingClient(invoke), calls };
}

function teamThrowing(error: unknown): TeamClient {
  const invoke = (async <T>(): Promise<T> => {
    throw error;
  }) as TeamBillingInvoke;
  return createTeamBillingClient(invoke);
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
      createdAt: TEAM_CREATED_AT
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
        joinedAt: TEAM_CREATED_AT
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

function checkoutRequest() {
  return {
    name: "  Acme  ",
    seats: 3,
    billingCycle: "monthly" as const,
    currency: "USD" as const
  };
}

function teamOperations(): Array<{
  name: string;
  call: (team: TeamClient) => Promise<unknown>;
}> {
  return [
    { name: "switch", call: (team) => team.switchWorkspace(TEAM_WORKSPACE_ID) },
    { name: "checkout", call: (team) => team.createCheckout(checkoutRequest()) },
    { name: "detail", call: (team) => team.getTeam(TEAM_WORKSPACE_ID) },
    {
      name: "invite",
      call: (team) =>
        team.inviteMember({
          workspaceId: TEAM_WORKSPACE_ID,
          email: "  New@Example.com ",
          role: "admin"
        })
    },
    {
      name: "revoke",
      call: (team) => team.revokeInvite({ workspaceId: TEAM_WORKSPACE_ID, inviteId: "inv_1" })
    },
    { name: "preview", call: (team) => team.previewInvite(TEAM_INVITE_TOKEN) },
    { name: "accept", call: (team) => team.acceptInvite(TEAM_INVITE_TOKEN) },
    {
      name: "role",
      call: (team) =>
        team.updateMemberRole({
          workspaceId: TEAM_WORKSPACE_ID,
          userId: "user_2",
          role: "admin"
        })
    },
    {
      name: "remove",
      call: (team) => team.removeMember({ workspaceId: TEAM_WORKSPACE_ID, userId: "user_2" })
    },
    { name: "leave", call: (team) => team.leaveTeam(TEAM_WORKSPACE_ID) },
    {
      name: "transfer",
      call: (team) => team.transferOwnership({ workspaceId: TEAM_WORKSPACE_ID, userId: "user_2" })
    },
    {
      name: "seats",
      call: (team) => team.updateSeats({ workspaceId: TEAM_WORKSPACE_ID, seats: 4 })
    },
    { name: "cancel", call: (team) => team.cancelTeam(TEAM_WORKSPACE_ID) }
  ];
}

describe("native Team billing transport", () => {
  test("sends all 13 operations as one narrow camelCase request with allowlisted replies", async () => {
    const detail = teamDetailExpected();
    const invite = inviteExpected();
    const preview = previewExpected();
    const operations = [
      {
        name: "switch",
        request: { op: "switchWorkspace", workspaceId: TEAM_WORKSPACE_ID },
        response: reply(200, { activeWorkspaceId: TEAM_WORKSPACE_ID, token: "secret" }),
        expected: { kind: "ok", activeWorkspaceId: TEAM_WORKSPACE_ID }
      },
      {
        name: "checkout",
        request: {
          op: "teamCheckout",
          name: "Acme",
          seats: 3,
          billingCycle: "monthly",
          currency: "USD"
        },
        response: reply(200, {
          workspaceId: TEAM_WORKSPACE_ID,
          checkoutUrl: "https://checkout.example.test/team/session",
          razorpay: {
            keyId: "rzp_test_team_123",
            subscriptionId: "sub_Team123",
            keySecret: "must-not-leak"
          },
          internalBudgetMicros: 42,
          cogsUsd: 1.5
        }),
        expected: {
          kind: "ok",
          workspaceId: TEAM_WORKSPACE_ID,
          checkoutUrl: "https://checkout.example.test/team/session",
          razorpay: { keyId: "rzp_test_team_123", subscriptionId: "sub_Team123" }
        }
      },
      {
        name: "detail",
        request: { op: "teamDetail", workspaceId: TEAM_WORKSPACE_ID },
        response: reply(200, teamDetailFixture()),
        expected: { kind: "ok", detail }
      },
      {
        name: "invite",
        request: {
          op: "inviteMember",
          workspaceId: TEAM_WORKSPACE_ID,
          email: "new@example.com",
          role: "admin"
        },
        response: reply(200, { invite: { ...invite, tokenHash: "secret" } }),
        expected: { kind: "ok", invite }
      },
      {
        name: "revoke",
        request: {
          op: "revokeInvite",
          workspaceId: TEAM_WORKSPACE_ID,
          inviteId: "inv_1"
        },
        response: reply(200, { ok: true, token: "secret" }),
        expected: { kind: "ok" }
      },
      {
        name: "preview",
        request: { op: "previewInvite", token: TEAM_INVITE_TOKEN },
        response: reply(200, { ...preview, token: "secret" }),
        expected: { kind: "ok", invite: preview }
      },
      {
        name: "accept",
        request: { op: "acceptInvite", token: TEAM_INVITE_TOKEN },
        response: reply(200, {
          workspaceId: TEAM_WORKSPACE_ID,
          role: "member",
          token: "secret"
        }),
        expected: { kind: "ok", workspaceId: TEAM_WORKSPACE_ID, role: "member" }
      },
      {
        name: "role",
        request: {
          op: "updateMemberRole",
          workspaceId: TEAM_WORKSPACE_ID,
          userId: "user_2",
          role: "admin"
        },
        response: reply(200, { ok: true }),
        expected: { kind: "ok" }
      },
      {
        name: "remove",
        request: {
          op: "removeMember",
          workspaceId: TEAM_WORKSPACE_ID,
          userId: "user_2"
        },
        response: reply(200, { ok: true }),
        expected: { kind: "ok" }
      },
      {
        name: "leave",
        request: { op: "leaveTeam", workspaceId: TEAM_WORKSPACE_ID },
        response: reply(200, { ok: true }),
        expected: { kind: "ok" }
      },
      {
        name: "transfer",
        request: {
          op: "transferOwnership",
          workspaceId: TEAM_WORKSPACE_ID,
          userId: "user_2"
        },
        response: reply(200, { ok: true }),
        expected: { kind: "ok" }
      },
      {
        name: "seats",
        request: {
          op: "updateSeats",
          workspaceId: TEAM_WORKSPACE_ID,
          seats: 4
        },
        response: reply(202, { ok: true }),
        expected: { kind: "ok" }
      },
      {
        name: "cancel",
        request: { op: "cancelTeam", workspaceId: TEAM_WORKSPACE_ID },
        response: reply(202, { ok: true }),
        expected: { kind: "ok" }
      }
    ];

    const callsByOperation = new Map(teamOperations().map((entry) => [entry.name, entry.call]));
    for (const operation of operations) {
      const { team, calls } = harness(() => operation.response);
      const call = callsByOperation.get(operation.name);
      expect(call).toBeDefined();
      const result = await call!(team);
      expect(result).toEqual(operation.expected as never);
      expect(calls).toEqual([
        { command: TEAM_BILLING_COMMAND, args: { request: operation.request } }
      ]);
      const serialized = JSON.stringify(result);
      for (const hidden of [
        "secret",
        "token",
        "Token",
        "internalBudgetMicros",
        "cogsUsd",
        "providerRaw",
        "providerSubscriptionId"
      ]) {
        expect(serialized).not.toContain(hidden);
      }
    }
  });

  test("maps Rust bridge errors and malformed replies to fixed kinds without leaking text", async () => {
    const errorInputs: Array<{
      error: unknown;
      kind: "network" | "unauthenticated" | "unavailable" | "invalid" | "unknown";
    }> = [
      { error: "network", kind: "network" },
      { error: "signed-out", kind: "unauthenticated" },
      { error: "unauthorized", kind: "unauthenticated" },
      { error: { code: "unauthorized" }, kind: "unauthenticated" },
      { error: "unavailable", kind: "unavailable" },
      { error: "invalid", kind: "invalid" },
      { error: "invalid-response", kind: "unknown" },
      { error: "secret-message", kind: "unknown" },
      { error: { code: "secret-code", message: "secret" }, kind: "unknown" },
      { error: new Error("secret backend error"), kind: "unknown" },
      { error: null, kind: "unknown" }
    ];
    const operations = teamOperations();
    for (const input of errorInputs) {
      for (const operation of operations) {
        const result = (await operation.call(teamThrowing(input.error))) as { kind: string };
        const expectedKind =
          operation.name === "detail"
            ? input.kind === "network" || input.kind === "unauthenticated"
              ? input.kind
              : "unknown"
            : operation.name === "switch"
              ? input.kind === "unavailable"
                ? "unknown"
                : input.kind
              : input.kind;
        expect(result).toEqual({ kind: expectedKind });
        expect(JSON.stringify(result)).not.toContain("secret");
        expect(JSON.stringify(result)).not.toContain("backend");
      }
    }

    const malformedReplies: unknown[] = [
      null,
      undefined,
      "text",
      42,
      {},
      { status: 200 },
      { body: "{}" },
      { status: 99, body: "{}" },
      { status: 600, body: "{}" },
      { status: "200", body: "{}" },
      { status: 200.5, body: "{}" },
      { status: 200, body: {} },
      { status: 200, body: null }
    ];
    for (const malformed of malformedReplies) {
      for (const operation of operations) {
        const { team } = harness(() => malformed);
        expect(await operation.call(team)).toEqual({ kind: "unknown" });
      }
    }

    for (const operation of operations) {
      const { team } = harness(() => {
        throw new Error("secret transport failure");
      });
      expect(await operation.call(team)).toEqual({ kind: "unknown" });
    }
  });

  test("rejects invalid inputs before invoking Rust", async () => {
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
          team.createCheckout({ name: " ", seats: 2, billingCycle: "monthly", currency: "USD" }),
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
          team.createCheckout({
            name: "Acme",
            seats: 51,
            billingCycle: "monthly",
            currency: "USD"
          }),
        expected: { kind: "invalid" }
      },
      {
        name: "checkout seats fractional",
        call: (team) =>
          team.createCheckout({
            name: "Acme",
            seats: 2.5,
            billingCycle: "monthly",
            currency: "USD"
          }),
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
          team.updateMemberRole({
            workspaceId: TEAM_WORKSPACE_ID,
            userId: "bad id",
            role: "admin"
          }),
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
        call: (team) =>
          team.transferOwnership({ workspaceId: TEAM_WORKSPACE_ID, userId: "bad id" }),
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
    for (const call of invalidCalls) {
      const { team, calls } = harness(() => failure("should-not-invoke"));
      expect(await call.call(team)).toEqual(call.expected as never);
      expect(calls).toHaveLength(0);
    }
  });

  test("shares allowlisted parsing across web, desktop, and mobile transports", async () => {
    const detail = teamDetailExpected();
    const fixture = teamDetailFixture();
    const hidden = [
      "internalBudgetMicros",
      "cogsUsd",
      "providerRaw",
      "providerSubscriptionId",
      "tokenHash"
    ];

    const webCalls: string[] = [];
    const web = createWebBillingClient({
      fetch: async (url) => {
        webCalls.push(url);
        return new Response(JSON.stringify(fixture), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
    });

    const desktopCalls: Call[] = [];
    let desktopOutcome: unknown = reply(200, fixture);
    const desktopInvoke = (async <T>(
      command: string,
      args?: Record<string, unknown>
    ): Promise<T> => {
      desktopCalls.push({ command, args });
      return desktopOutcome as T;
    }) as DesktopBillingInvoke;
    const desktop = createDesktopBillingClient({ invoke: desktopInvoke });

    const mobileCalls: Call[] = [];
    let mobileOutcome: unknown = reply(200, fixture);
    const mobileInvoke = (async <T>(
      command: string,
      args?: Record<string, unknown>
    ): Promise<T> => {
      mobileCalls.push({ command, args });
      return mobileOutcome as T;
    }) as NativeBillingInvoke;
    const mobile = createNativeBillingClient({ platform: "ios", invoke: mobileInvoke });

    for (const client of [web, desktop, mobile]) {
      const result = await client.team!.getTeam(TEAM_WORKSPACE_ID);
      expect(result).toEqual({ kind: "ok", detail });
      const serialized = JSON.stringify(result);
      for (const field of hidden) expect(serialized).not.toContain(field);
    }
    expect(webCalls).toEqual([`/api/billing/team/${TEAM_WORKSPACE_ID}`]);
    const expectedNativeCall = {
      command: TEAM_BILLING_COMMAND,
      args: { request: { op: "teamDetail", workspaceId: TEAM_WORKSPACE_ID } }
    };
    expect(desktopCalls).toEqual([expectedNativeCall]);
    expect(mobileCalls).toEqual([expectedNativeCall]);

    const notFoundReply = reply(404, {
      error: "workspace_not_found",
      message: "private backend text",
      token: "secret"
    });
    desktopOutcome = notFoundReply;
    mobileOutcome = notFoundReply;
    for (const client of [desktop, mobile]) {
      const result = await client.team!.getTeam(TEAM_WORKSPACE_ID);
      expect(result).toEqual({ kind: "not-found" });
      expect(JSON.stringify(result)).not.toContain("secret");
    }
    expect(desktopCalls).toHaveLength(2);
    expect(mobileCalls).toHaveLength(2);
    expect(desktop.team).toBeDefined();
    expect(mobile.team).toBeDefined();

    const overview = parseBillingOverviewBody(
      JSON.stringify({
        plan: "free",
        subscription: null,
        usage: { state: "normal", resetsAt: null },
        plans: [
          { id: "free", name: "Free", tagline: "Try Cottage", models: ["GPT-OSS"], prices: null }
        ],
        canPurchase: true,
        manageProvider: null,
        manageUrl: null,
        activeWorkspaceId: "personal",
        workspaces: [
          {
            id: "personal",
            kind: "personal",
            name: "Personal",
            role: null,
            seatCount: null,
            active: true,
            internalBudgetMicros: 1
          },
          {
            id: TEAM_WORKSPACE_ID,
            kind: "team",
            name: "Acme",
            role: "owner",
            seatCount: 3,
            active: false,
            cogsUsd: 0.2
          }
        ],
        team: { ...teamCatalog(), internalBudgetMicros: 2 },
        internalBudgetMicros: 777,
        cogsUsd: 9.9
      })
    );
    expect(overview).toEqual({
      plan: "free",
      subscription: null,
      usage: { state: "normal", resetsAt: null },
      plans: [
        { id: "free", name: "Free", tagline: "Try Cottage", models: ["GPT-OSS"], prices: null }
      ],
      canPurchase: true,
      manageProvider: null,
      manageUrl: null,
      activeWorkspaceId: "personal",
      workspaces: [
        {
          id: "personal",
          kind: "personal",
          name: "Personal",
          role: null,
          seatCount: null,
          active: true
        },
        {
          id: TEAM_WORKSPACE_ID,
          kind: "team",
          name: "Acme",
          role: "owner",
          seatCount: 3,
          active: false
        }
      ],
      team: teamCatalog()
    });
    expect(JSON.stringify(overview)).not.toContain("internalBudget");
    expect(JSON.stringify(overview)).not.toContain("cogsUsd");
    expect(
      parseBillingOverviewBody(
        JSON.stringify({
          plan: "free",
          subscription: null,
          usage: { state: "normal", resetsAt: null },
          plans: [],
          canPurchase: true,
          manageProvider: null,
          manageUrl: null,
          workspaces: [
            {
              id: "personal",
              kind: "personal",
              name: "Personal",
              role: "owner",
              seatCount: null,
              active: true
            }
          ]
        })
      )
    ).toBeNull();
    expect(parseBillingOverviewBody("{not json")).toBeNull();
  });

  test("never logs Team tokens, emails, or backend errors", async () => {
    const spies = [
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(console, "warn").mockImplementation(() => {}),
      spyOn(console, "error").mockImplementation(() => {})
    ];
    try {
      const { team } = harness(() => reply(200, { ok: true }));
      for (const operation of teamOperations()) {
        const { team: failing } = harness(() =>
          failure({
            code: "secret-code",
            message: "private backend text",
            token: TEAM_INVITE_TOKEN
          })
        );
        await operation.call(failing);
        await operation.call(team);
      }
      const { team: malformed } = harness(() =>
        reply(409, {
          error: "team_not_active",
          message: "secret backend text",
          email: "new@example.com"
        })
      );
      const result = await malformed.inviteMember({
        workspaceId: TEAM_WORKSPACE_ID,
        email: "new@example.com",
        role: "member"
      });
      expect(result).toEqual({ kind: "conflict" });
      expect(JSON.stringify(result)).not.toContain("secret");
      expect(JSON.stringify(result)).not.toContain("new@example.com");
      expect(spies.reduce((total, spy) => total + spy.mock.calls.length, 0)).toBe(0);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

test("native overview parser carries additive plan metadata and rejects malformed present values", () => {
  const display = {
    USD: {
      monthlyPrice: "$29",
      yearlyPrice: "$299",
      monthlyPeriod: "/ month",
      yearlyPeriod: "/ year",
      taxLabel: null,
      yearlyApprox: "≈ $24.92 / month",
      yearlySave: "Save $49 a year"
    },
    INR: {
      monthlyPrice: "Rs. 2,999",
      yearlyPrice: "Rs. 29,999",
      monthlyPeriod: "/ month",
      yearlyPeriod: "/ year",
      taxLabel: "+ 18% GST",
      yearlyApprox: "≈ Rs. 2,500 / month + 18% GST",
      yearlySave: "Save Rs. 7,069 a year"
    }
  };
  const base = {
    plan: "free",
    subscription: null,
    usage: { state: "normal", resetsAt: null },
    plans: [
      {
        id: "free",
        name: "Free",
        tagline: "Try cottage",
        models: ["GPT-OSS"],
        prices: null,
        features: [
          { label: "GPT-OSS", included: true },
          { label: "Voice", included: false }
        ],
        trialNote: { label: "1-week Pro trial", detail: "after adding a payment method" },
        display
      }
    ],
    canPurchase: true,
    manageProvider: null,
    manageUrl: null,
    pricingPage: {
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
        rewards: [{ plan: "Pro", reward: "15 days of Pro" }]
      }
    }
  };
  const parsed = parseBillingOverviewBody(JSON.stringify(base));
  expect(parsed?.plans[0]?.features).toEqual(base.plans[0]!.features);
  expect(parsed?.plans[0]?.trialNote).toEqual(base.plans[0]!.trialNote);
  expect(parsed?.plans[0]?.display).toEqual(display);
  expect(parsed?.pricingPage).toEqual(base.pricingPage);

  const malformedPlan = {
    ...base,
    plans: [{ ...base.plans[0], display: { USD: display.USD } }]
  };
  expect(parseBillingOverviewBody(JSON.stringify(malformedPlan))).toBeNull();

  const malformedPricing = {
    ...base,
    pricingPage: { ...base.pricingPage, annualBadge: "" }
  };
  expect(parseBillingOverviewBody(JSON.stringify(malformedPricing))).toBeNull();
});
