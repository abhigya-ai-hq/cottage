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
  BillingPort,
  BillingPurchaseRequest,
  BillingPurchaseResult,
  BillingStoreOffer,
  BillingRazorpayOpenOptions,
  BillingRotateReferralResult,
  BillingSubscription
} from "@/ports/billing";
import { defaultBillingCurrency, formatBillingMoney } from "./billingFormat";
import { M1PlanPage } from "./M1PlanPage";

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

const PLANS: BillingOverview["plans"] = [
  {
    id: "free",
    name: "Free",
    tagline: "Try Cottage",
    models: ["GPT-OSS"],
    usageMultiplier: 1,
    prices: null
  },
  {
    id: "pro",
    name: "Pro",
    tagline: "For everyday work",
    models: ["GPT-OSS", "DeepSeek V4.1 Flash", "Gemma 4", "Inkling 2"],
    usageMultiplier: 20,
    prices: priceSet(2900, 29900)
  },
  {
    id: "max",
    name: "Max",
    tagline: "For power users",
    models: ["GPT-OSS", "DeepSeek V4.1 Flash", "Gemma 4", "Inkling 2", "Kimi K3.1 Pro", "GLM-5.3"],
    usageMultiplier: 80,
    prices: priceSet(9900, 99900)
  },
  {
    id: "ultra",
    name: "Ultra",
    tagline: "For maximum throughput",
    models: ["GPT-OSS", "DeepSeek V4.1 Flash", "Gemma 4", "Inkling 2", "Kimi K3.1 Pro", "GLM-5.3"],
    usageMultiplier: 240,
    prices: priceSet(19900, 199900)
  }
];

function overview(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return {
    plan: "free",
    subscription: null,
    usage: { state: "normal", resetsAt: null },
    plans: PLANS,
    canPurchase: true,
    manageProvider: null,
    manageUrl: null,
    ...overrides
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
    root = create(
      <M1PlanPage
        billing={port}
        initialCurrency="USD"
        navigate={() => {}}
        onBack={() => {}}
        {...props}
      />
    );
  });
  await flush();
  return root;
}

test("free plan renders the summary and all paid plans with prices, models, and tax lines", async () => {
  const { port } = fakePort();
  const root = await mount(port);
  const copy = allText(root);

  expect(copy).toContain("Current plan");
  expect(copy).toContain("Free");
  expect(root.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Free");
  expect(copy).toContain("Pro");
  expect(copy).toContain("For everyday work");
  expect(copy).toContain("Max");
  expect(copy).toContain("Ultra");
  expect(copy).toContain("GPT-OSS");
  expect(copy).toContain("DeepSeek V4.1 Flash");
  expect(copy).toContain("Inkling 2");
  expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe("$299");
  expect(copy).toContain("/year");
  expect(
    root.root.findByProps({ "data-testid": "m1-plan-original-price-pro" }).props.children
  ).toBe("$348");
  expect(root.root.findByProps({ "data-testid": "m1-plan-usage-pro" })).toBeDefined();
  expect(copy).toContain("20× more usage");
  expect(copy).toContain("All 6 models");
  expect(copy).toContain("Yearly billing");
  expect(copy).toContain("Plus applicable tax");
  expect(copy).toContain("Access starts after payment is confirmed.");
  expect(copy).not.toContain("2 months free");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-currency" })).toHaveLength(0);
  expect(button(root, "Choose Pro")).toBeDefined();
  expect(button(root, "Choose Max")).toBeDefined();
  expect(button(root, "Choose Ultra")).toBeDefined();
});

test("yearly is the default with a struck original price, and switching to monthly removes the discount", async () => {
  const { port } = fakePort();
  const root = await mount(port);

  expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe("$299");
  expect(
    root.root.findByProps({ "data-testid": "m1-plan-original-price-pro" }).props.children
  ).toBe("$348");
  expect(
    root.root.findByProps({ "data-testid": "m1-plan-original-price-pro" }).props.className
  ).toContain("line-through");
  const yearlyCopy = allText(root);
  expect(yearlyCopy).toContain("Original yearly price if billed monthly:");
  expect(yearlyCopy).toContain("/year");
  expect(yearlyCopy).toContain("Save 14%");
  expect(yearlyCopy).toContain("Equivalent to $25/month, billed yearly.");
  expect(yearlyCopy).toContain("Yearly billing");
  expect(yearlyCopy).not.toContain("2 months free");
  expect(yearlyCopy).toContain(
    "Billed yearly. Includes 12 monthly usage allowances, not all at once."
  );
  expect(yearlyCopy).toContain("Auto-renews each year.");

  const toggle = root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" });
  expect(text(toggle)).toBe("Switch to monthly");
  await act(async () => {
    toggle.props.onClick();
  });

  expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe("$29");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-original-price-pro" })).toHaveLength(0);
  const monthlyCopy = allText(root);
  expect(monthlyCopy).toContain("Monthly billing");
  expect(monthlyCopy).toContain("Billed monthly. Auto-renews each month.");
  expect(monthlyCopy).not.toContain("Save 14%");
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" }))).toBe(
    "Switch to yearly · Save up to 16%"
  );
});

