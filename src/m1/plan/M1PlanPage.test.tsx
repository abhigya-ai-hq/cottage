import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type {
  BillingCancelResult,
  BillingChannel,
  BillingCheckoutRequest,
  BillingCheckoutResult,
  BillingClaimReferralResult,
  BillingCycle,
  BillingOverview,
  BillingOverviewResult,
  BillingPaidPlanId,
  BillingPlan,
  BillingPort,
  BillingPurchaseRequest,
  BillingPurchaseResult,
  BillingStoreOffer,
  BillingRazorpayOpenOptions,
  BillingRotateReferralResult,
  BillingSubscription,
  BillingTeamPort
} from "@/ports/billing";
import {
  WEBSITE_PLANS,
  WEBSITE_PRICING_PAGE,
  WEBSITE_TEAM_CATALOG
} from "@/m1/fixtures/billingWebsite";
import { formatBillingMoney } from "./billingFormat";
import { M1PlanPage } from "./M1PlanPage";

function overview(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return {
    plan: "free",
    subscription: null,
    usage: { state: "normal", resetsAt: null },
    plans: WEBSITE_PLANS,
    canPurchase: true,
    manageProvider: null,
    manageUrl: null,
    team: WEBSITE_TEAM_CATALOG,
    pricingPage: WEBSITE_PRICING_PAGE,
    ...overrides
  };
}

