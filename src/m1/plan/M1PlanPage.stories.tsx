import type { Meta, StoryObj } from "@storybook/react";
import type { BillingOverview, BillingPort } from "@/ports/billing";
import { WEBSITE_PLANS, WEBSITE_PRICING_PAGE } from "@/m1/fixtures/billingWebsite";
import { M1PlanPage } from "./M1PlanPage";

const FREE: BillingOverview = {
  plan: "free",
  subscription: null,
  usage: { state: "normal", resetsAt: null },
  plans: WEBSITE_PLANS,
  canPurchase: true,
  manageProvider: null,
  manageUrl: null,
  pricingPage: WEBSITE_PRICING_PAGE
};

const LEGACY_FREE: BillingOverview = {
  plan: "free",
  subscription: null,
  usage: { state: "normal", resetsAt: null },
  plans: WEBSITE_PLANS.map((plan) => {
    const {
      addedModels: _a,
      usageHeadline: _u,
      usageCompareLabel: _c,
      features: _f,
      trialNote: _t,
      display: _d,
      ...legacy
    } = plan;
    void _a;
    void _u;
    void _c;
    void _f;
    void _t;
    void _d;
    return legacy;
  }),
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

export const FreeIndia: Story = {
  args: {
    initialCurrency: "INR"
  }
};

export const LegacyFree: Story = {
  args: {
    billing: storyPort(LEGACY_FREE)
  }
};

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

export const NativeIos: Story = {
  args: {
    storePlatform: "ios",
    billing: storyPort(FREE, true)
  }
};
