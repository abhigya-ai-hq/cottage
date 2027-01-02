import { describe, expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type {
  BillingOverview,
  BillingPlan,
  BillingReferralSummary,
  BillingSubscription,
  BillingTrialSummary
} from "@/ports/billing";
import { M1AuthGate, type M1AuthGateProps } from "../../M1AuthGate";
import { M1ModelPicker } from "../../ModelPicker";
import type { M1Model } from "../../models";
import {
  planNavigationState,
  proModelOffer,
  referralEntryEnabled,
  trialOfferEligible,
  usageNoticeState
} from "../planFeatures";
import { formatOfferMoment } from "./offerCopy";

const END = "2027-01-08T10:30:00.000Z";
const CHARGE = "2027-01-08T10:30:00.000Z";
const REWARD_END = "2027-01-16T09:30:00.000Z";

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

const PLANS: readonly BillingPlan[] = [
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

const PRO_ONLY_PLANS = PLANS.filter((plan) => plan.id === "free" || plan.id === "pro");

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
    currentPeriodEnd: END,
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
    firstChargeAt: CHARGE,
    ...overrides
  };
}

function referral(overrides: Partial<BillingReferralSummary> = {}): BillingReferralSummary {
  return {
    enabled: true,
    canClaim: false,
    rewards: [],
    rewardDays: { pro: 15, max: 30, ultra: 60 },
    ...overrides
  };
}

function trialActive(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return overview({
    plan: "pro",
    entitlementSource: "trial",
    trial: trial(),
    subscription: subscription({
      status: "trialing",
      cancelAtPeriodEnd: false,
      trialEndsAt: END,
      amountMinor: 2900
    }),
    components: [{ source: "trial", plan: "pro", state: "normal", resetsAt: END }],
    referral: referral(),
    ...overrides
  });
}

function trialCanceled(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return trialActive({
    trial: trial({ status: "canceled" }),
    subscription: subscription({
      status: "trialing",
      cancelAtPeriodEnd: true,
      trialEndsAt: END
    }),
    ...overrides
  });
}

function freeReward(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return overview({
    plan: "pro",
    entitlementSource: "reward",
    referral: referral({
      rewards: [
        {
          id: "reward_active",
          days: 15,
          originalDays: 15,
          status: "active",
          endsAt: REWARD_END
        }
      ]
    }),
    components: [{ source: "reward", plan: "pro", state: "normal", resetsAt: REWARD_END }],
    ...overrides
  });
}

function maxBankedReward(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return overview({
    plan: "max",
    billedPlan: "max",
    entitlementSource: "paid",
    subscription: subscription({ plan: "max", amountMinor: 9900, baseMinor: 9900 }),
    components: [{ source: "paid", plan: "max", state: "normal", resetsAt: END }],
    referral: referral({
      rewards: [{ id: "reward_banked", days: 30, originalDays: 30, status: "banked" }]
    }),
    ...overrides
  });
}

function teamActive(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return overview({
    activeWorkspaceId: "ws-team-1",
    workspaces: [
      {
        id: "personal",
        kind: "personal",
        name: "Personal",
        role: null,
        seatCount: null,
        active: false
      },
      {
        id: "ws-team-1",
        kind: "team",
        name: "Acme Team",
        role: "owner",
        seatCount: 3,
        active: true
      }
    ],
    ...overrides
  });
}

function trialExhausted(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return trialActive({
    usage: { state: "exhausted", resetsAt: END },
    components: [{ source: "trial", plan: "pro", state: "exhausted", resetsAt: END }],
    ...overrides
  });
}

function paidPro(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return overview({
    plan: "pro",
    entitlementSource: "paid",
    billedPlan: "pro",
    subscription: subscription(),
    components: [{ source: "paid", plan: "pro", state: "normal", resetsAt: END }],
    ...overrides
  });
}