test("INR billing is guessed for India and shows the GST breakup with struck yearly prices", async () => {
  const { port } = fakePort();
  const root = await mount(port, { initialCurrency: "INR" });

  expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe(
    "₹35,399"
  );
  expect(
    root.root.findByProps({ "data-testid": "m1-plan-original-price-pro" }).props.children
  ).toBe("₹42,468");
  const yearlyCopy = allText(root);
  expect(yearlyCopy).toContain("Includes 18% GST (₹29,999 + ₹5,400)");
  expect(yearlyCopy).toContain(
    "For large INR payments, your bank may ask you to approve each renewal."
  );
  expect(yearlyCopy).toContain("Save 16%");

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" }).props.onClick();
  });
  expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe(
    "₹3,539"
  );
  const monthlyCopy = allText(root);
  expect(monthlyCopy).toContain("Includes 18% GST (₹2,999 + ₹540)");
  expect(monthlyCopy).toContain("/month");
  expect(monthlyCopy).not.toContain("Save 16%");
});

test("default currency guesses INR from any India locale or time zone and USD elsewhere", () => {
  expect(defaultBillingCurrency("en-IN", "UTC")).toBe("INR");
  expect(defaultBillingCurrency("hi-IN", "UTC")).toBe("INR");
  expect(defaultBillingCurrency("en_US", "Asia/Kolkata")).toBe("INR");
  expect(defaultBillingCurrency("en-US", "Asia/Calcutta")).toBe("INR");
  expect(defaultBillingCurrency("en-US", "America/New_York")).toBe("USD");
  expect(defaultBillingCurrency("in", "UTC")).toBe("USD");
  expect(formatBillingMoney(353900, "INR")).toBe("₹3,539");
  expect(formatBillingMoney(29900, "USD")).toBe("$299");
});