function fakeTeamPort(): BillingTeamPort {
  return {
    async switchWorkspace(id) {
      return { kind: "ok", activeWorkspaceId: id };
    },
    async createCheckout() {
      return { kind: "team-unavailable" };
    },
    async getTeam() {
      return { kind: "not-found" };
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

function subscription(overrides: Partial<BillingSubscription> = {}): BillingSubscription {
  return {
    plan: "pro",
    status: "active",
    billingCycle: "monthly",
    currency: "INR",
    amountMinor: 353900,
    baseMinor: 299900,
    taxMinor: 54000,
    taxIncluded: true,
    currentPeriodEnd: "2027-01-21T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    channel: "razorpay",
    trialEndsAt: null,
    ...overrides
  };
}

function localStoreOffer(overrides: Partial<BillingStoreOffer> = {}): BillingStoreOffer {
  return {
    productId: "ai.cottage.app.pro.monthly",
    eligibleForTrial: true,
    localizedPrice: "$29.99",
    localizedPeriod: "month",
    ...overrides
  };
}

function fakePort(
  options: {
    readonly overview?: BillingOverview | BillingOverviewResult;
    readonly overviews?: readonly BillingOverviewResult[];
    readonly checkout?: (request: BillingCheckoutRequest) => Promise<BillingCheckoutResult>;
    readonly openRazorpayCheckout?: (options: BillingRazorpayOpenOptions) => Promise<boolean>;
    readonly purchase?: (request: BillingPurchaseRequest) => Promise<BillingPurchaseResult>;
    readonly getStoreOffer?: (
      plan: BillingPaidPlanId,
      cycle: BillingCycle
    ) => Promise<BillingStoreOffer | null>;
    readonly externalCheckout?: boolean;
    readonly cancelSubscription?: () => Promise<BillingCancelResult>;
    readonly claimReferral?: (code: string) => Promise<BillingClaimReferralResult>;
    readonly rotateReferralCode?: () => Promise<BillingRotateReferralResult>;
  } = {}
) {
  let overviewCalls = 0;
  let cancelCalls = 0;
  let rotateCalls = 0;
  const claimCodes: string[] = [];
  const requests: BillingCheckoutRequest[] = [];
  const purchaseRequests: BillingPurchaseRequest[] = [];
  const storeOfferRequests: { readonly plan: BillingPaidPlanId; readonly cycle: BillingCycle }[] =
    [];
  const queue = options.overviews ? [...options.overviews] : null;
  const port: BillingPort = {
    async getOverview(): Promise<BillingOverviewResult> {
      overviewCalls += 1;
      if (queue !== null) return queue.shift() ?? { kind: "unknown" };
      const value = options.overview ?? overview();
      return "kind" in value ? value : { kind: "ok", overview: value };
    },
    async checkout(request) {
      requests.push(request);
      return options.checkout
        ? options.checkout(request)
        : { kind: "ok", checkoutUrl: "https://checkout.example.test/session/1" };
    },
    ...(options.openRazorpayCheckout
      ? {
          openRazorpayCheckout: options.openRazorpayCheckout
        }
      : {}),
    ...(options.purchase
      ? {
          async purchase(request: BillingPurchaseRequest): Promise<BillingPurchaseResult> {
            purchaseRequests.push(request);
            return options.purchase!(request);
          }
        }
      : {}),
    ...(options.getStoreOffer
      ? {
          async getStoreOffer(
            plan: BillingPaidPlanId,
            cycle: BillingCycle
          ): Promise<BillingStoreOffer | null> {
            storeOfferRequests.push({ plan, cycle });
            return options.getStoreOffer!(plan, cycle);
          }
        }
      : {}),
    ...(options.cancelSubscription
      ? {
          async cancelSubscription(): Promise<BillingCancelResult> {
            cancelCalls += 1;
            return options.cancelSubscription!();
          }
        }
      : {}),
    ...(options.externalCheckout ? { externalCheckout: true } : {}),
    team: fakeTeamPort(),
    ...(options.claimReferral
      ? {
          async claimReferral(code: string): Promise<BillingClaimReferralResult> {
            claimCodes.push(code);
            return options.claimReferral!(code);
          }
        }
      : {}),
    ...(options.rotateReferralCode
      ? {
          async rotateReferralCode(): Promise<BillingRotateReferralResult> {
            rotateCalls += 1;
            return options.rotateReferralCode!();
          }
        }
      : {})
  };
  return {
    port,
    requests,
    purchaseRequests,
    storeOfferRequests,
    claimCodes,
    overviewCalls: () => overviewCalls,
    cancelCalls: () => cancelCalls,
    rotateCalls: () => rotateCalls
  };
}

function stubStorage(
  initial: Record<string, string> = {},
  options: { readonly throwOnRead?: boolean; readonly throwOnWrite?: boolean } = {}
) {
  const store = new Map(Object.entries(initial));
  const wrote: Array<readonly [string, string]> = [];
  const previous = (globalThis as { localStorage?: Storage }).localStorage;
  const fake = {
    getItem(key: string) {
      if (options.throwOnRead) throw new Error("storage blocked");
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (options.throwOnWrite) throw new Error("storage blocked");
      wrote.push([key, value]);
      store.set(key, value);
    },
    removeItem(key: string) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    get length() {
      return store.size;
    }
  } as Storage;
  Object.defineProperty(globalThis, "localStorage", {
    value: fake,
    configurable: true,
    writable: true
  });
  return {
    store,
    wrote,
    restore() {
      if (previous === undefined) {
        delete (globalThis as { localStorage?: Storage }).localStorage;
      } else {
        Object.defineProperty(globalThis, "localStorage", {
          value: previous,
          configurable: true,
          writable: true
        });
      }
    }
  };
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

function allText(root: ReactTestRenderer): string {
  return text(root.root);
}

function buttons(root: ReactTestRenderer): ReactTestInstance[] {
  return root.root.findAllByType("button");
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return buttons(root).find((node) => text(node).trim() === label);
}

function buttonIn(node: ReactTestInstance, label: string): ReactTestInstance | undefined {
  return node.findAllByType("button").find((child) => text(child).trim() === label);
}

function buttonContaining(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return buttons(root).find((node) => text(node).includes(label));
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mount(
  port: BillingPort | null | undefined,
  props: Partial<React.ComponentProps<typeof M1PlanPage>> = {}
): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(<M1PlanPage billing={port} navigate={() => {}} onBack={() => {}} {...props} />);
  });
  await flush();
  return root;
}

function setBillingCycle(root: ReactTestRenderer, cycle: "monthly" | "yearly"): Promise<void> {
  return act(async () => {
    root.root.findByProps({ "data-testid": `m1-plan-cycle-${cycle}` }).props.onClick();
  });
}

function setRegion(root: ReactTestRenderer, region: "in" | "us"): Promise<void> {
  return act(async () => {
    root.root.findByProps({ "data-testid": `m1-plan-region-${region}` }).props.onClick();
  });
}

function trialConsentInput(root: ReactTestRenderer): ReactTestInstance {
  return root.root.findByProps({ type: "checkbox" });
}

test("free plan renders website parity pricing copy, order, and monthly defaults", async () => {
  const { port } = fakePort();
  const root = await mount(port, { initialCurrency: "USD" });
  const copy = allText(root);

  expect(copy).toContain("Current plan");
  expect(root.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Free");
  expect(copy).toContain("Every plan includes end-to-end encryption");

  // Monthly is the default segmented control state; Annual carries the badge.
  const monthly = root.root.findByProps({ "data-testid": "m1-plan-cycle-monthly" });
  const annual = root.root.findByProps({ "data-testid": "m1-plan-cycle-yearly" });
  expect(monthly.props["aria-pressed"]).toBe(true);
  expect(annual.props["aria-pressed"]).toBe(false);
  expect(text(annual)).toBe("Annual Save up to 17%");
  expect(root.root.findByProps({ "data-testid": "m1-plan-annual-badge" })).toBeDefined();
  expect(root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" }).props.role).toBe("group");

  // Free card is informational: no checkout CTA.
  const freeCard = root.root.findByProps({ "data-testid": "m1-plan-card-free" });
  expect(text(freeCard)).toContain("Try cottage");
  expect(text(freeCard)).toContain("$0");
  expect(text(freeCard)).toContain("/ month");
  expect(text(freeCard)).toContain("1-week Pro trial");
  expect(text(freeCard)).toContain("after adding a payment method");
  expect(text(freeCard)).toContain("Chat, connected tools, image & doc upload, web search");
  expect(text(freeCard)).toContain("GPT-OSS");
  expect(text(freeCard)).toContain("No card required");
  expect(text(freeCard)).toContain(
    "Included: Chat, connected tools, image & doc upload, web search"
  );
  expect(text(freeCard)).toContain("Not included: Voice");
  expect(text(freeCard)).toContain("Not included: Remote Control");
  expect(text(freeCard)).toContain("Not included: Remote Machine");
  expect(freeCard.findAllByType("button")).toHaveLength(0);

  // Paid cards use server display strings verbatim for the monthly period.
  expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe("$29");
  expect(root.root.findByProps({ "data-testid": "m1-plan-price-max" }).props.children).toBe("$99");
  expect(root.root.findByProps({ "data-testid": "m1-plan-price-ultra" }).props.children).toBe(
    "$199"
  );
  expect(root.root.findByProps({ "data-testid": "m1-plan-period-pro" }).props.children).toBe(
    "/ month"
  );
  for (const id of ["pro", "max", "ultra"]) {
    expect(root.root.findAllByProps({ "data-testid": `m1-plan-tax-${id}` })).toHaveLength(0);
    expect(root.root.findAllByProps({ "data-testid": `m1-plan-yearly-approx-${id}` })).toHaveLength(
      0
    );
    expect(root.root.findAllByProps({ "data-testid": `m1-plan-yearly-save-${id}` })).toHaveLength(
      0
    );
  }
  for (const legacy of [
    "Equivalent to",
    "Save 14%",
    "Save 16%",
    "line-through",
    "20× more usage",
    "Starter usage"
  ]) {
    expect(copy).not.toContain(legacy);
  }

  expect(copy).toContain("Higher Usage");
  expect(copy).toContain("4× Pro usage");
  expect(copy).toContain("3× Max usage");
  expect(copy).toContain("Everything in Free");
  expect(copy).toContain("Adds DeepSeek V4.1 Flash 1214, Gemma 4, Inkling 2");
  expect(copy).toContain("Everything in Pro");
  expect(copy).toContain("Adds Kimi K3.1 Pro & GLM 5.3");
  expect(copy).toContain("Everything in Max");
  expect(copy).toContain("All six models included");

  // Teams row renders website copy and prices per user.
  const teams = root.root.findByProps({ "data-testid": "m1-team-create" });
  const teamsText = text(teams);
  expect(teamsText).toContain("Teams");
  expect(teamsText).toContain("For teams, priced per user");
  expect(teamsText).toContain("2× Pro usage per member");
  expect(teamsText).toContain("Everything in Pro");
  expect(teamsText).toContain("Credits pooled across the team");
  expect(teamsText).toContain("One bill for the whole team");
  expect(teamsText).toContain("$49");
  expect(teamsText).toContain("/ month / user");
  expect(button(root, "Create a Teams plan")).toBeDefined();

  // Enterprises row and compare/referrals order.
  expect(copy).toContain("Enterprises");
  expect(copy).toContain("Contact our sales team to discuss enterprise pricing");
  expect(copy).toContain("Contact Sales");
  expect(copy).toContain("Compare plans");
  expect(copy).toContain("Scroll sideways to see every plan");
  expect(copy).toContain("Invite a friend and both of you get free Pro");
  expect(copy).toContain("Your friend choose");
  expect(copy).toContain("Both of you get");
  expect(copy).toContain("15 days of Pro");
  expect(copy).toContain("1 month of Pro");
  expect(copy).toContain("2 months of Pro");

  const chooserCopy = text(root.root.findByProps({ "data-testid": "m1-plan-chooser" }));
  const leadAt = chooserCopy.indexOf("Every plan includes end-to-end encryption");
  const freeAt = chooserCopy.indexOf("Try cottage");
  const teamsAt = chooserCopy.indexOf("Create a Teams plan");
  const enterpriseAt = chooserCopy.indexOf("Enterprises");
  const compareAt = chooserCopy.indexOf("Compare plans");
  const referralsAt = chooserCopy.indexOf("Invite a friend");
  expect(leadAt).toBeLessThan(freeAt);
  expect(freeAt).toBeLessThan(teamsAt);
  expect(teamsAt).toBeLessThan(enterpriseAt);
  expect(enterpriseAt).toBeLessThan(compareAt);
  expect(compareAt).toBeLessThan(referralsAt);

  expect(button(root, "Choose Pro")).toBeDefined();
  expect(button(root, "Choose Max")).toBeDefined();
  expect(button(root, "Choose Ultra")).toBeDefined();
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-currency" })).toHaveLength(0);
});

test("switching to Annual reveals server annual metadata and hides it in Monthly", async () => {
  const { port } = fakePort();
  const root = await mount(port, { initialCurrency: "USD" });

  await setBillingCycle(root, "yearly");

  expect(
    root.root.findByProps({ "data-testid": "m1-plan-cycle-yearly" }).props["aria-pressed"]
  ).toBe(true);
  expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe("$299");
  expect(root.root.findByProps({ "data-testid": "m1-plan-period-pro" }).props.children).toBe(
    "/ year"
  );
  expect(root.root.findByProps({ "data-testid": "m1-plan-yearly-approx-pro" }).props.children).toBe(
    "≈ $24.92 / month"
  );
  expect(root.root.findByProps({ "data-testid": "m1-plan-yearly-save-pro" }).props.children).toBe(
    "Save $49 a year"
  );
  expect(root.root.findByProps({ "data-testid": "m1-plan-yearly-approx-max" }).props.children).toBe(
    "≈ $83.25 / month"
  );
  expect(root.root.findByProps({ "data-testid": "m1-plan-yearly-save-max" }).props.children).toBe(
    "Save $189 a year"
  );
  expect(
    root.root.findByProps({ "data-testid": "m1-plan-yearly-approx-ultra" }).props.children
  ).toBe("≈ $166.58 / month");
  expect(root.root.findByProps({ "data-testid": "m1-plan-yearly-save-ultra" }).props.children).toBe(
    "Save $389 a year"
  );

  const annualCopy = allText(root);
  expect(annualCopy).toContain("$499");
  expect(annualCopy).toContain("/ year / user");
  expect(annualCopy).toContain("≈ $41.58 / user / month");
  expect(annualCopy).toContain("Save $89 a year");
  expect(annualCopy).toContain("Billed annually. Includes 12 monthly usage allowances");
  expect(annualCopy).toContain("Auto-renews annually.");
  expect(annualCopy).not.toContain("Equivalent to");
  expect(annualCopy).not.toContain("line-through");
  expect(annualCopy).not.toContain("Save 14%");

  await setBillingCycle(root, "monthly");
  expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe("$29");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-yearly-approx-pro" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-yearly-save-pro" })).toHaveLength(0);
  expect(allText(root)).not.toContain("Save $49 a year");
  expect(allText(root)).not.toContain("≈ $24.92 / month");
});

test("India/INR is the default region, renders GST copy, and a region change persists", async () => {
  const storage = stubStorage();
  try {
    const root = await mount(fakePort().port);
    const copy = allText(root);
    expect(copy).toContain("Rs. 2,999");
    expect(copy).not.toContain("$29");
    expect(
      root.root.findByProps({ "data-testid": "m1-plan-region-in" }).props["aria-pressed"]
    ).toBe(true);
    expect(
      root.root.findByProps({ "data-testid": "m1-plan-region-us" }).props["aria-pressed"]
    ).toBe(false);

    // Monthly INR: period + tax label, no annual-only strings.
    expect(root.root.findByProps({ "data-testid": "m1-plan-tax-pro" }).props.children).toBe(
      "+ 18% GST"
    );
    expect(root.root.findAllByProps({ "data-testid": "m1-plan-yearly-approx-pro" })).toHaveLength(
      0
    );
    expect(allText(root)).toContain("Billed monthly. Auto-renews each month.");
    expect(allText(root)).not.toContain("your bank may ask you to approve");

    // Annual INR shows approximate monthly and savings server strings.
    await setBillingCycle(root, "yearly");
    expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe(
      "Rs. 29,999"
    );
    expect(allText(root)).toContain("≈ Rs. 2,500 / month + 18% GST");
    expect(allText(root)).toContain("Save Rs. 7,069 a year");
    expect(allText(root)).toContain("≈ Rs. 4,167 / user / month + 18% GST");
    expect(allText(root)).toContain("Save Rs. 11,789 a year");
    expect(allText(root)).toContain("your bank may ask you to approve each renewal");

    // Switching to the US region updates prices, tax copy, and stores the region.
    await setRegion(root, "us");
    expect(storage.wrote).toEqual([["cottage-region", "us"]]);
    expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe(
      "$299"
    );
    expect(root.root.findAllByProps({ "data-testid": "m1-plan-tax-pro" })).toHaveLength(0);
    expect(allText(root)).not.toContain("+ 18% GST");
    expect(allText(root)).not.toContain("your bank may ask you to approve");

    await setRegion(root, "in");
    expect(storage.wrote.at(-1)).toEqual(["cottage-region", "in"]);
    expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe(
      "Rs. 29,999"
    );
    root.unmount();
  } finally {
    storage.restore();
  }
});

test("a stored US region starts in USD and the initialCurrency seam wins over storage", async () => {
  const storage = stubStorage({ "cottage-region": "us" });
  try {
    const stored = await mount(fakePort().port);
    expect(stored.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe(
      "$29"
    );
    expect(
      stored.root.findByProps({ "data-testid": "m1-plan-region-us" }).props["aria-pressed"]
    ).toBe(true);
    stored.unmount();

    const seam = await mount(fakePort().port, { initialCurrency: "INR" });
    expect(seam.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe(
      "Rs. 2,999"
    );
    expect(
      seam.root.findByProps({ "data-testid": "m1-plan-region-in" }).props["aria-pressed"]
    ).toBe(true);
    seam.unmount();
  } finally {
    storage.restore();
  }
});

test("unavailable localStorage still defaults to India and never crashes region changes", async () => {
  for (const options of [{ throwOnRead: true }, { throwOnRead: true, throwOnWrite: true }]) {
    const storage = stubStorage({}, options);
    try {
      const root = await mount(fakePort().port);
      expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe(
        "Rs. 2,999"
      );
      await setRegion(root, "us");
      expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe(
        "$29"
      );
      root.unmount();
    } finally {
      storage.restore();
    }
  }
});

test("server display strings are rendered verbatim, never recomputed from raw prices", async () => {
  const sentinelDisplay = {
    USD: {
      monthlyPrice: "US$ 29 sentinel",
      yearlyPrice: "US$ 299 sentinel",
      monthlyPeriod: "/ mo (server)",
      yearlyPeriod: "/ yr (server)",
      taxLabel: "TAX-USD-SENTINEL",
      yearlyApprox: "APPROX-USD-SENTINEL",
      yearlySave: "SAVE-USD-SENTINEL"
    },
    INR: {
      monthlyPrice: "INR 2999 sentinel",
      yearlyPrice: "INR 29999 sentinel",
      monthlyPeriod: "/ maas (server)",
      yearlyPeriod: "/ saal (server)",
      taxLabel: "TAX-INR-SENTINEL",
      yearlyApprox: "APPROX-INR-SENTINEL",
      yearlySave: "SAVE-INR-SENTINEL"
    }
  };
  const plans: readonly BillingPlan[] = WEBSITE_PLANS.map((plan) =>
    plan.id === "pro"
      ? {
          ...plan,
          display: sentinelDisplay,
          prices: {
            USD: { monthlyMinor: 999999, yearlyMinor: 9999999, taxIncluded: false },
            INR: {
              monthlyMinor: 999999,
              yearlyMinor: 9999999,
              baseMonthlyMinor: 111111,
              taxMonthlyMinor: 888888,
              baseYearlyMinor: 1111111,
              taxYearlyMinor: 8888888,
              taxIncluded: true
            }
          }
        }
      : plan
  );
  const root = await mount(fakePort({ overview: overview({ plans, team: null }) }).port, {
    initialCurrency: "USD"
  });
  const monthly = allText(root);
  expect(monthly).toContain("US$ 29 sentinel");
  expect(monthly).toContain("/ mo (server)");
  expect(monthly).toContain("TAX-USD-SENTINEL");
  expect(monthly).not.toContain("APPROX-USD-SENTINEL");
  expect(monthly).not.toContain("SAVE-USD-SENTINEL");
  expect(monthly).not.toContain("$9,999.99");

  await setBillingCycle(root, "yearly");
  const annual = allText(root);
  expect(annual).toContain("US$ 299 sentinel");
  expect(annual).toContain("/ yr (server)");
  expect(annual).toContain("APPROX-USD-SENTINEL");
  expect(annual).toContain("SAVE-USD-SENTINEL");
  expect(annual).not.toContain("Equivalent to");
  expect(annual).not.toContain("Save 14%");

  await setRegion(root, "in");
  expect(allText(root)).toContain("INR 29999 sentinel");
  expect(allText(root)).toContain("TAX-INR-SENTINEL");
  expect(allText(root)).toContain("APPROX-INR-SENTINEL");
  expect(allText(root)).toContain("SAVE-INR-SENTINEL");
  expect(allText(root)).not.toContain("₹");
  root.unmount();
});

test("compare table is an accessible table with grouped rows and text alternatives", async () => {
  const root = await mount(fakePort().port, { initialCurrency: "USD" });
  const section = root.root.findByProps({ "data-testid": "m1-plan-compare" });
  const sectionText = text(section);
  expect(sectionText).toContain("Compare plans");
  expect(sectionText).toContain("Scroll sideways to see every plan");
  expect(sectionText).toContain("Usage allowance");
  expect(sectionText).toContain("Limited usage");
  expect(sectionText).toContain("Higher usage");
  expect(sectionText).toContain("4× Pro");
  expect(sectionText).toContain("3× Max");
  expect(sectionText).toContain("Chat, connected tools, uploads and web search");
  expect(sectionText).toContain("Included");
  expect(sectionText).toContain("Not included");

  const table = section.findByType("table");
  const headRows = table.findAllByType("thead")[0]!.findAllByType("tr");
  const headCells = headRows[0]!.findAllByType("th");
  expect(headCells.map((cell) => cell.props.scope)).toEqual(["col", "col", "col", "col", "col"]);
  expect(headCells.slice(1).map((cell) => text(cell))).toEqual(["Free", "Pro", "Max", "Ultra"]);

  const body = table.findByType("tbody");
  const groupHeaders = body.findAllByType("th").filter((cell) => cell.props.scope === "colgroup");
  expect(groupHeaders.map((cell) => text(cell))).toEqual(["Usage", "Models", "Workspace"]);
  expect(groupHeaders.every((cell) => cell.props.colSpan === 5)).toBe(true);
  const rowHeaders = body.findAllByType("th").filter((cell) => cell.props.scope === "row");
  expect(rowHeaders.map((cell) => text(cell))).toContain("GPT-OSS");
  expect(rowHeaders.map((cell) => text(cell))).toContain("Voice");
  const includedCells = body.findAllByType("td").filter((cell) => text(cell).includes("Included"));
  expect(includedCells.length).toBeGreaterThan(0);
  for (const cell of includedCells) {
    // The icon is decorative; the state is also readable as text.
    expect(cell.findAllByType("svg").every((icon) => icon.props["aria-hidden"] === "true")).toBe(
      true
    );
  }
  const notIncludedCells = body
    .findAllByType("td")
    .filter((cell) => text(cell).includes("Not included"));
  expect(notIncludedCells.length).toBeGreaterThan(0);

  const scroller = root.root.findByProps({ "data-testid": "m1-plan-compare-scroll" });
  expect(scroller.props.role).toBe("region");
  expect(scroller.props.tabIndex).toBe(0);
  expect(scroller.props.className).toContain("overflow-x-auto");
  expect(table.props.className).toContain("min-w-[640px]");
  const hint = root.root.findByProps({ "data-testid": "m1-plan-compare-hint" });
  expect(sectionText).toContain(text(hint));
});

test("enterprise CTA is a mailto link handed to the external URL opener", async () => {
  const opened: string[] = [];
  const global = globalThis as { window?: unknown };
  const previousWindow = global.window;
  global.window = {
    open: (url: string) => {
      opened.push(url);
      return {};
    }
  };
  const originalError = console.error;
  console.error = () => {};
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    const root = await mount(fakePort().port, { initialCurrency: "USD" });
    const cta = root.root.findByProps({ "data-testid": "m1-plan-enterprise-cta" });
    expect(cta.type).toBe("a");
    expect(cta.props.href).toBe("mailto:sales@abhigya.ai?subject=cottage%20Enterprise");
    expect(text(cta)).toContain("Contact Sales");
    expect(cta.findAllByType("svg").every((icon) => icon.props["aria-hidden"] === "true")).toBe(
      true
    );
    let prevented = false;
    await act(async () => {
      cta.props.onClick({ preventDefault: () => (prevented = true) });
    });
    await flush();
    expect(prevented).toBe(true);
    expect(opened).toEqual(["mailto:sales@abhigya.ai?subject=cottage%20Enterprise"]);
    root.unmount();
  } finally {
    console.error = originalError;
    if (previousWindow === undefined) {
      delete global.window;
    } else {
      global.window = previousWindow;
    }
  }
});

test("checkout posts the selected plan, cycle, and currency, disables controls, then navigates", async () => {
  let resolveCheckout!: (result: BillingCheckoutResult) => void;
  const { port, requests } = fakePort({
    checkout: () =>
      new Promise<BillingCheckoutResult>((resolve) => {
        resolveCheckout = resolve;
      })
  });
  const navigated: string[] = [];
  const root = await mount(port, {
    initialCurrency: "USD",
    navigate: (url) => navigated.push(url)
  });

  await setBillingCycle(root, "yearly");
  await act(async () => {
    button(root, "Choose Max")?.props.onClick();
  });

  expect(requests).toEqual([{ plan: "max", cycle: "yearly", currency: "USD" }]);
  const pending = buttonContaining(root, "Opening checkout");
  expect(pending).toBeDefined();
  expect(pending?.props.disabled).toBe(true);
  expect(button(root, "Choose Pro")?.props.disabled).toBe(true);
  expect(root.root.findByProps({ "data-testid": "m1-plan-cycle-monthly" }).props.disabled).toBe(
    true
  );
  expect(root.root.findByProps({ "data-testid": "m1-plan-region-us" }).props.disabled).toBe(true);
  expect(navigated).toEqual([]);

  await act(async () => {
    resolveCheckout({ kind: "ok", checkoutUrl: "https://checkout.example.test/session/xyz" });
  });
  await flush();
  expect(navigated).toEqual(["https://checkout.example.test/session/xyz"]);
  expect(button(root, "Choose Max")).toBeDefined();

  // Region also drives checkout currency.
  const inr = fakePort();
  const inrRoot = await mount(inr.port, { initialCurrency: "INR" });
  await act(async () => {
    button(inrRoot, "Choose Ultra")?.props.onClick();
  });
  await flush();
  expect(inr.requests).toEqual([{ plan: "ultra", cycle: "monthly", currency: "INR" }]);
});

test("409 already_subscribed refreshes the overview instead of showing a checkout error", async () => {
  const active = overview({
    plan: "pro",
    subscription: subscription(),
    canPurchase: false
  });
  const { port, overviewCalls } = fakePort({
    overviews: [
      { kind: "ok", overview: overview() },
      { kind: "ok", overview: active }
    ],
    checkout: async () => ({ kind: "already-subscribed" })
  });
  const root = await mount(port, { initialCurrency: "USD" });
  expect(root.root.findByProps({ "data-testid": "m1-plan-card-pro" })).toBeDefined();

  await act(async () => {
    button(root, "Choose Pro")?.props.onClick();
  });
  await flush();

  expect(overviewCalls()).toBe(2);
  expect(root.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Active");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-card-pro" })).toHaveLength(0);
  expect(allText(root)).not.toContain("Payments aren't available right now.");
});

