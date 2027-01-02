/**
 * Fixture-only pricing metadata matching the deployed website copy. No real
 * customer, payment, or provider identifiers live here.
 */
import type {
  BillingPlan,
  BillingPlanDisplay,
  BillingPlanId,
  BillingPricingPage,
  BillingTeamCatalog
} from "@/ports/billing";

function planDisplay(
  prices: {
    readonly usdMonthly: string;
    readonly usdYearly: string;
    readonly usdApprox: string;
    readonly usdSave: string;
    readonly inrMonthly: string;
    readonly inrYearly: string;
    readonly inrApprox: string;
    readonly inrSave: string;
  },
  options: {
    readonly monthlyPeriod: string;
    readonly yearlyPeriod: string;
    readonly inrTax: string | null;
  }
): BillingPlanDisplay {
  return {
    USD: {
      monthlyPrice: prices.usdMonthly,
      yearlyPrice: prices.usdYearly,
      monthlyPeriod: options.monthlyPeriod,
      yearlyPeriod: options.yearlyPeriod,
      taxLabel: null,
      yearlyApprox: prices.usdApprox,
      yearlySave: prices.usdSave
    },
    INR: {
      monthlyPrice: prices.inrMonthly,
      yearlyPrice: prices.inrYearly,
      monthlyPeriod: options.monthlyPeriod,
      yearlyPeriod: options.yearlyPeriod,
      taxLabel: options.inrTax,
      yearlyApprox: prices.inrApprox,
      yearlySave: prices.inrSave
    }
  };
}

const PERIOD = {
  monthlyPeriod: "/ month",
  yearlyPeriod: "/ year"
};

const TEAM_PERIOD = {
  monthlyPeriod: "/ month / user",
  yearlyPeriod: "/ year / user"
};

export const WEBSITE_FREE_PLAN: BillingPlan = {
  id: "free",
  name: "Free",
  tagline: "Try cottage",
  models: ["GPT-OSS"],
  usageMultiplier: 1,
  usageHeadline: null,
  prices: null,
  features: [
    { label: "Chat, connected tools, image & doc upload, web search", included: true },
    { label: "GPT-OSS", included: true },
    { label: "No card required", included: true },
    { label: "Voice", included: false },
    { label: "Remote Control", included: false },
    { label: "Remote Machine", included: false }
  ],
  trialNote: { label: "1-week Pro trial", detail: "after adding a payment method" },
  display: {
    USD: {
      monthlyPrice: "$0",
      yearlyPrice: "$0",
      monthlyPeriod: "/ month",
      yearlyPeriod: "/ year",
      taxLabel: null,
      yearlyApprox: null,
      yearlySave: null
    },
    INR: {
      monthlyPrice: "Rs. 0",
      yearlyPrice: "Rs. 0",
      monthlyPeriod: "/ month",
      yearlyPeriod: "/ year",
      taxLabel: null,
      yearlyApprox: null,
      yearlySave: null
    }
  }
};

export const WEBSITE_PRO_PLAN: BillingPlan = {
  id: "pro",
  name: "Pro",
  tagline: "For everyday work",
  models: ["GPT-OSS", "DeepSeek V4.1 Flash 1214", "Gemma 4", "Inkling 2"],
  usageMultiplier: 20,
  usageHeadline: "Higher Usage",
  usageCompareLabel: "Higher usage",
  addedModels: ["DeepSeek V4.1 Flash 1214", "Gemma 4", "Inkling 2"],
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
  },
  features: [
    { label: "Everything in Free", included: true },
    { label: "Voice", included: true },
    { label: "Remote Control", included: true },
    { label: "Remote Machine", included: true },
    { label: "Adds DeepSeek V4.1 Flash 1214, Gemma 4, Inkling 2", included: true }
  ],
  display: planDisplay(
    {
      usdMonthly: "$29",
      usdYearly: "$299",
      usdApprox: "≈ $24.92 / month",
      usdSave: "Save $49 a year",
      inrMonthly: "Rs. 2,999",
      inrYearly: "Rs. 29,999",
      inrApprox: "≈ Rs. 2,500 / month + 18% GST",
      inrSave: "Save Rs. 7,069 a year"
    },
    { ...PERIOD, inrTax: "+ 18% GST" }
  )
};

export const WEBSITE_MAX_PLAN: BillingPlan = {
  id: "max",
  name: "Max",
  tagline: "For all-day work",
  models: [
    "GPT-OSS",
    "DeepSeek V4.1 Flash 1214",
    "Gemma 4",
    "Inkling 2",
    "Kimi K3.1 Pro",
    "GLM 5.3"
  ],
  usageMultiplier: 80,
  usageHeadline: "4× Pro usage",
  usageCompareLabel: "4× Pro",
  addedModels: ["Kimi K3.1 Pro", "GLM 5.3"],
  prices: {
    USD: { monthlyMinor: 9900, yearlyMinor: 99900, taxIncluded: false },
    INR: {
      monthlyMinor: 1179900,
      yearlyMinor: 11799900,
      baseMonthlyMinor: 999900,
      taxMonthlyMinor: 180000,
      baseYearlyMinor: 9999900,
      taxYearlyMinor: 1800000,
      taxIncluded: true
    }
  },
  features: [
    { label: "Everything in Pro", included: true },
    { label: "Adds Kimi K3.1 Pro & GLM 5.3", included: true }
  ],
  display: planDisplay(
    {
      usdMonthly: "$99",
      usdYearly: "$999",
      usdApprox: "≈ $83.25 / month",
      usdSave: "Save $189 a year",
      inrMonthly: "Rs. 9,999",
      inrYearly: "Rs. 99,999",
      inrApprox: "≈ Rs. 8,333 / month + 18% GST",
      inrSave: "Save Rs. 23,589 a year"
    },
    { ...PERIOD, inrTax: "+ 18% GST" }
  )
};

