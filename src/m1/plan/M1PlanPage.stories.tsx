import type { Meta, StoryObj } from "@storybook/react";
import type { BillingOverview, BillingPort, BillingStoreOffer } from "@/ports/billing";
import { M1PlanPage } from "./M1PlanPage";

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

const FREE: BillingOverview = {
  plan: "free",
  subscription: null,
  usage: { state: "normal", resetsAt: null },
  plans: PLANS,
  canPurchase: true,
  manageProvider: null,
  manageUrl: null
};

const ACTIVE: BillingOverview = {
  ...FREE,
  plan: "pro",
  usage: { state: "normal", resetsAt: "2027-01-01T00:00:00.000Z" },
  subscription: {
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
    trialEndsAt: null
  }
};

const LOW_USAGE: BillingOverview = {
  ...FREE,
  usage: { state: "low", resetsAt: "2027-01-01T00:00:00.000Z" }
};

const EXHAUSTED: BillingOverview = {
  ...FREE,
  usage: { state: "exhausted", resetsAt: "2027-01-01T00:00:00.000Z" }
};

const FREE_TRIAL_PLAN: BillingOverview = {
  ...FREE,
  entitlementSource: "free",
  components: [
    {
      source: "free",
      plan: "free",
      state: "normal",
      resetsAt: "2027-02-01T00:00:00.000Z"
    }
  ]
};

const TRIAL_AVAILABLE: BillingOverview = {
  ...FREE_TRIAL_PLAN,
  trial: {
    status: "available",
    eligible: true,
    days: 7,
    plan: "pro",
    consentVersion: "trial-2026-01",
    endsAt: "2027-01-08T10:30:00.000Z",
    firstChargeAt: "2027-01-08T10:30:00.000Z"
  },
  capabilities: {
    trial: { web: true, desktop: true, phone: false },
    referralAcquisition: true
  }
};

const FREE_REWARD: BillingOverview = {
  ...FREE,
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
  ]
};

const TRIAL_ACTIVE: BillingOverview = {
  ...FREE,
  plan: "pro",
  entitlementSource: "trial",
  trial: {
    status: "active",
    eligible: true,
    days: 7,
    plan: "pro",
    consentVersion: "trial-2026-01",
    endsAt: "2027-01-08T10:30:00.000Z",
    firstChargeAt: "2027-01-08T10:30:00.000Z"
  },
  subscription: {
    ...ACTIVE.subscription!,
    status: "trialing",
    currentPeriodEnd: "2027-01-08T10:30:00.000Z",
    trialEndsAt: "2027-01-08T10:30:00.000Z"
  },
  components: [
    {
      source: "trial",
      plan: "pro",
      state: "low",
      resetsAt: "2027-01-08T10:30:00.000Z"
    }
  ],
  referral: {
    enabled: true,
    canClaim: false,
    rewards: [],
    rewardDays: { pro: 15, max: 30, ultra: 60 }
  }
};

const TRIAL_EXHAUSTED: BillingOverview = {
  ...TRIAL_ACTIVE,
  usage: { state: "exhausted", resetsAt: "2027-01-08T10:30:00.000Z" },
  components: [
    {
      source: "trial",
      plan: "pro",
      state: "exhausted",
      resetsAt: "2027-01-08T10:30:00.000Z"
    }
  ]
};

const FAILED_CONVERSION: BillingOverview = {
  ...FREE,
  plan: "pro",
  entitlementSource: "paid",
  subscription: {
    ...ACTIVE.subscription!,
    status: "past_due",
    amountMinor: 2900,
    baseMinor: 2900,
    taxMinor: 0,
    taxIncluded: false,
    currentPeriodEnd: "2027-01-09T08:00:00.000Z"
  },
  notices: [
    {
      id: "payment_failed_1",
      kind: "payment_failed",
      dueAt: "2027-01-09T08:00:00.000Z"
    }
  ],
  manageUrl: null,
  supportUrl: null
};

const MAX_BANKED_REWARD: BillingOverview = {
  ...FREE,
  plan: "max",
  billedPlan: "max",
  entitlementSource: "paid",
  subscription: {
    ...ACTIVE.subscription!,
    plan: "max",
    amountMinor: 9900,
    baseMinor: 9900,
    currentPeriodEnd: "2027-02-08T10:30:00.000Z"
  },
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
    code: "COTTAGE-FRIEND-8K2M",
    sharePath: "/refer/COTTAGE-FRIEND-8K2M",
    rewards: [
      {
        id: "reward_banked",
        days: 30,
        originalDays: 30,
        status: "banked"
      }
    ],
    rewardDays: { pro: 15, max: 30, ultra: 60 }
  }
};