test("503 billing_unavailable shows the inline message in a live region", async () => {
  const { port } = fakePort({ checkout: async () => ({ kind: "unavailable" }) });
  const navigated: string[] = [];
  const root = await mount(port, {
    initialCurrency: "USD",
    navigate: (url) => navigated.push(url)
  });

  await act(async () => {
    button(root, "Choose Pro")?.props.onClick();
  });
  await flush();

  const status = root.root.findByProps({ "data-testid": "m1-plan-checkout-status" });
  expect(status.props.role).toBe("status");
  expect(status.props["aria-live"]).toBe("polite");
  expect(text(status)).toBe("Payments aren't available right now. Try again later.");
  expect(navigated).toEqual([]);
});

test("web checkout opens Razorpay Checkout in-page, confirms through the API, and returns to the active plan without navigating", async () => {
  let modalOptions: BillingRazorpayOpenOptions | undefined;
  let resolvePoll: ((result: BillingOverviewResult) => void) | undefined;
  const checkoutRequests: BillingCheckoutRequest[] = [];
  const { port } = fakePort({
    checkout: async (request) => {
      checkoutRequests.push(request);
      return {
        kind: "ok",
        checkoutUrl: "https://rzp.io/i/short",
        razorpay: { keyId: "rzp_test_checkout_123", subscriptionId: "sub_UF123abc" }
      };
    },
    openRazorpayCheckout: async (options) => {
      modalOptions = options;
      return true;
    }
  });
  const originalGetOverview = port.getOverview.bind(port);
  let overviewCalls = 0;
  port.getOverview = () => {
    overviewCalls += 1;
    if (overviewCalls === 1) return originalGetOverview();
    return new Promise<BillingOverviewResult>((resolve) => {
      resolvePoll = resolve;
    });
  };
  const navigated: string[] = [];
  const root = await mount(port, {
    initialCurrency: "USD",
    navigate: (url) => navigated.push(url)
  });

  await act(async () => {
    button(root, "Choose Pro")?.props.onClick();
  });
  await flush();

  expect(checkoutRequests).toEqual([{ plan: "pro", cycle: "monthly", currency: "USD" }]);
  expect(modalOptions).toBeDefined();
  expect(modalOptions?.keyId).toBe("rzp_test_checkout_123");
  expect(modalOptions?.subscriptionId).toBe("sub_UF123abc");
  expect(modalOptions?.description).toBe("Pro plan, billed monthly");
  expect(navigated).toEqual([]);

  await act(async () => {
    modalOptions?.onSuccess();
  });
  await flush();

  const pendingStatus = root.root.findByProps({ "data-testid": "m1-plan-checkout-status" });
  expect(text(pendingStatus)).toBe("Payment received. Confirming your plan…");
  expect(button(root, "Choose Pro")?.props.disabled).toBe(true);
  expect(resolvePoll).toBeDefined();

  const active = overview({
    plan: "pro",
    subscription: subscription(),
    canPurchase: false
  });
  await act(async () => {
    resolvePoll?.({ kind: "ok", overview: active });
    await Promise.resolve();
  });
  await flush();

  expect(navigated).toEqual([]);
  expect(root.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Active");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-card-pro" })).toHaveLength(0);
});

test("dismissing Razorpay Checkout re-enables checkout and says nothing was charged", async () => {
  let modalOptions: BillingRazorpayOpenOptions | undefined;
  const { port } = fakePort({
    checkout: async () => ({
      kind: "ok",
      checkoutUrl: "https://rzp.io/i/short",
      razorpay: { keyId: "rzp_test_checkout_123", subscriptionId: "sub_UF123abc" }
    }),
    openRazorpayCheckout: async (options) => {
      modalOptions = options;
      return true;
    }
  });
  const navigated: string[] = [];
  const root = await mount(port, {
    initialCurrency: "USD",
    navigate: (url) => navigated.push(url)
  });

  await act(async () => {
    button(root, "Choose Pro")?.props.onClick();
  });
  await flush();
  await act(async () => {
    modalOptions?.onDismiss();
  });
  await flush();

  expect(navigated).toEqual([]);
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-checkout-status" }))).toBe(
    "Checkout closed. You have not been charged."
  );
  expect(button(root, "Choose Pro")?.props.disabled).toBe(false);
});

test("falls back to the hosted checkout URL when Razorpay Checkout cannot open", async () => {
  const { port } = fakePort({
    checkout: async () => ({
      kind: "ok",
      checkoutUrl: "https://rzp.io/i/fallback",
      razorpay: { keyId: "rzp_test_checkout_123", subscriptionId: "sub_UF123abc" }
    }),
    openRazorpayCheckout: async () => false
  });
  const navigated: string[] = [];
  const root = await mount(port, {
    initialCurrency: "USD",
    navigate: (url) => navigated.push(url)
  });

  await act(async () => {
    button(root, "Choose Pro")?.props.onClick();
  });
  await flush();

  expect(navigated).toEqual(["https://rzp.io/i/fallback"]);
  expect(button(root, "Choose Pro")?.props.disabled).toBe(false);
});

test("external checkout opens in the browser, keeps pending state, and confirms by polling after success", async () => {
  let openOptions: BillingRazorpayOpenOptions | undefined;
  let resolvePoll: ((result: BillingOverviewResult) => void) | undefined;
  const { port } = fakePort({
    externalCheckout: true,
    checkout: async () => ({
      kind: "ok",
      checkoutUrl: "https://rzp.io/i/short",
      razorpay: { keyId: "rzp_test_checkout_123", subscriptionId: "sub_UF123abc" }
    }),
    openRazorpayCheckout: async (options) => {
      openOptions = options;
      return true;
    }
  });
  const originalGetOverview = port.getOverview.bind(port);
  let overviewCalls = 0;
  port.getOverview = () => {
    overviewCalls += 1;
    if (overviewCalls === 1) return originalGetOverview();
    return new Promise<BillingOverviewResult>((resolve) => {
      resolvePoll = resolve;
    });
  };
  const navigated: string[] = [];
  const root = await mount(port, {
    initialCurrency: "USD",
    navigate: (url) => navigated.push(url)
  });

  await setBillingCycle(root, "yearly");
  await act(async () => {
    button(root, "Choose Pro")?.props.onClick();
  });
  await flush();

  expect(openOptions?.keyId).toBe("rzp_test_checkout_123");
  expect(openOptions?.subscriptionId).toBe("sub_UF123abc");
  expect(openOptions?.description).toBe("Pro plan, billed annually");
  expect(navigated).toEqual([]);
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-checkout-status" }))).toBe(
    "Complete checkout in your browser, then return to Cottage."
  );
  const pending = buttonContaining(root, "Complete checkout in your browser");
  expect(pending).toBeDefined();
  expect(pending?.props.disabled).toBe(true);

  await act(async () => {
    openOptions?.onSuccess();
  });
  await flush();

  const confirming = root.root.findByProps({ "data-testid": "m1-plan-checkout-status" });
  expect(text(confirming)).toBe("Payment received. Confirming your plan…");
  expect(button(root, "Choose Pro")?.props.disabled).toBe(true);
  expect(resolvePoll).toBeDefined();

  await act(async () => {
    resolvePoll?.({
      kind: "ok",
      overview: overview({
        plan: "pro",
        subscription: subscription(),
        canPurchase: false
      })
    });
    await Promise.resolve();
  });
  await flush();

  expect(navigated).toEqual([]);
  expect(root.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Active");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-card-pro" })).toHaveLength(0);
});

test("dismissing external checkout says nothing was charged without navigating", async () => {
  let openOptions: BillingRazorpayOpenOptions | undefined;
  const { port } = fakePort({
    externalCheckout: true,
    checkout: async () => ({
      kind: "ok",
      checkoutUrl: "https://rzp.io/i/short",
      razorpay: { keyId: "rzp_test_checkout_123", subscriptionId: "sub_UF123abc" }
    }),
    openRazorpayCheckout: async (options) => {
      openOptions = options;
      return true;
    }
  });
  const navigated: string[] = [];
  const root = await mount(port, {
    initialCurrency: "USD",
    navigate: (url) => navigated.push(url)
  });

  await act(async () => {
    button(root, "Choose Pro")?.props.onClick();
  });
  await flush();
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-checkout-status" }))).toBe(
    "Complete checkout in your browser, then return to Cottage."
  );

  await act(async () => {
    openOptions?.onDismiss();
  });
  await flush();

  expect(navigated).toEqual([]);
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-checkout-status" }))).toBe(
    "Checkout closed. You have not been charged."
  );
  expect(button(root, "Choose Pro")?.props.disabled).toBe(false);
});

test("external checkout failure shows an inline error and never navigates the webview", async () => {
  for (const open of [
    async () => false,
    async () => {
      throw new Error("bridge failed");
    }
  ]) {
    const { port } = fakePort({
      externalCheckout: true,
      checkout: async () => ({
        kind: "ok",
        checkoutUrl: "https://rzp.io/i/should-not-open",
        razorpay: { keyId: "rzp_test_checkout_123", subscriptionId: "sub_UF123abc" }
      }),
      openRazorpayCheckout: open
    });
    const navigated: string[] = [];
    const root = await mount(port, {
      initialCurrency: "USD",
      navigate: (url) => navigated.push(url)
    });

    await act(async () => {
      button(root, "Choose Pro")?.props.onClick();
    });
    await flush();

    const status = root.root.findByProps({ "data-testid": "m1-plan-checkout-status" });
    expect(text(status)).toBe("Couldn't open checkout in your browser. Try again.");
    expect(navigated).toEqual([]);
    expect(button(root, "Choose Pro")?.props.disabled).toBe(false);
  }
});

test("external checkout without Razorpay IDs shows an inline error and never navigates the webview", async () => {
  let openCalled = false;
  const { port } = fakePort({
    externalCheckout: true,
    checkout: async () => ({
      kind: "ok",
      checkoutUrl: "https://rzp.io/i/should-not-open"
    }),
    openRazorpayCheckout: async () => {
      openCalled = true;
      return true;
    }
  });
  const navigated: string[] = [];
  const root = await mount(port, {
    initialCurrency: "USD",
    navigate: (url) => navigated.push(url)
  });

  await act(async () => {
    button(root, "Choose Pro")?.props.onClick();
  });
  await flush();

  const status = root.root.findByProps({ "data-testid": "m1-plan-checkout-status" });
  expect(text(status)).toBe("Couldn't open checkout in your browser. Try again.");
  expect(navigated).toEqual([]);
  expect(openCalled).toBe(false);
  expect(button(root, "Choose Pro")?.props.disabled).toBe(false);
});

test("confirmation polling ignores an earlier ended subscription and waits for an active plan", async () => {
  let modalOptions: BillingRazorpayOpenOptions | undefined;
  const ended = overview({
    plan: "pro",
    subscription: subscription({ status: "expired", plan: "pro" }),
    canPurchase: true
  });
  const active = overview({
    plan: "pro",
    subscription: subscription({ status: "active", plan: "pro" }),
    canPurchase: false
  });
  const { port } = fakePort({
    overviews: [
      { kind: "ok", overview: ended },
      { kind: "ok", overview: ended },
      { kind: "ok", overview: active }
    ],
    checkout: async () => ({
      kind: "ok",
      checkoutUrl: "https://rzp.io/i/short",
      razorpay: { keyId: "rzp_test_checkout_123", subscriptionId: "sub_UF123abc" }
    }),
    openRazorpayCheckout: async (options) => {
      modalOptions = options;
      return true;
    }
  });
  const root = await mount(port, { initialCurrency: "USD" });

  await act(async () => {
    button(root, "Choose Pro")?.props.onClick();
  });
  await flush();
  expect(modalOptions).toBeDefined();

  await act(async () => {
    modalOptions?.onSuccess();
  });
  await flush();

  const confirming = root.root.findByProps({ "data-testid": "m1-plan-checkout-status" });
  expect(text(confirming)).toBe("Payment received. Confirming your plan…");
  expect(button(root, "Choose Pro")?.props.disabled).toBe(true);

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1600));
  });
  await flush();

  expect(root.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Active");
  expect(allText(root)).not.toContain("Payment received. Confirming your plan…");
});

test("active Razorpay subscription shows plan, renewal, price, and channel with no dead cancel button", async () => {
  const { port } = fakePort({
    overview: overview({
      plan: "pro",
      subscription: subscription(),
      canPurchase: false
    })
  });
  const root = await mount(port, { initialCurrency: "USD" });
  const copy = allText(root);

  expect(root.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Active");
  expect(copy).toContain("Pro");
  expect(root.root.findByProps({ "data-testid": "m1-plan-current-price" }).props.children).toBe(
    "₹3,539"
  );
  expect(copy).toContain("/month");
  expect(copy).toContain("Renews");
  expect(copy).toContain("Jan 21, 2027");
  expect(copy).toContain("Channel");
  expect(copy).toContain("Razorpay");
  expect(copy).not.toContain("Manage in Google Play");
  expect(copy).not.toContain("Manage in App Store");
  expect(buttons(root).some((node) => /cancel/i.test(text(node)))).toBe(false);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-card-pro" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-chooser" })).toHaveLength(0);
});

