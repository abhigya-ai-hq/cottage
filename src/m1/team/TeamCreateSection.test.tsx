import { describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type {
  BillingCurrency,
  BillingCycle,
  BillingOverview,
  BillingPort,
  BillingRazorpayOpenOptions,
  BillingTeamCatalog,
  BillingTeamCheckoutRequest,
  BillingTeamCheckoutResult,
  BillingTeamDetail,
  BillingTeamDetailResult,
  BillingTeamPort,
  BillingTeamSubscriptionStatus
} from "@/ports/billing";
import type { BillingLoadState } from "@/m1/plan/useBillingOverview";
import { formatBillingMoney } from "@/m1/plan/billingFormat";
import { WEBSITE_TEAM_CATALOG } from "@/m1/fixtures/billingWebsite";
import { TeamCreateSection } from "./TeamCreateSection";

const WORKSPACE_ID = "ws-fixture-team-1";

const CATALOG: BillingTeamCatalog = WEBSITE_TEAM_CATALOG;

function overview(
  options: {
    readonly activeWorkspaceId?: string;
    readonly includeTeamWorkspace?: boolean;
    readonly team?: BillingTeamCatalog | null;
  } = {}
): BillingOverview {
  const activeWorkspaceId = options.activeWorkspaceId ?? "personal";
  const workspaces = [
    {
      id: "personal",
      kind: "personal" as const,
      name: "Personal",
      role: null,
      seatCount: null,
      active: activeWorkspaceId === "personal"
    },
    ...(options.includeTeamWorkspace
      ? [
          {
            id: WORKSPACE_ID,
            kind: "team" as const,
            name: "Acme Team",
            role: "owner" as const,
            seatCount: 3,
            active: activeWorkspaceId === WORKSPACE_ID
          }
        ]
      : [])
  ];
  return {
    plan: "free",
    subscription: null,
    usage: { state: "normal", resetsAt: null },
    plans: [
      {
        id: "free",
        name: "Free",
        tagline: "Try cottage",
        models: ["GPT-OSS"],
        usageMultiplier: 1,
        prices: null
      }
    ],
    canPurchase: true,
    manageProvider: null,
    manageUrl: null,
    activeWorkspaceId,
    workspaces,
    team: options.team === undefined ? CATALOG : options.team
  };
}

function detail(
  status: BillingTeamSubscriptionStatus = "active",
  seatCount = 3
): BillingTeamDetail {
  return {
    workspace: {
      id: WORKSPACE_ID,
      name: "Acme Team",
      role: "owner",
      createdAt: "2026-12-01T00:00:00.000Z"
    },
    subscription: {
      plan: "team",
      status,
      seatCount,
      billingCycle: "monthly",
      currency: "USD",
      perSeatMinor: 4900,
      amountMinor: seatCount * 4900,
      baseMinor: seatCount * 4900,
      taxMinor: 0,
      taxIncluded: false,
      currentPeriodEnd: "2027-01-21T00:00:00.000Z",
      cancelAtPeriodEnd: false,
      trialEndsAt: null
    },
    members: [],
    invites: [],
    seats: { purchased: seatCount, occupied: 1, pendingInvites: 0, available: seatCount - 1 }
  };
}

const SUCCESS_CHECKOUT: BillingTeamCheckoutResult = {
  kind: "ok",
  workspaceId: WORKSPACE_ID,
  checkoutUrl: "https://checkout.example.test/fixture-session",
  razorpay: {
    keyId: "fixture-checkout-key",
    subscriptionId: "fixture-subscription-id"
  }
};

function fakeBilling(
  options: {
    readonly checkout?: (request: BillingTeamCheckoutRequest) => Promise<BillingTeamCheckoutResult>;
    readonly getTeam?: (workspaceId: string, call: number) => Promise<BillingTeamDetailResult>;
    readonly open?: (options: BillingRazorpayOpenOptions) => Promise<boolean>;
    readonly externalCheckout?: boolean;
    readonly switchWorkspace?: BillingTeamPort["switchWorkspace"];
  } = {}
) {
  const calls = {
    checkout: [] as BillingTeamCheckoutRequest[],
    open: [] as BillingRazorpayOpenOptions[],
    getTeam: 0,
    switchWorkspace: [] as string[]
  };

  const team: BillingTeamPort = {
    async switchWorkspace(workspaceId) {
      calls.switchWorkspace.push(workspaceId);
      return options.switchWorkspace
        ? options.switchWorkspace(workspaceId)
        : { kind: "ok", activeWorkspaceId: workspaceId };
    },
    async createCheckout(request) {
      calls.checkout.push(request);
      return options.checkout ? options.checkout(request) : SUCCESS_CHECKOUT;
    },
    async getTeam(workspaceId) {
      calls.getTeam += 1;
      if (options.getTeam) return options.getTeam(workspaceId, calls.getTeam);
      return { kind: "ok", detail: detail("active") };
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

  const billing: BillingPort = {
    async getOverview() {
      return { kind: "ok", overview: overview() };
    },
    async checkout() {
      return { kind: "unavailable" };
    },
    team,
    ...(options.open
      ? {
          async openRazorpayCheckout(openOptions: BillingRazorpayOpenOptions) {
            calls.open.push(openOptions);
            return options.open!(openOptions);
          }
        }
      : {}),
    ...(options.externalCheckout ? { externalCheckout: true } : {})
  };

  return { billing, calls };
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

function allText(root: ReactTestRenderer): string {
  return text(root.root);
}

function buttonByTestId(root: ReactTestRenderer, testId: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => node.props["data-testid"] === testId);
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => text(node).trim() === label);
}

async function flush(ms = 12): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function mount(element: ReactElement): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(element);
  });
  await flush(2);
  return root;
}

