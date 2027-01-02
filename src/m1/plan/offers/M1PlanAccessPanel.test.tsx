import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type {
  BillingOverview,
  BillingPlan,
  BillingReferralSummary,
  BillingRewardSummary,
  BillingSubscription,
  BillingTrialSummary
} from "@/ports/billing";
import { M1PlanAccessPanel } from "./M1PlanAccessPanel";

const OPTIONS = { locale: "en-US", timeZone: "UTC" } as const;
const END = "2027-01-08T10:30:00.000Z";
const RENEW = "2027-02-08T10:30:00.000Z";
const END_TEXT = "January 8, 2027 at 10:30 AM Coordinated Universal Time";
const RENEW_TEXT = "February 8, 2027 at 10:30 AM Coordinated Universal Time";

const PRO_PLAN: BillingPlan = {
  id: "pro",
  name: "Pro",
  tagline: "For everyday work",
  models: ["GPT-OSS"],
  prices: {
    USD: { monthlyMinor: 2900, yearlyMinor: 29900, taxIncluded: false },
    INR: {
      monthlyMinor: 353900,
      yearlyMinor: 3539900,
      baseMonthlyMinor: 299900,
      taxMonthlyMinor: 54000,
      baseYearlyMinor: 2999900,
      taxYearlyMinor: 540000,
      taxIncluded: true
    }
  }
};

function overview(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return {
    plan: "free",
    subscription: null,
    usage: { state: "normal", resetsAt: null },
    plans: [PRO_PLAN],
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
    currentPeriodEnd: RENEW,
    cancelAtPeriodEnd: false,
    channel: "razorpay",
    trialEndsAt: null,
    ...overrides
  };
}

function trial(overrides: Partial<BillingTrialSummary> = {}): BillingTrialSummary {
  return {
    status: "active",
    eligible: true,
    days: 7,
    plan: "pro",
    consentVersion: "trial-2026-01",
    endsAt: END,
    firstChargeAt: END,
    ...overrides
  };
}

function reward(overrides: Partial<BillingRewardSummary> = {}): BillingRewardSummary {
  return {
    id: "reward_1",
    days: 15,
    originalDays: 15,
    status: "active",
    ...overrides
  };
}