test("page currency follows the region while the current plan keeps its actual subscription currency", async () => {
  const { port } = fakePort({
    overview: overview({
      plan: "pro",
      subscription: subscription({ currency: "INR" }),
      usage: { state: "normal", resetsAt: null }
    })
  });
  const root = await mount(port, { initialCurrency: "USD" });
  expect(root.root.findByProps({ "data-testid": "m1-plan-price-max" }).props.children).toBe("$99");
  expect(allText(root)).not.toContain("₹35,399");
  const currentPrice = root.root.findByProps({ "data-testid": "m1-plan-current-price" });
  expect(currentPrice.props.children).toBe("₹3,539");
  root.unmount();
});

for (const store of [
  {
    channel: "google_play" as BillingChannel,
    label: "Google Play",
    url: "https://play.google.com/account/subscriptions"
  },
  {
    channel: "app_store" as BillingChannel,
    label: "App Store",
    url: "https://apps.apple.com/account/subscriptions"
  }
]) {
  test(`${store.label} active subscription shows the external manage link`, async () => {
    const { port } = fakePort({
      overview: overview({
        plan: "pro",
        subscription: subscription({ channel: store.channel }),
        canPurchase: false,
        manageProvider: store.channel,
        manageUrl: store.url
      })
    });
    const root = await mount(port, { initialCurrency: "USD" });
    const link = root.root.findByProps({ "data-testid": "m1-plan-manage-link" });

    expect(link.type).toBe("a");
    expect(link.props.href).toBe(store.url);
    expect(link.props.target).toBe("_blank");
    expect(link.props.rel).toBe("noopener noreferrer");
    expect(text(link)).toContain(`Manage in ${store.label}`);
  });
}