describe("planNavigationState", () => {
  test("labels an active trial as Pro trial", () => {
    const state = planNavigationState(trialActive());
    expect(state.accountLabel).toBe("Pro trial");
    expect(state.label).toBe("Pro trial");
    expect(state.actionLabel).toBe("Manage");
  });

  test("labels a canceled trial with its exact end moment", () => {
    const state = planNavigationState(trialCanceled());
    expect(state.accountLabel).toBe("Pro trial");
    expect(state.label).toBe("Pro trial");
    expect(state.actionLabel).toBe(`Canceled — ends ${formatOfferMoment(END, "en-US")}`);
  });

  test("labels an active referral reward as Pro with Referral days", () => {
    for (const reward of [freeReward(), freeReward({ plan: "pro", entitlementSource: "reward" })]) {
      const state = planNavigationState(reward);
      expect(state.accountLabel).toBe("Pro");
      expect(state.label).toBe("Pro");
      expect(state.actionLabel).toBe("Referral days");
      expect(`${state.label} ${state.actionLabel}`).not.toMatch(/Free plan|Upgrade/);
    }
  });

  test("labels Max with a banked reward as Max", () => {
    const state = planNavigationState(maxBankedReward());
    expect(state.accountLabel).toBe("Max");
    expect(state.label).toBe("Max plan");
    expect(state.actionLabel).toBe("Manage");
  });

  test("labels an active Teams workspace as Teams plan", () => {
    const state = planNavigationState(teamActive());
    expect(state.accountLabel).toBe("Teams plan");
    expect(state.label).toBe("Teams plan");
    expect(state.actionLabel).toBe("Manage");
  });

  test("labels an exhausted trial as Pro trial ended", () => {
    const state = planNavigationState(trialExhausted());
    expect(state.accountLabel).toBe("Pro trial ended");
    expect(state.label).toBe("Pro trial ended");
    expect(state.actionLabel).toBe("Continue with Pro");
    expect(state.attention).toBe(true);
  });

  test("keeps the legacy free fallback, using See plans when no higher plan exists", () => {
    const legacy = overview({ usage: { state: "normal", resetsAt: null } });
    expect(planNavigationState(legacy)).toMatchObject({
      accountLabel: "Free",
      label: "Free plan",
      actionLabel: "Upgrade"
    });
    const top = overview({
      plans: PRO_ONLY_PLANS.filter((plan) => plan.id === "free"),
      usage: { state: "normal", resetsAt: null }
    });
    expect(planNavigationState(top).actionLabel).toBe("See plans");
  });

  test("keeps the legacy usage row when components are absent", () => {
    const low = overview({ usage: { state: "low", resetsAt: null } });
    expect(planNavigationState(low)).toMatchObject({
      label: "Usage running low",
      actionLabel: "Upgrade",
      attention: true
    });
  });
});

describe("usageNoticeState", () => {
  test("labels a low trial component and offers Upgrade only with a higher plan", () => {
    const full = usageNoticeState(
      trialActive({
        components: [{ source: "trial", plan: "pro", state: "low", resetsAt: END }]
      })
    );
    expect(full?.message).toContain("Trial allowance running low");
    expect(full?.message).toContain("Ends");
    expect(full?.message).not.toContain("Resets");
    expect(full?.message).toContain("January 8, 2027");
    expect(full?.actionLabel).toBe("Upgrade");

    const top = usageNoticeState(
      trialActive({
        plans: PRO_ONLY_PLANS,
        components: [{ source: "trial", plan: "pro", state: "low", resetsAt: END }]
      })
    );
    expect(top?.actionLabel).toBe("See plans");
  });

  test("labels a low Pro component and offers See plans when no higher plan exists", () => {
    const notice = usageNoticeState(
      paidPro({
        plans: PRO_ONLY_PLANS,
        components: [{ source: "paid", plan: "pro", state: "low", resetsAt: END }]
      })
    );
    expect(notice?.message).toContain("Pro allowance running low");
    expect(notice?.message).toContain("Resets");
    expect(notice?.message).not.toContain("Ends");
    expect(notice?.actionLabel).toBe("See plans");
    expect(notice?.message).toContain(formatOfferMoment(END, "en-US"));
  });

  test("labels a canceled trial low component with Ends, not Resets", () => {
    const notice = usageNoticeState(
      trialCanceled({
        components: [{ source: "trial", plan: "pro", state: "low", resetsAt: END }]
      })
    );
    expect(notice?.message).toContain("Trial allowance running low");
    expect(notice?.message).toContain("Ends");
    expect(notice?.message).not.toContain("Resets");
    expect(notice?.message).toContain("January 8, 2027");
  });

  test("labels the maximum plan allowance reached and sees Ultra as an upgrade when published", () => {
    const full = usageNoticeState(
      maxBankedReward({
        usage: { state: "exhausted", resetsAt: END },
        components: [{ source: "paid", plan: "max", state: "exhausted", resetsAt: END }]
      })
    );
    expect(full?.message).toContain("Maximum plan allowance reached");
    expect(full?.actionLabel).toBe("Upgrade");

    const noHigher = usageNoticeState(
      maxBankedReward({
        plans: PLANS.filter((plan) => plan.id !== "ultra"),
        usage: { state: "exhausted", resetsAt: END },
        components: [{ source: "paid", plan: "max", state: "exhausted", resetsAt: END }]
      })
    );
    expect(noHigher?.actionLabel).toBe("See plans");
  });

  test("offers Continue with Pro when the trial is exhausted", () => {
    const notice = usageNoticeState(trialExhausted());
    expect(notice?.actionLabel).toBe("Continue with Pro");
    expect(notice?.message).toContain("Trial allowance");
  });

  test("does not claim a reward is nearing a limit while its component is normal", () => {
    expect(usageNoticeState(freeReward())).toBeNull();
    expect(usageNoticeState(freeReward({ usage: { state: "low", resetsAt: null } }))).toBeNull();
    expect(
      usageNoticeState(
        freeReward({
          components: [{ source: "reward", plan: "pro", state: "low", resetsAt: REWARD_END }]
        })
      )?.message
    ).toContain("Expires");
    expect(
      usageNoticeState(
        freeReward({
          components: [{ source: "reward", plan: "pro", state: "low", resetsAt: REWARD_END }]
        })
      )?.message
    ).not.toContain("Ends");
  });

  test("keeps Team quiet and keeps the legacy low fallback", () => {
    expect(usageNoticeState(teamActive({ usage: { state: "low", resetsAt: null } }))).toBeNull();
    const legacy = usageNoticeState(
      overview({ usage: { state: "low", resetsAt: null }, components: undefined })
    );
    expect(legacy?.actionLabel).toBe("Upgrade");
    expect(legacy?.message).toContain("Free allowance running low");
  });
});

