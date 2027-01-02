import { describe, expect, test } from "bun:test";
import type {
  BillingOverview,
  BillingPlan,
  BillingReferralSummary,
  BillingRewardSummary,
  BillingTrialSummary
} from "@/ports/billing";
import {
  REFERRAL_COPY,
  TRIAL_COPY,
  copyForAccess,
  copyForReward,
  derivePlanUiState,
  formatOfferMoment,
  isPlanPurchasable,
  trialConsentCopy,
  trialDisclosureCopy
} from "./offerCopy";

const OPTIONS = { locale: "en-US", timeZone: "UTC" } as const;
const END = "2027-01-08T10:30:00.000Z";
const CHARGE = "2027-01-15T10:30:00.000Z";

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

function trial(overrides: Partial<BillingTrialSummary> = {}): BillingTrialSummary {
  return {
    status: "available",
    eligible: true,
    days: 7,
    plan: "pro",
    consentVersion: "trial-2026-01",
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
    code: "COTTAGE1234",
    sharePath: "/refer/COTTAGE1234",
    rewards: [],
    rewardDays: { pro: 15, max: 30, ultra: 60 },
    ...overrides
  };
}

describe("formatOfferMoment", () => {
  test("formats an absolute date, time, and timezone label", () => {
    expect(formatOfferMoment(END, "en-US", "UTC")).toBe(
      "January 8, 2027 at 10:30 AM Coordinated Universal Time"
    );
    expect(formatOfferMoment(END, "en-US", "America/Los_Angeles")).toBe(
      "January 8, 2027 at 2:30 AM Pacific Standard Time"
    );
    expect(formatOfferMoment(END, "en-US", "Asia/Kolkata")).toBe(
      "January 8, 2027 at 4:00 PM India Standard Time"
    );
  });

  test("keeps invalid input readable and never throws on an unknown timezone", () => {
    expect(formatOfferMoment("not-a-date", "en-US", "UTC")).toBe("not-a-date");
    expect(formatOfferMoment(END, "en-US", "Not/AZone")).toContain("2027");
  });
});

describe("copy bank helpers", () => {
  test("uses the exact trial consent and disclosure phrases", () => {
    expect(TRIAL_COPY.cta).toBe("Start 7-day Pro trial");
    expect(trialConsentCopy("$29")).toBe(
      "I understand Pro continues at $29/month after the trial unless I cancel."
    );
    expect(trialDisclosureCopy({ endsAt: END, firstChargeAt: CHARGE, price: "$29" }, OPTIONS)).toBe(
      "Your trial ends January 8, 2027 at 10:30 AM Coordinated Universal Time. On January 15, 2027 at 10:30 AM Coordinated Universal Time, Pro begins at $29/month, including tax where shown. Cancel any time before this charge."
    );
    expect(TRIAL_COPY.pendingTitle).toBe("Confirming your trial");
    expect(TRIAL_COPY.pendingDetail).toBe(
      "Finish the secure checkout window. If you closed it, try again. You have not been charged."
    );
    expect(TRIAL_COPY.exhaustedTitle).toBe("You've used your trial allowance.");
    expect(TRIAL_COPY.exhaustedDetail).toBe(
      "Continue with Pro to get a full monthly allowance and keep Pro models."
    );
    expect(TRIAL_COPY.continuePro).toBe("Continue with Pro");
    expect(TRIAL_COPY.failedTitle).toBe("We couldn't renew Pro");
    expect(TRIAL_COPY.updatePayment).toBe("Update payment method");
  });

  test("locks referral copy, ladder, and footnote", () => {
    expect(REFERRAL_COPY.title).toBe("Give Pro days, get Pro days.");
    expect(REFERRAL_COPY.body).toBe("When a friend makes a first payment, you both get Pro days.");
    expect(REFERRAL_COPY.ladder).toEqual([
      { plan: "pro", days: 15, label: "Friend chooses Pro — 15 Pro days each" },
      { plan: "max", days: 30, label: "Friend chooses Max — 30 Pro days each" },
      { plan: "ultra", days: 60, label: "Friend chooses Ultra — 60 Pro days each" }
    ]);
    expect(REFERRAL_COPY.footnote).toBe("1 month = 30 days. Teams are not eligible.");
    expect(REFERRAL_COPY.applied).toBe("Referral code applied.");
    expect(REFERRAL_COPY.notApplied).toBe("We couldn't apply that code. You can still continue.");
  });
});