test("trialing, past_due, cancelling, and ended subscriptions use the right status and date copy", async () => {
  const trialing = await mount(
    fakePort({
      overview: overview({
        plan: "pro",
        subscription: subscription({
          status: "trialing",
          trialEndsAt: "2027-01-05T00:00:00.000Z"
        }),
        canPurchase: false
      })
    }).port,
    { initialCurrency: "USD" }
  );
  expect(trialing.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe(
    "Pro trial"
  );
  const trialCopy = allText(trialing);
  expect(trialCopy).toContain("Trial ends");
  expect(trialCopy).toContain("Jan 5, 2027");
  expect(trialCopy).toContain("Your trial is active.");

  const pastDue = await mount(
    fakePort({
      overview: overview({
        plan: "pro",
        subscription: subscription({ status: "past_due" }),
        canPurchase: false
      })
    }).port,
    { initialCurrency: "USD" }
  );
  expect(pastDue.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe(
    "Payment issue"
  );
  expect(allText(pastDue)).toContain("problem with the last payment");
  expect(allText(pastDue)).not.toMatch(/Cancel/i);

  const cancelling = await mount(
    fakePort({
      overview: overview({
        plan: "pro",
        subscription: subscription({ cancelAtPeriodEnd: true }),
        canPurchase: false
      })
    }).port,
    { initialCurrency: "USD" }
  );
  expect(cancelling.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe(
    "Cancelling"
  );
  const cancellingCopy = allText(cancelling);
  expect(cancellingCopy).toContain("Access ends");
  expect(cancellingCopy).toContain("stays active until the end of the billing period");

  for (const status of ["canceled", "expired"] as const) {
    const ended = await mount(
      fakePort({
        overview: overview({
          plan: "pro",
          subscription: subscription({ status }),
          canPurchase: true
        })
      }).port,
      { initialCurrency: "USD" }
    );
    expect(ended.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe(
      "Ended"
    );
    const endedCopy = allText(ended);
    expect(endedCopy).toContain("Access ended");
    expect(endedCopy).toContain("This subscription has ended.");
    expect(ended.root.findByProps({ "data-testid": "m1-plan-card-pro" })).toBeDefined();
  }
});

test("usage states are plain-language only: normal hides, low notes reset, exhausted banners with upgrade action", async () => {
  const normal = await mount(fakePort().port, { initialCurrency: "USD" });
  expect(normal.root.findAllByProps({ "data-testid": "m1-plan-usage-low" })).toHaveLength(0);
  expect(normal.root.findAllByProps({ "data-testid": "m1-plan-usage-banner" })).toHaveLength(0);

  const low = await mount(
    fakePort({
      overview: overview({ usage: { state: "low", resetsAt: "2027-01-01T00:00:00.000Z" } })
    }).port,
    { initialCurrency: "USD" }
  );
  const lowText = text(low.root.findByProps({ "data-testid": "m1-plan-usage-low" }));
  expect(lowText).toContain("nearing this plan's usage limit");
  expect(lowText).toContain("Usage resets on Jan 1, 2027.");
  expect(lowText).not.toMatch(/[%$]|budget|cogs|credit/i);
  expect(low.root.findAllByProps({ "data-testid": "m1-plan-usage-banner" })).toHaveLength(0);

  const exhausted = await mount(
    fakePort({
      overview: overview({ usage: { state: "exhausted", resetsAt: "2027-01-01T00:00:00.000Z" } })
    }).port,
    { initialCurrency: "USD" }
  );
  const banner = exhausted.root.findByProps({ "data-testid": "m1-plan-usage-banner" });
  const bannerText = text(banner);
  expect(bannerText).toContain("You've reached this plan's usage limit for now");
  expect(bannerText).toContain("Usage resets on Jan 1, 2027.");
  expect(bannerText).not.toMatch(/[%$]|budget|cogs|credit/i);
  expect(buttonIn(banner, "Upgrade plan")).toBeDefined();

  const ultra = await mount(
    fakePort({
      overview: overview({
        plan: "ultra",
        usage: { state: "exhausted", resetsAt: null },
        canPurchase: false
      })
    }).port,
    { initialCurrency: "USD" }
  );
  const ultraBanner = ultra.root.findByProps({ "data-testid": "m1-plan-usage-banner" });
  const ultraText = text(ultraBanner);
  expect(ultraText).toContain("You've reached this plan's usage limit for now");
  expect(ultraText).toContain("Refresh later to check whether usage is available again.");
  expect(buttonIn(ultraBanner, "Upgrade plan")).toBeUndefined();
});

test("network error retries, signed-out state, unknown error, and missing port are handled", async () => {
  const retryPort = fakePort({
    overviews: [{ kind: "network" }, { kind: "ok", overview: overview() }]
  });
  const root = await mount(retryPort.port, { initialCurrency: "USD" });
  expect(allText(root)).toContain("Couldn't load your plan.");
  expect(allText(root)).toContain("Check your connection and try again.");
  await act(async () => {
    button(root, "Retry")?.props.onClick();
  });
  await flush();
  expect(retryPort.overviewCalls()).toBe(2);
  expect(root.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Free");

  const signedOut = await mount(fakePort({ overview: { kind: "unauthenticated" } }).port, {
    initialCurrency: "USD"
  });
  expect(allText(signedOut)).toContain("Sign in to see your plan");

  const unknownPort = fakePort({
    overviews: [{ kind: "unknown" }, { kind: "ok", overview: overview() }]
  });
  const unknown = await mount(unknownPort.port, { initialCurrency: "USD" });
  expect(allText(unknown)).toContain("Couldn't load your plan right now.");
  await act(async () => {
    button(unknown, "Retry")?.props.onClick();
  });
  await flush();
  expect(unknown.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Free");

  const noPort = await mount(null, { initialCurrency: "USD" });
  expect(allText(noPort)).toContain("Plan details aren't available in this build.");
});

test("loading reserves height without a spinner and keeps the live status", async () => {
  const pendingPort: BillingPort = {
    getOverview: () => new Promise<BillingOverviewResult>(() => {}),
    checkout: async () => ({ kind: "unknown" })
  };
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(<M1PlanPage billing={pendingPort} initialCurrency="USD" onBack={() => {}} />);
  });
  const loading = root.root.findByProps({ "data-testid": "m1-plan-loading" });
  expect(loading.props.role).toBe("status");
  expect(loading.props.className).toContain("min-h-[176px]");
  expect(allText(root)).toContain("Loading your plan…");
});

test("native store surfaces hide web-only pricing, region, tax, Teams, Enterprise, and Free card", async () => {
  const android = await mount(fakePort().port, {
    storePlatform: "android",
    initialCurrency: "USD"
  });
  const androidCopy = allText(android);
  expect(androidCopy).toContain("Current plan");
  expect(android.root.findAllByProps({ "data-testid": "m1-plan-chooser" })).toHaveLength(0);
  expect(androidCopy).toContain("Purchases aren't available here");
  expect(androidCopy).toContain("Google Play");
  expect(buttons(android).some((node) => text(node).includes("Choose"))).toBe(false);
  expect(android.root.findAllByProps({ "data-testid": "m1-plan-cycle-toggle" })).toHaveLength(0);
  expect(android.root.findAllByProps({ "data-testid": "m1-plan-region" })).toHaveLength(0);

  const ios = await mount(fakePort({ purchase: async () => ({ kind: "cancelled" }) }).port, {
    storePlatform: "ios",
    initialCurrency: "INR"
  });
  const copy = allText(ios);
  expect(copy).toContain("Current plan");
  expect(copy).toContain("Price is shown in App Store before you confirm.");
  expect(copy).toContain(
    "Billed monthly through App Store. Auto-renews each month through App Store."
  );
  expect(copy).not.toContain("Purchases aren't available here");
  expect(copy).not.toContain("$");
  expect(copy).not.toContain("Rs.");
  expect(copy).not.toMatch(/cogs|budget|micros|internal|credit|\bUSD\b|\bINR\b/i);
  expect(copy).not.toContain("Every plan includes end-to-end encryption");
  expect(copy).not.toContain("Save up to 17%");
  expect(copy).not.toContain("Teams");
  expect(copy).not.toContain("Enterprises");
  expect(copy).not.toContain("Contact Sales");
  expect(copy).not.toContain("+ 18% GST");
  expect(copy).not.toContain("Compare plans");
  expect(copy).not.toContain("Invite a friend");
  expect(ios.root.findAllByProps({ "data-testid": "m1-plan-region" })).toHaveLength(0);
  expect(ios.root.findAllByProps({ "data-testid": "m1-plan-card-free" })).toHaveLength(0);
  expect(ios.root.findAllByProps({ "data-testid": "m1-plan-tax-pro" })).toHaveLength(0);
  expect(ios.root.findAllByProps({ "data-testid": "m1-plan-price-pro" })).toHaveLength(0);
  expect(ios.root.findAllByProps({ "data-testid": "m1-plan-enterprise" })).toHaveLength(0);
  expect(ios.root.findAllByProps({ "data-testid": "m1-team-create" })).toHaveLength(0);
  expect(ios.root.findAllByProps({ "data-testid": "m1-plan-compare" })).toHaveLength(0);
  expect(ios.root.findAllByProps({ "data-testid": "m1-plan-referrals" })).toHaveLength(0);

  // Native cards remain paid plans only and use metadata usage/features.
  expect(ios.root.findAllByProps({ "data-testid": "m1-plan-native-chooser" })).toHaveLength(1);
  expect(ios.root.findAllByType("article")).toHaveLength(3);
  expect(copy).toContain("For everyday work");
  expect(copy).toContain("Higher Usage");
  expect(copy).toContain("4× Pro usage");
  expect(copy).toContain("Everything in Free");
  expect(copy).toContain("Adds Kimi K3.1 Pro & GLM 5.3");

  const ctas = buttons(ios).filter((node) => text(node).trim() === "Continue in App Store");
  expect(ctas).toHaveLength(3);
  expect(ctas.map((node) => node.props["aria-label"])).toEqual([
    "Continue in App Store for Pro",
    "Continue in App Store for Max",
    "Continue in App Store for Ultra"
  ]);
  for (const cta of ctas) {
    expect(cta.props.className).toContain("h-11");
    expect(cta.props.className).toContain("w-full");
    expect(cta.props.disabled).toBe(false);
  }

  await setBillingCycle(ios, "yearly");
  expect(allText(ios)).toContain(
    "Billed annually through App Store. Includes 12 monthly usage allowances, not all at once. Auto-renews annually through App Store."
  );
  expect(
    ios.root.findByProps({ "data-testid": "m1-plan-cycle-yearly" }).props["aria-pressed"]
  ).toBe(true);
  expect(allText(ios)).not.toContain("Save up to 17%");
  expect(allText(ios)).not.toContain("$");
});

test("native chooser posts the selected annual cycle for purchase", async () => {
  const { port, purchaseRequests } = fakePort({ purchase: async () => ({ kind: "cancelled" }) });
  const root = await mount(port, { storePlatform: "ios", initialCurrency: "USD" });
  await setBillingCycle(root, "yearly");
  await act(async () => {
    button(root, "Continue in App Store")?.props.onClick();
  });
  await flush();
  expect(purchaseRequests[0]).toEqual({ plan: "pro", cycle: "yearly" });
});

function settledStoreOffer(
  plan: BillingPaidPlanId,
  cycle: BillingCycle
): Promise<BillingStoreOffer> {
  return Promise.resolve(
    localStoreOffer({
      productId:
        plan === "pro"
          ? "ai.cottage.app.pro.monthly"
          : plan === "max"
            ? "ai.cottage.app.max.monthly"
            : "ai.cottage.app.ultra.monthly",
      localizedPrice: cycle === "yearly" ? "$299.00" : "$29.99",
      localizedPeriod: cycle === "yearly" ? "year" : "month"
    })
  );
}

test("native store trial pill and disclosure use localized monthly terms and purchase still opens the store", async () => {
  for (const storePlatform of ["ios", "android"] as const) {
    const storeName = storePlatform === "ios" ? "App Store" : "Google Play";
    const ctaLabel = `Continue in ${storeName}`;
    const { port, purchaseRequests, requests, storeOfferRequests } = fakePort({
      purchase: async () => ({ kind: "cancelled" }),
      getStoreOffer: settledStoreOffer
    });
    const root = await mount(port, { storePlatform });
    await flush();

    expect(storeOfferRequests).toEqual([{ plan: "pro", cycle: "monthly" }]);
    const monthly = root.root.findByProps({ "data-testid": "m1-plan-cycle-monthly" });
    const yearly = root.root.findByProps({ "data-testid": "m1-plan-cycle-yearly" });
    expect(monthly.props["aria-pressed"]).toBe(true);
    expect(yearly.props["aria-pressed"]).toBe(false);
    expect(yearly.props.disabled).toBe(true);
    expect(monthly.props.disabled).toBe(true);
    const proCard = root.root.findByProps({ "data-testid": "m1-plan-native-card-pro" });
    const maxCard = root.root.findByProps({ "data-testid": "m1-plan-native-card-max" });
    expect(text(root.root.findByProps({ "data-testid": "m1-plan-pill-pro" })).trim()).toBe(
      "Free trial"
    );
    expect(text(proCard)).toContain("Free trial, then $29.99 per month.");
    const disclosure = root.root.findByProps({ "data-testid": "m1-plan-store-trial-pro" });
    expect(text(disclosure)).toContain(
      `Billed monthly through ${storeName}. Auto-renews each month through ${storeName}. ${storeName} shows final price before you confirm.`
    );
    expect(text(maxCard)).not.toContain("Free trial");
    expect(root.root.findAllByProps({ "data-testid": "m1-plan-store-trial-max" })).toHaveLength(0);

    await act(async () => {
      yearly.props.onClick();
    });
    await flush();
    expect(monthly.props["aria-pressed"]).toBe(true);
    expect(yearly.props["aria-pressed"]).toBe(false);
    expect(yearly.props.disabled).toBe(true);
    expect(storeOfferRequests).toEqual([{ plan: "pro", cycle: "monthly" }]);
    expect(allText(root)).not.toContain("$299.00");
    expect(allText(root)).not.toContain("per year");
    expect(text(proCard)).toContain("Free trial, then $29.99 per month.");

    const cta = buttonIn(proCard, ctaLabel);
    expect(cta).toBeDefined();
    await act(async () => cta?.props.onClick());
    await flush();
    expect(purchaseRequests).toEqual([{ plan: "pro", cycle: "monthly" }]);
    expect(requests).toEqual([]);
    root.unmount();
  }
});

test("store trial confirmation switches a previously yearly selection to monthly and blocks annual", async () => {
  let resolveOffer!: (offer: BillingStoreOffer | null) => void;
  const { port, purchaseRequests, requests, storeOfferRequests } = fakePort({
    overview: overview({
      capabilities: {
        trial: { web: false, desktop: false, phone: true },
        referralAcquisition: false
      }
    }),
    purchase: async () => ({ kind: "cancelled" }),
    getStoreOffer: () =>
      new Promise<BillingStoreOffer | null>((resolve) => {
        resolveOffer = resolve;
      })
  });
  const root = await mount(port, { storePlatform: "ios" });
  await flush();

  expect(storeOfferRequests).toEqual([{ plan: "pro", cycle: "monthly" }]);
  const monthly = root.root.findByProps({ "data-testid": "m1-plan-cycle-monthly" });
  const yearly = root.root.findByProps({ "data-testid": "m1-plan-cycle-yearly" });
  expect(monthly.props["aria-pressed"]).toBe(true);
  expect(yearly.props["aria-pressed"]).toBe(false);
  expect(yearly.props.disabled).toBe(false);

  await act(async () => {
    yearly.props.onClick();
  });
  expect(monthly.props["aria-pressed"]).toBe(false);
  expect(yearly.props["aria-pressed"]).toBe(true);
  expect(storeOfferRequests).toEqual([{ plan: "pro", cycle: "monthly" }]);

  await act(async () => {
    resolveOffer(localStoreOffer());
  });
  await flush();

  expect(monthly.props["aria-pressed"]).toBe(true);
  expect(yearly.props["aria-pressed"]).toBe(false);
  expect(yearly.props.disabled).toBe(true);
  expect(storeOfferRequests).toEqual([{ plan: "pro", cycle: "monthly" }]);
  const proCard = root.root.findByProps({ "data-testid": "m1-plan-native-card-pro" });
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-pill-pro" })).trim()).toBe(
    "Free trial"
  );
  expect(text(proCard)).toContain("Free trial, then $29.99 per month.");
  expect(allText(root)).not.toContain("$299.00");
  expect(allText(root)).not.toContain("per year");

  await act(async () => {
    yearly.props.onClick();
  });
  await flush();
  expect(monthly.props["aria-pressed"]).toBe(true);
  expect(storeOfferRequests).toEqual([{ plan: "pro", cycle: "monthly" }]);

  await act(async () => buttonIn(proCard, "Continue in App Store")?.props.onClick());
  await flush();
  expect(purchaseRequests).toEqual([{ plan: "pro", cycle: "monthly" }]);
  expect(requests).toEqual([]);
  root.unmount();
});

test("store offer without trial eligibility or local price never shows a trial pill or promise", async () => {
  const cases: readonly {
    readonly label: string;
    readonly storePlatform: "ios" | "android";
    readonly offer?: () => Promise<BillingStoreOffer | null>;
  }[] = [
    {
      label: "ineligible",
      storePlatform: "ios",
      offer: async () =>
        localStoreOffer({
          eligibleForTrial: false,
          localizedPrice: "STORE-PRICE-49",
          localizedPeriod: "month"
        })
    },
    {
      label: "missing price",
      storePlatform: "android",
      offer: async () => localStoreOffer({ localizedPrice: "   ", localizedPeriod: "STORE-PERIOD" })
    },
    {
      label: "missing period",
      storePlatform: "ios",
      offer: async () => localStoreOffer({ localizedPrice: "STORE-PRICE-59", localizedPeriod: "" })
    },
    {
      label: "error",
      storePlatform: "android",
      offer: async () => {
        throw new Error("local store unavailable");
      }
    },
    {
      label: "null",
      storePlatform: "ios",
      offer: async () => null
    }
  ];

  for (const testCase of cases) {
    const { port } = fakePort({
      purchase: async () => ({ kind: "cancelled" }),
      ...(testCase.offer ? { getStoreOffer: testCase.offer } : {})
    });
    const root = await mount(port, { storePlatform: testCase.storePlatform });
    await flush();
    const copy = allText(root);
    expect(copy, testCase.label).not.toContain("Free trial");
    expect(copy, testCase.label).not.toContain("STORE-PRICE");
    expect(copy, testCase.label).not.toContain("STORE-PERIOD");
    expect(
      root.root.findAllByProps({ "data-testid": "m1-plan-store-trial-pro" }),
      testCase.label
    ).toHaveLength(0);
    const proPill = root.root.findAllByProps({ "data-testid": "m1-plan-pill-pro" });
    for (const pill of proPill) {
      expect(text(pill), testCase.label).not.toContain("Free trial");
    }
    root.unmount();
  }
});

test("phone ignores backend trial eligibility for every availability state", async () => {
  for (const status of ["available", "ineligible", "review"] as const) {
    for (const storePlatform of ["ios", "android"] as const) {
      const storeName = storePlatform === "ios" ? "App Store" : "Google Play";
      const backendTrial = trialOverview({
        capabilities: {
          trial: { web: true, desktop: true, phone: true },
          referralAcquisition: false
        },
        trial: trialSummary({ status, eligible: true })
      });
      const { port, storeOfferRequests } = fakePort({
        overview: backendTrial,
        purchase: async () => ({ kind: "cancelled" }),
        getStoreOffer: async () => localStoreOffer({ eligibleForTrial: false })
      });
      const root = await mount(port, { storePlatform });
      await flush();
      const copy = allText(root);

      expect(copy).toContain(`Continue in ${storeName}`);
      expect(copy).not.toMatch(/trial/i);
      expect(copy).not.toContain("7 days free");
      expect(storeOfferRequests).toEqual([{ plan: "pro", cycle: "monthly" }]);
      expect(root.root.findAllByProps({ "data-testid": "m1-plan-access-panel" })).toHaveLength(1);
      expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe(
        "Free"
      );
      expect(root.root.findAllByProps({ "data-testid": "m1-plan-card-pro" })).toHaveLength(0);
      expect(root.root.findAllByProps({ "data-testid": "m1-plan-chooser" })).toHaveLength(0);
      root.unmount();
    }
  }
});

test("phone legacy trial-only overview remains neutral without store offer metadata", async () => {
  const { port, requests } = fakePort({
    overview: trialOverview(),
    purchase: async () => ({ kind: "cancelled" })
  });
  const root = await mount(port, { storePlatform: "ios" });
  await flush();
  const copy = allText(root);
  expect(copy).not.toMatch(/trial/i);
  expect(copy).not.toContain("$");
  expect(copy).toContain("Continue in App Store");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-chooser" })).toHaveLength(0);
  expect(requests).toEqual([]);
  root.unmount();
});

test("phone hides referral acquisition, code, and web subscription links when capability is false", async () => {
  const phoneOverview = referralOverview(
    {
      capabilities: {
        trial: { web: true, desktop: true, phone: true },
        referralAcquisition: false
      }
    },
    { canClaim: true }
  );
  for (const storePlatform of ["ios", "android"] as const) {
    const navigate: string[] = [];
    const { port, requests } = fakePort({
      overview: phoneOverview,
      purchase: async () => ({ kind: "cancelled" })
    });
    const root = await mount(port, { storePlatform, navigate: (url) => navigate.push(url) });
    await flush();
    const copy = allText(root);

    expect(root.root.findAllByProps({ "data-testid": "m1-plan-referral" })).toHaveLength(0);
    expect(button(root, "Refer a friend")).toBeUndefined();
    expect(copy).not.toContain(REFERRAL_CODE);
    expect(copy).not.toContain(REFERRAL_SHARE_PATH);
    expect(copy).not.toContain("checkout.example.test");
    expect(copy).not.toContain("Open checkout");
    expect(copy).not.toContain("Choose Pro");
    expect(copy).not.toContain("Start 7-day Pro trial");
    expect(requests).toEqual([]);
    expect(navigate).toEqual([]);
    root.unmount();
  }
});

test("web trial flow never consults local store offer metadata", async () => {
  const { port, storeOfferRequests } = fakePort({
    overview: trialOverview(),
    getStoreOffer: async () => localStoreOffer()
  });
  const root = await mount(port, { locale: "en-US", timeZone: "UTC" });
  await flush();
  expect(storeOfferRequests).toEqual([]);
  expect(allText(root)).toContain("Your 7-day Pro trial is available.");
  expect(allText(root)).not.toContain("Free trial");
  root.unmount();
});

test("native purchase disables controls while awaiting Google Play and shows pending approval copy", async () => {
  let resolvePurchase!: (result: BillingPurchaseResult) => void;
  const { port, purchaseRequests, overviewCalls } = fakePort({
    purchase: () =>
      new Promise<BillingPurchaseResult>((resolve) => {
        resolvePurchase = resolve;
      })
  });
  const root = await mount(port, { storePlatform: "android", initialCurrency: "USD" });
  const proCard = () => root.root.findByProps({ "data-testid": "m1-plan-native-card-pro" });

  await act(async () => {
    buttonIn(proCard(), "Continue in Google Play")?.props.onClick();
  });

  expect(purchaseRequests).toEqual([{ plan: "pro", cycle: "monthly" }]);
  const opening = buttonIn(proCard(), "Opening Google Play…");
  expect(opening).toBeDefined();
  expect(opening?.props.disabled).toBe(true);
  expect(opening?.props["aria-busy"]).toBe(true);
  expect(opening?.props["aria-label"]).toBe("Opening Google Play… for Pro");
  const maxButton = buttonIn(
    root.root.findByProps({ "data-testid": "m1-plan-native-card-max" }),
    "Continue in Google Play"
  );
  expect(maxButton?.props.disabled).toBe(true);
  expect(root.root.findByProps({ "data-testid": "m1-plan-cycle-monthly" }).props.disabled).toBe(
    true
  );
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-purchase-status" }))).toBe("");

  await act(async () => {
    resolvePurchase({ kind: "pending" });
  });
  await flush();

  const status = root.root.findByProps({ "data-testid": "m1-plan-purchase-status" });
  expect(status.props.role).toBe("status");
  expect(status.props["aria-live"]).toBe("polite");
  expect(text(status)).toBe(
    "Purchase is pending approval in Google Play. Your plan will update after it's confirmed."
  );
  expect(buttonIn(proCard(), "Continue in Google Play")?.props.disabled).toBe(false);
  expect(root.root.findByProps({ "data-testid": "m1-plan-cycle-monthly" }).props.disabled).toBe(
    false
  );
  expect(overviewCalls()).toBe(1);
});

test("native iOS purchase shows awaiting copy, confirms while refreshing, then shows the refreshed plan", async () => {
  let purchaseCalls = 0;
  let overviewCalls = 0;
  let resolvePurchase!: (result: BillingPurchaseResult) => void;
  let resolveRefresh!: (result: BillingOverviewResult) => void;
  const active = overview({
    plan: "pro",
    subscription: subscription({ channel: "app_store" }),
    canPurchase: false,
    manageProvider: "app_store",
    manageUrl: "https://apps.apple.com/account/subscriptions"
  });
  const port: BillingPort = {
    async getOverview() {
      overviewCalls += 1;
      if (overviewCalls === 1) return { kind: "ok", overview: overview() };
      return new Promise<BillingOverviewResult>((resolve) => {
        resolveRefresh = resolve;
      });
    },
    async checkout() {
      return { kind: "unknown" };
    },
    async purchase() {
      purchaseCalls += 1;
      return new Promise<BillingPurchaseResult>((resolve) => {
        resolvePurchase = resolve;
      });
    }
  };
  const root = await mount(port, { storePlatform: "ios", initialCurrency: "USD" });
  const proCard = () => root.root.findByProps({ "data-testid": "m1-plan-native-card-pro" });

  await act(async () => {
    buttonIn(proCard(), "Continue in App Store")?.props.onClick();
  });
  expect(purchaseCalls).toBe(1);
  expect(buttonIn(proCard(), "Opening App Store…")?.props["aria-busy"]).toBe(true);

  await act(async () => {
    resolvePurchase({ kind: "ok" });
  });
  await flush();

  expect(overviewCalls).toBe(2);
  const status = root.root.findByProps({ "data-testid": "m1-plan-purchase-status" });
  expect(text(status)).toBe("Purchase confirmed. Updating your plan…");
  expect(buttonIn(proCard(), "Continue in App Store")?.props.disabled).toBe(true);
  expect(root.root.findByProps({ "data-testid": "m1-plan-cycle-monthly" }).props.disabled).toBe(
    true
  );

  await act(async () => {
    resolveRefresh({ kind: "ok", overview: active });
  });
  await flush();

  expect(root.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Active");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-native-chooser" })).toHaveLength(0);
  expect(allText(root)).toContain("Manage in App Store");
  expect(overviewCalls).toBe(2);
});

test("native purchase already-subscribed refreshes the overview and clears the chooser", async () => {
  const active = overview({
    plan: "pro",
    subscription: subscription({ channel: "google_play" }),
    canPurchase: false,
    manageProvider: "google_play",
    manageUrl: "https://play.google.com/account/subscriptions"
  });
  const { port, purchaseRequests, overviewCalls } = fakePort({
    overviews: [
      { kind: "ok", overview: overview() },
      { kind: "ok", overview: active }
    ],
    purchase: async () => ({ kind: "already-subscribed" })
  });
  const root = await mount(port, { storePlatform: "android", initialCurrency: "USD" });

  await act(async () => {
    button(root, "Continue in Google Play")?.props.onClick();
  });
  await flush();

  expect(purchaseRequests).toEqual([{ plan: "pro", cycle: "monthly" }]);
  expect(overviewCalls()).toBe(2);
  expect(root.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Active");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-native-chooser" })).toHaveLength(0);
  expect(allText(root)).toContain("Manage in Google Play");
});

