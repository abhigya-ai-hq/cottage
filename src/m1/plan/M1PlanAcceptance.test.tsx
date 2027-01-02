import { afterEach, expect, spyOn, test } from "bun:test";
import { createRef, forwardRef, useImperativeHandle } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { BillingFetch } from "@/adapters/web/billing";
import { createWebBillingClient } from "@/adapters/web/billing";
import { M1AuthGate, type M1AuthGateProps } from "@/m1/M1AuthGate";
import {
  applyPendingReferral,
  captureReferralCodeFromUrl,
  pendingReferralCode
} from "@/m1/referral/attribution";
import type {
  BillingCheckoutRequest,
  BillingOverview,
  BillingPort,
  BillingRazorpayOpenOptions,
  BillingStoreOffer,
  BillingSubscription
} from "@/ports/billing";
import { M1PlanPage } from "./M1PlanPage";
import { useBillingOverview, type BillingOverviewController } from "./useBillingOverview";

const originalWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  pendingReferralCode.clear();
  (globalThis as { window?: unknown }).window = originalWindow;
});

function priceSet(monthly: number, yearly: number) {
  return {
    USD: { monthlyMinor: monthly, yearlyMinor: yearly, taxIncluded: false },
    INR: {
      monthlyMinor: Math.round(monthly * 122),
      yearlyMinor: Math.round(yearly * 118.4),
      baseMonthlyMinor: Math.round(monthly * 103.4),
      taxMonthlyMinor: Math.round(monthly * 18.6),
      baseYearlyMinor: Math.round(yearly * 100.3),
      taxYearlyMinor: Math.round(yearly * 18.1),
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

const TRIAL_ENDS = "2027-01-08T10:30:00.000Z";
const TRIAL_CHARGE = "2027-01-15T10:30:00.000Z";
const TRIAL_END_TEXT = "January 8, 2027 at 10:30 AM Coordinated Universal Time";
const TRIAL_CHARGE_TEXT = "January 15, 2027 at 10:30 AM Coordinated Universal Time";
const FRIEND_CODE = "FRIEND_INVITE_7K2M";
const REFERRER_CODE = "COTTAGE-FRIEND-8K2M";
const REFERRER_SHARE_PATH = `/refer/${REFERRER_CODE}`;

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
    currency: "USD",
    amountMinor: 2900,
    baseMinor: 2900,
    taxMinor: 0,
    taxIncluded: false,
    currentPeriodEnd: "2027-01-21T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    channel: "razorpay",
    trialEndsAt: null,
    ...overrides
  };
}

function trialSummary(
  overrides: Partial<NonNullable<BillingOverview["trial"]>> = {}
): NonNullable<BillingOverview["trial"]> {
  return {
    status: "available",
    eligible: true,
    days: 7,
    plan: "pro",
    consentVersion: "trial-2026-01",
    endsAt: TRIAL_ENDS,
    firstChargeAt: TRIAL_CHARGE,
    ...overrides
  };
}

function trialAvailableOverview(): BillingOverview {
  return overview({
    entitlementSource: "free",
    components: [
      { source: "free", plan: "free", state: "normal", resetsAt: "2027-02-01T00:00:00.000Z" }
    ],
    trial: trialSummary(),
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: true
    }
  });
}

function trialPendingOverview(): BillingOverview {
  return overview({
    entitlementSource: "free",
    components: [
      { source: "free", plan: "free", state: "normal", resetsAt: "2027-02-01T00:00:00.000Z" }
    ],
    trial: trialSummary({ status: "pending" }),
    pendingCheckout: {
      status: "pending",
      url: "https://checkout.example.test/trial-session",
      expiresAt: "2030-01-01T00:00:00.000Z"
    },
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: true
    }
  });
}

function trialTrialingOverview(): BillingOverview {
  return overview({
    plan: "pro",
    entitlementSource: "trial",
    trial: trialSummary({ status: "active" }),
    subscription: subscription({
      status: "trialing",
      currentPeriodEnd: TRIAL_ENDS,
      trialEndsAt: TRIAL_ENDS
    }),
    components: [{ source: "trial", plan: "pro", state: "normal", resetsAt: TRIAL_ENDS }],
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: true
    }
  });
}

function trialCanceledOverview(): BillingOverview {
  return overview({
    plan: "pro",
    entitlementSource: "trial",
    trial: trialSummary({
      status: "canceled",
      endsAt: TRIAL_ENDS,
      accessEndsAt: TRIAL_ENDS
    }),
    subscription: subscription({
      status: "trialing",
      currentPeriodEnd: TRIAL_ENDS,
      trialEndsAt: TRIAL_ENDS,
      cancelAtPeriodEnd: true
    }),
    components: [{ source: "trial", plan: "pro", state: "normal", resetsAt: TRIAL_ENDS }],
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: true
    }
  });
}

