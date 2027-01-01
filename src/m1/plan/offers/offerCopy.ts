import type {
  BillingOverview,
  BillingPaidPlanId,
  BillingRewardSummary,
  BillingTrialSummary
} from "@/ports/billing";
import { defaultBillingCurrency, formatBillingMoney } from "../billingFormat";

export const TRIAL_COPY = {
  cta: "Start 7-day Pro trial",
  pendingTitle: "Confirming your trial",
  pendingDetail:
    "Finish the secure checkout window. If you closed it, try again. You have not been charged.",
  exhaustedTitle: "You've used your trial allowance.",
  exhaustedDetail: "Continue with Pro to get a full monthly allowance and keep Pro models.",
  continuePro: "Continue with Pro",
  failedTitle: "We couldn't renew Pro",
  updatePayment: "Update payment method"
} as const;

export const REFERRAL_COPY = {
  title: "Give Pro days, get Pro days.",
  body: "When a friend makes a first payment, you both get Pro days.",
  ladder: [
    { plan: "pro", days: 15, label: "Friend chooses Pro — 15 Pro days each" },
    { plan: "max", days: 30, label: "Friend chooses Max — 30 Pro days each" },
    { plan: "ultra", days: 60, label: "Friend chooses Ultra — 60 Pro days each" }
  ],
  footnote: "1 month = 30 days. Teams are not eligible.",
  applied: "Referral code applied.",
  notApplied: "We couldn't apply that code. You can still continue."
} as const;

export interface OfferCopyOptions {
  readonly locale?: string;
  readonly timeZone?: string;
}

export function formatOfferMoment(iso: string, locale: string, timeZone?: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  const date = new Date(time);
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short"
  };
  const zone = timeZone?.trim();
  try {
    return new Intl.DateTimeFormat(locale, {
      ...options,
      ...(zone === undefined || zone === "" ? {} : { timeZone: zone })
    }).format(date);
  } catch {
    try {
      return new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(date);
    } catch {
      return date.toISOString();
    }
  }
}

function formatMoment(iso: string, options: OfferCopyOptions): string {
  return formatOfferMoment(iso, options.locale ?? "en-US", options.timeZone);
}

function proMonthlyPrice(overview: BillingOverview, options: OfferCopyOptions): string | null {
  const perPlan = overview.plans.find((plan) => plan.id === "pro");
  const prices = perPlan?.prices;
  if (prices === undefined || prices === null) return null;
  const currency = defaultBillingCurrency(options.locale, options.timeZone);
  return formatBillingMoney(prices[currency].monthlyMinor, currency);
}

export function trialConsentCopy(price: string): string {
  return `I understand Pro continues at ${price}/month after the 7-day trial unless I cancel.`;
}

export function trialDisclosureCopy(
  input: { readonly endsAt: string; readonly firstChargeAt: string; readonly price: string },
  options: OfferCopyOptions = {}
): string {
  return `Your trial ends ${formatMoment(input.endsAt, options)}. On ${formatMoment(
    input.firstChargeAt,
    options
  )}, Pro begins at ${input.price}/month, including tax where shown. Cancel any time before this charge.`;
}

export interface OfferRewardCopy {
  readonly title: string;
  readonly detail: string;
}

function unreachable(value: never): never {
  throw new Error(`Unhandled offer state: ${JSON.stringify(value)}`);
}

export function copyForReward(
  reward: BillingRewardSummary,
  options: OfferCopyOptions = {}
): OfferRewardCopy {
  switch (reward.status) {
    case "banked":
      return {
        title: `${reward.days} Pro days saved`,
        detail: "They start after your current plan ends."
      };
    case "active": {
      const detail =
        reward.endsAt === undefined
          ? "After that you return to Free."
          : `Ends ${formatMoment(reward.endsAt, options)}. After that you return to Free.`;
      return { title: `${reward.days} Pro days active`, detail };
    }
    case "expired":
      return { title: "Reward expired", detail: "This reward has expired." };
    case "reversed":
      return {
        title: "Reward reversed",
        detail:
          "A payment was refunded or disputed. You can keep using what you already spent. Contact support if this looks wrong."
      };
    case "review":
      return {
        title: "Reward pending review — we'll email you when it's checked.",
        detail: "We'll email you when it's checked."
      };
    default:
      return unreachable(reward.status);
  }
}

export type OfferAccessState =
  | "free"
  | "trial_available"
  | "trial_pending"
  | "trial_active"
  | "trial_exhausted"
  | "trial_canceled"
  | "reward_active"
  | "paid"
  | "team"
  | "past_due";