function referral(overrides: Partial<BillingReferralSummary> = {}): BillingReferralSummary {
  return {
    enabled: true,
    canClaim: true,
    rewards: [],
    rewardDays: { pro: 15, max: 30, ultra: 60 },
    ...overrides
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

function render(
  value: BillingOverview,
  props: Partial<React.ComponentProps<typeof M1PlanAccessPanel>> = {}
): ReactTestRenderer {
  return create(<M1PlanAccessPanel overview={value} {...OPTIONS} {...props} />);
}

test("Free names Free in plain words", () => {
  const root = render(overview());
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe("Free");
  expect(allText(root)).toContain("You're on the Free plan.");
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-access-timeline" })).toHaveLength(0);
});

test("active reward on canonical Pro entitlement names Pro from referral, never Free", () => {
  const root = render(
    overview({
      plan: "pro",
      entitlementSource: "reward",
      referral: referral({ rewards: [reward({ status: "active", endsAt: END })] })
    })
  );
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe(
    "Pro from referral"
  );
  expect(allText(root)).toContain("When this ends, you return to Free.");
  expect(allText(root)).toContain(END_TEXT);
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).not.toBe(
    "Free"
  );
});

test("active trial names Pro trial, shows the end moment, and marks today, access end, and next event", () => {
  const root = render(
    overview({
      plan: "pro",
      trial: trial(),
      subscription: subscription({ status: "trialing", trialEndsAt: END, currentPeriodEnd: END })
    })
  );
  const copy = allText(root);
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe(
    "Pro trial"
  );
  expect(copy).toContain(END_TEXT);
  const marks = root.root.findAllByProps({ "data-testid": "m1-plan-access-mark" });
  expect(marks).toHaveLength(3);
  expect(text(marks[0])).toContain("Today");
  expect(text(marks[1])).toContain("Trial ends");
  expect(text(marks[1])).toContain(END_TEXT);
  expect(text(marks[2])).toContain("Pro begins");
  expect(text(marks[2])).toContain(END_TEXT);
});

test("canceled trial keeps access until the end and offers no cancel action", () => {
  const root = render(
    overview({
      plan: "pro",
      trial: trial({ status: "canceled" }),
      subscription: subscription({
        status: "trialing",
        cancelAtPeriodEnd: true,
        trialEndsAt: END,
        currentPeriodEnd: END
      })
    })
  );
  const copy = allText(root);
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe(
    "Pro trial"
  );
  expect(copy).toContain(END_TEXT);
  expect(copy).toContain("You will not be charged.");
  expect(button(root, "Cancel auto-renew")).toBeUndefined();
  const marks = root.root.findAllByProps({ "data-testid": "m1-plan-access-mark" });
  expect(marks.map(text).join(" ")).toContain("Today");
  expect(marks.map(text).join(" ")).toContain("Trial ends");
});

test("active trial exposes Cancel auto-renew through onCancel", () => {
  let canceled = 0;
  const root = render(
    overview({
      plan: "pro",
      trial: trial(),
      subscription: subscription({ status: "trialing", trialEndsAt: END, currentPeriodEnd: END })
    }),
    { onCancel: () => (canceled += 1) }
  );
  const action = button(root, "Cancel auto-renew");
  expect(action).toBeDefined();
  act(() => action?.props.onClick());
  expect(canceled).toBe(1);
});

test("paid active names Pro and shows the renewal date", () => {
  const root = render(
    overview({
      plan: "pro",
      billedPlan: "pro",
      entitlementSource: "paid",
      subscription: subscription()
    })
  );
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe("Pro");
  expect(allText(root)).toContain(RENEW_TEXT);
});

test("Max with a banked reward says 30 Pro days saved and when they start", () => {
  const root = render(
    overview({
      plan: "max",
      billedPlan: "max",
      entitlementSource: "paid",
      subscription: subscription({ plan: "max" }),
      referral: referral({
        rewards: [reward({ id: "r_banked", status: "banked", days: 30, originalDays: 30 })]
      })
    })
  );
  const copy = allText(root);
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe("Max");
  expect(copy).toContain("30 Pro days saved");
  expect(copy).toContain("Starts after your current plan ends.");
});

test("Teams member names Teams plan", () => {
  const root = render(
    overview({
      plan: "pro",
      entitlementSource: "team",
      activeWorkspaceId: "ws_team",
      workspaces: [
        {
          id: "ws_team",
          kind: "team",
          name: "Acme",
          role: "member",
          seatCount: 4,
          active: true
        }
      ]
    })
  );
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe(
    "Teams plan"
  );
});

test("exhausted trial shows its label and offers Continue with Pro", () => {
  let continued = 0;
  const root = render(
    overview({
      plan: "pro",
      usage: { state: "exhausted", resetsAt: null },
      trial: trial(),
      subscription: subscription({ status: "trialing", trialEndsAt: END, currentPeriodEnd: END })
    }),
    { onContinuePro: () => (continued += 1) }
  );
  const copy = allText(root);
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe(
    "Pro trial"
  );
  expect(copy).toContain("You've used your trial allowance.");
  const action = button(root, "Continue with Pro");
  expect(action).toBeDefined();
  act(() => action?.props.onClick());
  expect(continued).toBe(1);
});

test("past_due names Pro, explains the failed payment, and offers Update payment method", () => {
  let updated = 0;
  const root = render(
    overview({
      plan: "pro",
      subscription: subscription({ status: "past_due" })
    }),
    { onUpdatePayment: () => (updated += 1) }
  );
  const copy = allText(root);
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-access-name" })).trim()).toBe("Pro");
  expect(copy).toContain("We couldn't renew Pro");
  expect(copy).toContain(RENEW_TEXT);
  const action = button(root, "Update payment method");
  expect(action).toBeDefined();
  act(() => action?.props.onClick());
  expect(updated).toBe(1);
});

test("referral-enabled states offer a quiet Refer a friend action", () => {
  let referred = 0;
  const root = render(
    overview({
      plan: "free",
      trial: trial({ status: "available" }),
      referral: referral()
    }),
    { onRefer: () => (referred += 1) }
  );
  const action = button(root, "Refer a friend");
  expect(action).toBeDefined();
  act(() => action?.props.onClick());
  expect(referred).toBe(1);
});

test("referral action is hidden when acquisition is unavailable", () => {
  const root = render(
    overview({
      plan: "free",
      referral: referral(),
      capabilities: {
        trial: { web: true, desktop: true, phone: false },
        referralAcquisition: false
      }
    }),
    { onRefer: () => {} }
  );
  expect(button(root, "Refer a friend")).toBeUndefined();
});

test("referral action is hidden on a store surface even when the capability flag is missing", () => {
  const root = render(
    overview({
      plan: "free",
      referral: referral()
    }),
    { onRefer: () => {}, allowAcquisition: false }
  );
  expect(button(root, "Refer a friend")).toBeUndefined();
});

test("store platforms show pending checkout as information without web checkout or retry", () => {
  const root = render(
    overview({
      plan: "pro",
      trial: trial({ status: "pending" }),
      pendingCheckout: {
        status: "pending",
        url: "https://checkout.example.test/pending",
        expiresAt: "2020-01-01T00:00:00.000Z"
      }
    }),
    { allowPendingActions: false }
  );
  expect(root.root.findByProps({ "data-testid": "m1-plan-pending-checkout" })).toBeDefined();
  expect(allText(root)).toContain("Confirming your trial");
  expect(button(root, "Open checkout")).toBeUndefined();
  expect(button(root, "Try again")).toBeUndefined();
});