test("native purchase cancellation clears pending state and shows no error or notice", async () => {
  let resolvePurchase!: (result: BillingPurchaseResult) => void;
  const { port, overviewCalls } = fakePort({
    purchase: () =>
      new Promise<BillingPurchaseResult>((resolve) => {
        resolvePurchase = resolve;
      })
  });
  const root = await mount(port, { storePlatform: "ios", initialCurrency: "USD" });
  const proCard = () => root.root.findByProps({ "data-testid": "m1-plan-native-card-pro" });

  await act(async () => {
    buttonIn(proCard(), "Continue in App Store")?.props.onClick();
  });
  expect(buttonIn(proCard(), "Opening App Store…")).toBeDefined();

  await act(async () => {
    resolvePurchase({ kind: "cancelled" });
  });
  await flush();

  expect(buttonIn(proCard(), "Continue in App Store")?.props.disabled).toBe(false);
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-purchase-status" }))).toBe("");
  expect(
    root.root.findAllByProps({ "data-testid": "m1-plan-purchase-status" })[0]?.props.className
  ).toBe("sr-only");
  expect(overviewCalls()).toBe(1);
});

test("native purchase failures map to fixed copy and re-enable the controls", async () => {
  const cases: ReadonlyArray<readonly [BillingPurchaseResult["kind"], string]> = [
    ["unauthenticated", "Sign in to see your plan."],
    ["unavailable", "Payments aren't available right now. Try again later."],
    ["invalid", "Couldn't start purchase. Try again."],
    ["network", "Couldn't start purchase. Try again."],
    ["unknown", "Couldn't start purchase. Try again."]
  ];
  for (const [kind, expected] of cases) {
    const { port, overviewCalls } = fakePort({
      purchase: async () => ({ kind }) as BillingPurchaseResult
    });
    const root = await mount(port, { storePlatform: "ios", initialCurrency: "USD" });
    await act(async () => {
      button(root, "Continue in App Store")?.props.onClick();
    });
    await flush();

    const status = root.root.findByProps({ "data-testid": "m1-plan-purchase-status" });
    expect(status.props.role).toBe("status");
    expect(status.props["aria-live"]).toBe("polite");
    expect(text(status)).toBe(expected);
    expect(buttons(root).every((node) => !node.props.disabled)).toBe(true);
    expect(overviewCalls()).toBe(1);
  }

  const thrown = fakePort({
    purchase: async () => {
      throw new Error("transport exploded");
    }
  });
  const root = await mount(thrown.port, { storePlatform: "android", initialCurrency: "USD" });
  await act(async () => {
    button(root, "Continue in Google Play")?.props.onClick();
  });
  await flush();
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-purchase-status" }))).toBe(
    "Couldn't start purchase. Try again."
  );
  expect(allText(root)).not.toContain("transport exploded");
});

test("native active subscribers keep the summary and manage link with no chooser", async () => {
  const { port } = fakePort({
    overview: overview({
      plan: "pro",
      subscription: subscription({ channel: "app_store" }),
      canPurchase: false,
      manageProvider: "app_store",
      manageUrl: "https://apps.apple.com/account/subscriptions"
    }),
    purchase: async () => ({ kind: "cancelled" })
  });
  const root = await mount(port, { storePlatform: "ios", initialCurrency: "USD" });

  expect(root.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Active");
  expect(allText(root)).toContain("Manage in App Store");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-native-chooser" })).toHaveLength(0);
  expect(buttons(root).some((node) => text(node).includes("Continue in"))).toBe(false);
});

test("older servers without optional metadata keep a working legacy fallback", async () => {
  const legacyPlans: readonly BillingPlan[] = WEBSITE_PLANS.map((plan) => {
    const {
      addedModels: _addedModels,
      usageHeadline: _usageHeadline,
      usageCompareLabel: _usageCompareLabel,
      features: _features,
      trialNote: _trialNote,
      display: _display,
      ...legacy
    } = plan;
    void _addedModels;
    void _usageHeadline;
    void _usageCompareLabel;
    void _features;
    void _trialNote;
    void _display;
    return legacy;
  });
  const { port } = fakePort({
    overview: overview({
      plans: legacyPlans,
      pricingPage: undefined
    })
  });
  const root = await mount(port, { initialCurrency: "USD" });
  const copy = allText(root);

  expect(copy).toContain("Every plan includes end-to-end encryption");
  expect(copy).toContain("Save up to 17%");
  expect(
    root.root.findByProps({ "data-testid": "m1-plan-cycle-monthly" }).props["aria-pressed"]
  ).toBe(true);
  expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe("$29");
  expect(copy).toContain("/ month");
  expect(copy).toContain("20× more usage");
  expect(copy).toContain("80× more usage");
  expect(copy).toContain("4 models");
  expect(copy).toContain("All 6 models");
  expect(copy).toContain("New");
  expect(copy).toContain("GPT-OSS");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-compare" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-referrals" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-enterprise" })).toHaveLength(0);
  expect(copy).not.toContain("Contact Sales");
  const teams = text(root.root.findByProps({ "data-testid": "m1-team-create" }));
  expect(teams).toContain("Teams");
  expect(teams).toContain("For teams, priced per user");
  expect(teams).toContain("2× Pro usage per member");
  expect(teams).toContain("Credits pooled across the team");
  expect(teams).toContain("$49");

  await setBillingCycle(root, "yearly");
  expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe("$299");
  expect(allText(root)).toContain("Plus applicable tax");
});

test("plans without usage metadata omit the usage block", async () => {
  const plans: readonly BillingPlan[] = WEBSITE_PLANS.map((plan) => {
    if (plan.id === "pro") {
      const { usageHeadline: _omit, usageMultiplier: _multiplier, ...rest } = plan;
      void _omit;
      void _multiplier;
      return rest;
    }
    if (plan.id === "max") {
      const { usageHeadline: _omit, ...rest } = plan;
      void _omit;
      return rest;
    }
    return plan;
  });
  const { port } = fakePort({ overview: overview({ plans }) });
  const root = await mount(port, { initialCurrency: "USD" });
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-usage-pro" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-usage-max" })).toHaveLength(1);
});

test("paid subscribers see the current plan, the next plan recommended, and server metadata", async () => {
  const { port } = fakePort({
    overview: overview({
      plan: "pro",
      subscription: subscription(),
      usage: { state: "normal", resetsAt: null }
    })
  });
  const root = await mount(port, { initialCurrency: "USD" });

  const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
  const maxCard = root.root.findByProps({ "data-testid": "m1-plan-card-max" });
  expect(text(proCard)).toContain("Current");
  expect(buttonIn(proCard, "Current plan")?.props.disabled).toBe(true);
  expect(text(maxCard)).toContain("Recommended");
  expect(buttonIn(maxCard, "Upgrade to Max")).toBeDefined();
  expect(text(maxCard)).toContain("Adds Kimi K3.1 Pro & GLM 5.3");
  expect(text(maxCard)).toContain("4× Pro usage");
  expect(button(root, "Upgrade to Ultra")).toBeDefined();
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-card-ultra" }))).toContain(
    "All six models included"
  );
  expect(allText(root)).toContain("₹3,539");
  expect(formatBillingMoney(353900, "INR")).toBe("₹3,539");
});

const TRIAL_ENDS = "2027-01-08T10:30:00.000Z";
const TRIAL_CHARGE = "2027-01-15T10:30:00.000Z";
const TRIAL_END_TEXT = "January 8, 2027 at 10:30 AM Coordinated Universal Time";
const TRIAL_CHARGE_TEXT = "January 15, 2027 at 10:30 AM Coordinated Universal Time";

function trialSummary(
  overrides: Partial<NonNullable<BillingOverview["trial"]>> = {}
): NonNullable<BillingOverview["trial"]> {
  return {
    status: "available",
    eligible: true,
    days: 7,
    plan: "pro",
    consentVersion: "trial-v1",
    endsAt: TRIAL_ENDS,
    firstChargeAt: TRIAL_CHARGE,
    ...overrides
  };
}

function trialOverview(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return overview({ trial: trialSummary(), ...overrides });
}

const TRIAL_ACTIVE_OVERVIEW = trialOverview({
  plan: "pro",
  entitlementSource: "trial",
  trial: trialSummary({ status: "active", endsAt: TRIAL_ENDS, firstChargeAt: TRIAL_CHARGE }),
  subscription: subscription({
    status: "trialing",
    currency: "USD",
    amountMinor: 2900,
    baseMinor: 2900,
    taxMinor: 0,
    taxIncluded: false,
    currentPeriodEnd: TRIAL_ENDS,
    trialEndsAt: TRIAL_ENDS
  })
});

const FREE_REWARD_OVERVIEW: BillingOverview = overview({
  plan: "pro",
  entitlementSource: "reward",
  referral: {
    enabled: true,
    canClaim: false,
    rewards: [
      {
        id: "reward_active",
        days: 15,
        originalDays: 15,
        status: "active",
        endsAt: "2027-01-16T09:30:00.000Z"
      }
    ],
    rewardDays: { pro: 15, max: 30, ultra: 60 }
  }
});

test("eligible trial defaults to monthly and gates checkout behind inline, unchecked consent", async () => {
  const navigate: string[] = [];
  const { port, requests } = fakePort({ overview: trialOverview() });
  const root = await mount(port, {
    initialCurrency: "USD",
    locale: "en-US",
    timeZone: "UTC",
    navigate: (url) => navigate.push(url)
  });

  expect(root.root.findByProps({ "data-testid": "m1-plan-pill-pro" }).props.children).toBe(
    "7 days free"
  );
  expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe("$29");
  expect(allText(root)).toContain("7 days free, then $29/month.");
  expect(
    root.root.findByProps({ "data-testid": "m1-plan-cycle-monthly" }).props["aria-pressed"]
  ).toBe(true);
  expect(
    root.root.findByProps({ "data-testid": "m1-plan-cycle-yearly" }).props["aria-pressed"]
  ).toBe(false);

  const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
  const start = buttonIn(proCard, "Start 7-day Pro trial");
  expect(start).toBeDefined();
  expect(start?.props.disabled).toBe(false);
  await act(async () => start?.props.onClick());
  const disclosure = root.root.findByProps({ "data-testid": "m1-plan-trial-disclosure" });
  expect(text(disclosure)).toContain(`On ${TRIAL_CHARGE_TEXT}, Pro begins at $29/month`);
  expect(text(disclosure)).toContain("Cancel any time before this charge.");
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-trial-price" }))).toContain(
    "$29/month · Plus applicable tax"
  );
  const checkbox = trialConsentInput(root);
  expect(checkbox.props.checked).toBe(false);
  expect(allText(root)).toContain(
    "I understand Pro continues at $29/month after the trial unless I cancel."
  );

  const confirmBefore = buttonIn(proCard, "Start 7-day Pro trial");
  expect(confirmBefore?.props.disabled).toBe(true);
  await act(async () => confirmBefore?.props.onClick());
  expect(requests).toHaveLength(0);

  await act(async () => checkbox.props.onChange({ target: { checked: true } }));
  const confirm = buttonIn(proCard, "Start 7-day Pro trial");
  expect(confirm?.props.disabled).toBe(false);
  await act(async () => confirm?.props.onClick());
  await flush();
  expect(requests).toEqual([
    {
      plan: "pro",
      cycle: "monthly",
      currency: "USD",
      offerId: "pro_monthly_trial",
      trialConsentVersion: "trial-v1"
    }
  ]);
  expect(navigate).toEqual(["https://checkout.example.test/session/1"]);
  root.unmount();
});

test("channel trial kill switch hides the trial CTA, consent, and checkout when the active channel is off", async () => {
  const disabled = trialOverview({
    capabilities: {
      trial: { web: false, desktop: true, phone: true },
      referralAcquisition: true
    }
  });
  const { port, requests } = fakePort({ overview: disabled });
  const root = await mount(port, {
    initialCurrency: "USD",
    locale: "en-US",
    timeZone: "UTC"
  });
  const copy = allText(root);
  expect(copy).not.toContain("Start 7-day Pro trial");
  expect(copy).not.toContain("7 days free");
  expect(copy).not.toContain("Your 7-day Pro trial is available.");
  expect(copy).not.toContain("I understand Pro continues");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-trial-disclosure" })).toHaveLength(0);
  expect(
    root.root.findAllByType("input").filter((node) => node.props.type === "checkbox")
  ).toHaveLength(0);
  const choose = buttonIn(
    root.root.findByProps({ "data-testid": "m1-plan-card-pro" }),
    "Choose Pro"
  );
  expect(choose).toBeDefined();
  await act(async () => choose?.props.onClick());
  await flush();
  expect(requests).toEqual([{ plan: "pro", cycle: "monthly", currency: "USD" }]);
  expect(requests[0].offerId).toBeUndefined();
  expect(requests[0].trialConsentVersion).toBeUndefined();
  root.unmount();

  const enabled = trialOverview({
    capabilities: {
      trial: { web: true, desktop: false, phone: false },
      referralAcquisition: true
    }
  });
  const enabledRoot = await mount(fakePort({ overview: enabled }).port, {
    initialCurrency: "USD",
    locale: "en-US",
    timeZone: "UTC"
  });
  expect(allText(enabledRoot)).toContain("Start 7-day Pro trial");
  enabledRoot.unmount();
});