export type OfferActionKind = "start_trial" | "continue_pro" | "update_payment" | "cancel_trial";

export interface OfferAccessAction {
  readonly kind: OfferActionKind;
  readonly label: string;
}

export interface OfferAccessCopy {
  readonly state: OfferAccessState;
  readonly name: string;
  readonly title: string;
  readonly detail: string;
  readonly action?: OfferAccessAction;
  readonly endsAt?: string;
  readonly firstChargeAt?: string;
}

function paidPlanName(plan: BillingPaidPlanId): string {
  switch (plan) {
    case "pro":
      return "Pro";
    case "max":
      return "Max";
    case "ultra":
      return "Ultra";
  }
}

function proTrialEndsAt(overview: BillingOverview): string | undefined {
  return (
    overview.trial?.accessEndsAt ??
    overview.trial?.endsAt ??
    overview.subscription?.trialEndsAt ??
    overview.subscription?.currentPeriodEnd
  );
}

function trialActiveCopy(
  overview: BillingOverview,
  trial: BillingTrialSummary | undefined,
  options: OfferCopyOptions
): OfferAccessCopy {
  const endsAt = proTrialEndsAt(overview);
  const exhausted = overview.usage.state === "exhausted";
  if (exhausted) {
    return {
      state: "trial_exhausted",
      name: "Pro trial",
      title: "Pro trial",
      detail: TRIAL_COPY.exhaustedTitle,
      action: { kind: "continue_pro", label: TRIAL_COPY.continuePro },
      ...(endsAt === undefined ? {} : { endsAt })
    };
  }
  const price = proMonthlyPrice(overview, options);
  const continuation =
    price === null
      ? "Then Pro continues at the monthly price shown on the Pro card unless you cancel."
      : `Then Pro continues at ${price}/month unless you cancel.`;
  const detail =
    endsAt === undefined
      ? continuation
      : `Your trial ends ${formatMoment(endsAt, options)}. ${continuation}`;
  return {
    state: "trial_active",
    name: "Pro trial",
    title: "Pro trial",
    detail,
    action: { kind: "cancel_trial", label: "Cancel auto-renew" },
    ...(endsAt === undefined ? {} : { endsAt }),
    ...(trial?.firstChargeAt === undefined ? {} : { firstChargeAt: trial.firstChargeAt })
  };
}

function trialCanceledCopy(
  overview: BillingOverview,
  options: OfferCopyOptions
): OfferAccessCopy | null {
  const keepsAccess = overview.plan === "pro" || overview.subscription?.status === "trialing";
  if (!keepsAccess) return null;
  const endsAt = proTrialEndsAt(overview);
  return {
    state: "trial_canceled",
    name: "Pro trial",
    title: "Pro trial",
    detail:
      endsAt === undefined
        ? "You will not be charged. You keep Pro until then."
        : `Pro trial ends ${formatMoment(endsAt, options)}. You will not be charged. You keep Pro until then.`,
    ...(endsAt === undefined ? {} : { endsAt })
  };
}

function trialAccessCopy(
  trial: BillingTrialSummary,
  overview: BillingOverview,
  options: OfferCopyOptions
): OfferAccessCopy | null {
  switch (trial.status) {
    case "pending":
      return {
        state: "trial_pending",
        name: TRIAL_COPY.pendingTitle,
        title: TRIAL_COPY.pendingTitle,
        detail: TRIAL_COPY.pendingDetail
      };
    case "active":
      return trialActiveCopy(overview, trial, options);
    case "canceled":
      return trialCanceledCopy(overview, options);
    case "available":
    case "converted":
    case "expired":
    case "ineligible":
    case "review":
      return null;
    default: {
      const neverStatus: never = trial.status;
      return unreachable(neverStatus);
    }
  }
}

function activeTeamWorkspace(overview: BillingOverview): boolean {
  if (overview.entitlementSource === "team") return true;
  if (overview.activeWorkspaceId === undefined || overview.workspaces === undefined) return false;
  const active = overview.workspaces.find(
    (workspace) => workspace.id === overview.activeWorkspaceId
  );
  return active !== undefined && active.kind === "team" && active.active;
}

function activeReward(overview: BillingOverview): BillingRewardSummary | undefined {
  return overview.referral?.rewards.find((reward) => reward.status === "active");
}