describe("proModelOffer", () => {
  const available = (overrides: Partial<BillingOverview> = {}) =>
    overview({
      entitlementSource: "free",
      trial: trial({ status: "available", endsAt: undefined, firstChargeAt: undefined }),
      components: [{ source: "free", plan: "free", state: "normal", resetsAt: END }],
      ...overrides
    });

  test("offers the eligible trial quietly when the server says the account is eligible", () => {
    expect(proModelOffer(available())).toEqual({
      locked: true,
      hint: "Try Pro models free for 7 days"
    });
  });

  test("honors the active channel trial kill switch when capabilities are present", () => {
    const capabilities = {
      trial: { web: false, desktop: true, phone: false },
      referralAcquisition: true
    };
    expect(proModelOffer(available({ capabilities }))).toEqual({
      locked: true,
      hint: "Pro models come with Pro"
    });
    expect(proModelOffer(available({ capabilities }), { trialChannel: "desktop" })).toEqual({
      locked: true,
      hint: "Try Pro models free for 7 days"
    });
    const webEnabled = {
      trial: { web: true, desktop: false, phone: false },
      referralAcquisition: true
    };
    expect(proModelOffer(available({ capabilities: webEnabled }))).toEqual({
      locked: true,
      hint: "Try Pro models free for 7 days"
    });
    expect(
      proModelOffer(available({ capabilities: webEnabled }), { trialChannel: "desktop" })
    ).toEqual({
      locked: true,
      hint: "Pro models come with Pro"
    });
  });

  test("does not offer a trial when the server says the account is ineligible", () => {
    expect(
      proModelOffer(available({ trial: trial({ status: "ineligible", eligible: false }) }))
    ).toEqual({
      locked: true,
      hint: "Pro models come with Pro"
    });
    expect(
      proModelOffer(available({ trial: trial({ status: "available", eligible: false }) }))
    ).toEqual({
      locked: true,
      hint: "Pro models come with Pro"
    });
    expect(proModelOffer(overview())).toEqual({
      locked: true,
      hint: "Pro models come with Pro"
    });
  });

  test("leaves Pro models unlocked during an active reward, paid plan, trial, or team", () => {
    for (const unlocked of [
      freeReward(),
      paidPro(),
      trialActive(),
      trialCanceled(),
      teamActive()
    ]) {
      expect(proModelOffer(unlocked)).toEqual({ locked: false, hint: null });
    }
  });
});