test("missing trial consent version disables trial CTA and asks for a reload without checkout", async () => {
  const { port, requests } = fakePort({
    overview: trialOverview({ trial: trialSummary({ consentVersion: "" }) })
  });
  const root = await mount(port, { locale: "en-US", timeZone: "UTC" });
  const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
  const start = buttonIn(proCard, "Start 7-day Pro trial");
  expect(start?.props.disabled).toBe(true);
  expect(text(proCard)).toContain("Reload the page to start your trial.");
  await act(async () => start?.props.onClick());
  expect(requests).toHaveLength(0);
  root.unmount();
});

test("active trial keeps Pro card usable with current status and cancel sheet flow", async () => {
  const { port, cancelCalls } = fakePort({
    overview: TRIAL_ACTIVE_OVERVIEW,
    cancelSubscription: async () => ({ kind: "ok", status: "pending" })
  });
  const root = await mount(port, { locale: "en-US", timeZone: "UTC" });
  const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
  expect(text(proCard)).toContain("Current plan");
  expect(text(proCard)).not.toContain("7 days free");
  const cardCancel = buttonIn(proCard, "Cancel auto-renew");
  expect(cardCancel?.props.disabled).toBe(false);
  expect(allText(root)).toContain(
    "Your trial ends January 8, 2027 at 10:30 AM Coordinated Universal Time."
  );

  await act(async () => cardCancel?.props.onClick());
  const dialog = root.root.findByProps({ "data-testid": "m1-plan-cancel-sheet" });
  expect(text(dialog)).toContain("Cancel Pro trial?");
  expect(text(dialog)).toContain(`You keep Pro until ${TRIAL_END_TEXT}.`);
  expect(text(dialog)).toContain(`You will not be charged on ${TRIAL_CHARGE_TEXT}.`);
  await act(async () => buttonIn(dialog, "Cancel auto-renew")?.props.onClick());
  await flush();
  expect(cancelCalls()).toBe(1);
  expect(allText(root)).toContain("Cancellation requested. Waiting for billing to confirm");
  expect(allText(root)).not.toContain("Auto-renew is off");
  root.unmount();
});

test("cancel sheet closes only once overview reports canceled and then shows keep-access state", async () => {
  const canceledOverview = trialOverview({
    plan: "pro",
    entitlementSource: "trial",
    trial: trialSummary({ status: "canceled", endsAt: TRIAL_ENDS, accessEndsAt: TRIAL_ENDS }),
    subscription: subscription({
      status: "trialing",
      currency: "USD",
      amountMinor: 2900,
      baseMinor: 2900,
      taxMinor: 0,
      taxIncluded: false,
      currentPeriodEnd: TRIAL_ENDS,
      trialEndsAt: TRIAL_ENDS,
      cancelAtPeriodEnd: true
    })
  });
  const { port } = fakePort({
    overviews: [
      { kind: "ok", overview: TRIAL_ACTIVE_OVERVIEW },
      { kind: "ok", overview: canceledOverview }
    ],
    cancelSubscription: async () => ({ kind: "ok", status: "pending" })
  });
  const root = await mount(port, { locale: "en-US", timeZone: "UTC" });
  await act(async () => buttonIn(root.root, "Cancel auto-renew")?.props.onClick());
  const dialog = root.root.findByProps({ "data-testid": "m1-plan-cancel-sheet" });
  await act(async () => buttonIn(dialog, "Cancel auto-renew")?.props.onClick());
  await flush();
  await flush();
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-cancel-sheet" })).toHaveLength(0);
  expect(allText(root)).toContain(
    "Pro trial ends January 8, 2027 at 10:30 AM Coordinated Universal Time. You will not be charged. You keep Pro until then."
  );
  const status = root.root.findByProps({ "data-testid": "m1-plan-checkout-status" });
  expect(text(status)).not.toContain("Cancellation requested");
  expect(text(status)).not.toContain("Waiting for billing to confirm");
  expect(text(status)).toBe("");
  const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
  expect(buttonIn(proCard, "Current plan")?.props.disabled).toBe(true);
  expect(buttonIn(root.root, "Cancel auto-renew")).toBeUndefined();
  root.unmount();
});

test("cancel errors keep sheet open with retry and support", async () => {
  let attempt = 0;
  const settings: number[] = [];
  const { port, cancelCalls } = fakePort({
    overview: TRIAL_ACTIVE_OVERVIEW,
    cancelSubscription: async () => {
      attempt += 1;
      return attempt === 1 ? { kind: "network" } : { kind: "ok", status: "pending" };
    }
  });
  const root = await mount(port, {
    locale: "en-US",
    timeZone: "UTC",
    onOpenSettings: () => settings.push(1)
  });
  await act(async () => buttonIn(root.root, "Cancel auto-renew")?.props.onClick());
  const dialog = root.root.findByProps({ "data-testid": "m1-plan-cancel-sheet" });
  await act(async () => buttonIn(dialog, "Cancel auto-renew")?.props.onClick());
  await flush();
  expect(root.root.findByProps({ "data-testid": "m1-plan-cancel-sheet" })).toBeDefined();
  expect(allText(root)).toContain(
    "Couldn't cancel auto-renew. Check your connection and try again."
  );
  expect(buttonIn(dialog, "Try again")).toBeDefined();
  await act(async () => buttonIn(dialog, "Contact support")?.props.onClick());
  expect(settings).toEqual([1]);
  await act(async () => buttonIn(dialog, "Try again")?.props.onClick());
  await flush();
  expect(cancelCalls()).toBe(2);
  expect(allText(root)).toContain("Cancellation requested. Waiting for billing to confirm");
  root.unmount();
});

test("active trial without cancelSubscription surfaces unavailable instead of silent no-op", async () => {
  const { port, cancelCalls } = fakePort({ overview: TRIAL_ACTIVE_OVERVIEW });
  const root = await mount(port, { locale: "en-US", timeZone: "UTC" });
  const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
  const cancel = buttonIn(proCard, "Cancel auto-renew");
  expect(cancel?.props.disabled).toBe(true);
  expect(text(proCard)).toContain("Auto-renew cancellation isn't available here yet.");
  const cancellations = buttons(root).filter((node) => text(node).trim() === "Cancel auto-renew");
  for (const node of cancellations) {
    expect(node.props.disabled).toBe(true);
    await act(async () => node.props.onClick?.());
  }
  expect(cancelCalls()).toBe(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-cancel-sheet" })).toHaveLength(0);
  root.unmount();
});

test("trial exhausted shows Continue with Pro and allows normal paid checkout without trial offer", async () => {
  const navigate: string[] = [];
  const exhausted = trialOverview({
    plan: "pro",
    entitlementSource: "trial",
    trial: trialSummary({ status: "active" }),
    subscription: subscription({
      status: "trialing",
      currency: "USD",
      amountMinor: 2900,
      baseMinor: 2900,
      taxMinor: 0,
      taxIncluded: false,
      currentPeriodEnd: TRIAL_ENDS,
      trialEndsAt: TRIAL_ENDS
    }),
    usage: { state: "exhausted", resetsAt: null }
  });
  const { port, requests } = fakePort({ overview: exhausted });
  const root = await mount(port, {
    initialCurrency: "USD",
    locale: "en-US",
    timeZone: "UTC",
    navigate: (url) => navigate.push(url)
  });
  expect(allText(root)).toContain("You've used your trial allowance.");
  expect(button(root, "Continue with Pro")).toBeDefined();
  const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
  const continuePro = buttonIn(proCard, "Continue with Pro");
  expect(continuePro?.props.disabled).toBe(false);
  await act(async () => continuePro?.props.onClick());
  await flush();
  expect(requests).toEqual([{ plan: "pro", cycle: "monthly", currency: "USD" }]);
  expect(requests[0].offerId).toBeUndefined();
  expect(requests[0].trialConsentVersion).toBeUndefined();
  expect(navigate).toEqual(["https://checkout.example.test/session/1"]);
  root.unmount();
});

test("past_due recovery prefers manage URL, then support URL, then Settings with visible fallback", async () => {
  const pastDue = (overrides: Partial<BillingOverview>): BillingOverview =>
    overview({
      plan: "pro",
      entitlementSource: "paid",
      subscription: subscription({
        status: "past_due",
        currency: "USD",
        amountMinor: 2900,
        baseMinor: 2900,
        taxMinor: 0,
        taxIncluded: false
      }),
      notices: [{ id: "notice-1", kind: "payment_failed", dueAt: "2027-01-09T08:00:00.000Z" }],
      ...overrides
    });

  for (const scenario of [
    {
      manageUrl: "https://manage.example.test",
      supportUrl: "https://support.example.test",
      expected: "https://manage.example.test"
    },
    {
      manageUrl: "   ",
      supportUrl: "https://support.example.test",
      expected: "https://support.example.test"
    }
  ]) {
    const navigate: string[] = [];
    const { port, requests } = fakePort({ overview: pastDue(scenario) });
    const root = await mount(port, {
      locale: "en-US",
      timeZone: "UTC",
      navigate: (url) => navigate.push(url)
    });
    const copy = allText(root);
    expect(copy).toContain("We couldn't renew Pro");
    expect(copy).toContain("January 9, 2027 at 8:00 AM Coordinated Universal Time");
    expect(copy).not.toContain("Start 7-day Pro trial");
    expect(button(root, "Update payment method")).toBeDefined();
    await act(async () => button(root, "Update payment method")?.props.onClick());
    expect(navigate).toEqual([scenario.expected]);
    expect(requests).toHaveLength(0);
    root.unmount();
  }

  const navigate: string[] = [];
  const settings: number[] = [];
  const { port } = fakePort({ overview: pastDue({ manageUrl: " ", supportUrl: null }) });
  const root = await mount(port, {
    locale: "en-US",
    timeZone: "UTC",
    navigate: (url) => navigate.push(url),
    onOpenSettings: () => settings.push(1)
  });
  expect(allText(root)).toContain("Contact support from Settings.");
  await act(async () => button(root, "Update payment method")?.props.onClick());
  expect(settings).toEqual([1]);
  expect(navigate).toEqual([]);
  root.unmount();

  const settingsAbsentNavigate: string[] = [];
  const absentPort = fakePort({ overview: pastDue({ manageUrl: " ", supportUrl: null }) });
  const absentRoot = await mount(absentPort.port, {
    locale: "en-US",
    timeZone: "UTC",
    navigate: (url) => settingsAbsentNavigate.push(url)
  });
  const disabledUpdate = button(absentRoot, "Update payment method");
  expect(disabledUpdate?.props.disabled).toBe(true);
  await act(async () => disabledUpdate?.props.onClick?.());
  expect(settingsAbsentNavigate).toEqual([]);
  expect(absentPort.requests).toHaveLength(0);
  absentRoot.unmount();
});

test("past_due title names Max and Ultra instead of hardcoding Pro", async () => {
  for (const plan of ["max", "ultra"] as const) {
    const name = plan === "max" ? "Max" : "Ultra";
    const { port } = fakePort({
      overview: overview({
        plan,
        entitlementSource: "paid",
        subscription: subscription({
          plan,
          status: "past_due",
          currency: "USD",
          amountMinor: 9900,
          baseMinor: 9900,
          taxMinor: 0,
          taxIncluded: false
        }),
        notices: [{ id: "notice-1", kind: "payment_failed", dueAt: "2027-01-09T08:00:00.000Z" }]
      })
    });
    const root = await mount(port, { locale: "en-US", timeZone: "UTC" });
    const copy = allText(root);
    expect(copy).toContain(`We couldn't renew ${name}`);
    expect(copy).not.toContain("We couldn't renew Pro");
    expect(copy).toContain(`Update your payment method to keep ${name}.`);
    root.unmount();
  }
});

test("reward-active canonical Pro entitlement keeps Pro purchasable with optional note", async () => {
  const { port, requests } = fakePort({ overview: FREE_REWARD_OVERVIEW });
  const root = await mount(port, { locale: "en-US", timeZone: "UTC" });
  const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
  expect(text(proCard)).toContain(
    "You have Pro from a referral. Subscribe to keep Pro after it ends."
  );
  const choose = buttonIn(proCard, "Choose Pro");
  expect(choose?.props.disabled).toBe(false);
  await act(async () => choose?.props.onClick());
  await flush();
  expect(requests).toHaveLength(1);
  expect(requests[0].plan).toBe("pro");
  expect(requests[0].offerId).toBeUndefined();
  root.unmount();
});

test("banked reward on Max leaves Pro upgrade enabled", async () => {
  const maxBanked = overview({
    plan: "max",
    entitlementSource: "paid",
    subscription: subscription({
      plan: "max",
      status: "active",
      currency: "USD",
      amountMinor: 9900,
      baseMinor: 9900,
      taxMinor: 0,
      taxIncluded: false
    }),
    referral: {
      enabled: true,
      canClaim: false,
      rewards: [{ id: "reward_banked", days: 15, originalDays: 15, status: "banked" }],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    }
  });
  const { port } = fakePort({ overview: maxBanked });
  const root = await mount(port, { locale: "en-US", timeZone: "UTC" });
  const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
  const switchButton = buttonIn(proCard, "Switch to Pro");
  expect(switchButton?.props.disabled).toBe(false);
  expect(allText(root)).toContain("15 Pro days saved");
  root.unmount();
});

test("pending checkout opens provider URL without duplicate checkout and retries only when expired", async () => {
  const pendingBase = trialOverview({
    trial: trialSummary({ status: "pending" }),
    pendingCheckout: {
      status: "pending",
      url: "https://checkout.example.test/pending",
      expiresAt: "2030-01-01T00:00:00.000Z"
    }
  });
  const navigate: string[] = [];
  const { port, requests } = fakePort({ overview: pendingBase });
  const root = await mount(port, {
    locale: "en-US",
    timeZone: "UTC",
    navigate: (url) => navigate.push(url)
  });
  const copy = allText(root);
  expect(copy).toContain("Confirming your trial");
  expect(copy).toContain(
    "Finish the secure checkout window. If you closed it, try again. You have not been charged."
  );
  expect(button(root, "Open checkout")).toBeDefined();
  expect(button(root, "Try again")).toBeUndefined();
  const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
  expect(buttonIn(proCard, "Confirming your trial")?.props.disabled).toBe(true);
  await act(async () => button(root, "Open checkout")?.props.onClick());
  expect(navigate).toEqual(["https://checkout.example.test/pending"]);
  expect(requests).toHaveLength(0);
  root.unmount();

  const expired = trialOverview({
    trial: trialSummary({ status: "pending" }),
    pendingCheckout: {
      status: "pending",
      url: "https://checkout.example.test/pending",
      expiresAt: "2020-01-01T00:00:00.000Z"
    }
  });
  const expiredPort = fakePort({ overview: expired });
  const expiredRoot = await mount(expiredPort.port, {
    initialCurrency: "USD",
    locale: "en-US",
    timeZone: "UTC",
    navigate: () => {}
  });
  const retry = button(expiredRoot, "Try again");
  expect(retry).toBeDefined();
  await act(async () => retry?.props.onClick());
  await flush();
  expect(expiredPort.requests).toEqual([
    {
      plan: "pro",
      cycle: "monthly",
      currency: "USD",
      offerId: "pro_monthly_trial",
      trialConsentVersion: "trial-v1"
    }
  ]);
  expiredRoot.unmount();
});

test("trial offer with missing charge date disables the card CTA and never opens checkout", async () => {
  const { port, requests } = fakePort({
    overview: trialOverview({ trial: trialSummary({ firstChargeAt: undefined }) })
  });
  const root = await mount(port, { locale: "en-US", timeZone: "UTC" });
  const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
  const start = buttonIn(proCard, "Start 7-day Pro trial");
  expect(start?.props.disabled).toBe(true);
  expect(allText(root)).toContain("Reload the page to start your trial.");
  await act(async () => start?.props.onClick());
  expect(requests).toHaveLength(0);
  root.unmount();
});

test("store platforms render pending trial as information only", async () => {
  const pending = trialOverview({
    trial: trialSummary({ status: "pending" }),
    pendingCheckout: {
      status: "pending",
      url: "https://checkout.example.test/pending",
      expiresAt: "2020-01-01T00:00:00.000Z"
    }
  });
  for (const storePlatform of ["ios", "android"] as const) {
    const { port, requests } = fakePort({ overview: pending });
    const root = await mount(port, {
      storePlatform,
      locale: "en-US",
      timeZone: "UTC",
      navigate: () => {}
    });
    expect(allText(root)).toContain("Confirming your trial");
    expect(button(root, "Open checkout")).toBeUndefined();
    expect(button(root, "Try again")).toBeUndefined();
    expect(requests).toHaveLength(0);
    root.unmount();
  }
});

test("annual toggle while trial is offered still checks out a monthly trial", async () => {
  const { port, requests } = fakePort({ overview: trialOverview() });
  const root = await mount(port, {
    initialCurrency: "USD",
    locale: "en-US",
    timeZone: "UTC"
  });
  const annual = root.root.findByProps({ "data-testid": "m1-plan-cycle-yearly" });
  expect(text(annual)).toBe("Annual Save up to 17%");
  await act(async () => annual.props.onClick());
  expect(annual.props["aria-pressed"]).toBe(true);
  const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
  expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe("$29");
  await act(async () => buttonIn(proCard, "Start 7-day Pro trial")?.props.onClick());
  const checkbox = trialConsentInput(root);
  await act(async () => checkbox.props.onChange({ target: { checked: true } }));
  await act(async () => buttonIn(proCard, "Start 7-day Pro trial")?.props.onClick());
  await flush();
  expect(requests).toEqual([
    {
      plan: "pro",
      cycle: "monthly",
      currency: "USD",
      offerId: "pro_monthly_trial",
      trialConsentVersion: "trial-v1"
    }
  ]);
  root.unmount();
});

test("after a trial ends the page shows Free and an enabled Pro chooser", async () => {
  for (const ended of [
    trialOverview({
      plan: "free",
      entitlementSource: "free",
      subscription: null,
      trial: trialSummary({ status: "canceled" })
    }),
    trialOverview({
      plan: "free",
      entitlementSource: "free",
      subscription: null,
      trial: trialSummary({ status: "expired" })
    })
  ]) {
    const { port, requests } = fakePort({ overview: ended });
    const root = await mount(port, {
      initialCurrency: "USD",
      locale: "en-US",
      timeZone: "UTC"
    });
    expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe(
      "Free"
    );
    expect(button(root, "Cancel auto-renew")).toBeUndefined();
    const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
    const choose = buttonIn(proCard, "Choose Pro");
    expect(choose?.props.disabled).toBe(false);
    await act(async () => choose?.props.onClick());
    await flush();
    expect(requests).toEqual([{ plan: "pro", cycle: "monthly", currency: "USD" }]);
    expect(requests[0].offerId).toBeUndefined();
    expect(requests[0].trialConsentVersion).toBeUndefined();
    root.unmount();
  }
});

const REFERRAL_CODE = "COTTAGE-FRIEND-8K2M";
const REFERRAL_SHARE_PATH = `/refer/${REFERRAL_CODE}`;

function referralOverview(
  overrides: Partial<BillingOverview> = {},
  overridesReferral: Partial<NonNullable<BillingOverview["referral"]>> = {}
): BillingOverview {
  return overview({
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: true
    },
    referral: {
      enabled: true,
      canClaim: false,
      code: REFERRAL_CODE,
      sharePath: REFERRAL_SHARE_PATH,
      rewards: [],
      rewardDays: { pro: 15, max: 30, ultra: 60 },
      ...overridesReferral
    },
    ...overrides
  });
}