const REFERRAL_NO_CODE: BillingOverview = {
  ...FREE,
  capabilities: {
    trial: { web: true, desktop: true, phone: false },
    referralAcquisition: true
  },
  referral: {
    enabled: true,
    canClaim: false,
    rewards: [],
    rewardDays: { pro: 15, max: 30, ultra: 60 }
  }
};

const REFERRAL_CODE: BillingOverview = {
  ...REFERRAL_NO_CODE,
  referral: {
    enabled: true,
    canClaim: false,
    code: "COTTAGE-FRIEND-8K2M",
    sharePath: "/refer/COTTAGE-FRIEND-8K2M",
    rewards: [],
    rewardDays: { pro: 15, max: 30, ultra: 60 }
  }
};

const REFERRAL_REVERSED: BillingOverview = {
  ...FREE,
  plan: "max",
  billedPlan: "max",
  entitlementSource: "paid",
  subscription: {
    ...ACTIVE.subscription!,
    plan: "max",
    amountMinor: 9900,
    baseMinor: 9900,
    currentPeriodEnd: "2027-02-08T10:30:00.000Z"
  },
  components: [
    {
      source: "paid",
      plan: "max",
      state: "normal",
      resetsAt: "2027-02-08T10:30:00.000Z"
    }
  ],
  capabilities: {
    trial: { web: true, desktop: true, phone: false },
    referralAcquisition: true
  },
  referral: {
    enabled: true,
    canClaim: false,
    code: "COTTAGE-FRIEND-8K2M",
    sharePath: "/refer/COTTAGE-FRIEND-8K2M",
    rewards: [
      { id: "reward_reversed", days: 15, originalDays: 15, status: "reversed" },
      { id: "reward_review", days: 30, originalDays: 30, status: "review" },
      { id: "reward_banked", days: 30, originalDays: 30, status: "banked" }
    ],
    rewardDays: { pro: 15, max: 30, ultra: 60 }
  }
};

const REFERRAL_PHONE_HIDDEN: BillingOverview = {
  ...FREE,
  capabilities: {
    trial: { web: false, desktop: false, phone: true },
    referralAcquisition: false
  },
  referral: {
    enabled: true,
    canClaim: true,
    code: "COTTAGE-FRIEND-8K2M",
    sharePath: "/refer/COTTAGE-FRIEND-8K2M",
    rewards: [],
    rewardDays: { pro: 15, max: 30, ultra: 60 }
  }
};

const PHONE_TRIAL_IGNORED: BillingOverview = {
  ...TRIAL_AVAILABLE,
  capabilities: {
    trial: { web: true, desktop: true, phone: true },
    referralAcquisition: false
  },
  referral: {
    enabled: true,
    canClaim: true,
    code: "COTTAGE-FRIEND-8K2M",
    sharePath: "/refer/COTTAGE-FRIEND-8K2M",
    rewards: [],
    rewardDays: { pro: 15, max: 30, ultra: 60 }
  }
};

const PHONE_STORE_TRIAL: BillingOverview = {
  ...FREE_TRIAL_PLAN,
  capabilities: {
    trial: { web: false, desktop: false, phone: true },
    referralAcquisition: false
  }
};

function storyPort(
  overview: BillingOverview,
  native = false,
  storeOffer?: BillingStoreOffer | null
): BillingPort {
  return {
    async getOverview() {
      return { kind: "ok", overview };
    },
    async checkout() {
      return { kind: "ok", checkoutUrl: "https://checkout.example.test/session/1" };
    },
    async cancelSubscription() {
      return { kind: "ok" as const, status: "pending" as const };
    },
    async claimReferral() {
      return { kind: "not_applied" as const };
    },
    async rotateReferralCode() {
      return { kind: "unavailable" as const };
    },
    ...(native
      ? {
          async purchase() {
            return { kind: "cancelled" as const };
          },
          ...(storeOffer !== undefined
            ? {
                async getStoreOffer(): Promise<BillingStoreOffer | null> {
                  return storeOffer;
                }
              }
            : {})
        }
      : {})
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 120));
}

function clickButton(canvasElement: HTMLElement, label: string): void {
  const target = Array.from(canvasElement.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === label
  );
  target?.click();
}

function scrollToReferral(canvasElement: HTMLElement): void {
  canvasElement
    .querySelector('[data-testid="m1-plan-referral"]')
    ?.scrollIntoView({ block: "start" });
}

function referralPlay() {
  return async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await settle();
    scrollToReferral(canvasElement);
    await settle();
  };
}

