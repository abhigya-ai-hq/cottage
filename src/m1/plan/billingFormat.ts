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

function readBrowserLocale(): string | undefined {
  try {
    return typeof navigator === "undefined" ? undefined : navigator.language;
  } catch {
    return undefined;
  }
}

function readBrowserTimeZone(): string | undefined {
  try {
    return typeof Intl === "undefined"
      ? undefined
      : Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

function localeRegion(locale: string | null | undefined): string | null {
  if (locale === null || locale === undefined) return null;
  const parts = locale.replace(/_/g, "-").toLowerCase().split("-");
  if (parts.length < 2) return null;
  return parts.find((part, index) => index > 0 && /^[a-z]{2}$/.test(part)) ?? null;
}

/**
 * INR for an India time zone or any locale with an India region (en-IN, hi-IN,
 * and so on); every other surface starts in USD. The page has no currency
 * selector, so this is the one guess it makes from the device.
 */
export function defaultBillingCurrency(
  locale?: string | null,
  timeZone?: string | null
): BillingCurrency {
  const resolvedLocale = locale ?? readBrowserLocale();
  const resolvedZone = timeZone ?? readBrowserTimeZone();
  const normalizedZone = resolvedZone?.trim();
  if (
    normalizedZone === "Asia/Kolkata" ||
    normalizedZone === "Asia/Calcutta" ||
    localeRegion(resolvedLocale) === "in"
  ) {
    return "INR";
  }
  return "USD";
}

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

/** Whole-percent saving from integer minor units, floored so it never overstates. */
export function savingPercent(monthlyMinor: number, yearlyMinor: number): number | null {
  if (monthlyMinor <= 0 || yearlyMinor <= 0) return null;
  const fullYearMinor = monthlyMinor * 12;
  if (!Number.isSafeInteger(fullYearMinor) || yearlyMinor >= fullYearMinor) return null;
  return Math.floor(((fullYearMinor - yearlyMinor) * 100) / fullYearMinor);
}

/**
 * A readable monthly figure for a yearly price, rounded to the nearest whole
 * major unit so the comparison stays honest about being approximate.
 */
export function monthlyEquivalentMinor(yearlyMinor: number): number {
  return Math.round(yearlyMinor / 12 / 100) * 100;
}

/** What twelve monthly payments would cost without the yearly discount. */
export function originalYearlyMinor(monthlyMinor: number): number {
  return monthlyMinor * 12;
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
      return "Team plan";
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