test("referral panel renders below the chooser, exposes the refer target, and uses injected clipboard", async () => {
  const copied: string[] = [];
  const { port } = fakePort({ overview: referralOverview() });
  const root = await mount(port, {
    locale: "en-US",
    timeZone: "UTC",
    copyText: async (value) => {
      copied.push(value);
      return true;
    }
  });

  const panel = root.root.findByProps({ "data-testid": "m1-plan-referral" });
  expect(panel).toBeDefined();
  expect(panel.props.tabIndex).toBe(-1);
  expect(allText(root)).toContain("Give Pro days, get Pro days.");
  expect(allText(root)).toContain("When a friend makes a first payment, you both get Pro days.");
  expect(allText(root)).toContain(REFERRAL_CODE);
  expect(allText(root)).toContain("Friend chooses Pro — 15 Pro days each");
  expect(allText(root)).toContain("Friend chooses Max — 30 Pro days each");
  expect(allText(root)).toContain("Friend chooses Ultra — 60 Pro days each");
  expect(allText(root)).toContain("1 month = 30 days. Teams are not eligible.");
  expect(button(root, "Refer a friend")).toBeDefined();
  expect(button(root, "Replace code")).toBeUndefined();

  await act(async () => button(root, "Copy code")?.props.onClick());
  expect(copied).toEqual([REFERRAL_CODE]);
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-referral-status" }))).toBe(
    "Referral code copied"
  );
  root.unmount();
});

test("disabled referral hides both the panel and the Refer a friend action", async () => {
  const { port } = fakePort({
    overview: referralOverview({}, { enabled: false, code: undefined, sharePath: undefined })
  });
  const root = await mount(port);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-referral" })).toHaveLength(0);
  expect(button(root, "Refer a friend")).toBeUndefined();
  root.unmount();
});

test("phone capability hides referral acquisition and the panel when no rewards exist", async () => {
  const phoneOverview = referralOverview(
    {
      capabilities: {
        trial: { web: true, desktop: true, phone: true },
        referralAcquisition: false
      }
    },
    { canClaim: true }
  );
  const { port } = fakePort({ overview: phoneOverview });
  const root = await mount(port, { storePlatform: "ios" });
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-referral" })).toHaveLength(0);
  expect(button(root, "Refer a friend")).toBeUndefined();
  expect(allText(root)).not.toContain(REFERRAL_CODE);
  root.unmount();
});

test("phone with a banked reward shows only reward status on the plan page", async () => {
  const phoneOverview = referralOverview(
    {
      plan: "max",
      billedPlan: "max",
      entitlementSource: "paid",
      capabilities: {
        trial: { web: true, desktop: true, phone: true },
        referralAcquisition: false
      }
    },
    {
      rewards: [{ id: "reward_phone", days: 30, originalDays: 30, status: "banked" }]
    }
  );
  const { port } = fakePort({ overview: phoneOverview });
  const root = await mount(port, { storePlatform: "android" });
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-referral" })).toHaveLength(1);
  expect(allText(root)).toContain("30 Pro days saved — starts after your Max plan ends.");
  expect(allText(root)).not.toContain("Copy code");
  expect(allText(root)).not.toContain("Share");
  expect(allText(root)).not.toContain(REFERRAL_CODE);
  root.unmount();
});

test("invitee claim entry is gated by canClaim and keeps its neutral result after refresh clears canClaim", async () => {
  const claimable = referralOverview({}, { canClaim: true, code: undefined, sharePath: undefined });
  const claimed = referralOverview({}, { canClaim: false, code: undefined, sharePath: undefined });
  const { port, claimCodes, overviewCalls } = fakePort({
    overviews: [
      { kind: "ok", overview: claimable },
      { kind: "ok", overview: claimed }
    ],
    claimReferral: async () => ({ kind: "applied" })
  });
  const root = await mount(port);
  expect(button(root, "Have a code?")).toBeDefined();
  await act(async () => button(root, "Have a code?")?.props.onClick());
  const input = root.root
    .findAllByType("input")
    .find((node) => node.props.id !== "m1-team-create-name" && node.props.type !== "checkbox");
  expect(input).toBeDefined();
  await act(async () => {
    input!.props.onChange({ target: { value: "  FRIEND-CODE-1234  " } });
  });
  const claimForm = root.root
    .findAllByType("form")
    .find((form) => form.findAllByType("input").some((node) => node === input));
  expect(claimForm).toBeDefined();
  await act(async () => {
    claimForm!.props.onSubmit({ preventDefault: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(claimCodes).toEqual(["FRIEND-CODE-1234"]);
  expect(overviewCalls()).toBe(2);
  expect(allText(root)).toContain("Referral code applied.");
  expect(button(root, "Have a code?")).toBeUndefined();
  root.unmount();
});

test("replace code calls the billing port, rotates the displayed code, and refreshes", async () => {
  const before = referralOverview();
  const after = referralOverview({}, { code: "NEW-CODE-9Q4Z", sharePath: "/refer/NEW-CODE-9Q4Z" });
  const { port, rotateCalls, overviewCalls } = fakePort({
    overviews: [
      { kind: "ok", overview: before },
      { kind: "ok", overview: after }
    ],
    rotateReferralCode: async () => ({
      kind: "ok",
      code: "NEW-CODE-9Q4Z",
      sharePath: "/refer/NEW-CODE-9Q4Z"
    })
  });
  const root = await mount(port, { locale: "en-US", timeZone: "UTC" });
  await act(async () => button(root, "Replace code")?.props.onClick());
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-plan-referral-replace-confirm" }).props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(rotateCalls()).toBe(1);
  expect(overviewCalls()).toBe(2);
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-referral-code" }))).toBe(
    "NEW-CODE-9Q4Z"
  );
  root.unmount();
});

test("store platforms hide Refer a friend and the panel even when capability is true or missing", async () => {
  const withTrue = referralOverview();
  const missingCapabilities = overview({
    referral: {
      enabled: true,
      canClaim: false,
      code: REFERRAL_CODE,
      sharePath: REFERRAL_SHARE_PATH,
      rewards: [],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    }
  });
  for (const overviewValue of [withTrue, missingCapabilities]) {
    for (const storePlatform of ["ios", "android"] as const) {
      const { port } = fakePort({ overview: overviewValue });
      const root = await mount(port, { storePlatform });
      expect(root.root.findAllByProps({ "data-testid": "m1-plan-referral" })).toHaveLength(0);
      expect(button(root, "Refer a friend")).toBeUndefined();
      expect(allText(root)).not.toContain(REFERRAL_CODE);
      root.unmount();
    }
  }
});

test("Refer a friend scrolls to and focuses the rendered referral target", async () => {
  const { port } = fakePort({ overview: referralOverview() });
  const root = await mount(port);
  const g = globalThis as unknown as { document?: unknown; HTMLElement?: unknown };
  const hadDocument = Object.prototype.hasOwnProperty.call(g, "document");
  const hadHTMLElement = Object.prototype.hasOwnProperty.call(g, "HTMLElement");
  const previousDocument = g.document;
  const previousHTMLElement = g.HTMLElement;
  class FakeHTMLElement {
    readonly scrollCalls: unknown[] = [];
    readonly focusCalls: unknown[] = [];
    scrollIntoView(options?: unknown): void {
      this.scrollCalls.push(options);
    }
    focus(options?: unknown): void {
      this.focusCalls.push(options);
    }
  }
  const target = new FakeHTMLElement();
  const selectors: string[] = [];
  g.document = {
    querySelector: (selector: string) => {
      selectors.push(selector);
      return selector === '[data-testid="m1-plan-referral"]' ? target : null;
    }
  };
  g.HTMLElement = FakeHTMLElement;
  try {
    await act(async () => {
      button(root, "Refer a friend")?.props.onClick();
    });
  } finally {
    if (hadDocument) g.document = previousDocument;
    else Reflect.deleteProperty(g, "document");
    if (hadHTMLElement) g.HTMLElement = previousHTMLElement;
    else Reflect.deleteProperty(g, "HTMLElement");
  }
  expect(selectors).toEqual(['[data-testid="m1-plan-referral"]']);
  expect(target.scrollCalls).toEqual([{ block: "start" }]);
  expect(target.focusCalls).toEqual([{ preventScroll: true }]);
  root.unmount();
});