function trialEndedOverview(): BillingOverview {
  return overview({
    plan: "free",
    entitlementSource: "free",
    subscription: null,
    trial: trialSummary({ status: "expired", eligible: false }),
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: true
    }
  });
}

function trialExhaustedOverview(): BillingOverview {
  return overview({
    plan: "pro",
    entitlementSource: "trial",
    trial: trialSummary({ status: "active" }),
    subscription: subscription({
      status: "trialing",
      currentPeriodEnd: TRIAL_ENDS,
      trialEndsAt: TRIAL_ENDS
    }),
    usage: { state: "exhausted", resetsAt: TRIAL_ENDS },
    components: [{ source: "trial", plan: "pro", state: "exhausted", resetsAt: TRIAL_ENDS }],
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: true
    }
  });
}

function freeRewardOverview(): BillingOverview {
  return overview({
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
    },
    components: [
      {
        source: "reward",
        plan: "pro",
        state: "normal",
        resetsAt: "2027-01-16T09:30:00.000Z"
      }
    ],
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: true
    }
  });
}

function maxBankedOverview(): BillingOverview {
  return overview({
    plan: "max",
    billedPlan: "max",
    entitlementSource: "paid",
    subscription: subscription({
      plan: "max",
      amountMinor: 9900,
      baseMinor: 9900,
      currentPeriodEnd: "2027-02-08T10:30:00.000Z"
    }),
    components: [
      {
        source: "paid",
        plan: "max",
        state: "normal",
        resetsAt: "2027-02-08T10:30:00.000Z"
      }
    ],
    referral: {
      enabled: true,
      canClaim: false,
      code: REFERRER_CODE,
      sharePath: REFERRER_SHARE_PATH,
      rewards: [{ id: "reward_banked", days: 30, originalDays: 30, status: "banked" }],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    },
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: true
    }
  });
}

function failedConversionOverview(): BillingOverview {
  return overview({
    plan: "pro",
    billedPlan: "pro",
    entitlementSource: "paid",
    subscription: subscription({
      plan: "pro",
      status: "past_due",
      amountMinor: 2900,
      baseMinor: 2900,
      currentPeriodEnd: "2027-01-09T08:00:00.000Z"
    }),
    notices: [
      { id: "payment_failed_1", kind: "payment_failed", dueAt: "2027-01-09T08:00:00.000Z" }
    ],
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: true
    },
    manageUrl: "https://manage.example.test/billing",
    supportUrl: null
  });
}

function phoneOverview(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return overview({
    referral: {
      enabled: true,
      canClaim: true,
      code: REFERRER_CODE,
      sharePath: REFERRER_SHARE_PATH,
      rewards: [],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    },
    capabilities: {
      trial: { web: true, desktop: true, phone: true },
      referralAcquisition: true
    },
    ...overrides
  });
}

function localStoreOffer(overrides: Partial<BillingStoreOffer> = {}): BillingStoreOffer {
  return {
    productId: "ai.cottage.app.pro.monthly",
    eligibleForTrial: true,
    localizedPrice: "$29.99",
    localizedPeriod: "month",
    title: "Pro Monthly",
    ...overrides
  };
}

type FixtureReply = { readonly status?: number; readonly body: unknown } | "network";
type FixtureHandler = (body: unknown) => FixtureReply | Promise<FixtureReply>;

interface FixtureCall {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

interface FixtureBackend {
  readonly client: BillingPort;
  readonly calls: readonly FixtureCall[];
  callsFor(path: string): FixtureCall[];
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function fixtureBackend(routes: {
  readonly overview: FixtureHandler;
  readonly checkout?: FixtureHandler;
  readonly cancel?: FixtureHandler;
  readonly claim?: FixtureHandler;
}): FixtureBackend {
  const calls: FixtureCall[] = [];
  const fetch: BillingFetch = async (input, init) => {
    const path = new URL(input, "https://cottage.test").pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown = null;
    if (typeof init?.body === "string" && init.body !== "") {
      body = JSON.parse(init.body) as unknown;
    }
    calls.push({ method, path, body });

    const route =
      path === "/api/billing/overview"
        ? routes.overview
        : path === "/api/billing/checkout"
          ? routes.checkout
          : path === "/api/billing/cancel"
            ? routes.cancel
            : path === "/api/billing/referrals/claim"
              ? routes.claim
              : undefined;
    if (route === undefined) return jsonResponse({ error: "not_found" }, 404);
    const reply = await route(body);
    if (reply === "network") throw new TypeError("fixture network offline");
    return jsonResponse(reply.body, reply.status ?? 200);
  };
  const client = createWebBillingClient({ fetch });
  return {
    client,
    calls,
    callsFor: (path) => calls.filter((call) => call.path === path)
  };
}

function portWith(backend: FixtureBackend, extras: Partial<BillingPort> = {}): BillingPort {
  return { ...backend.client, ...extras };
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

function allText(root: ReactTestRenderer): string {
  return text(root.root);
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root
    .findAllByType("button")
    .find((node) => text(node).trim() === label || node.props["aria-label"] === label);
}

function buttonIn(node: ReactTestInstance, label: string): ReactTestInstance | undefined {
  return node
    .findAllByType("button")
    .find((child) => text(child).trim() === label || child.props["aria-label"] === label);
}

function inputById(root: ReactTestRenderer, id: string): ReactTestInstance | undefined {
  return root.root.findAllByType("input").find((node) => node.props.id === id);
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.resolve();
  });
}

async function mountPlan(
  port: BillingPort,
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
        locale="en-US"
        timeZone="UTC"
        {...props}
      />
    );
  });
  await flush();
  return root;
}