describe("auth and referral offer selectors", () => {
  test("trialOfferEligible mirrors copyForAccess trial availability", () => {
    expect(
      trialOfferEligible(overview({ trial: trial({ status: "available", eligible: true }) }))
    ).toBe(true);
    expect(
      trialOfferEligible(overview({ trial: trial({ status: "available", eligible: false }) }))
    ).toBe(false);
    expect(
      trialOfferEligible(overview({ trial: trial({ status: "ineligible", eligible: false }) }))
    ).toBe(false);
    expect(trialOfferEligible(trialActive())).toBe(false);
    expect(trialOfferEligible(freeReward())).toBe(false);
  });

  test("trialOfferEligible honors channel capabilities and keeps legacy behavior when absent", () => {
    const offered = overview({ trial: trial({ status: "available", eligible: true }) });
    expect(trialOfferEligible(offered)).toBe(true);
    expect(
      trialOfferEligible({
        ...offered,
        capabilities: {
          trial: { web: true, desktop: false, phone: false },
          referralAcquisition: true
        }
      })
    ).toBe(true);
    expect(
      trialOfferEligible({
        ...offered,
        capabilities: {
          trial: { web: false, desktop: true, phone: true },
          referralAcquisition: true
        }
      })
    ).toBe(false);
    expect(
      trialOfferEligible(
        {
          ...offered,
          capabilities: {
            trial: { web: false, desktop: true, phone: false },
            referralAcquisition: true
          }
        },
        { trialChannel: "desktop" }
      )
    ).toBe(true);
  });

  test("referralEntryEnabled follows the server switch and acquisition capability", () => {
    expect(referralEntryEnabled(overview({ referral: referral() }))).toBe(true);
    expect(referralEntryEnabled(overview({ referral: referral({ enabled: false }) }))).toBe(false);
    expect(referralEntryEnabled(overview())).toBe(false);
    expect(
      referralEntryEnabled(
        overview({
          referral: referral(),
          capabilities: {
            trial: { web: true, desktop: true, phone: false },
            referralAcquisition: true
          }
        })
      )
    ).toBe(true);
    expect(
      referralEntryEnabled(
        overview({
          referral: referral(),
          capabilities: {
            trial: { web: true, desktop: true, phone: false },
            referralAcquisition: false
          }
        })
      )
    ).toBe(false);
  });

  test("canonical Teams overview with components still resolves Teams plan and stays quiet", () => {
    const team = teamActive({
      plan: "pro",
      entitlementSource: "team",
      components: [{ source: "team", plan: "pro", state: "normal", resetsAt: END }]
    });
    expect(planNavigationState(team)).toMatchObject({
      accountLabel: "Teams plan",
      label: "Teams plan",
      actionLabel: "Manage"
    });
    expect(usageNoticeState(team)).toBeNull();
  });
});

function authText(tree: ReactTestRenderer): string {
  return JSON.stringify(tree.toJSON());
}

function authButton(tree: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return tree.root.findAllByType("button").find((node) => node.props["aria-label"] === label);
}

const baseAuthProps: M1AuthGateProps = {
  status: "unentitled",
  message: null,
  pendingEmail: null,
  onSignIn: async () => {},
  onSignUp: async () => {},
  onResend: async () => {},
  onSignOut: () => {},
  onRetry: () => {}
};

async function renderAuth(props: M1AuthGateProps): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<M1AuthGate {...props} />);
  });
  return tree;
}