test("checkout posts the chosen plan, cycle, and currency, disables while pending, and navigates to the returned URL", async () => {
  let resolveCheckout!: (result: BillingCheckoutResult) => void;
  const { port, requests } = fakePort({
    checkout: () =>
      new Promise<BillingCheckoutResult>((resolve) => {
        resolveCheckout = resolve;
      })
  });
  const navigated: string[] = [];
  const root = await mount(port, {
    initialCurrency: "INR",
    navigate: (url) => navigated.push(url)
  });

  await act(async () => {
    button(root, "Choose Max")?.props.onClick();
  });

  expect(requests).toEqual([{ plan: "max", cycle: "yearly", currency: "INR" }]);
  const pending = buttonContaining(root, "Opening checkout");
  expect(pending).toBeDefined();
  expect(pending?.props.disabled).toBe(true);
  expect(button(root, "Choose Pro")?.props.disabled).toBe(true);
  expect(root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" }).props.disabled).toBe(
    true
  );
  expect(navigated).toEqual([]);

  await act(async () => {
    resolveCheckout({ kind: "ok", checkoutUrl: "https://checkout.example.test/session/xyz" });
  });
  await flush();
  expect(navigated).toEqual(["https://checkout.example.test/session/xyz"]);
  expect(button(root, "Choose Max")).toBeDefined();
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
  const root = await mount(port);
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
  const root = await mount(port, { navigate: (url) => navigated.push(url) });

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
  const root = await mount(port, { navigate: (url) => navigated.push(url) });

  await act(async () => {
    button(root, "Choose Pro")?.props.onClick();
  });
  await flush();

  expect(checkoutRequests).toEqual([{ plan: "pro", cycle: "yearly", currency: "USD" }]);
  expect(modalOptions).toBeDefined();
  expect(modalOptions?.keyId).toBe("rzp_test_checkout_123");
  expect(modalOptions?.subscriptionId).toBe("sub_UF123abc");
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
  const root = await mount(port, { navigate: (url) => navigated.push(url) });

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
  const root = await mount(port, { navigate: (url) => navigated.push(url) });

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
  const root = await mount(port, { navigate: (url) => navigated.push(url) });

  await act(async () => {
    button(root, "Choose Pro")?.props.onClick();
  });
  await flush();

  expect(openOptions?.keyId).toBe("rzp_test_checkout_123");
  expect(openOptions?.subscriptionId).toBe("sub_UF123abc");
  expect(openOptions?.description).toBe("Pro plan, billed yearly");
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
  const root = await mount(port, { navigate: (url) => navigated.push(url) });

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
    const root = await mount(port, { navigate: (url) => navigated.push(url) });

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
  const root = await mount(port, { navigate: (url) => navigated.push(url) });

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
  const root = await mount(port);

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
  const root = await mount(port);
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
    const root = await mount(port);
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
    }).port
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
    }).port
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
    }).port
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
      }).port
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
  const normal = await mount(fakePort().port);
  expect(normal.root.findAllByProps({ "data-testid": "m1-plan-usage-low" })).toHaveLength(0);
  expect(normal.root.findAllByProps({ "data-testid": "m1-plan-usage-banner" })).toHaveLength(0);

  const low = await mount(
    fakePort({
      overview: overview({ usage: { state: "low", resetsAt: "2027-01-01T00:00:00.000Z" } })
    }).port
  );
  const lowText = text(low.root.findByProps({ "data-testid": "m1-plan-usage-low" }));
  expect(lowText).toContain("nearing this plan's usage limit");
  expect(lowText).toContain("Usage resets on Jan 1, 2027.");
  expect(lowText).not.toMatch(/[%$]|budget|cogs|credit/i);
  expect(low.root.findAllByProps({ "data-testid": "m1-plan-usage-banner" })).toHaveLength(0);

  const exhausted = await mount(
    fakePort({
      overview: overview({ usage: { state: "exhausted", resetsAt: "2027-01-01T00:00:00.000Z" } })
    }).port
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
    }).port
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
  const root = await mount(retryPort.port);
  expect(allText(root)).toContain("Couldn't load your plan.");
  expect(allText(root)).toContain("Check your connection and try again.");
  await act(async () => {
    button(root, "Retry")?.props.onClick();
  });
  await flush();
  expect(retryPort.overviewCalls()).toBe(2);
  expect(root.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Free");

  const signedOut = await mount(fakePort({ overview: { kind: "unauthenticated" } }).port);
  expect(allText(signedOut)).toContain("Sign in to see your plan");

  const unknownPort = fakePort({
    overviews: [{ kind: "unknown" }, { kind: "ok", overview: overview() }]
  });
  const unknown = await mount(unknownPort.port);
  expect(allText(unknown)).toContain("Couldn't load your plan right now.");
  await act(async () => {
    button(unknown, "Retry")?.props.onClick();
  });
  await flush();
  expect(unknown.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Free");

  const noPort = await mount(null);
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

test("native store platforms never show web checkout and show the store manage link when available", async () => {
  const android = await mount(fakePort().port, { storePlatform: "android" });
  const androidCopy = allText(android);
  expect(androidCopy).toContain("Current plan");
  expect(androidCopy).toContain("Purchases aren't available here");
  expect(androidCopy).toContain("Google Play");
  expect(buttons(android).some((node) => text(node).includes("Choose"))).toBe(false);
  expect(android.root.findAllByProps({ "data-testid": "m1-plan-cycle-toggle" })).toHaveLength(0);
  expect(android.root.findAllByProps({ "data-testid": "m1-plan-currency" })).toHaveLength(0);

  const iosSubscribed = await mount(
    fakePort({
      overview: overview({
        plan: "pro",
        subscription: subscription({ channel: "app_store" }),
        canPurchase: false,
        manageProvider: "app_store",
        manageUrl: "https://apps.apple.com/account/subscriptions"
      })
    }).port,
    { storePlatform: "ios" }
  );
  expect(allText(iosSubscribed)).toContain("Manage in App Store");
  expect(buttons(iosSubscribed).some((node) => text(node).includes("Choose"))).toBe(false);
});

test("no internal accounting strings are rendered; billing toggle and plan features fill the cards", async () => {
  const { port } = fakePort({
    overview: overview({
      usage: { state: "low", resetsAt: "2027-01-01T00:00:00.000Z" }
    })
  });
  const root = await mount(port);
  const copy = allText(root);
  expect(copy).not.toMatch(/cogs|budget|micros|internal|credit/i);
  expect(copy).not.toContain("--");

  const section = root.root.findByProps({ "data-testid": "m1-plan-section" });
  expect(section.props.className).toContain("flex-col");
  expect(section.props.className).toContain("gap-4");

  const cardGrid = root.root.findByProps({ "data-testid": "m1-plan-cards" });
  expect(cardGrid.props.className).toContain("grid-cols-1");
  expect(cardGrid.props.className).toContain("md:grid-cols-3");
  expect(root.root.findAllByType("article")).toHaveLength(3);

  expect(root.root.findAllByProps({ "data-testid": "m1-plan-cycle" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-currency" })).toHaveLength(0);
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-billing-summary" }))).toBe(
    "Yearly billing"
  );
  expect(
    root.root.findByProps({ "data-testid": "m1-plan-billing-summary" }).props["aria-live"]
  ).toBe("polite");
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" }))).toBe(
    "Switch to monthly"
  );
  expect(copy).toContain("20× more usage");
  expect(copy).toContain("80× more usage");
  expect(copy).toContain("240× more usage");
  expect(copy).toContain("240× the monthly usage allowance of Free.");
  expect(copy).toContain("4 models");
  expect(copy).toContain("All 6 models");

  const chooseButtons = buttons(root).filter((node) => text(node).includes("Choose"));
  expect(chooseButtons).toHaveLength(3);
  for (const choose of chooseButtons) {
    expect(choose.props.className).toContain("h-11");
    expect(choose.props.className).toContain("w-full");
  }
});

test("native iOS chooser shows store copy, no web prices or currency selector, and accessible plan CTAs", async () => {
  const { port, purchaseRequests } = fakePort({
    purchase: async () => ({ kind: "cancelled" })
  });
  const root = await mount(port, { storePlatform: "ios" });
  const copy = allText(root);

  expect(copy).toContain("Current plan");
  expect(copy).toContain("For everyday work");
  expect(copy).toContain("For power users");
  expect(copy).toContain("For maximum throughput");
  expect(copy).toContain("GPT-OSS");
  expect(copy).toContain("DeepSeek V4.1 Flash");
  expect(copy).toContain("Inkling 2");
  expect(copy).toContain("Price is shown in App Store before you confirm.");
  expect(copy).toContain(
    "Billed yearly through App Store. Includes 12 monthly usage allowances, not all at once. Auto-renews each year through App Store."
  );
  expect(copy).not.toContain("Purchases aren't available here");
  expect(copy).not.toContain("$");
  expect(copy).not.toMatch(/cogs|budget|micros|internal|credit|\bUSD\b|\bINR\b/i);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-price-pro" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-currency" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-card-pro" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-native-chooser" })).toHaveLength(1);
  expect(root.root.findAllByType("article")).toHaveLength(3);
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-billing-summary" }))).toBe(
    "Yearly billing"
  );

  const ctas = buttons(root).filter((node) => text(node).trim() === "Continue in App Store");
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
  for (const id of ["pro", "max", "ultra"]) {
    const card = root.root.findByProps({ "data-testid": `m1-plan-native-card-${id}` });
    expect(card.props.className).toContain("min-w-0");
  }
  expect(root.root.findByProps({ "data-testid": "m1-plan-cards" }).props.className).toContain(
    "grid-cols-1"
  );

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" }).props.onClick();
  });
  expect(allText(root)).toContain(
    "Billed monthly through App Store. Auto-renews each month through App Store."
  );
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" }))).toBe(
    "Switch to yearly"
  );
  expect(allText(root)).not.toContain("Save up to");
  expect(purchaseRequests).toEqual([]);
  expect(root.root.findAllByProps({ role: "status" }).map((node) => text(node))).toContain("");
});