function makeHarness(port: BillingPort) {
  const handle = createRef<{ readonly controller: BillingOverviewController }>();
  let root!: ReactTestRenderer;
  const Harness = forwardRef<{ readonly controller: BillingOverviewController }>(
    function HarnessBody(_props, ref) {
      const controller = useBillingOverview(port);
      useImperativeHandle(ref, () => ({ controller }), [controller]);
      return (
        <M1PlanPage
          billing={port}
          controller={controller}
          initialCurrency="USD"
          navigate={() => {}}
          onBack={() => {}}
          locale="en-US"
          timeZone="UTC"
        />
      );
    }
  );
  return {
    mount: async () => {
      await act(async () => {
        root = create(<Harness ref={handle} />);
      });
      await flush();
      return root;
    },
    controller: () => handle.current?.controller,
    root: () => root
  };
}

const authBaseProps: M1AuthGateProps = {
  status: "signed-out",
  message: null,
  pendingEmail: null,
  onSignIn: async () => {},
  onSignUp: async () => {},
  onResend: async () => {},
  onSignOut: () => {},
  onRetry: () => {}
};

async function goToPassword(tree: ReactTestRenderer, email = "friend@example.test"): Promise<void> {
  await act(async () => {
    tree.root
      .findAllByType("input")
      .find((node) => node.props.id === "m1-auth-email")
      ?.props.onChange({ target: { value: email } });
  });
  await act(async () => {
    tree.root
      .findByProps({ "data-testid": "m1-auth-form" })
      .props.onSubmit({ preventDefault() {} });
  });
}

async function submitAuthForm(tree: ReactTestRenderer): Promise<void> {
  await act(async () => {
    tree.root
      .findByProps({ "data-testid": "m1-auth-form" })
      .props.onSubmit({ preventDefault() {} });
    await Promise.resolve();
  });
}