describe("copyForAccess", () => {
  test("names Free and every paid plan in plain words", () => {
    expect(copyForAccess(overview(), OPTIONS)).toMatchObject({ name: "Free", state: "free" });

    const paid = copyForAccess(
      overview({
        plan: "pro",
        billedPlan: "pro",
        entitlementSource: "paid",
        subscription: {
          plan: "pro",
          status: "active",
          billingCycle: "monthly",
          currency: "USD",
          amountMinor: 2900,
          baseMinor: 2900,
          taxMinor: 0,
          taxIncluded: false,
          currentPeriodEnd: "2027-02-08T10:30:00.000Z",
          cancelAtPeriodEnd: false,
          channel: "razorpay",
          trialEndsAt: null
        }
      }),
      OPTIONS
    );
    expect(paid).toMatchObject({ name: "Pro", state: "paid" });
    expect(paid.detail).toContain("February 8, 2027 at 10:30 AM Coordinated Universal Time");
    expect(
      copyForAccess(overview({ plan: "max", entitlementSource: "paid" }), OPTIONS)
    ).toMatchObject({ name: "Max" });
    expect(
      copyForAccess(overview({ plan: "ultra", entitlementSource: "paid" }), OPTIONS)
    ).toMatchObject({ name: "Ultra" });
    expect(
      copyForAccess(overview({ plan: "pro", entitlementSource: "team" }), OPTIONS)
    ).toMatchObject({ name: "Teams plan", state: "team" });
  });

  test("names Free plus an active reward as Pro from referral, never Free", () => {
    const copy = copyForAccess(
      overview({
        plan: "pro",
        entitlementSource: "reward",
        referral: referral({ rewards: [reward({ status: "active", endsAt: END })] })
      }),
      OPTIONS
    );
    expect(copy).toMatchObject({ name: "Pro from referral", state: "reward_active" });
    expect(copy.detail).toContain("January 8, 2027 at 10:30 AM Coordinated Universal Time");
    expect(copy.name).not.toBe("Free");
    expect(copy.detail).not.toMatch(/\bin \d+ days?\b/i);
  });

  test("covers every trial status", () => {
    const active = copyForAccess(
      overview({
        plan: "pro",
        trial: trial({ status: "active", eligible: true, endsAt: END }),
        subscription: {
          plan: "pro",
          status: "trialing",
          billingCycle: "monthly",
          currency: "USD",
          amountMinor: 2900,
          baseMinor: 2900,
          taxMinor: 0,
          taxIncluded: false,
          currentPeriodEnd: END,
          cancelAtPeriodEnd: false,
          channel: "razorpay",
          trialEndsAt: END
        }
      }),
      OPTIONS
    );
    expect(active).toMatchObject({ name: "Pro trial", state: "trial_active" });
    expect(active.detail).toContain("January 8, 2027 at 10:30 AM Coordinated Universal Time");
    expect(active.detail).toContain("$29/month");

    const canceled = copyForAccess(
      overview({
        plan: "pro",
        trial: trial({ status: "canceled", endsAt: END }),
        subscription: {
          plan: "pro",
          status: "trialing",
          billingCycle: "monthly",
          currency: "USD",
          amountMinor: 2900,
          baseMinor: 2900,
          taxMinor: 0,
          taxIncluded: false,
          currentPeriodEnd: END,
          cancelAtPeriodEnd: true,
          channel: "razorpay",
          trialEndsAt: END
        }
      }),
      OPTIONS
    );
    expect(canceled).toMatchObject({ name: "Pro trial", state: "trial_canceled" });
    expect(canceled.detail).toBe(
      "Pro trial ends January 8, 2027 at 10:30 AM Coordinated Universal Time. You will not be charged. You keep Pro until then."
    );

    expect(copyForAccess(overview({ trial: trial({ status: "pending" }) }), OPTIONS)).toMatchObject(
      {
        name: "Confirming your trial",
        state: "trial_pending",
        detail:
          "Finish the secure checkout window. If you closed it, try again. You have not been charged."
      }
    );

    const exhausted = copyForAccess(
      overview({
        plan: "pro",
        usage: { state: "exhausted", resetsAt: null },
        trial: trial({ status: "active", endsAt: END }),
        subscription: {
          plan: "pro",
          status: "trialing",
          billingCycle: "monthly",
          currency: "USD",
          amountMinor: 2900,
          baseMinor: 2900,
          taxMinor: 0,
          taxIncluded: false,
          currentPeriodEnd: END,
          cancelAtPeriodEnd: false,
          channel: "razorpay",
          trialEndsAt: END
        }
      }),
      OPTIONS
    );
    expect(exhausted).toMatchObject({ name: "Pro trial", state: "trial_exhausted" });
    expect(exhausted.detail).toBe("You've used your trial allowance.");
    expect(exhausted.action).toEqual({ kind: "continue_pro", label: "Continue with Pro" });

    const available = copyForAccess(overview({ trial: trial({ status: "available" }) }), OPTIONS);
    expect(available).toMatchObject({ name: "Free", state: "trial_available" });
    expect(available.action).toEqual({ kind: "start_trial", label: "Start 7-day Pro trial" });

    for (const status of ["ineligible", "expired", "review"] as const) {
      const copy = copyForAccess(overview({ trial: trial({ status }) }), OPTIONS);
      expect(copy).toMatchObject({ name: "Free", state: "free" });
      expect(copy.detail.length).toBeGreaterThan(0);
    }

    const converted = copyForAccess(
      overview({
        plan: "pro",
        trial: trial({ status: "converted" }),
        subscription: {
          plan: "pro",
          status: "active",
          billingCycle: "monthly",
          currency: "USD",
          amountMinor: 2900,
          baseMinor: 2900,
          taxMinor: 0,
          taxIncluded: false,
          currentPeriodEnd: "2027-02-08T10:30:00.000Z",
          cancelAtPeriodEnd: false,
          channel: "razorpay",
          trialEndsAt: null
        }
      }),
      OPTIONS
    );
    expect(converted).toMatchObject({ name: "Pro", state: "paid" });
  });

  test("shows the failed conversion state with an exact date and update action", () => {
    const copy = copyForAccess(
      overview({
        plan: "pro",
        subscription: {
          plan: "pro",
          status: "past_due",
          billingCycle: "monthly",
          currency: "USD",
          amountMinor: 2900,
          baseMinor: 2900,
          taxMinor: 0,
          taxIncluded: false,
          currentPeriodEnd: END,
          cancelAtPeriodEnd: false,
          channel: "razorpay",
          trialEndsAt: null
        }
      }),
      OPTIONS
    );
    expect(copy).toMatchObject({
      name: "Pro",
      title: "We couldn't renew Pro",
      state: "past_due",
      action: { kind: "update_payment", label: "Update payment method" }
    });
    expect(copy.detail).toBe(
      "Your payment on January 8, 2027 at 10:30 AM Coordinated Universal Time didn't go through. Update your payment method to keep Pro."
    );
  });

  test("past-due titles name Max and Ultra instead of hardcoding Pro", () => {
    for (const plan of ["max", "ultra"] as const) {
      const name = plan === "max" ? "Max" : "Ultra";
      const overviewForPlan = overview({
        plan,
        subscription: {
          plan,
          status: "past_due",
          billingCycle: "monthly",
          currency: "USD",
          amountMinor: 2900,
          baseMinor: 2900,
          taxMinor: 0,
          taxIncluded: false,
          currentPeriodEnd: END,
          cancelAtPeriodEnd: false,
          channel: "razorpay",
          trialEndsAt: null
        }
      });
      const copy = copyForAccess(overviewForPlan, OPTIONS);
      expect(copy).toMatchObject({
        name,
        title: `We couldn't renew ${name}`,
        state: "past_due"
      });
      expect(copy.detail).toContain(`to keep ${name}.`);
      const derived = derivePlanUiState(overviewForPlan, OPTIONS);
      expect(derived.paymentRecovery?.title).toBe(`We couldn't renew ${name}`);
    }
  });

  test("uses the Team workspace fallback and keeps legacy overview behavior", () => {
    const team = copyForAccess(
      overview({
        activeWorkspaceId: "ws_1",
        workspaces: [
          {
            id: "ws_1",
            kind: "team",
            name: "Acme",
            role: "owner",
            seatCount: 3,
            active: true
          }
        ]
      }),
      OPTIONS
    );
    expect(team).toMatchObject({ name: "Teams plan", state: "team" });

    for (const status of ["banked", "active", "expired", "reversed", "review"] as const) {
      const copy = copyForReward(
        reward({ status, days: status === "banked" ? 30 : 15, endsAt: END }),
        OPTIONS
      );
      expect(copy.title.length).toBeGreaterThan(0);
      expect(copy.detail.length).toBeGreaterThan(0);
    }
  });
});

