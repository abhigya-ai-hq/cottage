import { describe, expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type {
  BillingOverview,
  BillingPort,
  BillingTeamCatalog,
  BillingTeamDetail,
  BillingTeamDetailResult,
  BillingTeamPort,
  BillingTeamSwitchResult
} from "@/ports/billing";
import {
  WEBSITE_PLANS,
  WEBSITE_PRICING_PAGE,
  WEBSITE_TEAM_CATALOG
} from "@/m1/fixtures/billingWebsite";
import { M1PlanPage } from "./M1PlanPage";

const TEAM_ID = "ws-fixture-team-1";

const PLANS: BillingOverview["plans"] = WEBSITE_PLANS;

const CATALOG: BillingTeamCatalog = WEBSITE_TEAM_CATALOG;

function overview(
  options: {
    readonly activeWorkspaceId?: string;
    readonly team?: BillingTeamCatalog | null;
  } = {}
): BillingOverview {
  const activeWorkspaceId = options.activeWorkspaceId ?? "personal";
  return {
    plan: "free",
    subscription: null,
    usage: { state: "normal", resetsAt: null },
    plans: PLANS,
    canPurchase: true,
    manageProvider: null,
    manageUrl: null,
    activeWorkspaceId,
    workspaces: [
      {
        id: "personal",
        kind: "personal",
        name: "Personal",
        role: null,
        seatCount: null,
        active: activeWorkspaceId === "personal"
      },
      {
        id: TEAM_ID,
        kind: "team",
        name: "Acme Team",
        role: "owner",
        seatCount: 3,
        active: activeWorkspaceId === TEAM_ID
      }
    ],
    team: options.team === undefined ? CATALOG : options.team,
    pricingPage: WEBSITE_PRICING_PAGE
  };
}

const DETAIL: BillingTeamDetail = {
  workspace: {
    id: TEAM_ID,
    name: "Acme Team",
    role: "owner",
    createdAt: "2026-12-01T00:00:00.000Z"
  },
  subscription: {
    plan: "team",
    status: "active",
    seatCount: 3,
    billingCycle: "monthly",
    currency: "USD",
    perSeatMinor: 4900,
    amountMinor: 14700,
    baseMinor: 14700,
    taxMinor: 0,
    taxIncluded: false,
    currentPeriodEnd: "2027-01-21T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    trialEndsAt: null
  },
  members: [
    {
      userId: "user-fixture-owner",
      email: "owner@example.test",
      name: "Owner One",
      role: "owner",
      joinedAt: "2026-12-01T00:00:00.000Z"
    }
  ],
  invites: [],
  seats: { purchased: 3, occupied: 1, pendingInvites: 0, available: 2 }
};

function fakeTeam(
  getTeam?: BillingTeamPort["getTeam"],
  detail: BillingTeamDetail = DETAIL
): BillingTeamPort {
  return {
    async switchWorkspace(id): Promise<BillingTeamSwitchResult> {
      return { kind: "ok", activeWorkspaceId: id };
    },
    async createCheckout() {
      return { kind: "team-unavailable" };
    },
    async getTeam(workspaceId) {
      if (getTeam) return getTeam(workspaceId);
      return { kind: "ok", detail };
    },
    async inviteMember() {
      return { kind: "not-found" };
    },
    async revokeInvite() {
      return { kind: "not-found" };
    },
    async previewInvite() {
      return { kind: "not-found" };
    },
    async acceptInvite() {
      return { kind: "not-found" };
    },
    async updateMemberRole() {
      return { kind: "not-found" };
    },
    async removeMember() {
      return { kind: "not-found" };
    },
    async leaveTeam() {
      return { kind: "not-found" };
    },
    async transferOwnership() {
      return { kind: "not-found" };
    },
    async updateSeats() {
      return { kind: "not-found" };
    },
    async cancelTeam() {
      return { kind: "not-found" };
    }
  };
}

function fakeBilling(
  initial: BillingOverview,
  options: {
    readonly team?: boolean | BillingTeamPort;
    readonly getTeam?: BillingTeamPort["getTeam"];
    readonly detail?: BillingTeamDetail;
  } = {}
): BillingPort {
  const current = initial;
  return {
    async getOverview() {
      return { kind: "ok", overview: current };
    },
    async checkout() {
      return { kind: "unavailable" };
    },
    ...(options.team === false
      ? {}
      : {
          team:
            typeof options.team === "object"
              ? options.team
              : fakeTeam(options.getTeam, options.detail)
        })
  };
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

function allText(root: ReactTestRenderer): string {
  return text(root.root);
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => text(node).trim() === label);
}

function buttonByLabel(root: ReactTestRenderer, ariaLabel: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => node.props["aria-label"] === ariaLabel);
}