const meta = {
  title: "M1/Plan",
  component: M1PlanPage,
  parameters: { layout: "fullscreen" },
  args: {
    onBack: () => {},
    onOpenSettings: () => {},
    initialCurrency: "USD" as const,
    billing: storyPort(FREE)
  },
  render: (args) => (
    <div data-m1-app className="flex h-dvh min-h-dvh w-full bg-m1-canvas text-m1-ink">
      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-m1-canvas">
        <M1PlanPage {...args} />
      </main>
    </div>
  )
} satisfies Meta<typeof M1PlanPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Free: Story = {};

export const Active: Story = {
  args: {
    billing: storyPort(ACTIVE)
  }
};

export const LowUsage: Story = {
  args: {
    billing: storyPort(LOW_USAGE)
  }
};

export const Exhausted: Story = {
  args: {
    billing: storyPort(EXHAUSTED)
  }
};

export const TrialAvailable: Story = {
  args: {
    billing: storyPort(TRIAL_AVAILABLE)
  }
};

export const TrialTermsChecked: Story = {
  args: {
    billing: storyPort(TRIAL_AVAILABLE)
  },
  play: async ({ canvasElement }) => {
    await settle();
    clickButton(canvasElement, "Start 7-day Pro trial");
    await settle();
    canvasElement.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click();
    await settle();
    canvasElement
      .querySelector('[data-testid="m1-plan-trial-terms"]')
      ?.scrollIntoView({ block: "center" });
    await settle();
  }
};

export const FreeReward: Story = {
  args: {
    billing: storyPort(FREE_REWARD)
  },
  play: referralPlay()
};

export const TrialActive: Story = {
  args: {
    billing: storyPort(TRIAL_ACTIVE)
  }
};

export const TrialCancelSheet: Story = {
  args: {
    billing: storyPort(TRIAL_ACTIVE)
  },
  play: async ({ canvasElement }) => {
    await settle();
    clickButton(canvasElement, "Cancel auto-renew");
    await settle();
  }
};

export const TrialExhausted: Story = {
  args: {
    billing: storyPort(TRIAL_EXHAUSTED)
  }
};

export const FailedConversion: Story = {
  args: {
    billing: storyPort(FAILED_CONVERSION)
  }
};

export const MaxBankedReward: Story = {
  args: {
    billing: storyPort(MAX_BANKED_REWARD)
  },
  play: referralPlay()
};

export const ReferralNoCode: Story = {
  args: {
    billing: storyPort(REFERRAL_NO_CODE)
  },
  play: referralPlay()
};

export const ReferralCode: Story = {
  args: {
    billing: storyPort(REFERRAL_CODE)
  },
  play: referralPlay()
};

export const ReferralReversed: Story = {
  args: {
    billing: storyPort(REFERRAL_REVERSED)
  },
  play: referralPlay()
};

export const ReferralPhoneHidden: Story = {
  args: {
    storePlatform: "ios",
    billing: storyPort(REFERRAL_PHONE_HIDDEN, true)
  }
};

export const NativeIos: Story = {
  args: {
    storePlatform: "ios",
    billing: storyPort(FREE, true)
  }
};

export const NativeIosTrialIgnored: Story = {
  args: {
    storePlatform: "ios",
    billing: storyPort(PHONE_TRIAL_IGNORED, true, null)
  },
  play: async () => {
    await settle();
  }
};

export const NativeIosStoreTrial: Story = {
  args: {
    storePlatform: "ios",
    billing: storyPort(PHONE_STORE_TRIAL, true, {
      productId: "ai.cottage.app.pro.monthly",
      eligibleForTrial: true,
      localizedPrice: "$29.99",
      localizedPeriod: "month",
      title: "Cottage Pro"
    })
  },
  play: async ({ canvasElement }) => {
    await settle();
    canvasElement
      .querySelector('[data-testid="m1-plan-store-trial-pro"]')
      ?.scrollIntoView({ block: "center" });
    await settle();
  }
};

export const NativeAndroidStoreTrial: Story = {
  args: {
    storePlatform: "android",
    billing: storyPort(PHONE_STORE_TRIAL, true, {
      productId: "cottage_pro_monthly",
      eligibleForTrial: true,
      localizedPrice: "₹2,499.00",
      localizedPeriod: "month",
      title: "Cottage Pro"
    })
  },
  play: async ({ canvasElement }) => {
    await settle();
    canvasElement
      .querySelector('[data-testid="m1-plan-store-trial-pro"]')
      ?.scrollIntoView({ block: "center" });
    await settle();
  }
};
