import type { Meta, StoryObj } from "@storybook/react";
import type { BillingOverview, BillingPort } from "@/ports/billing";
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

const TRIAL_AVAILABLE: BillingOverview = {
  ...FREE,
  trial: {
    status: "available",
    eligible: true,
    days: 7,
    plan: "pro",
    consentVersion: "trial-2026-01"
  },
  capabilities: {
    trial: { web: true, desktop: true, phone: false },
    referralAcquisition: true
  }
};

function storyPort(overview: BillingOverview, native = false): BillingPort {
  return {
    async getOverview() {
      return { kind: "ok", overview };
    },
    async checkout() {
      return { kind: "ok", checkoutUrl: "https://checkout.example.test/session/1" };
    },
    ...(native
      ? {
          async purchase() {
            return { kind: "cancelled" as const };
          }
        }
      : {})
  };
}

const meta = {
  title: "M1/Plan",
  component: M1PlanPage,
  parameters: { layout: "fullscreen" },
  args: {
    onBack: () => {},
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

export const NativeIos: Story = {
  args: {
    storePlatform: "ios",
    billing: storyPort(FREE, true)
  }
};