test("referral landing handoff keeps the code in memory through sign-in, claims it once, and unlocks Pro reward access", async () => {
  const locationState: { href: string; pathname: string; search: string; hash: string } = {
    href: `https://app.cottage.test/?ref=${FRIEND_CODE}&utm=share#top`,
    pathname: "/",
    search: `?ref=${FRIEND_CODE}&utm=share`,
    hash: "#top"
  };
  const replaced: unknown[][] = [];
  Reflect.set(globalThis, "window", {
    location: locationState,
    history: {
      state: { from: "test" },
      replaceState: (...args: unknown[]) => {
        replaced.push(args);
        if (typeof args[2] === "string") {
          locationState.href = new URL(args[2], "https://app.cottage.test").href;
        }
      }
    },
    localStorage: {
      setItem: () => {
        throw new Error("referral code must not touch localStorage");
      }
    },
    sessionStorage: {
      setItem: () => {
        throw new Error("referral code must not touch sessionStorage");
      }
    }
  });

  const consoleSpies = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {})
  ];

  let claimed = false;
  let signedIn = 0;
  const navigate: string[] = [];
  const backend = fixtureBackend({
    overview: () => ({ body: claimed ? freeRewardOverview() : overview() }),
    claim: (body) => {
      const code = (body as { readonly code?: string } | null)?.code;
      if (code === FRIEND_CODE) claimed = true;
      return { body: { status: claimed ? "applied" : "not_applied" } };
    },
    checkout: () => ({
      body: { checkoutUrl: "https://checkout.example.test/reward-subscribe" }
    })
  });
  const port = portWith(backend);

  let gate!: ReactTestRenderer;
  let plan!: ReactTestRenderer;
  try {
    const captured = captureReferralCodeFromUrl(
      locationState.search,
      locationState.pathname,
      locationState.hash
    );
    expect(captured).toBe(FRIEND_CODE);
    expect(pendingReferralCode.peek()).toBe(FRIEND_CODE);
    expect(replaced).toHaveLength(1);
    expect(replaced[0]?.[2]).toBe("/?utm=share#top");

    await act(async () => {
      gate = create(
        <M1AuthGate
          {...authBaseProps}
          capturedReferralCode={captured}
          onSignIn={async () => {
            signedIn += 1;
          }}
        />
      );
    });
    expect(inputById(gate, "m1-auth-referral-code")?.props.value).toBe(FRIEND_CODE);

    await goToPassword(gate);
    await act(async () => {
      inputById(gate, "m1-auth-password")?.props.onChange({
        target: { value: "a long enough password" }
      });
    });
    await submitAuthForm(gate);
    await flush();

    expect(signedIn).toBe(1);
    expect(pendingReferralCode.peek()).toBe(FRIEND_CODE);
    expect(allText(gate)).not.toContain("storage");
    await act(async () => gate.unmount());

    const outcome = await applyPendingReferral(port);
    expect(outcome).toEqual({ kind: "applied" });
    expect(pendingReferralCode.peek()).toBeNull();
    expect(backend.callsFor("/api/billing/referrals/claim")).toEqual([
      { method: "POST", path: "/api/billing/referrals/claim", body: { code: FRIEND_CODE } }
    ]);

    plan = await mountPlan(port, { navigate: (url) => navigate.push(url) });
    expect(text(plan.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe(
      "Pro from referral"
    );
    const copy = allText(plan);
    expect(copy).toContain("15 Pro days active");
    expect(copy).toContain("When this ends, you return to Free.");
    expect(copy).not.toContain(FRIEND_CODE);

    const proCard = plan.root.findByProps({ "data-testid": "m1-plan-card-pro" });
    expect(text(proCard)).toContain("DeepSeek V4.1 Flash");
    expect(text(proCard)).toContain("Gemma 4");
    expect(text(proCard)).toContain(
      "You have Pro from a referral. Subscribe to keep Pro after it ends."
    );
    const choose = buttonIn(proCard, "Choose Pro");
    expect(choose?.props.disabled).toBe(false);
    await act(async () => choose?.props.onClick());
    await flush();

    const checkoutCalls = backend.callsFor("/api/billing/checkout");
    expect(checkoutCalls).toHaveLength(1);
    expect(checkoutCalls[0]?.body).toEqual({
      plan: "pro",
      cycle: "monthly",
      currency: "USD"
    });
    expect(navigate).toEqual(["https://checkout.example.test/reward-subscribe"]);

    expect(backend.calls.every((call) => call.path.startsWith("/api/billing/"))).toBe(true);
    for (const call of backend.calls) {
      if (call.path !== "/api/billing/referrals/claim") {
        expect(JSON.stringify(call)).not.toContain(FRIEND_CODE);
      }
      expect(call.path).not.toContain("http");
    }
    for (const spy of consoleSpies) {
      expect(spy.mock.calls.flat().join(" ")).not.toContain(FRIEND_CODE);
    }
  } finally {
    if (gate !== undefined) await act(async () => gate.unmount());
    if (plan !== undefined) await act(async () => plan.unmount());
    for (const spy of consoleSpies) spy.mockRestore();
  }
});

