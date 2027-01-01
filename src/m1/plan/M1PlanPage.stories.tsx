import type { Meta, StoryObj } from "@storybook/react";
import type {
  BillingOverview,
  BillingPort,
  BillingStoreOffer,
  BillingTeamDetail,
  BillingTeamPort
} from "@/ports/billing";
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

const FREE_INELIGIBLE: BillingOverview = {
  ...FREE_TRIAL_PLAN,
  trial: {
    ...TRIAL_AVAILABLE.trial!,
    status: "ineligible",
    eligible: false
  },
  capabilities: {
    trial: { web: true, desktop: true, phone: false },
    referralAcquisition: true
  }
};

const TRIAL_PENDING: BillingOverview = {
  ...TRIAL_AVAILABLE,
  trial: {
    ...TRIAL_AVAILABLE.trial!,
    status: "pending"
  }
};

const TRIAL_CANCELED: BillingOverview = {
  ...TRIAL_ACTIVE,
  trial: {
    ...TRIAL_ACTIVE.trial!,
    status: "canceled"
  }
};

const TRIAL_CONVERTED: BillingOverview = {
  ...ACTIVE,
  billedPlan: "pro",
  entitlementSource: "paid",
  trial: {
    ...TRIAL_AVAILABLE.trial!,
    status: "converted",
    endsAt: "2027-01-08T10:30:00.000Z",
    firstChargeAt: "2027-01-08T10:30:00.000Z"
  },
  components: [
    {
      source: "paid",
      plan: "pro",
      state: "normal",
      resetsAt: ACTIVE.subscription!.currentPeriodEnd
    }
  ],
  capabilities: {
    trial: { web: true, desktop: true, phone: false },
    referralAcquisition: true
  }
};

const TRIAL_NEVER_SIMULTANEOUS: BillingOverview = {
  ...FREE_REWARD,
  trial: { ...TRIAL_AVAILABLE.trial! },
  capabilities: {
    trial: { web: true, desktop: true, phone: false },
    referralAcquisition: true
  }
};

const PRO_BANKED_REWARD: BillingOverview = {
  ...ACTIVE,
  billedPlan: "pro",
  entitlementSource: "paid",
  components: [
    {
      source: "paid",
      plan: "pro",
      state: "normal",
      resetsAt: ACTIVE.subscription!.currentPeriodEnd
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
    rewards: [{ id: "reward_banked_pro", days: 15, originalDays: 15, status: "banked" }],
    rewardDays: { pro: 15, max: 30, ultra: 60 }
  }
};

const REWARD_REVERSED: BillingOverview = {
  ...REFERRAL_REVERSED,
  referral: {
    ...REFERRAL_REVERSED.referral!,
    rewards: [{ id: "reward_reversed", days: 15, originalDays: 15, status: "reversed" }]
  }
};

const REWARD_REVIEW: BillingOverview = {
  ...REFERRAL_NO_CODE,
  referral: {
    ...REFERRAL_NO_CODE.referral!,
    rewards: [{ id: "reward_review", days: 30, originalDays: 30, status: "review" }]
  }
};

const REFERRAL_DISABLED: BillingOverview = {
  ...REFERRAL_NO_CODE,
  referral: {
    ...REFERRAL_NO_CODE.referral!,
    enabled: false,
    rewards: []
  }
};

const TEAM_WORKSPACE_ID = "ws-fixture-team-1";

const TEAM_MEMBER_DETAIL: BillingTeamDetail = {
  workspace: {
    id: TEAM_WORKSPACE_ID,
    name: "Acme Team",
    role: "member",
    createdAt: "2026-12-01T00:00:00.000Z"
  },
  subscription: {
    plan: "team",
    status: "active",
    seatCount: 3,
    billingCycle: "monthly",
    currency: "USD",
    perSeatMinor: 1000,
    amountMinor: 3000,
    baseMinor: 3000,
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

const TEAM_MEMBER: BillingOverview = {
  ...FREE,
  activeWorkspaceId: TEAM_WORKSPACE_ID,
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
      id: TEAM_WORKSPACE_ID,
      kind: "team",
      name: "Acme Team",
      role: "member",
      seatCount: 3,
      active: true
    }
  ],
  team: {
    enabled: true,
    minSeats: 2,
    usageMultiplier: 20,
    prices: priceSet(1000, 10000)
  },
  entitlementSource: "team",
  components: [
    {
      source: "team",
      plan: "pro",
      state: "normal",
      resetsAt: "2027-01-21T00:00:00.000Z"
    }
  ],
  capabilities: {
    trial: { web: true, desktop: true, phone: false },
    referralAcquisition: true
  }
};

function storyTeamPort(detail: BillingTeamDetail): BillingTeamPort {
  return {
    async getTeam(workspaceId) {
      return workspaceId === detail.workspace.id ? { kind: "ok", detail } : { kind: "not-found" };
    },
    async switchWorkspace(id) {
      return { kind: "ok", activeWorkspaceId: id };
    },
    async createCheckout() {
      return { kind: "team-unavailable" };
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

function storyPort(
  overview: BillingOverview,
  native = false,
  storeOffer?: BillingStoreOffer | null,
  team?: BillingTeamPort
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
    ...(team === undefined ? {} : { team }),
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

export const FreeIneligible: Story = {
  args: {
    billing: storyPort(FREE_INELIGIBLE)
  }
};

export const TrialPending: Story = {
  args: {
    billing: storyPort(TRIAL_PENDING)
  }
};

export const TrialCanceled: Story = {
  args: {
    billing: storyPort(TRIAL_CANCELED)
  }
};

export const TrialConverted: Story = {
  args: {
    billing: storyPort(TRIAL_CONVERTED)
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

export const TrialNeverSimultaneous: Story = {
  args: {
    billing: storyPort(TRIAL_NEVER_SIMULTANEOUS)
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

export const ProBankedReward: Story = {
  args: {
    billing: storyPort(PRO_BANKED_REWARD)
  },
  play: referralPlay()
};

export const RewardReversed: Story = {
  args: {
    billing: storyPort(REWARD_REVERSED)
  },
  play: referralPlay()
};

export const RewardReview: Story = {
  args: {
    billing: storyPort(REWARD_REVIEW)
  },
  play: referralPlay()
};

export const ReferralDisabled: Story = {
  args: {
    billing: storyPort(REFERRAL_DISABLED)
  }
};

export const TeamMember: Story = {
  args: {
    billing: storyPort(TEAM_MEMBER, false, undefined, storyTeamPort(TEAM_MEMBER_DETAIL))
  },
  play: async ({ canvasElement }) => {
    await settle();
    canvasElement
      .querySelector('[data-testid="m1-team-plan-summary"]')
      ?.scrollIntoView({ block: "start" });
    await settle();
  }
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

export const NativeIosOfferUnavailable: Story = {
  args: {
    storePlatform: "ios",
    billing: storyPort(PHONE_STORE_TRIAL, true, null)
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
