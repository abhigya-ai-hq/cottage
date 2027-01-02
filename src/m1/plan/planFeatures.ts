import type { BillingOverview, BillingPlanId, BillingUsageComponent } from "@/ports/billing";
import { getPlatformType, hasTauriRuntime } from "@/utils/platform";
import {
  copyForAccess,
  formatOfferMoment,
  type OfferCopyOptions,
  type TrialChannel
} from "./offers/offerCopy";

/** Plain-language model count: "All N models" only when it covers every catalog model. */
export function planModelsHeadline(count: number, total: number): string {
  if (total > 0 && count >= total) {
    return count === 1 ? "All 1 model" : `All ${count} models`;
  }
  return count === 1 ? "1 model" : `${count} models`;
}

/** Distinct models across the published plans. */
export function countDistinctModels(modelsByPlan: readonly (readonly string[])[]): number {
  const all = new Set<string>();
  for (const models of modelsByPlan) {
    for (const model of models) all.add(model);
  }
  return all.size;
}

/** Sales headline for the server-published relative monthly allowance. */
export function usageHeadline(multiplier: number): string {
  return multiplier <= 1 ? "Starter usage" : `${multiplier}× more usage`;
}

/** One grounded sentence describing the allowance tier. */
export function usageDetail(multiplier: number): string {
  return multiplier <= 1
    ? "A light monthly allowance to try Cottage."
    : `${multiplier}× the monthly usage allowance of Free.`;
}

/** Ordinal strength (1 to 4 bars) for a multiplier within the catalog's tiers. */
export function usageLevel(multiplier: number, allMultipliers: readonly number[]): 1 | 2 | 3 | 4 {
  const tiers = [...new Set(allMultipliers)].sort((left, right) => left - right);
  const rank = tiers.indexOf(multiplier);
  if (rank < 0 || tiers.length === 0) return 1;
  const level = Math.ceil(((rank + 1) / tiers.length) * 4);
  return Math.min(4, Math.max(1, level)) as 1 | 2 | 3 | 4;
}

export interface PlanNavigationState {
  readonly accountLabel: string;
  readonly label: string;
  readonly actionLabel: string;
  readonly attention: boolean;
}

export type UsageNoticeAction = "Continue with Pro" | "Upgrade" | "See plans";

export interface UsageNoticeState {
  readonly message: string;
  readonly actionLabel: UsageNoticeAction;
}

export interface ProModelOfferState {
  readonly locked: boolean;
  readonly hint: string | null;
}

const PLAN_RANK: Readonly<Record<BillingPlanId, number>> = {
  free: 0,
  pro: 1,
  max: 2,
  ultra: 3
};

function formatMoment(iso: string, options: OfferCopyOptions): string {
  return formatOfferMoment(iso, options.locale ?? "en-US", options.timeZone);
}

function currentPlanForAccess(
  overview: BillingOverview,
  state: ReturnType<typeof copyForAccess>["state"]
): BillingPlanId {
  switch (state) {
    case "trial_active":
    case "trial_canceled":
    case "trial_exhausted":
    case "reward_active":
      return "pro";
    case "paid":
    case "past_due":
      return (
        overview.billedPlan ??
        overview.subscription?.plan ??
        (overview.plan === "free" ? "pro" : overview.plan)
      );
    case "team":
      return overview.plan;
    case "trial_available":
    case "trial_pending":
    case "free":
      return "free";
  }
}

function higherPlanExists(
  overview: BillingOverview,
  state: ReturnType<typeof copyForAccess>["state"]
): boolean {
  if (state === "team") return false;
  const current = PLAN_RANK[currentPlanForAccess(overview, state)];
  return overview.plans.some((plan) => PLAN_RANK[plan.id] > current);
}

function freeActionLabel(overview: BillingOverview): UsageNoticeAction {
  return higherPlanExists(overview, "free") ? "Upgrade" : "See plans";
}

/**
 * The sidebar plan row and account-menu label, resolved from the overview's
 * effective entitlement. Legacy overviews without the new offer fields keep
 * the old plan-name rows and the legacy usage-warning row.
 */
export function planNavigationState(
  overview: BillingOverview,
  options: OfferCopyOptions = {}
): PlanNavigationState {
  const access = copyForAccess(overview, options);
  let state: PlanNavigationState;

  switch (access.state) {
    case "team":
      state = {
        accountLabel: "Teams plan",
        label: "Teams plan",
        actionLabel: "Manage",
        attention: false
      };
      break;
    case "trial_active":
      state = {
        accountLabel: "Pro trial",
        label: "Pro trial",
        actionLabel: "Manage",
        attention: false
      };
      break;
    case "trial_canceled":
      state = {
        accountLabel: "Pro trial",
        label: "Pro trial",
        actionLabel:
          access.endsAt === undefined
            ? "Canceled"
            : `Canceled — ends ${formatMoment(access.endsAt, options)}`,
        attention: false
      };
      break;
    case "trial_exhausted":
      state = {
        accountLabel: "Pro trial ended",
        label: "Pro trial ended",
        actionLabel: "Continue with Pro",
        attention: true
      };
      break;
    case "trial_pending":
      state = {
        accountLabel: "Confirming your trial",
        label: "Confirming your trial",
        actionLabel: "See plans",
        attention: false
      };
      break;
    case "reward_active":
      state = {
        accountLabel: "Pro",
        label: "Pro",
        actionLabel: "Referral days",
        attention: false
      };
      break;
    case "paid":
      state = {
        accountLabel: access.name,
        label: `${access.name} plan`,
        actionLabel: "Manage",
        attention: false
      };
      break;
    case "past_due":
      state = {
        accountLabel: access.name,
        label: `${access.name} plan`,
        actionLabel: "Update payment",
        attention: true
      };
      break;
    case "trial_available":
    case "free":
      state = {
        accountLabel: "Free",
        label: "Free plan",
        actionLabel: freeActionLabel(overview),
        attention: false
      };
      break;
  }

  const legacyWarning =
    overview.components === undefined &&
    (overview.usage.state === "low" || overview.usage.state === "exhausted") &&
    access.state !== "team" &&
    access.state !== "reward_active" &&
    access.state !== "trial_active" &&
    access.state !== "trial_canceled" &&
    access.state !== "trial_exhausted";

  if (legacyWarning) {
    return {
      accountLabel: state.accountLabel,
      label: overview.usage.state === "low" ? "Usage running low" : "Usage limit reached",
      actionLabel: higherPlanExists(overview, access.state) ? "Upgrade" : "See plans",
      attention: true
    };
  }

  return state;
}