export const WEBSITE_ULTRA_PLAN: BillingPlan = {
  id: "ultra",
  name: "Ultra",
  tagline: "For your longest tasks",
  models: [
    "GPT-OSS",
    "DeepSeek V4.1 Flash 1214",
    "Gemma 4",
    "Inkling 2",
    "Kimi K3.1 Pro",
    "GLM 5.3"
  ],
  usageMultiplier: 240,
  usageHeadline: "3× Max usage",
  usageCompareLabel: "3× Max",
  addedModels: [],
  prices: {
    USD: { monthlyMinor: 19900, yearlyMinor: 199900, taxIncluded: false },
    INR: {
      monthlyMinor: 2359900,
      yearlyMinor: 23599900,
      baseMonthlyMinor: 1999900,
      taxMonthlyMinor: 360000,
      baseYearlyMinor: 19999900,
      taxYearlyMinor: 3600000,
      taxIncluded: true
    }
  },
  features: [
    { label: "Everything in Max", included: true },
    { label: "All six models included", included: true },
    { label: "The largest usage allowance", included: true }
  ],
  display: planDisplay(
    {
      usdMonthly: "$199",
      usdYearly: "$1999",
      usdApprox: "≈ $166.58 / month",
      usdSave: "Save $389 a year",
      inrMonthly: "Rs. 19,999",
      inrYearly: "Rs. 1,99,999",
      inrApprox: "≈ Rs. 16,667 / month + 18% GST",
      inrSave: "Save Rs. 47,189 a year"
    },
    { ...PERIOD, inrTax: "+ 18% GST" }
  )
};

export const WEBSITE_PLANS: readonly BillingPlan[] = [
  WEBSITE_FREE_PLAN,
  WEBSITE_PRO_PLAN,
  WEBSITE_MAX_PLAN,
  WEBSITE_ULTRA_PLAN
];

export const WEBSITE_TEAM_CATALOG: BillingTeamCatalog = {
  enabled: true,
  minSeats: 2,
  usageMultiplier: 40,
  prices: {
    USD: { monthlyMinor: 4900, yearlyMinor: 49900, taxIncluded: false },
    INR: {
      monthlyMinor: 589900,
      yearlyMinor: 5899900,
      baseMonthlyMinor: 499900,
      taxMonthlyMinor: 90000,
      baseYearlyMinor: 4999900,
      taxYearlyMinor: 900000,
      taxIncluded: true
    }
  },
  name: "Teams",
  tagline: "For teams, priced per user",
  usageHeadline: "2× Pro usage per member",
  features: [
    { label: "Everything in Pro", included: true },
    { label: "Credits pooled across the team", included: true },
    { label: "One bill for the whole team", included: true }
  ],
  display: planDisplay(
    {
      usdMonthly: "$49",
      usdYearly: "$499",
      usdApprox: "≈ $41.58 / user / month",
      usdSave: "Save $89 a year",
      inrMonthly: "Rs. 4,999",
      inrYearly: "Rs. 49,999",
      inrApprox: "≈ Rs. 4,167 / user / month + 18% GST",
      inrSave: "Save Rs. 11,789 a year"
    },
    { ...TEAM_PERIOD, inrTax: "+ 18% GST" }
  )
};

export const WEBSITE_PRICING_PAGE: BillingPricingPage = {
  lead: "Every plan includes end-to-end encryption",
  annualBadge: "Save up to 17%",
  compare: {
    title: "Compare plans",
    hint: "Scroll sideways to see every plan",
    columns: ["Free", "Pro", "Max", "Ultra"],
    groups: [
      {
        label: "Usage",
        rows: [
          {
            label: "Usage allowance",
            values: ["Limited usage", "Higher usage", "4× Pro", "3× Max"]
          }
        ]
      },
      {
        label: "Models",
        rows: [
          { label: "GPT-OSS", values: [true, true, true, true] },
          { label: "DeepSeek V4.1 Flash 1214", values: [false, true, true, true] },
          { label: "Gemma 4", values: [false, true, true, true] },
          { label: "Inkling 2", values: [false, true, true, true] },
          { label: "Kimi K3.1 Pro", values: [false, false, true, true] },
          { label: "GLM 5.3", values: [false, false, true, true] }
        ]
      },
      {
        label: "Workspace",
        rows: [
          {
            label: "Chat, connected tools, uploads and web search",
            values: [true, true, true, true]
          },
          { label: "Voice", values: [false, true, true, true] },
          { label: "Remote Control", values: [false, true, true, true] },
          { label: "Remote Machine", values: [false, true, true, true] }
        ]
      }
    ]
  },
  enterprise: {
    name: "Enterprises",
    note: "Contact our sales team to discuss enterprise pricing",
    ctaLabel: "Contact Sales",
    email: "sales@abhigya.ai",
    subject: "cottage Enterprise"
  },
  referrals: {
    heading: "Invite a friend and both of you get free Pro",
    nameColumn: "Your friend choose",
    rewardColumn: "Both of you get",
    rewards: [
      { plan: "Pro", reward: "15 days of Pro" },
      { plan: "Max", reward: "1 month of Pro" },
      { plan: "Ultra", reward: "2 months of Pro" }
    ]
  }
};

export const WEBSITE_PLAN_IDS: readonly BillingPlanId[] = ["free", "pro", "max", "ultra"];