async function flush(ms = 15): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function mountPage(
  port: BillingPort,
  props: Record<string, unknown> = {}
): Promise<{ root: ReactTestRenderer; backs: number[] }> {
  const backs: number[] = [];
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <M1PlanPage
        billing={port}
        initialCurrency="USD"
        navigate={() => {}}
        onBack={() => backs.push(1)}
        {...props}
      />
    );
  });
  await flush();
  return { root, backs };
}

describe("M1PlanPage Team integration", () => {
  test("web shows workspace switcher and Team creation, and opens/returns from the console", async () => {
    const port = fakeBilling(overview());
    const { root, backs } = await mountPage(port);
    const copy = allText(root);
    expect(copy).toContain("Workspace");
    expect(copy).toContain("Teams plan");
    expect(button(root, "Create a Teams plan")).toBeDefined();
    expect(copy).toContain("Your plan, usage, and available options.");
    expect(copy).toContain("Free");
    expect(copy).toContain("No subscription");
    expect(copy).toContain("Every plan includes end-to-end encryption");
    expect(root.root.findAllByProps({ "data-testid": "m1-team-plan-summary" })).toHaveLength(0);

    await act(async () => {
      button(root, "Manage Teams")?.props.onClick();
    });
    await flush();
    expect(allText(root)).toContain("Teams console");
    expect(allText(root)).toContain("Acme Team");
    expect(allText(root)).toContain("Update seats");
    expect(allText(root)).toContain("Send invite");
    expect(text(root.root.findByProps({ "data-testid": "m1-plan-title" }))).toBe("Teams");
    expect(backs).toEqual([]);

    const back = buttonByLabel(root, "Back to plan");
    expect(back).toBeDefined();
    await act(async () => {
      back?.props.onClick();
    });
    await flush();
    expect(allText(root)).toContain("Create a Teams plan");
    expect(text(root.root.findByProps({ "data-testid": "m1-plan-title" }))).toBe("Plan");
    expect(backs).toEqual([]);

    await act(async () => {
      buttonByLabel(root, "Back to thread")?.props.onClick();
    });
    expect(backs).toEqual([1]);
    root.unmount();
  });

  test("active Team workspace shows Team plan summary for owners and members", async () => {
    for (const role of ["owner", "member"] as const) {
      const base = overview({ activeWorkspaceId: TEAM_ID });
      const teamOverview: BillingOverview = {
        ...base,
        workspaces: (base.workspaces ?? []).map((workspace) =>
          workspace.kind === "team" ? { ...workspace, role } : workspace
        )
      };
      const detail: BillingTeamDetail = {
        ...DETAIL,
        workspace: { ...DETAIL.workspace, role }
      };
      const { root } = await mountPage(fakeBilling(teamOverview, { detail }));
      const copy = allText(root);
      expect(root.root.findAllByProps({ "data-testid": "m1-team-plan-summary" })).toHaveLength(1);
      expect(text(root.root.findByProps({ "data-testid": "m1-team-plan-status" }))).toBe("Active");
      expect(text(root.root.findByProps({ "data-testid": "m1-team-plan-name" }))).toBe("Acme Team");
      expect(copy).toContain("Current plan");
      expect(copy).toContain("$147");
      expect(copy).toContain("$49 per seat");
      expect(copy).toContain("1 of 3 seats in use");
      expect(copy).toContain("Workspace");
      expect(copy).toContain("Open Teams console");
      expect(copy).not.toMatch(
        /No subscription|Create a Teams plan|Manage in|Choose a plan|Every plan includes/
      );
      expect(root.root.findAllByProps({ "data-testid": "m1-plan-card-free" })).toHaveLength(0);
      if (role === "member") expect(copy).toContain("Teams · Member · 3 seats");
      root.unmount();
    }
  });

  test("ended Team subscriptions show the ended message without a renewal line", async () => {
    for (const status of ["canceled", "expired"] as const) {
      const detail: BillingTeamDetail = {
        ...DETAIL,
        subscription: { ...DETAIL.subscription!, status }
      };
      const { root } = await mountPage(
        fakeBilling(overview({ activeWorkspaceId: TEAM_ID }), { detail })
      );
      const summary = text(root.root.findByProps({ "data-testid": "m1-team-plan-summary" }));
      expect(summary).toContain("This Teams plan has ended.");
      expect(summary).not.toContain("Current period ends");
      expect(summary).not.toContain("Access ends");
      expect(summary).not.toContain("Trial ends");
      root.unmount();
    }
  });

  test("active Team detail shows loading, error, and retry states", async () => {
    let resolveFirst!: (value: BillingTeamDetailResult) => void;
    const first = new Promise<BillingTeamDetailResult>((resolve) => {
      resolveFirst = resolve;
    });
    let calls = 0;
    const port = fakeBilling(overview({ activeWorkspaceId: TEAM_ID }), {
      getTeam: async () => {
        calls += 1;
        return calls === 1 ? first : { kind: "ok", detail: DETAIL };
      }
    });
    const { root } = await mountPage(port);
    expect(allText(root)).toContain("Loading Acme Team plan");
    expect(allText(root)).not.toContain("Free");
    await act(async () => {
      resolveFirst({ kind: "network" });
      await Promise.resolve();
    });
    await flush();
    expect(root.root.findAllByProps({ "data-testid": "m1-team-plan-error" })).toHaveLength(1);
    expect(allText(root)).toContain(
      "Couldn't load this team. Check your connection and try again."
    );
    expect(allText(root)).not.toContain("Free");
    await act(async () => {
      button(root, "Retry")?.props.onClick();
    });
    await flush();
    expect(root.root.findAllByProps({ "data-testid": "m1-team-plan-summary" })).toHaveLength(1);
    expect(calls).toBe(2);
    root.unmount();
  });

  test("switching workspace refreshes Team detail and restores the personal view", async () => {
    const TEAM_TWO_ID = "ws-fixture-team-2";
    const teamTwoDetail = {
      ...DETAIL,
      workspace: { ...DETAIL.workspace, id: TEAM_TWO_ID, name: "Beta Team", role: "member" },
      subscription: {
        ...DETAIL.subscription,
        status: "trialing",
        perSeatMinor: 2000,
        amountMinor: 4000,
        trialEndsAt: "2027-01-05T00:00:00.000Z"
      }
    } as BillingTeamDetail;
    const overviewFor = (activeId: string): BillingOverview => ({
      ...overview({ activeWorkspaceId: activeId }),
      workspaces: [
        ...(overview().workspaces ?? []),
        {
          id: TEAM_TWO_ID,
          kind: "team",
          name: "Beta Team",
          role: "member",
          seatCount: 2,
          active: activeId === TEAM_TWO_ID
        }
      ]
    });
    let activeId = TEAM_ID;
    let overviewCalls = 0;
    const baseTeam = fakeTeam(async (workspaceId) => ({
      kind: "ok",
      detail: workspaceId === TEAM_TWO_ID ? teamTwoDetail : DETAIL
    }));
    const port: BillingPort = {
      async getOverview() {
        overviewCalls += 1;
        return { kind: "ok", overview: overviewFor(activeId) };
      },
      async checkout() {
        return { kind: "unavailable" };
      },
      team: {
        ...baseTeam,
        async switchWorkspace(id) {
          activeId = id;
          return { kind: "ok", activeWorkspaceId: id };
        }
      }
    };
    const { root } = await mountPage(port);
    expect(text(root.root.findByProps({ "data-testid": "m1-team-plan-name" }))).toBe("Acme Team");
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-workspace-option-2" }).props.onClick();
    });
    await flush();
    expect(text(root.root.findByProps({ "data-testid": "m1-team-plan-name" }))).toBe("Beta Team");
    expect(text(root.root.findByProps({ "data-testid": "m1-team-plan-status" }))).toBe(
      "Trial active"
    );
    expect(overviewCalls).toBe(2);
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-workspace-option-0" }).props.onClick();
    });
    await flush();
    const personalCopy = allText(root);
    expect(root.root.findAllByProps({ "data-testid": "m1-team-plan-summary" })).toHaveLength(0);
    expect(personalCopy).toContain("Free");
    expect(personalCopy).toContain("Every plan includes end-to-end encryption");
    expect(personalCopy).toContain("Create a Teams plan");
    root.unmount();
  });

  test("active team workspace opens the console from the switcher", async () => {
    const port = fakeBilling(overview({ activeWorkspaceId: TEAM_ID }));
    const { root } = await mountPage(port);
    expect(button(root, "Open Teams console")).toBeDefined();
    await act(async () => {
      button(root, "Open Teams console")?.props.onClick();
    });
    await flush();
    expect(allText(root)).toContain("Teams console");
    root.unmount();
  });

  test("mobile store shell hides Team purchase and billing mutations but keeps roster usable", async () => {
    for (const storePlatform of ["ios", "android"] as const) {
      const port = fakeBilling(overview({ activeWorkspaceId: TEAM_ID }));
      const { root } = await mountPage(port, { storePlatform });
      const planCopy = allText(root);
      expect(planCopy).not.toContain("Create a Teams plan");
      expect(planCopy).not.toContain("Create a Teams plan");
      expect(planCopy).not.toContain("Every plan includes end-to-end encryption");
      expect(planCopy).not.toContain("Compare plans");
      expect(root.root.findAllByProps({ "data-testid": "m1-team-create" })).toHaveLength(0);
      expect(planCopy).toContain("Workspace");
      expect(planCopy).toContain("Current plan");
      expect(planCopy).toContain("Acme Team");
      expect(root.root.findAllByType("a")).toHaveLength(0);

      await act(async () => {
        button(root, "Open Teams console")?.props.onClick();
      });
      await flush();
      const consoleCopy = allText(root);
      expect(consoleCopy).toContain("Teams console");
      expect(consoleCopy).toContain("Members");
      expect(consoleCopy).toContain("Owner One");
      expect(consoleCopy).toContain("Teams billing can only be changed on the web or desktop.");
      expect(button(root, "Update seats")).toBeUndefined();
      expect(button(root, "Cancel at period end")).toBeUndefined();
      expect(button(root, "Create a Teams plan")).toBeUndefined();
      expect(root.root.findAllByProps({ "data-testid": "m1-team-seats" })).toHaveLength(0);
      expect(root.root.findAllByType("a")).toHaveLength(0);
      root.unmount();
    }
  });

  test("no Team creation when catalog is null or the billing port has no team adapter", async () => {
    const nullCatalog = fakeBilling(overview({ team: null }));
    let { root } = await mountPage(nullCatalog);
    expect(allText(root)).not.toContain("Create a Teams plan");
    expect(root.root.findAllByProps({ "data-testid": "m1-team-create" })).toHaveLength(0);
    root.unmount();

    const noTeam = fakeBilling(overview(), { team: false });
    ({ root } = await mountPage(noTeam));
    expect(allText(root)).not.toContain("Create a Teams plan");
    expect(allText(root)).toContain("Workspace");
    root.unmount();
  });

  test("personal-only overview preserves the existing Plan page unchanged", async () => {
    const port = fakeBilling({
      ...overview({ team: null }),
      workspaces: undefined
    });
    const { root } = await mountPage(port);
    const copy = allText(root);
    expect(copy).toContain("Current plan");
    expect(copy).toContain("Every plan includes end-to-end encryption");
    expect(root.root.findAllByProps({ "data-testid": "m1-workspace-switcher" })).toHaveLength(0);
    expect(copy).not.toContain("Create a Teams plan");
    expect(text(root.root.findByProps({ "data-testid": "m1-plan-title" }))).toBe("Plan");
    root.unmount();
  });

  test("offer overview on an active team keeps TeamPlanSummary renewal and seat details", async () => {
    const port = fakeBilling({
      ...overview({ activeWorkspaceId: TEAM_ID }),
      entitlementSource: "team",
      components: [
        {
          source: "team",
          plan: "pro",
          state: "normal",
          resetsAt: "2027-01-21T00:00:00.000Z"
        }
      ]
    });
    const { root } = await mountPage(port);
    const copy = allText(root);
    expect(root.root.findAllByProps({ "data-testid": "m1-plan-access-name" })).toHaveLength(1);
    expect(root.root.findAllByProps({ "data-testid": "m1-team-plan-summary" })).toHaveLength(1);
    expect(copy).toContain("Current plan");
    expect(copy).toContain("Acme Team");
    expect(copy).toContain("1 of 3 seats in use");
    expect(copy).toContain("Current period ends Jan 21, 2027");
    root.unmount();
  });
});