describe("M1AuthGate unentitled offer copy", () => {
  test("uses neutral paid-plan copy instead of team-invite-only copy", async () => {
    const tree = await renderAuth(baseAuthProps);
    const copy = authText(tree);
    expect(copy).toContain("This needs a paid plan.");
    expect(copy).toContain("Choose a plan to continue.");
    expect(copy).not.toContain("This account can't chat yet");
    expect(copy).not.toContain("Contact the person who invited you.");
    expect(authButton(tree, "Sign out")).toBeDefined();
    await act(async () => tree.unmount());
  });

  test("offers a quiet See Pro trial link only when eligible and billing can open plans", async () => {
    let opened = 0;
    const eligible = await renderAuth({
      ...baseAuthProps,
      onOpenPlans: () => {
        opened += 1;
      },
      trialEligible: true
    });
    const seeTrial = authButton(eligible, "See Pro trial");
    expect(seeTrial).toBeDefined();
    await act(async () => seeTrial?.props.onClick());
    expect(opened).toBe(1);

    const noBilling = await renderAuth({ ...baseAuthProps, trialEligible: true });
    expect(authButton(noBilling, "See Pro trial")).toBeUndefined();

    const ineligible = await renderAuth({
      ...baseAuthProps,
      onOpenPlans: () => {},
      trialEligible: false
    });
    expect(authButton(ineligible, "See Pro trial")).toBeUndefined();
    await act(async () => {
      eligible.unmount();
      noBilling.unmount();
      ineligible.unmount();
    });
  });

  test("shows the existing optional referral field only when referral is enabled", async () => {
    const tree = await renderAuth({
      ...baseAuthProps,
      onOpenPlans: () => {},
      referralEnabled: true
    });
    expect(authButton(tree, "Have a referral code?")).toBeDefined();
    expect(
      tree.root.findAllByType("input").some((node) => node.props.id === "m1-auth-referral-code")
    ).toBe(false);
    await act(async () => authButton(tree, "Have a referral code?")?.props.onClick());
    const field = tree.root
      .findAllByType("input")
      .find((node) => node.props.id === "m1-auth-referral-code");
    expect(field).toBeDefined();
    expect(field?.props.required).toBeUndefined();
    expect(field?.props.autoComplete).toBe("off");
    expect(authText(tree)).toContain("We'll apply it to this account.");
    expect(authText(tree)).not.toContain("You can add it after signing in too.");

    const off = await renderAuth({
      ...baseAuthProps,
      onOpenPlans: () => {},
      referralEnabled: false
    });
    expect(authButton(off, "Have a referral code?")).toBeUndefined();
    await act(async () => {
      tree.unmount();
      off.unmount();
    });
  });

  test("hides gate referral entry on phone platforms and applies or clears a code explicitly", async () => {
    for (const storePlatform of ["ios", "android"] as const) {
      const phone = await renderAuth({
        ...baseAuthProps,
        onOpenPlans: () => {},
        referralEnabled: true,
        storePlatform
      });
      expect(authButton(phone, "Have a referral code?")).toBeUndefined();
      await act(async () => phone.unmount());
    }

    const codes: string[] = [];
    const tree = await renderAuth({
      ...baseAuthProps,
      onOpenPlans: () => {},
      referralEnabled: true,
      onApplyReferralCode: async (code) => {
        codes.push(code);
        return { kind: "applied" };
      }
    });
    await act(async () => authButton(tree, "Have a referral code?")?.props.onClick());
    await act(async () => {
      tree.root
        .findAllByType("input")
        .find((node) => node.props.id === "m1-auth-referral-code")
        ?.props.onChange({ target: { value: "FRIEND_GATE" } });
    });
    const apply = tree.root.findByProps({ "data-testid": "m1-auth-referral-apply" });
    await act(async () => {
      apply.props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(codes).toEqual(["FRIEND_GATE"]);
    expect(authText(tree)).toContain("Referral code applied.");
    expect(
      tree.root.findAllByType("input").find((node) => node.props.id === "m1-auth-referral-code")
        ?.props.value
    ).toBe("");
    await act(async () => tree.unmount());

    const rejected = await renderAuth({
      ...baseAuthProps,
      onOpenPlans: () => {},
      referralEnabled: true,
      onApplyReferralCode: async () => ({ kind: "not_applied" })
    });
    await act(async () => authButton(rejected, "Have a referral code?")?.props.onClick());
    await act(async () => {
      rejected.root
        .findAllByType("input")
        .find((node) => node.props.id === "m1-auth-referral-code")
        ?.props.onChange({ target: { value: "BADCODE" } });
    });
    await act(async () => {
      rejected.root.findByProps({ "data-testid": "m1-auth-referral-apply" }).props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(authText(rejected)).toContain("We couldn't apply that code. You can still continue.");
    await act(async () => rejected.unmount());
  });
});

const MODELS: readonly M1Model[] = [
  {
    id: "gpt-120b",
    name: "GPT-OSS 120B",
    shortName: "GPT-OSS",
    description: null,
    contextWindow: 131_072,
    experimental: false,
    reasoning: null
  },
  {
    id: "deepseek-v4-1-flash",
    name: "DeepSeek V4.1 Flash",
    shortName: "DeepSeek",
    description: null,
    contextWindow: 1_048_576,
    experimental: false,
    reasoning: null
  }
];

describe("M1ModelPicker pro model hint", () => {
  test("renders the inline hint without adding an upgrade action", async () => {
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(
        <M1ModelPicker
          models={MODELS}
          model="gpt-120b"
          state="ready"
          defaultOpen
          onSelect={async () => {}}
          proModelHint="Try Pro models free for 7 days"
        />
      );
    });
    const hint = tree.root.findByProps({ "data-testid": "m1-model-hint" });
    expect(JSON.stringify(hint.children)).toContain("Try Pro models free for 7 days");
    expect(tree.root.findAllByProps({ "data-testid": "m1-model-hint" })).toHaveLength(1);
    await act(async () => tree.unmount());
  });

  test("omits the hint for unlocked or unavailable offer state", async () => {
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(
        <M1ModelPicker
          models={MODELS}
          model="gpt-120b"
          state="ready"
          defaultOpen
          onSelect={async () => {}}
          proModelHint={null}
        />
      );
    });
    expect(tree.root.findAllByProps({ "data-testid": "m1-model-hint" })).toHaveLength(0);
    await act(async () => tree.unmount());
  });
});