test("native Android chooser uses Google Play copy and no web prices or currency selector", async () => {
  const { port } = fakePort({ purchase: async () => ({ kind: "cancelled" }) });
  const root = await mount(port, { storePlatform: "android" });
  const copy = allText(root);

  expect(copy).toContain("Price is shown in Google Play before you confirm.");
  expect(copy).toContain(
    "Billed yearly through Google Play. Includes 12 monthly usage allowances, not all at once. Auto-renews each year through Google Play."
  );
  expect(copy).not.toContain("Purchases aren't available here");
  expect(copy).not.toContain("$");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-currency" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-price-pro" })).toHaveLength(0);

  const ctas = buttons(root).filter((node) => text(node).trim() === "Continue in Google Play");
  expect(ctas.map((node) => node.props["aria-label"])).toEqual([
    "Continue in Google Play for Pro",
    "Continue in Google Play for Max",
    "Continue in Google Play for Ultra"
  ]);

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" }).props.onClick();
  });
  expect(allText(root)).toContain(
    "Billed monthly through Google Play. Auto-renews each month through Google Play."
  );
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
    const summary = root.root.findByProps({ "data-testid": "m1-plan-billing-summary" });
    const toggle = root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" });
    expect(text(summary)).toBe("Monthly billing");
    expect(text(toggle)).toBe("Switch to yearly");
    expect(toggle.props.disabled).toBe(true);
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
      toggle.props.onClick();
    });
    await flush();
    expect(text(summary)).toBe("Monthly billing");
    expect(text(toggle)).toBe("Switch to yearly");
    expect(toggle.props.disabled).toBe(true);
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
  const summary = root.root.findByProps({ "data-testid": "m1-plan-billing-summary" });
  const toggle = root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" });
  expect(text(summary)).toBe("Monthly billing");
  expect(toggle.props.disabled).toBe(false);

  await act(async () => {
    toggle.props.onClick();
  });
  expect(text(summary)).toBe("Yearly billing");
  expect(text(toggle)).toBe("Switch to monthly");
  expect(storeOfferRequests).toEqual([{ plan: "pro", cycle: "monthly" }]);

  await act(async () => {
    resolveOffer(localStoreOffer());
  });
  await flush();

  expect(text(summary)).toBe("Monthly billing");
  expect(text(toggle)).toBe("Switch to yearly");
  expect(toggle.props.disabled).toBe(true);
  expect(storeOfferRequests).toEqual([{ plan: "pro", cycle: "monthly" }]);
  const proCard = root.root.findByProps({ "data-testid": "m1-plan-native-card-pro" });
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-pill-pro" })).trim()).toBe(
    "Free trial"
  );
  expect(text(proCard)).toContain("Free trial, then $29.99 per month.");
  expect(allText(root)).not.toContain("$299.00");
  expect(allText(root)).not.toContain("per year");

  await act(async () => {
    toggle.props.onClick();
  });
  await flush();
  expect(text(summary)).toBe("Monthly billing");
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
  const root = await mount(port, { storePlatform: "android" });
  const proCard = () => root.root.findByProps({ "data-testid": "m1-plan-native-card-pro" });

  await act(async () => {
    buttonIn(proCard(), "Continue in Google Play")?.props.onClick();
  });

  expect(purchaseRequests).toEqual([{ plan: "pro", cycle: "yearly" }]);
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
  expect(root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" }).props.disabled).toBe(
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
  expect(root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" }).props.disabled).toBe(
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
  const root = await mount(port, { storePlatform: "ios" });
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
  expect(root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" }).props.disabled).toBe(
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
  const root = await mount(port, { storePlatform: "android" });

  await act(async () => {
    button(root, "Continue in Google Play")?.props.onClick();
  });
  await flush();

  expect(purchaseRequests).toEqual([{ plan: "pro", cycle: "yearly" }]);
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
  const root = await mount(port, { storePlatform: "ios" });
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
    const root = await mount(port, { storePlatform: "ios" });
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
  const root = await mount(thrown.port, { storePlatform: "android" });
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
  const root = await mount(port, { storePlatform: "ios" });

  expect(root.root.findByProps({ "data-testid": "m1-plan-status" }).props.children).toBe("Active");
  expect(allText(root)).toContain("Manage in App Store");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-native-chooser" })).toHaveLength(0);
  expect(buttons(root).some((node) => text(node).includes("Continue in"))).toBe(false);
});

test("an active subscription's currency wins over the device guess", async () => {
  const { port } = fakePort({
    overview: overview({
      plan: "pro",
      subscription: subscription({ currency: "INR" }),
      usage: { state: "normal", resetsAt: null }
    })
  });
  const root = await mount(port, { initialCurrency: "USD" });
  expect(root.root.findByProps({ "data-testid": "m1-plan-price-max" }).props.children).toBe(
    "₹35,399"
  );
  expect(allText(root)).not.toContain("$99");
});

test("plans without a server usage multiplier omit the usage block", async () => {
  const plans = PLANS.map((plan) => {
    if (plan.id !== "pro") return plan;
    const { usageMultiplier: _omit, ...rest } = plan;
    void _omit;
    return rest;
  });
  const { port } = fakePort({ overview: overview({ plans }) });
  const root = await mount(port);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-usage-pro" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-usage-max" })).toHaveLength(1);
});