function rewardAccess(overview: BillingOverview): boolean {
  if (overview.entitlementSource === "reward") return true;
  if (overview.entitlementSource === "paid" || overview.entitlementSource === "team") return false;
  if (overview.subscription !== null && overview.subscription.status !== "canceled") return false;
  return overview.plan === "pro" && activeReward(overview) !== undefined;
}

function paidAccess(overview: BillingOverview): boolean {
  if (overview.entitlementSource === "paid") return true;
  if (overview.subscription !== null) return overview.subscription.status === "active";
  if (overview.billedPlan !== undefined) return true;
  return (
    overview.plan !== "free" &&
    overview.entitlementSource === undefined &&
    overview.trial === undefined &&
    overview.referral === undefined
  );
}

function freeCopy(detail = "You're on the Free plan."): OfferAccessCopy {
  return { state: "free", name: "Free", title: "Free", detail };
}

export function copyForAccess(
  overview: BillingOverview,
  options: OfferCopyOptions = {}
): OfferAccessCopy {
  if (activeTeamWorkspace(overview)) {
    return {
      state: "team",
      name: "Team plan",
      title: "Team plan",
      detail: "Your Team plan is active."
    };
  }

  const subscription = overview.subscription;
  if (subscription !== null && subscription.status === "past_due") {
    const failedAt =
      overview.notices?.find((notice) => notice.kind === "payment_failed")?.dueAt ??
      subscription.currentPeriodEnd;
    return {
      state: "past_due",
      name: paidPlanName(subscription.plan),
      title: TRIAL_COPY.failedTitle,
      detail: `Your payment on ${formatMoment(
        failedAt,
        options
      )} didn't go through. Update your payment method to keep ${paidPlanName(subscription.plan)}.`,
      action: { kind: "update_payment", label: TRIAL_COPY.updatePayment }
    };
  }

  if (overview.trial !== undefined) {
    const copy = trialAccessCopy(overview.trial, overview, options);
    if (copy !== null) return copy;
  }

  if (
    overview.trial === undefined &&
    subscription !== null &&
    subscription.status === "trialing" &&
    overview.plan === "pro"
  ) {
    return trialActiveCopy(overview, undefined, options);
  }

  if (rewardAccess(overview)) {
    const reward = activeReward(overview);
    const endsAt = reward?.endsAt ?? reward?.expiresAt;
    return {
      state: "reward_active",
      name: "Pro from referral",
      title: "Pro from referral",
      detail:
        reward === undefined
          ? "Your Pro access comes from a referral reward."
          : copyForReward(reward, options).detail,
      ...(endsAt === undefined ? {} : { endsAt })
    };
  }

  if (paidAccess(overview)) {
    const planId: BillingPaidPlanId =
      overview.billedPlan ??
      subscription?.plan ??
      (overview.plan === "free" ? "pro" : overview.plan);
    const name = paidPlanName(planId);
    const periodEnd = subscription?.currentPeriodEnd;
    let detail = `${name} is active.`;
    if (periodEnd !== undefined) {
      detail = subscription?.cancelAtPeriodEnd
        ? `Your plan ends ${formatMoment(periodEnd, options)}.`
        : `Your plan renews ${formatMoment(periodEnd, options)}.`;
    }
    return {
      state: "paid",
      name,
      title: name,
      detail,
      ...(periodEnd === undefined ? {} : { endsAt: periodEnd })
    };
  }

  if (overview.trial?.status === "available" && overview.plan === "free") {
    return {
      state: "trial_available",
      name: "Free",
      title: "Free",
      detail: "Your 7-day Pro trial is available.",
      action: { kind: "start_trial", label: TRIAL_COPY.cta }
    };
  }

  if (overview.trial !== undefined) {
    switch (overview.trial.status) {
      case "ineligible":
        return freeCopy("The Pro trial isn't available for this account.");
      case "expired":
        return freeCopy("Your Pro trial has ended.");
      case "review":
        return freeCopy("Your Pro trial is pending review.");
      case "converted":
      case "canceled":
      case "available":
        return freeCopy();
      case "pending":
        return {
          state: "trial_pending",
          name: TRIAL_COPY.pendingTitle,
          title: TRIAL_COPY.pendingTitle,
          detail: TRIAL_COPY.pendingDetail
        };
      case "active":
        return trialActiveCopy(overview, overview.trial, options);
      default: {
        const neverStatus: never = overview.trial.status;
        return unreachable(neverStatus);
      }
    }
  }

  return freeCopy();
}