test("trial journey covers consent, offer checkout, pending, active trial, cancel with retained access, then Free with no duplicate charge", async () => {
  let phase: "available" | "pending" | "trialing" | "canceled" | "ended" = "available";
  let cancelCalls = 0;
  const received: BillingCheckoutRequest[] = [];
  const backend = fixtureBackend({
    overview: () => {
      switch (phase) {
        case "available":
          return { body: trialAvailableOverview() };
        case "pending":
          return { body: trialPendingOverview() };
        case "trialing":
          return { body: trialTrialingOverview() };
        case "canceled":
          return { body: trialCanceledOverview() };
        case "ended":
          return { body: trialEndedOverview() };
      }
    },
    checkout: (body) => {
      received.push(body as BillingCheckoutRequest);
      phase = "pending";
      return {
        body: {
          checkoutUrl: "https://checkout.example.test/trial",
          razorpay: { keyId: "rzp_fixture_key", subscriptionId: "sub_fixture_trial" }
        }
      };
    },
    cancel: () => {
      cancelCalls += 1;
      phase = "canceled";
      return { body: { status: "pending" } };
    }
  });
  let modalOptions: BillingRazorpayOpenOptions | undefined;
  const navigate: string[] = [];
  const port = portWith(backend, {
    openRazorpayCheckout: async (options) => {
      modalOptions = options;
      return true;
    }
  });

  let activeRoot!: ReactTestRenderer;
  let endedRoot!: ReactTestRenderer;
  try {
    const availableRoot = await mountPlan(port, { navigate: (url) => navigate.push(url) });
    const proCard = availableRoot.root.findByProps({ "data-testid": "m1-plan-card-pro" });
    expect(
      availableRoot.root.findByProps({ "data-testid": "m1-plan-pill-pro" }).props.children
    ).toBe("7 days free");
    expect(buttonIn(proCard, "Start 7-day Pro trial")?.props.disabled).toBe(false);
    expect(backend.callsFor("/api/billing/checkout")).toHaveLength(0);

    await act(async () => buttonIn(proCard, "Start 7-day Pro trial")?.props.onClick());
    expect(
      availableRoot.root.findByProps({ "data-testid": "m1-plan-trial-disclosure" })
    ).toBeDefined();
    const checkbox = availableRoot.root.findByType("input");
    expect(checkbox.props.type).toBe("checkbox");
    expect(checkbox.props.checked).toBe(false);
    const disabledCta = buttonIn(proCard, "Start 7-day Pro trial");
    expect(disabledCta?.props.disabled).toBe(true);
    await act(async () => disabledCta?.props.onClick());
    await flush();
    expect(backend.callsFor("/api/billing/checkout")).toHaveLength(0);

    await act(async () => checkbox.props.onChange({ target: { checked: true } }));
    const enabledCta = buttonIn(proCard, "Start 7-day Pro trial");
    expect(enabledCta?.props.disabled).toBe(false);
    await act(async () => enabledCta?.props.onClick());
    await flush();

    expect(received).toEqual([
      {
        plan: "pro",
        cycle: "monthly",
        currency: "USD",
        offerId: "pro_monthly_trial",
        trialConsentVersion: "trial-2026-01"
      }
    ]);
    expect(modalOptions?.keyId).toBe("rzp_fixture_key");
    expect(modalOptions?.subscriptionId).toBe("sub_fixture_trial");
    expect(navigate).toEqual([]);
    expect(backend.callsFor("/api/billing/checkout")).toHaveLength(1);

    await act(async () => {
      modalOptions?.onSuccess();
      await Promise.resolve();
    });
    await flush();

    expect(
      text(availableRoot.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()
    ).toBe("Confirming your trial");
    expect(allText(availableRoot)).toContain(
      "Finish the secure checkout window. If you closed it, try again. You have not been charged."
    );
    const pendingCard = availableRoot.root.findByProps({ "data-testid": "m1-plan-card-pro" });
    expect(buttonIn(pendingCard, "Confirming your trial")?.props.disabled).toBe(true);
    expect(backend.callsFor("/api/billing/checkout")).toHaveLength(1);
    await act(async () => availableRoot.unmount());

    phase = "trialing";
    activeRoot = await mountPlan(port, { navigate: (url) => navigate.push(url) });
    expect(text(activeRoot.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe(
      "Pro trial"
    );
    expect(allText(activeRoot)).toContain(
      `Your trial ends ${TRIAL_END_TEXT}. Then Pro continues at $29/month unless you cancel.`
    );
    const activeCard = activeRoot.root.findByProps({ "data-testid": "m1-plan-card-pro" });
    expect(text(activeCard)).toContain("Current plan");
    expect(buttonIn(activeCard, "Start 7-day Pro trial")).toBeUndefined();
    expect(buttonIn(activeCard, "Choose Pro")).toBeUndefined();
    const cancelTrigger = buttonIn(activeRoot.root, "Cancel auto-renew");
    expect(cancelTrigger?.props.disabled).toBe(false);
    expect(backend.callsFor("/api/billing/checkout")).toHaveLength(1);

    await act(async () => cancelTrigger?.props.onClick());
    const dialog = activeRoot.root.findByProps({ "data-testid": "m1-plan-cancel-sheet" });
    expect(text(dialog)).toContain("Cancel Pro trial?");
    expect(text(dialog)).toContain(`You keep Pro until ${TRIAL_END_TEXT}.`);
    expect(text(dialog)).toContain(`You will not be charged on ${TRIAL_CHARGE_TEXT}.`);
    await act(async () => buttonIn(dialog, "Cancel auto-renew")?.props.onClick());
    await flush();
    await flush();

    expect(cancelCalls).toBe(1);
    expect(backend.callsFor("/api/billing/cancel")[0]?.body).toEqual({});
    expect(backend.callsFor("/api/billing/checkout")).toHaveLength(1);
    expect(activeRoot.root.findAllByProps({ "data-testid": "m1-plan-cancel-sheet" })).toHaveLength(
      0
    );
    expect(allText(activeRoot)).toContain(
      `Pro trial ends ${TRIAL_END_TEXT}. You will not be charged. You keep Pro until then.`
    );
    expect(text(activeRoot.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe(
      "Pro trial"
    );
    const canceledCard = activeRoot.root.findByProps({ "data-testid": "m1-plan-card-pro" });
    expect(buttonIn(canceledCard, "Current plan")?.props.disabled).toBe(true);
    expect(buttonIn(activeRoot.root, "Cancel auto-renew")).toBeUndefined();
    await act(async () => activeRoot.unmount());

    phase = "ended";
    endedRoot = await mountPlan(port, { navigate: (url) => navigate.push(url) });
    expect(text(endedRoot.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe(
      "Free"
    );
    expect(allText(endedRoot)).not.toContain("You keep Pro until then.");
    expect(buttonIn(endedRoot.root, "Cancel auto-renew")).toBeUndefined();
    const endedCard = endedRoot.root.findByProps({ "data-testid": "m1-plan-card-pro" });
    expect(buttonIn(endedCard, "Choose Pro")?.props.disabled).toBe(false);
    expect(backend.callsFor("/api/billing/checkout")).toHaveLength(1);
    expect(cancelCalls).toBe(1);
    expect(received).toHaveLength(1);
    await act(async () => endedRoot.unmount());
  } finally {
    if (activeRoot !== undefined) await act(async () => activeRoot.unmount());
    if (endedRoot !== undefined) await act(async () => endedRoot.unmount());
  }
});

test("exhausted trial opens normal Pro checkout without a trial offer", async () => {
  const navigate: string[] = [];
  const backend = fixtureBackend({
    overview: () => ({ body: trialExhaustedOverview() }),
    checkout: () => ({ body: { checkoutUrl: "https://checkout.example.test/pro-paid" } })
  });
  const root = await mountPlan(portWith(backend), { navigate: (url) => navigate.push(url) });
  try {
    expect(allText(root)).toContain("You've used your trial allowance.");
    expect(button(root, "Continue with Pro")).toBeDefined();
    const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
    const continuePro = buttonIn(proCard, "Continue with Pro");
    expect(continuePro?.props.disabled).toBe(false);
    await act(async () => continuePro?.props.onClick());
    await flush();

    const requests = backend.callsFor("/api/billing/checkout");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toEqual({ plan: "pro", cycle: "monthly", currency: "USD" });
    expect(Object.keys(requests[0]?.body as object).sort()).toEqual(["currency", "cycle", "plan"]);
    expect(navigate).toEqual(["https://checkout.example.test/pro-paid"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("failed trial conversion shows payment recovery without claiming the plan is active", async () => {
  const navigate: string[] = [];
  const backend = fixtureBackend({
    overview: () => ({ body: failedConversionOverview() })
  });
  const root = await mountPlan(portWith(backend), { navigate: (url) => navigate.push(url) });
  try {
    expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe(
      "Pro"
    );
    const copy = allText(root);
    expect(copy).toContain("We couldn't renew Pro");
    expect(copy).toContain(
      "Your payment on January 9, 2027 at 8:00 AM Coordinated Universal Time didn't go through. Update your payment method to keep Pro."
    );
    expect(copy).not.toMatch(/\bActive\b/);
    expect(copy).not.toContain("Your Pro trial is active.");
    expect(copy).not.toContain("Payment received.");
    expect(root.root.findAllByProps({ "data-testid": "m1-plan-status" })).toHaveLength(0);

    await act(async () => button(root, "Update payment method")?.props.onClick());
    await flush();
    expect(navigate).toEqual(["https://manage.example.test/billing"]);
    expect(backend.callsFor("/api/billing/checkout")).toHaveLength(0);
    expect(backend.callsFor("/api/billing/cancel")).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
  }
});

test("banked 30-day reward stays outside Max allowance while purchase and upgrade stay enabled", async () => {
  const navigate: string[] = [];
  const backend = fixtureBackend({
    overview: () => ({ body: maxBankedOverview() }),
    checkout: () => ({ body: { checkoutUrl: "https://checkout.example.test/pro-switch" } })
  });
  const root = await mountPlan(portWith(backend), { navigate: (url) => navigate.push(url) });
  try {
    expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe(
      "Max"
    );
    const copy = allText(root);
    expect(copy).toContain("30 Pro days saved");
    expect(copy).toContain("Starts after your current plan ends.");

    const allowanceRows = root.root.findAllByProps({ "data-testid": "m1-plan-allowance-row" });
    expect(allowanceRows).toHaveLength(1);
    expect(text(allowanceRows[0])).toContain("Max allowance");
    expect(text(allowanceRows[0])).not.toContain("Pro allowance");
    expect(text(allowanceRows[0])).not.toContain("Pro days");
    expect(text(root.root.findByProps({ "data-testid": "m1-plan-allowance" }))).not.toContain(
      "30 Pro days"
    );

    const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
    const ultraCard = root.root.findByProps({ "data-testid": "m1-plan-card-ultra" });
    const switchPro = buttonIn(proCard, "Switch to Pro");
    expect(switchPro?.props.disabled).toBe(false);
    expect(buttonIn(ultraCard, "Upgrade to Ultra")?.props.disabled).toBe(false);

    await act(async () => switchPro?.props.onClick());
    await flush();
    const requests = backend.callsFor("/api/billing/checkout");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toEqual({ plan: "pro", cycle: "monthly", currency: "USD" });
    expect(navigate).toEqual(["https://checkout.example.test/pro-switch"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("phone store surface shows trial terms only from eligible local store metadata and hides referral and web purchase paths", async () => {
  const storeOfferRequests: { plan: string; cycle: string }[] = [];
  const purchases: { plan: string; cycle: string }[] = [];
  const backend = fixtureBackend({
    overview: () => ({ body: phoneOverview({ trial: trialSummary() }) })
  });

  let eligibleRoot: ReactTestRenderer | undefined;
  try {
    const eligiblePort = portWith(backend, {
      getStoreOffer: async (plan, cycle) => {
        storeOfferRequests.push({ plan, cycle });
        return localStoreOffer();
      },
      purchase: async (request) => {
        purchases.push({ plan: request.plan, cycle: request.cycle });
        return { kind: "cancelled" };
      }
    });
    eligibleRoot = await mountPlan(eligiblePort, { storePlatform: "ios" });
    await flush();

    expect(storeOfferRequests).toEqual([{ plan: "pro", cycle: "monthly" }]);
    const nativePro = eligibleRoot.root.findByProps({
      "data-testid": "m1-plan-native-card-pro"
    });
    expect(text(eligibleRoot.root.findByProps({ "data-testid": "m1-plan-pill-pro" })).trim()).toBe(
      "Free trial"
    );
    const trialTerms = eligibleRoot.root.findByProps({
      "data-testid": "m1-plan-store-trial-pro"
    });
    expect(text(trialTerms)).toContain("Free trial, then $29.99 per month.");
    expect(text(trialTerms)).toContain("Billed monthly through App Store.");

    const eligibleCopy = allText(eligibleRoot);
    expect(eligibleCopy).not.toContain(REFERRER_CODE);
    expect(eligibleCopy).not.toContain(REFERRER_SHARE_PATH);
    expect(eligibleCopy).not.toContain("Refer a friend");
    expect(eligibleRoot.root.findAllByProps({ "data-testid": "m1-plan-referral" })).toHaveLength(0);
    expect(eligibleRoot.root.findAllByProps({ "data-testid": "m1-plan-chooser" })).toHaveLength(0);
    expect(eligibleRoot.root.findAllByProps({ "data-testid": "m1-plan-card-pro" })).toHaveLength(0);
    expect(eligibleCopy).not.toContain("Choose Pro");
    expect(eligibleCopy).not.toContain("Start 7-day Pro trial");
    expect(eligibleCopy).not.toContain("https://");
    for (const anchor of eligibleRoot.root.findAllByType("a")) {
      expect(String(anchor.props.href ?? "")).not.toContain("billing/checkout");
    }

    const continueStore = buttonIn(nativePro, "Continue in App Store");
    expect(continueStore?.props.disabled).toBe(false);
    await act(async () => continueStore?.props.onClick());
    await flush();
    expect(purchases).toEqual([{ plan: "pro", cycle: "monthly" }]);
    expect(backend.callsFor("/api/billing/checkout")).toHaveLength(0);
    expect(backend.callsFor("/api/billing/cancel")).toHaveLength(0);
    expect(backend.callsFor("/api/billing/referrals/claim")).toHaveLength(0);
    await act(async () => eligibleRoot?.unmount());
    eligibleRoot = undefined;

    storeOfferRequests.length = 0;
    const ineligiblePort = portWith(backend, {
      getStoreOffer: async (plan, cycle) => {
        storeOfferRequests.push({ plan, cycle });
        return localStoreOffer({
          eligibleForTrial: false,
          localizedPrice: "STORE-PRICE-49",
          localizedPeriod: "STORE-PERIOD"
        });
      },
      purchase: async (request) => {
        purchases.push({ plan: request.plan, cycle: request.cycle });
        return { kind: "cancelled" };
      }
    });
    const ineligibleRoot = await mountPlan(ineligiblePort, { storePlatform: "android" });
    try {
      await flush();
      expect(storeOfferRequests).toEqual([{ plan: "pro", cycle: "monthly" }]);
      const ineligibleCopy = allText(ineligibleRoot);
      expect(ineligibleCopy).not.toContain("Free trial");
      expect(ineligibleCopy).not.toContain("STORE-PRICE");
      expect(ineligibleCopy).not.toContain("STORE-PERIOD");
      expect(
        ineligibleRoot.root.findAllByProps({ "data-testid": "m1-plan-store-trial-pro" })
      ).toHaveLength(0);
      expect(
        ineligibleRoot.root.findAllByProps({ "data-testid": "m1-plan-native-card-pro" })
      ).toHaveLength(1);
      expect(button(ineligibleRoot, "Continue in Google Play for Pro")).toBeDefined();
      expect(ineligibleCopy).not.toContain(REFERRER_CODE);
      expect(ineligibleCopy).not.toContain(REFERRER_SHARE_PATH);
      expect(ineligibleCopy).not.toContain("Refer a friend");
      expect(
        ineligibleRoot.root.findAllByProps({ "data-testid": "m1-plan-referral" })
      ).toHaveLength(0);
      expect(ineligibleRoot.root.findAllByProps({ "data-testid": "m1-plan-chooser" })).toHaveLength(
        0
      );
      expect(ineligibleCopy).not.toContain("https://");
      expect(backend.callsFor("/api/billing/checkout")).toHaveLength(0);
    } finally {
      await act(async () => ineligibleRoot.unmount());
    }
  } finally {
    const mountedEligible = eligibleRoot;
    if (mountedEligible !== undefined) await act(async () => mountedEligible.unmount());
  }
});

test("offline overview keeps the unavailable retry state and never leaves a stale plan CTA", async () => {
  let offline = true;
  const backend = fixtureBackend({
    overview: () => (offline ? "network" : { body: trialAvailableOverview() })
  });
  const harness = makeHarness(portWith(backend));
  const root = await harness.mount();
  try {
    expect(allText(root)).toContain("Couldn't load your plan.");
    expect(allText(root)).toContain("Check your connection and try again.");
    expect(button(root, "Retry")).toBeDefined();
    expect(allText(root)).not.toContain("Start 7-day Pro trial");
    expect(allText(root)).not.toContain("Choose Pro");
    expect(backend.callsFor("/api/billing/overview")).toHaveLength(1);

    offline = false;
    await act(async () => button(root, "Retry")?.props.onClick());
    await flush();
    expect(allText(root)).toContain("7 days free");
    expect(button(root, "Start 7-day Pro trial")).toBeDefined();
    expect(backend.callsFor("/api/billing/overview")).toHaveLength(2);

    offline = true;
    await act(async () => {
      await harness.controller()?.refresh();
    });
    await flush();
    expect(allText(root)).toContain("Couldn't load your plan.");
    expect(button(root, "Retry")).toBeDefined();
    expect(allText(root)).not.toContain("Start 7-day Pro trial");
    expect(allText(root)).not.toContain("Choose Pro");
    expect(allText(root)).not.toContain("7 days free");
    expect(backend.callsFor("/api/billing/overview")).toHaveLength(3);

    offline = false;
    await act(async () => button(root, "Retry")?.props.onClick());
    await flush();
    expect(button(root, "Start 7-day Pro trial")).toBeDefined();
    expect(backend.callsFor("/api/billing/overview")).toHaveLength(4);
  } finally {
    await act(async () => root.unmount());
  }
});

test("checkout network failure keeps the consent state for retry and checkout dismissal states no charge", async () => {
  let checkoutAttempt = 0;
  const backend = fixtureBackend({
    overview: () => ({ body: trialAvailableOverview() }),
    checkout: () => {
      checkoutAttempt += 1;
      if (checkoutAttempt === 1) return "network";
      return {
        body: {
          checkoutUrl: "https://checkout.example.test/trial",
          razorpay: { keyId: "rzp_fixture_key", subscriptionId: "sub_fixture_trial" }
        }
      };
    }
  });
  let modalOptions: BillingRazorpayOpenOptions | undefined;
  const port = portWith(backend, {
    openRazorpayCheckout: async (options) => {
      modalOptions = options;
      return true;
    }
  });
  const root = await mountPlan(port);
  try {
    const proCard = root.root.findByProps({ "data-testid": "m1-plan-card-pro" });
    await act(async () => buttonIn(proCard, "Start 7-day Pro trial")?.props.onClick());
    const checkbox = root.root.findByType("input");
    await act(async () => checkbox.props.onChange({ target: { checked: true } }));
    await act(async () => buttonIn(proCard, "Start 7-day Pro trial")?.props.onClick());
    await flush();

    expect(backend.callsFor("/api/billing/checkout")).toHaveLength(1);
    expect(allText(root)).toContain("Couldn't start checkout. Try again.");
    expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe(
      "Free"
    );
    expect(root.root.findByProps({ "data-testid": "m1-plan-trial-disclosure" })).toBeDefined();
    expect(root.root.findByType("input").props.checked).toBe(true);
    const retry = buttonIn(proCard, "Start 7-day Pro trial");
    expect(retry?.props.disabled).toBe(false);

    await act(async () => retry?.props.onClick());
    await flush();
    expect(backend.callsFor("/api/billing/checkout")).toHaveLength(2);
    expect(modalOptions).toBeDefined();
    expect(root.root.findByProps({ "data-testid": "m1-plan-checkout-status" })).toBeDefined();

    await act(async () => {
      modalOptions?.onDismiss();
      await Promise.resolve();
    });
    await flush();
    expect(text(root.root.findByProps({ "data-testid": "m1-plan-checkout-status" })).trim()).toBe(
      "Checkout closed. You have not been charged."
    );
    expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe(
      "Free"
    );
    expect(backend.callsFor("/api/billing/checkout")).toHaveLength(2);
    const afterDismiss = buttonIn(proCard, "Start 7-day Pro trial");
    expect(afterDismiss?.props.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});