async function update(root: ReactTestRenderer, element: ReactElement): Promise<void> {
  await act(async () => {
    root.update(element);
  });
  await flush(2);
}

function section(
  billing: BillingPort,
  overviewValue: BillingOverview,
  props: {
    readonly cycle?: BillingCycle;
    readonly currency?: BillingCurrency;
    readonly onRefresh?: () => Promise<BillingLoadState | null>;
    readonly pollIntervalMs?: number;
  } = {}
): ReactElement {
  return (
    <TeamCreateSection
      billing={billing}
      overview={overviewValue}
      cycle={props.cycle ?? "yearly"}
      currency={props.currency ?? "USD"}
      onRefresh={props.onRefresh ?? (async () => null)}
      pollIntervalMs={props.pollIntervalMs}
    />
  );
}

async function setField(root: ReactTestRenderer, value: string): Promise<void> {
  const input = root.root
    .findAllByType("input")
    .find((node) => node.props["data-testid"] === "m1-team-name");
  await act(async () => {
    input?.props.onChange({ target: { value } });
  });
}

describe("TeamCreateSection", () => {
  test("renders Teams website copy and follows controlled cycle and currency", async () => {
    const { billing } = fakeBilling();
    const base = overview();
    const root = await mount(section(billing, base, { cycle: "monthly", currency: "USD" }));
    const copy = allText(root);

    expect(copy).toContain("Teams plan");
    expect(copy).toContain("For teams, priced per user");
    expect(copy).toContain("2× Pro usage per member");
    expect(copy).toContain("Everything in Pro");
    expect(copy).toContain("Credits pooled across the team");
    expect(copy).toContain("One bill for the whole team");
    expect(copy).toContain("Create a Teams plan");
    expect(button(root, "Create a Team")).toBeUndefined();
    expect(text(root.root.findByProps({ "data-testid": "m1-team-price-per-seat" }))).toBe("$49");
    expect(text(root.root.findByProps({ "data-testid": "m1-team-price-period" }))).toBe(
      "/ month / user"
    );
    expect(text(root.root.findByProps({ "data-testid": "m1-team-price-total" }))).toBe("$98");
    expect(root.root.findAllByProps({ "data-testid": "m1-team-tax-label" })).toHaveLength(0);
    expect(root.root.findAllByProps({ "data-testid": "m1-team-yearly-approx" })).toHaveLength(0);
    expect(root.root.findAllByProps({ "data-testid": "m1-team-yearly-save" })).toHaveLength(0);
    expect(copy).toContain("Billed monthly. Auto-renews each month.");
    expect(copy).toContain("Includes 40× the Free plan's usage allowance.");
    expect(root.root.findAllByType("a")).toHaveLength(0);
    // The section no longer renders its own cycle/currency controls.
    expect(root.root.findAllByProps({ "data-testid": "m1-team-cycle" })).toHaveLength(0);
    expect(root.root.findAllByProps({ "data-testid": "m1-team-currency" })).toHaveLength(0);

    await act(async () => {
      buttonByTestId(root, "m1-team-seats-increase")?.props.onClick();
    });
    expect(text(root.root.findByProps({ "data-testid": "m1-team-price-total" }))).toBe("$147");

    // Shared page toggle to Annual updates the section price and metadata.
    await update(root, section(billing, base, { cycle: "yearly", currency: "USD" }));
    expect(text(root.root.findByProps({ "data-testid": "m1-team-price-per-seat" }))).toBe("$499");
    expect(text(root.root.findByProps({ "data-testid": "m1-team-price-period" }))).toBe(
      "/ year / user"
    );
    expect(text(root.root.findByProps({ "data-testid": "m1-team-yearly-approx" }))).toBe(
      "≈ $41.58 / user / month"
    );
    expect(text(root.root.findByProps({ "data-testid": "m1-team-yearly-save" }))).toBe(
      "Save $89 a year"
    );
    expect(text(root.root.findByProps({ "data-testid": "m1-team-price-total" }))).toBe("$1,497");
    expect(allText(root)).toContain("Billed annually. Includes 12 monthly usage allowances");
    expect(allText(root)).toContain("Auto-renews annually.");

    // Shared page region switch to India/INR renders GST copy and hides annual-only strings.
    await update(root, section(billing, base, { cycle: "monthly", currency: "INR" }));
    expect(text(root.root.findByProps({ "data-testid": "m1-team-price-per-seat" }))).toBe(
      "Rs. 4,999"
    );
    expect(text(root.root.findByProps({ "data-testid": "m1-team-tax-label" }))).toBe("+ 18% GST");
    expect(root.root.findAllByProps({ "data-testid": "m1-team-yearly-approx" })).toHaveLength(0);
    expect(root.root.findAllByProps({ "data-testid": "m1-team-yearly-save" })).toHaveLength(0);
    expect(text(root.root.findByProps({ "data-testid": "m1-team-price-total" }))).toBe("₹17,697");
    expect(allText(root)).not.toContain("your bank may ask you to approve");

    await update(root, section(billing, base, { cycle: "yearly", currency: "INR" }));
    expect(text(root.root.findByProps({ "data-testid": "m1-team-price-per-seat" }))).toBe(
      "Rs. 49,999"
    );
    expect(allText(root)).toContain("your bank may ask you to approve each renewal");
    expect(text(root.root.findByProps({ "data-testid": "m1-team-yearly-approx" }))).toBe(
      "≈ Rs. 4,167 / user / month + 18% GST"
    );
    expect(text(root.root.findByProps({ "data-testid": "m1-team-yearly-save" }))).toBe(
      "Save Rs. 11,789 a year"
    );
    expect(text(root.root.findByProps({ "data-testid": "m1-team-price-total" }))).toBe("₹1,76,997");
    root.unmount();
  });

  test("falls back to legacy copy and per-seat raw totals when catalog metadata is absent", async () => {
    const { billing } = fakeBilling();
    const legacy: BillingTeamCatalog = {
      enabled: true,
      minSeats: 2,
      usageMultiplier: 20,
      prices: {
        USD: { monthlyMinor: 1000, yearlyMinor: 10000, taxIncluded: false },
        INR: {
          monthlyMinor: 118000,
          yearlyMinor: 1180000,
          baseMonthlyMinor: 100000,
          taxMonthlyMinor: 18000,
          baseYearlyMinor: 1000000,
          taxYearlyMinor: 180000,
          taxIncluded: true
        }
      }
    };
    const root = await mount(
      section(billing, overview({ team: legacy }), { cycle: "monthly", currency: "INR" })
    );
    const copy = allText(root);
    expect(copy).toContain("Teams");
    expect(copy).toContain("Share one Teams plan with your teammates.");
    expect(copy).not.toContain("For teams, priced per user");
    expect(copy).not.toContain("2× Pro usage per member");
    expect(copy).not.toContain("Credits pooled across the team");
    expect(copy).not.toContain("One bill for the whole team");
    expect(copy).toContain("Includes 20× the Free plan's usage allowance.");
    expect(text(root.root.findByProps({ "data-testid": "m1-team-price-per-seat" }))).toBe(
      formatBillingMoney(118000, "INR")
    );
    expect(text(root.root.findByProps({ "data-testid": "m1-team-price-total" }))).toBe(
      formatBillingMoney(236000, "INR")
    );
    expect(text(root.root.findByProps({ "data-testid": "m1-team-tax-line" }))).toBe(
      "Includes 18% GST (₹2,000 + ₹360)"
    );
    expect(root.root.findAllByProps({ "data-testid": "m1-team-yearly-save" })).toHaveLength(0);
    root.unmount();
  });

  test("returns nothing without an enabled catalog or team port", async () => {
    const { billing } = fakeBilling();
    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(section(billing, overview({ team: null })));
    });
    expect(root.toJSON()).toBeNull();
    root.unmount();

    const noTeamBilling: BillingPort = { ...billing, team: undefined };
    await act(async () => {
      root = create(section(noTeamBilling, overview()));
    });
    expect(root.toJSON()).toBeNull();
    root.unmount();
  });

  test("validates name before checkout and submits trimmed shared cycle and currency", async () => {
    const { billing, calls } = fakeBilling({
      open: async () => true
    });
    const base = overview();
    const root = await mount(section(billing, base, { cycle: "yearly", currency: "USD" }));

    await act(async () => {
      button(root, "Create a Teams plan")?.props.onClick();
    });
    await flush();
    expect(allText(root)).toContain("Enter a team name between 1 and 80 characters.");
    expect(calls.checkout).toEqual([]);

    await setField(root, "  Acme Product  ");
    await act(async () => {
      buttonByTestId(root, "m1-team-seats-increase")?.props.onClick();
    });
    await update(root, section(billing, base, { cycle: "monthly", currency: "INR" }));
    await act(async () => {
      button(root, "Create a Teams plan")?.props.onClick();
    });
    await flush();

    expect(calls.checkout).toEqual([
      { name: "Acme Product", seats: 3, billingCycle: "monthly", currency: "INR" }
    ]);
    expect(calls.open).toHaveLength(1);
    expect(calls.open[0]?.keyId).toBe("fixture-checkout-key");
    expect(calls.open[0]?.subscriptionId).toBe("fixture-subscription-id");
    expect(calls.open[0]?.description).toBe("Teams plan, 3 seats, billed monthly");
    expect(
      root.root.findAllByProps({
        href: SUCCESS_CHECKOUT.kind === "ok" ? SUCCESS_CHECKOUT.checkoutUrl : ""
      })
    ).toHaveLength(0);
    expect(allText(root)).not.toContain(
      SUCCESS_CHECKOUT.kind === "ok" ? SUCCESS_CHECKOUT.checkoutUrl : ""
    );
    root.unmount();
  });

  test("missing Razorpay ids, missing opener, and open failure show inline errors", async () => {
    const { billing: missingIds, calls: missingCalls } = fakeBilling({
      checkout: async () => ({
        kind: "ok",
        workspaceId: WORKSPACE_ID,
        checkoutUrl: "https://checkout.example.test/fixture-session",
        razorpay: { keyId: "", subscriptionId: "fixture-subscription-id" }
      }),
      open: async () => true
    });
    let root = await mount(section(missingIds, overview()));
    await setField(root, "Acme");
    await act(async () => {
      button(root, "Create a Teams plan")?.props.onClick();
    });
    await flush();
    expect(allText(root)).toContain("Checkout isn't available right now. Try again.");
    expect(missingCalls.open).toEqual([]);
    expect(button(root, "Create a Teams plan")?.props.disabled).toBe(false);
    root.unmount();

    const { billing: missingOpener } = fakeBilling();
    root = await mount(section(missingOpener, overview()));
    await setField(root, "Acme");
    await act(async () => {
      button(root, "Create a Teams plan")?.props.onClick();
    });
    await flush();
    expect(allText(root)).toContain("Checkout isn't available right now. Try again.");
    root.unmount();

    for (const open of [
      async () => false,
      async () => {
        throw new Error("fixture failure");
      }
    ]) {
      const { billing: failingOpen } = fakeBilling({ open });
      root = await mount(section(failingOpen, overview()));
      await setField(root, "Acme");
      await act(async () => {
        button(root, "Create a Teams plan")?.props.onClick();
      });
      await flush();
      expect(allText(root)).toContain("Couldn't open checkout. Try again.");
      expect(button(root, "Create a Teams plan")?.props.disabled).toBe(false);
      root.unmount();
    }
  });

  test("create errors map to fixed Teams copy", async () => {
    for (const item of [
      { kind: "team-unavailable" as const, copy: "Teams plans aren't available right now." },
      {
        kind: "already-subscribed" as const,
        copy: "You're already subscribed to a Teams plan."
      },
      { kind: "unavailable" as const, copy: "Payments aren't available right now." },
      { kind: "unauthenticated" as const, copy: "Sign in to create a Teams plan." },
      { kind: "network" as const, copy: "Couldn't reach the server." },
      { kind: "invalid" as const, copy: "Check your team name and seats" },
      { kind: "unknown" as const, copy: "Couldn't start Teams checkout." }
    ]) {
      const { billing, calls } = fakeBilling({ checkout: async () => ({ kind: item.kind }) });
      const root = await mount(section(billing, overview()));
      await setField(root, "Acme");
      await act(async () => {
        button(root, "Create a Teams plan")?.props.onClick();
      });
      await flush();
      expect(allText(root)).toContain(item.copy);
      expect(calls.open).toEqual([]);
      expect(button(root, "Create a Teams plan")?.props.disabled).toBe(false);
      root.unmount();
    }
  });

  test("dismiss resets the flow cleanly and allows another attempt", async () => {
    const { billing, calls } = fakeBilling({ open: async () => true });
    const root = await mount(section(billing, overview()));
    await setField(root, "Acme");
    await act(async () => {
      button(root, "Create a Teams plan")?.props.onClick();
    });
    await flush();
    expect(calls.open).toHaveLength(1);
    expect(allText(root)).toContain("Complete payment in the checkout window.");
    expect(buttonByTestId(root, "m1-team-create-submit")?.props.disabled).toBe(true);

    await act(async () => {
      calls.open[0]?.onDismiss();
    });
    await flush(2);
    expect(button(root, "Create a Teams plan")?.props.disabled).toBe(false);
    expect(allText(root)).not.toContain("Complete payment in the checkout window.");
    expect(buttonByTestId(root, "m1-team-create-submit")?.props.disabled).toBe(false);

    await act(async () => {
      button(root, "Create a Teams plan")?.props.onClick();
    });
    await flush();
    expect(calls.checkout).toHaveLength(2);
    root.unmount();
  });

  test("external checkout opens the browser, waits for callback, then polls and switches workspace", async () => {
    let openOptions: BillingRazorpayOpenOptions | null = null;
    let getTeamCall = 0;
    const refreshedStates: BillingLoadState[] = [];
    const { billing, calls } = fakeBilling({
      externalCheckout: true,
      open: async (options) => {
        openOptions = options;
        return true;
      },
      getTeam: async () => {
        getTeamCall += 1;
        return {
          kind: "ok",
          detail: detail(getTeamCall >= 2 ? "active" : "pending")
        };
      }
    });
    const startOverview = overview();
    const teamReadyOverview = overview({
      activeWorkspaceId: "personal",
      includeTeamWorkspace: true
    });
    const teamActiveOverview = overview({
      activeWorkspaceId: WORKSPACE_ID,
      includeTeamWorkspace: true
    });
    let refreshIndex = 0;
    const onRefresh = async (): Promise<BillingLoadState> => {
      refreshIndex += 1;
      const state: BillingLoadState = {
        status: "ready",
        overview:
          refreshIndex === 1
            ? startOverview
            : refreshIndex === 2
              ? teamReadyOverview
              : teamActiveOverview
      };
      refreshedStates.push(state);
      return state;
    };

    const root = await mount(section(billing, startOverview, { onRefresh, pollIntervalMs: 30 }));
    await setField(root, "Acme");
    await act(async () => {
      button(root, "Create a Teams plan")?.props.onClick();
    });
    await flush();
    expect(openOptions).not.toBeNull();
    expect(allText(root)).toContain("Complete checkout in your browser, then return to Cottage.");
    expect(calls.getTeam).toBe(0);
    expect(buttonByTestId(root, "m1-team-create-submit")?.props.disabled).toBe(true);

    await act(async () => {
      openOptions?.onSuccess();
    });
    await flush(2);
    // First poll is still pending while the webhook has not confirmed.
    expect(allText(root)).toContain("Payment received. Confirming your Teams plan…");
    expect(calls.getTeam).toBeGreaterThanOrEqual(1);
    await flush(50);

    expect(getTeamCall).toBeGreaterThanOrEqual(2);
    expect(calls.switchWorkspace).toEqual([WORKSPACE_ID]);
    expect(refreshedStates.length).toBeGreaterThanOrEqual(3);
    expect(allText(root)).toContain("Your Teams plan is active. You're now using Acme Team.");
    expect(root.toJSON()).not.toBeNull();
    expect(JSON.stringify(root.toJSON())).not.toContain("checkout.example.test");
    expect(root.root.findAllByType("a")).toHaveLength(0);
    root.unmount();
  });

  test("success that cannot switch workspaces reports it without losing creation", async () => {
    const { billing } = fakeBilling({
      open: async (options) => {
        options.onSuccess();
        return true;
      },
      getTeam: async () => ({ kind: "ok", detail: detail("active") }),
      switchWorkspace: async () => ({ kind: "network" })
    });
    const root = await mount(
      section(billing, overview(), {
        onRefresh: async () =>
          ({
            status: "ready",
            overview: overview({ includeTeamWorkspace: true })
          }) as BillingLoadState,
        pollIntervalMs: 5
      })
    );
    await setField(root, "Acme");
    await act(async () => {
      button(root, "Create a Teams plan")?.props.onClick();
    });
    await flush(30);
    expect(allText(root)).toContain(
      "Your Teams plan is active, but we couldn't switch workspaces."
    );
    root.unmount();
  });

  test("never navigates the window to checkoutUrl on web or desktop", async () => {
    const assigned: string[] = [];
    const previousWindow = (globalThis as { window?: unknown }).window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        location: {
          href: "https://app.example.test/plan",
          assign(url: string) {
            assigned.push(url);
          }
        }
      }
    });
    try {
      for (const externalCheckout of [false, true]) {
        let options: BillingRazorpayOpenOptions | null = null;
        const { billing } = fakeBilling({
          externalCheckout,
          open: async (next) => {
            options = next;
            return true;
          }
        });
        const root = await mount(section(billing, overview()));
        await setField(root, "Acme");
        await act(async () => {
          button(root, "Create a Teams plan")?.props.onClick();
        });
        await flush();
        expect(options).not.toBeNull();
        expect(assigned).toEqual([]);
        if (options) (options as BillingRazorpayOpenOptions).onDismiss();
        root.unmount();
      }
    } finally {
      if (previousWindow === undefined) Reflect.deleteProperty(globalThis, "window");
      else
        Object.defineProperty(globalThis, "window", {
          configurable: true,
          writable: true,
          value: previousWindow
        });
    }
  });

  test("minSeats raises the floor and controlled shared currency drives the preview", async () => {
    const { billing } = fakeBilling();
    const catalog: BillingTeamCatalog = { ...CATALOG, minSeats: 3 };
    const root = await mount(
      section(billing, overview({ team: catalog }), { cycle: "yearly", currency: "INR" })
    );
    expect(text(root.root.findByProps({ "data-testid": "m1-team-seats-value" }))).toBe("3 seats");
    expect(text(root.root.findByProps({ "data-testid": "m1-team-price-per-seat" }))).toBe(
      "Rs. 49,999"
    );
    expect(text(root.root.findByProps({ "data-testid": "m1-team-price-total" }))).toBe("₹1,76,997");
    expect(buttonByTestId(root, "m1-team-seats-decrease")?.props.disabled).toBe(true);
    root.unmount();
  });
});