test("paid subscribers see the current plan, the next plan recommended, and new models marked", async () => {
  const { port } = fakePort({
    overview: overview({
      plan: "pro",
      subscription: subscription(),
      usage: { state: "normal", resetsAt: null }
    })
  });
  const root = await mount(port);

  const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
  const maxCard = root.root.findByProps({ "data-testid": "m1-plan-card-max" });
  expect(text(proCard)).toContain("Current");
  expect(text(proCard)).toContain("Current plan");
  expect(buttonIn(proCard, "Current plan")?.props.disabled).toBe(true);
  expect(text(maxCard)).toContain("Recommended");
  expect(buttonIn(maxCard, "Upgrade to Max")).toBeDefined();
  expect(text(maxCard)).toContain("Inkling 2");
  expect(text(maxCard)).toContain("New");
  expect(button(root, "Upgrade to Ultra")).toBeDefined();

  expect(allText(root)).toContain("Equivalent to ₹2,950/month, billed yearly.");
  expect(allText(root)).toContain("Save 16%");
  expect(allText(root)).toContain("80× more usage");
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
    locale: "en-US",
    timeZone: "UTC",
    navigate: (url) => navigate.push(url)
  });

  expect(root.root.findByProps({ "data-testid": "m1-plan-pill-pro" }).props.children).toBe(
    "7 days free"
  );
  expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe("$29");
  expect(allText(root)).toContain("7 days free, then $29/month.");
  expect(allText(root)).not.toContain("Yearly billing");
  expect(allText(root)).toContain("Monthly billing");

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
  const checkbox = root.root.findByType("input");
  expect(checkbox.props.type).toBe("checkbox");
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
  const root = await mount(port, { locale: "en-US", timeZone: "UTC" });
  const copy = allText(root);
  expect(copy).not.toContain("Start 7-day Pro trial");
  expect(copy).not.toContain("7 days free");
  expect(copy).not.toContain("Your 7-day Pro trial is available.");
  expect(copy).not.toContain("I understand Pro continues");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-trial-disclosure" })).toHaveLength(0);
  expect(root.root.findAllByType("input")).toHaveLength(0);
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
  const root = await mount(port, { locale: "en-US", timeZone: "UTC" });
  const toggle = root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" });
  expect(text(toggle)).toBe("Switch to yearly · Save up to 16%");
  await act(async () => toggle.props.onClick());
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-cycle-toggle" }))).toBe(
    "Switch to monthly"
  );
  const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
  expect(root.root.findByProps({ "data-testid": "m1-plan-price-pro" }).props.children).toBe("$29");
  await act(async () => buttonIn(proCard, "Start 7-day Pro trial")?.props.onClick());
  const checkbox = root.root.findByType("input");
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
    const root = await mount(port, { locale: "en-US", timeZone: "UTC" });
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
  const input = root.root.findByType("input");
  await act(async () => {
    input.props.onChange({ target: { value: "  FRIEND-CODE-1234  " } });
  });
  await act(async () => {
    root.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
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
