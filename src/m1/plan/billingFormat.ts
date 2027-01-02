import type {
  BillingChannel,
  BillingCurrency,
  BillingEntitlementSource,
  BillingPlanId,
  BillingSubscription
} from "@/ports/billing";

export const CHANNEL_LABELS: Readonly<Record<BillingChannel, string>> = {
  razorpay: "Razorpay",
  google_play: "Google Play",
  app_store: "App Store"
};

export const STORE_NAMES: Readonly<Record<"google_play" | "app_store", string>> = {
  google_play: "Google Play",
  app_store: "App Store"
};

/** Formats integer minor units without arithmetic; whole amounts drop the .00. */
export function formatBillingMoney(minor: number, currency: BillingCurrency): string {
  const whole = minor % 100 === 0;
  return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2
  }).format(minor / 100);
}

export function formatBillingDate(iso: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC"
  }).format(new Date(time));
}

export function capitalize(value: string): string {
  return value.length === 0 ? value : `${value[0]?.toUpperCase() ?? ""}${value.slice(1)}`;
}

export function planDisplayName(plan: BillingPlanId): string {
  switch (plan) {
    case "free":
      return "Free";
    case "pro":
      return "Pro";
    case "max":
      return "Max";
    case "ultra":
      return "Ultra";
  }
}

/** Plain words for the plan or source that owns one allowance component. */
export function usageComponentName(plan: BillingPlanId, source: BillingEntitlementSource): string {
  switch (source) {
    case "team":
      return "Teams plan";
    case "trial":
      return "Pro trial";
    case "reward":
      return "Pro from referral";
    case "paid":
      return planDisplayName(plan);
    case "free":
      return "Free";
  }
}

export function subscriptionStatusLabel(
  subscription: BillingSubscription,
  planName: string
): string {
  switch (subscription.status) {
    case "trialing":
      return `${planName} trial`;
    case "active":
      return subscription.cancelAtPeriodEnd ? "Cancelling" : "Active";
    case "past_due":
      return "Payment issue";
    case "canceled":
    case "expired":
      return "Ended";
  }
}

export function dateLabelFor(subscription: BillingSubscription): string {
  switch (subscription.status) {
    case "trialing":
      return "Trial ends";
    case "canceled":
    case "expired":
      return "Access ended";
    case "past_due":
      return "Current period ends";
    case "active":
      return subscription.cancelAtPeriodEnd ? "Access ends" : "Renews";
  }
}