describe("copyForReward", () => {
  test("uses exact banked, active, reversed, and review strings", () => {
    expect(copyForReward(reward({ status: "banked", days: 30 }), OPTIONS)).toEqual({
      title: "30 Pro days saved",
      detail: "They start after your current plan ends."
    });
    expect(copyForReward(reward({ status: "active", days: 15, endsAt: END }), OPTIONS)).toEqual({
      title: "15 Pro days active",
      detail:
        "Ends January 8, 2027 at 10:30 AM Coordinated Universal Time. After that you return to Free."
    });
    expect(copyForReward(reward({ status: "reversed" }), OPTIONS)).toEqual({
      title: "Reward reversed",
      detail:
        "A payment was refunded or disputed. You can keep using what you already spent. Contact support if this looks wrong."
    });
    expect(copyForReward(reward({ status: "review" }), OPTIONS).title).toBe(
      "Reward pending review — we'll email you when it's checked."
    );
  });
});

describe("derivePlanUiState", () => {
  const MAX_PLAN: BillingPlan = {
    id: "max",
    name: "Max",
    tagline: "More room",
    models: ["GPT-OSS"],
    prices: {
      USD: { monthlyMinor: 9900, yearlyMinor: 99900, taxIncluded: false },
      INR: { monthlyMinor: 999900, yearlyMinor: 9999900, taxIncluded: true }
    }
  };
  const PLAN_CATALOG = [PRO_PLAN, MAX_PLAN];
  const PAST_DUE_SUB = {
    plan: "pro" as const,
    status: "past_due" as const,
    billingCycle: "monthly" as const,
    currency: "USD" as const,
    amountMinor: 2900,
    baseMinor: 2900,
    taxMinor: 0,
    taxIncluded: false,
    currentPeriodEnd: END,
    cancelAtPeriodEnd: false,
    channel: "razorpay" as const,
    trialEndsAt: null
  };
  const TRIALING_SUB = {
    plan: "pro" as const,
    status: "trialing" as const,
    billingCycle: "monthly" as const,
    currency: "USD" as const,
    amountMinor: 2900,
    baseMinor: 2900,
    taxMinor: 0,
    taxIncluded: false,
    currentPeriodEnd: END,
    cancelAtPeriodEnd: false,
    channel: "razorpay" as const,
    trialEndsAt: END
  };
  const NOW = Date.parse("2027-01-09T10:30:00.000Z");

  test("offers the trial monthly with the exact pill and CTA while keeping purchasable plans separate", () => {
    const state = derivePlanUiState(
      overview({
        plans: PLAN_CATALOG,
        trial: trial({ status: "available", firstChargeAt: CHARGE, endsAt: END })
      }),
      OPTIONS
    );
    expect(state.entitledPlan).toBe("free");
    expect(state.purchasablePlans).toEqual(["pro", "max"]);
    expect(state.trialOffered).toBe(true);
    expect(state.defaultCycle).toBe("monthly");
    expect(state.pro).toMatchObject({
      kind: "trial_available",
      purchasable: true,
      pill: "7 days free",
      ctaLabel: "Start 7-day Pro trial",
      ctaKind: "trial"
    });
    expect(isPlanPurchasable(state, "pro")).toBe(true);
    expect(isPlanPurchasable(state, "max")).toBe(true);
  });

  test("does not offer a trial that is ineligible, in review, or not available", () => {
    const ineligible = derivePlanUiState(
      overview({ trial: trial({ status: "available", eligible: false }) }),
      OPTIONS
    );
    expect(ineligible.trialOffered).toBe(false);
    expect(ineligible.pro).toMatchObject({
      kind: "purchase",
      purchasable: true,
      ctaLabel: "Choose Pro",
      ctaKind: "checkout"
    });
    expect(
      copyForAccess(overview({ trial: trial({ status: "available", eligible: false }) }), OPTIONS)
    ).toMatchObject({ state: "free" });

    for (const status of ["ineligible", "review"] as const) {
      const state = derivePlanUiState(overview({ trial: trial({ status }) }), OPTIONS);
      expect(state.trialOffered).toBe(false);
      expect(state.pro.ctaKind).toBe("checkout");
      expect(state.pro.purchasable).toBe(true);
    }
  });

  test("keeps active trial entitled but non-purchasable and surfaces its trial state", () => {
    const state = derivePlanUiState(
      overview({
        plan: "pro",
        plans: PLAN_CATALOG,
        usage: { state: "low", resetsAt: null },
        trial: trial({ status: "active", endsAt: END, firstChargeAt: CHARGE }),
        subscription: TRIALING_SUB,
        entitlementSource: "trial"
      }),
      OPTIONS
    );
    expect(state.entitledPlan).toBe("pro");
    expect(state.pro).toMatchObject({
      kind: "trial_active",
      current: true,
      purchasable: false,
      ctaKind: "none"
    });
    expect(state.pro.pill).toBe("Current plan");
    expect(state.access).toMatchObject({ state: "trial_active", endsAt: END });
    expect(isPlanPurchasable(state, "pro")).toBe(false);
    expect(isPlanPurchasable(state, "max")).toBe(true);
  });

  test("canceled trial keeps access non-purchasable until it ends", () => {
    const state = derivePlanUiState(
      overview({
        plan: "pro",
        trial: trial({ status: "canceled", endsAt: END }),
        subscription: { ...TRIALING_SUB, cancelAtPeriodEnd: true },
        entitlementSource: "trial"
      }),
      OPTIONS
    );
    expect(state.pro).toMatchObject({
      kind: "trial_canceled",
      current: true,
      purchasable: false,
      ctaKind: "none"
    });
    expect(state.access).toMatchObject({ state: "trial_canceled" });
    expect(state.access.detail).toContain("You will not be charged.");
  });

  test("exhausted trial is purchased as a normal paid plan without a trial offer", () => {
    const active = derivePlanUiState(
      overview({
        plan: "pro",
        trial: trial({ status: "active", endsAt: END }),
        subscription: TRIALING_SUB,
        usage: { state: "exhausted", resetsAt: null },
        entitlementSource: "trial"
      }),
      OPTIONS
    );
    expect(active.pro).toMatchObject({
      kind: "trial_exhausted",
      purchasable: true,
      ctaLabel: "Continue with Pro",
      ctaKind: "checkout"
    });
    expect(active.pro.pill).toBeUndefined();
    expect(active.trialOffered).toBe(false);

    const expired = derivePlanUiState(
      overview({
        plan: "free",
        trial: trial({ status: "expired" }),
        usage: { state: "exhausted", resetsAt: null }
      }),
      OPTIONS
    );
    expect(expired.access.state).toBe("trial_exhausted");
    expect(expired.pro.ctaKind).toBe("checkout");
    expect(expired.trialOffered).toBe(false);
  });

  test("pending checkout shows safe copy, opens only its url, and retries only after expiry", () => {
    const fresh = derivePlanUiState(
      overview({
        trial: trial({ status: "pending" }),
        pendingCheckout: {
          status: "pending",
          url: "https://checkout.example/session",
          expiresAt: "2027-01-09T11:00:00.000Z"
        }
      }),
      { ...OPTIONS, now: NOW }
    );
    expect(fresh.pendingCheckout).toEqual({
      active: true,
      title: "Confirming your trial",
      detail:
        "Finish the secure checkout window. If you closed it, try again. You have not been charged.",
      url: "https://checkout.example/session",
      expiresAt: "2027-01-09T11:00:00.000Z",
      expired: false,
      canRetry: false
    });
    expect(fresh.pro).toMatchObject({ kind: "trial_pending", purchasable: false, ctaKind: "none" });
    expect(fresh.access.state).toBe("trial_pending");

    const expired = derivePlanUiState(
      overview({
        trial: trial({ status: "pending" }),
        pendingCheckout: {
          status: "pending",
          url: "https://checkout.example/session",
          expiresAt: "2027-01-09T09:00:00.000Z"
        }
      }),
      { ...OPTIONS, now: NOW }
    );
    expect(expired.pendingCheckout).toMatchObject({ expired: true, canRetry: true });

    const noAttempt = derivePlanUiState(overview({ trial: trial({ status: "pending" }) }), {
      ...OPTIONS,
      now: NOW
    });
    expect(noAttempt.pendingCheckout).toMatchObject({
      active: true,
      expired: false,
      canRetry: false
    });
  });

  test("failed conversion picks manage URL, then support URL, then Settings fallback", () => {
    const base = {
      plan: "pro" as const,
      subscription: PAST_DUE_SUB,
      notices: [
        { id: "notice-1", kind: "payment_failed" as const, dueAt: "2027-01-09T08:00:00.000Z" }
      ]
    };
    const manage = derivePlanUiState(
      overview({
        ...base,
        manageUrl: "https://manage.example",
        supportUrl: "https://support.example"
      }),
      OPTIONS
    );
    expect(manage.paymentRecovery).toMatchObject({
      target: "manage",
      title: "We couldn't renew Pro",
      actionLabel: "Update payment method"
    });
    expect(manage.paymentRecovery?.detail).toContain(
      "January 9, 2027 at 8:00 AM Coordinated Universal Time"
    );
    expect(manage.paymentRecovery?.note).toBeUndefined();

    const support = derivePlanUiState(
      overview({ ...base, manageUrl: "  ", supportUrl: "https://support.example" }),
      OPTIONS
    );
    expect(support.paymentRecovery).toMatchObject({ target: "support" });
    expect(support.paymentRecovery?.note).toBeUndefined();

    const settings = derivePlanUiState(overview(base), OPTIONS);
    expect(settings.paymentRecovery).toMatchObject({
      target: "settings",
      note: "Contact support from Settings."
    });
    expect(settings.pro).toMatchObject({
      kind: "past_due",
      purchasable: false,
      ctaKind: "none"
    });
  });

  test("reward-active Free keeps Pro purchasable and optional; Max stays purchasable", () => {
    const freeReward = derivePlanUiState(
      overview({
        plan: "free",
        entitlementSource: "reward",
        referral: referral({ rewards: [reward({ status: "active", endsAt: END })] })
      }),
      OPTIONS
    );
    expect(freeReward.pro).toMatchObject({
      kind: "reward_active",
      current: false,
      purchasable: true,
      ctaKind: "checkout",
      optional: true,
      note: "You have Pro from a referral. Subscribe to keep Pro after it ends."
    });

    const canonicalReward = derivePlanUiState(
      overview({
        plan: "pro",
        entitlementSource: "reward",
        referral: referral({ rewards: [reward({ status: "active", endsAt: END })] })
      }),
      OPTIONS
    );
    expect(canonicalReward.entitledPlan).toBe("pro");
    expect(canonicalReward.pro).toMatchObject({
      kind: "reward_active",
      current: false,
      purchasable: true,
      ctaLabel: "Choose Pro",
      ctaKind: "checkout",
      optional: true,
      note: "You have Pro from a referral. Subscribe to keep Pro after it ends."
    });
    expect(isPlanPurchasable(canonicalReward, "pro")).toBe(true);

    const bankedMax = derivePlanUiState(
      overview({
        plan: "max",
        billedPlan: "max",
        entitlementSource: "paid",
        plans: PLAN_CATALOG,
        referral: referral({ rewards: [reward({ status: "banked", days: 30 })] })
      }),
      OPTIONS
    );
    expect(bankedMax.entitledPlan).toBe("max");
    expect(bankedMax.pro).toMatchObject({
      kind: "purchase",
      current: false,
      purchasable: true,
      ctaLabel: "Switch to Pro",
      ctaKind: "checkout"
    });
    expect(isPlanPurchasable(bankedMax, "pro")).toBe(true);
    expect(bankedMax.purchasablePlans).toEqual(["pro", "max"]);
  });

  test("paid Pro is current and not purchasable; free and team remain purchasable", () => {
    const paid = derivePlanUiState(overview({ plan: "pro", entitlementSource: "paid" }), OPTIONS);
    expect(paid.pro).toMatchObject({
      kind: "current",
      current: true,
      purchasable: false,
      ctaLabel: "Current plan",
      ctaKind: "none"
    });
    expect(isPlanPurchasable(paid, "pro")).toBe(false);

    const free = derivePlanUiState(overview(), OPTIONS);
    expect(free.pro).toMatchObject({ kind: "purchase", purchasable: true, ctaLabel: "Choose Pro" });

    const team = derivePlanUiState(
      overview({
        plan: "pro",
        entitlementSource: "team",
        activeWorkspaceId: "ws_1",
        workspaces: [
          { id: "ws_1", kind: "team", name: "Acme", role: "owner", seatCount: 3, active: true }
        ]
      }),
      OPTIONS
    );
    expect(team.entitledPlan).toBe("pro");
    expect(team.pro).toMatchObject({
      kind: "purchase",
      purchasable: true,
      ctaLabel: "Switch to Pro"
    });
  });
});