function allowanceBase(component: BillingUsageComponent): string {
  switch (component.source) {
    case "trial":
      return "Trial allowance";
    case "team":
      return "Teams plan allowance";
    case "free":
      return "Free allowance";
    case "reward":
      return "Pro allowance";
    case "paid":
      return component.plan === "max" || component.plan === "ultra"
        ? "Maximum plan allowance"
        : "Pro allowance";
  }
}

function allowanceLabel(
  component: Pick<BillingUsageComponent, "source" | "plan" | "state">
): string {
  const base = allowanceBase(component as BillingUsageComponent);
  return component.state === "low" ? `${base} running low` : `${base} reached`;
}

function warningComponent(
  components: readonly BillingUsageComponent[]
): BillingUsageComponent | undefined {
  const exhausted = components.find((component) => component.state === "exhausted");
  if (exhausted !== undefined) return exhausted;
  return components.find((component) => component.state === "low");
}

function noticeMessage(
  label: string,
  source: BillingUsageComponent["source"],
  resetsAt: string | null | undefined,
  options: OfferCopyOptions
): string {
  const period = /[.!?]$/.test(label) ? label : `${label}.`;
  if (resetsAt === null || resetsAt === undefined) return period;
  const verb = source === "reward" ? "Expires" : source === "trial" ? "Ends" : "Resets";
  return `${period} ${verb} ${formatMoment(resetsAt, options)}.`;
}

function noticeAction(
  overview: BillingOverview,
  access: ReturnType<typeof copyForAccess>,
  warning?: BillingUsageComponent
): UsageNoticeAction {
  if (
    access.state === "trial_exhausted" ||
    (warning?.source === "trial" && warning.state === "exhausted")
  ) {
    return "Continue with Pro";
  }
  return higherPlanExists(overview, access.state) ? "Upgrade" : "See plans";
}

/**
 * The inline allowance notice for chat. Component states are authoritative
 * when present; a normal component (for example a partially used reward) never
 * warns. Older overviews without components keep the legacy usage fallback.
 */
export function usageNoticeState(
  overview: BillingOverview,
  options: OfferCopyOptions = {}
): UsageNoticeState | null {
  const access = copyForAccess(overview, options);
  if (overview.components !== undefined && overview.components.length > 0) {
    const warning = warningComponent(overview.components);
    if (warning === undefined) return null;
    return {
      message: noticeMessage(allowanceLabel(warning), warning.source, warning.resetsAt, options),
      actionLabel: noticeAction(overview, access, warning)
    };
  }

  if (
    access.state === "team" ||
    access.state === "reward_active" ||
    overview.usage.state === "normal"
  ) {
    return null;
  }

  let source: BillingUsageComponent["source"];
  let plan: BillingPlanId;
  switch (access.state) {
    case "trial_active":
    case "trial_canceled":
    case "trial_exhausted":
      source = "trial";
      plan = "pro";
      break;
    case "paid":
    case "past_due":
      source = "paid";
      plan = currentPlanForAccess(overview, access.state);
      break;
    default:
      source = "free";
      plan = "free";
      break;
  }
  const label = allowanceLabel({ source, plan, state: overview.usage.state });
  return {
    message: noticeMessage(label, source, overview.usage.resetsAt, options),
    actionLabel: noticeAction(overview, access)
  };
}

/**
 * The quiet inline hint for Pro-only models in the composer's model list.
 * Reward, paid, Team and active trials unlock Pro models; only a free account
 * sees a hint, and the trial hint appears only when the server says eligible.
 */
export function proModelOffer(
  overview: BillingOverview,
  options: OfferCopyOptions = {}
): ProModelOfferState {
  const access = copyForAccess(overview, options);
  switch (access.state) {
    case "reward_active":
    case "paid":
    case "team":
    case "trial_active":
    case "trial_canceled":
      return { locked: false, hint: null };
    case "trial_available":
      return { locked: true, hint: "Try Pro models free for 7 days" };
    default:
      return { locked: true, hint: "Pro models come with Pro" };
  }
}

/** Resolve which product channel's trial kill switch applies right now. */
export function trialChannelFor(storePlatform?: "android" | "ios" | null): TrialChannel {
  if (storePlatform === "android" || storePlatform === "ios") return "phone";
  const platform = getPlatformType();
  if (platform === "ios" || platform === "android") return "phone";
  if (hasTauriRuntime()) return "desktop";
  return "web";
}

/** True only when the server offers an eligible, unstarted Pro trial. */
export function trialOfferEligible(
  overview: BillingOverview,
  options: OfferCopyOptions = {}
): boolean {
  return copyForAccess(overview, options).state === "trial_available";
}

/** True when the server has enabled referral acquisition for this account. */
export function referralEntryEnabled(overview: BillingOverview): boolean {
  return (
    overview.referral?.enabled === true && overview.capabilities?.referralAcquisition !== false
  );
}
