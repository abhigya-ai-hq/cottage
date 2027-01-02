import type {
  BillingCurrency,
  BillingCycle,
  BillingOverview,
  BillingPaidPlanId,
  BillingPlanId,
  BillingRewardSummary,
  BillingTrialSummary
} from "@/ports/billing";
import { formatBillingMoney } from "../billingFormat";

export const CHECKOUT_DISMISSED_COPY = "Checkout closed. You have not been charged.";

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

export type TrialChannel = "web" | "desktop" | "phone";

export interface OfferCopyOptions {
  readonly locale?: string;
  readonly timeZone?: string;
  /** Overrides the locale-derived display currency when the page has a server currency. */
  readonly currency?: BillingCurrency;
  /** Active product channel used to honor server trial kill switches. */
  readonly trialChannel?: TrialChannel;
}

/**
 * Whether the active channel may offer the trial. Capabilities missing from a
 * legacy overview keep the pre-capability behavior.
 */
export function trialAllowedOnChannel(
  overview: BillingOverview,
  channel: TrialChannel = "web"
): boolean {
  const capabilities = overview.capabilities;
  if (capabilities === undefined) return true;
  return capabilities.trial[channel] === true;
}

export function formatOfferMoment(iso: string, locale: string, timeZone?: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  const date = new Date(time);
  // Full month and time-zone names keep expiry and charge dates readable to
  // screen readers ("January 8, 2027 at 10:30 AM India Standard Time").
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "long"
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

function defaultOfferCurrency(options: OfferCopyOptions): BillingCurrency {
  const zone = options.timeZone?.trim();
  if (zone === "Asia/Kolkata" || zone === "Asia/Calcutta") return "INR";
  if (options.locale !== undefined && /-in(?:-|$)/i.test(options.locale)) return "INR";
  return "USD";
}

function proMonthlyPrice(overview: BillingOverview, options: OfferCopyOptions): string | null {
  const perPlan = overview.plans.find((plan) => plan.id === "pro");
  const prices = perPlan?.prices;
  if (prices === undefined || prices === null) return null;
  const currency = options.currency ?? defaultOfferCurrency(options);
  const price = prices[currency];
  if (price === undefined) return null;
  return formatBillingMoney(price.monthlyMinor, currency);
}

export function trialConsentCopy(price: string): string {
  return `I understand Pro continues at ${price}/month after the trial unless I cancel.`;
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

function trialExhaustedCopy(overview: BillingOverview): OfferAccessCopy {
  const endsAt = proTrialEndsAt(overview);
  return {
    state: "trial_exhausted",
    name: "Pro trial",
    title: "Pro trial",
    detail: TRIAL_COPY.exhaustedTitle,
    action: { kind: "continue_pro", label: TRIAL_COPY.continuePro },
    ...(endsAt === undefined ? {} : { endsAt })
  };
}

export function copyForAccess(
  overview: BillingOverview,
  options: OfferCopyOptions = {}
): OfferAccessCopy {
  if (activeTeamWorkspace(overview)) {
    return {
      state: "team",
      name: "Teams plan",
      title: "Teams plan",
      detail: "Your Teams plan is active."
    };
  }

  const subscription = overview.subscription;
  if (subscription !== null && subscription.status === "past_due") {
    const failedAt =
      overview.notices?.find((notice) => notice.kind === "payment_failed")?.dueAt ??
      subscription.currentPeriodEnd;
    const planName = paidPlanName(subscription.plan);
    return {
      state: "past_due",
      name: planName,
      title: `We couldn't renew ${planName}`,
      detail: `Your payment on ${formatMoment(
        failedAt,
        options
      )} didn't go through. Update your payment method to keep ${planName}.`,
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

  if (
    overview.trial?.status === "available" &&
    overview.trial.eligible &&
    overview.plan === "free" &&
    trialAllowedOnChannel(overview, options.trialChannel)
  ) {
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
        if (overview.usage.state === "exhausted") return trialExhaustedCopy(overview);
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

export type PlanPaymentTarget = "manage" | "support" | "settings";

export interface PlanProCardState {
  readonly kind:
    | "trial_available"
    | "trial_pending"
    | "trial_active"
    | "trial_exhausted"
    | "trial_canceled"
    | "reward_active"
    | "past_due"
    | "current"
    | "purchase";
  readonly current: boolean;
  readonly purchasable: boolean;
  readonly ctaLabel: string;
  readonly ctaKind: "trial" | "checkout" | "none";
  readonly pill?: string;
  readonly note?: string;
  readonly optional?: boolean;
}

export interface PlanPendingCheckoutState {
  readonly active: boolean;
  readonly title: string;
  readonly detail: string;
  readonly url?: string;
  readonly expiresAt?: string;
  readonly expired: boolean;
  readonly canRetry: boolean;
}

export interface PlanPaymentRecoveryState {
  readonly target: PlanPaymentTarget;
  readonly title: string;
  readonly detail: string;
  readonly actionLabel: string;
  readonly note?: string;
}

export interface PlanUiState {
  /** What the server says the account is entitled to right now. */
  readonly entitledPlan: BillingPlanId;
  /** Server-priced paid plans that can be bought, independent of trial/reward entitlement. */
  readonly purchasablePlans: readonly BillingPaidPlanId[];
  readonly trialOffered: boolean;
  readonly defaultCycle: BillingCycle;
  readonly access: OfferAccessCopy;
  readonly pro: PlanProCardState;
  readonly pendingCheckout: PlanPendingCheckoutState | null;
  readonly paymentRecovery: PlanPaymentRecoveryState | null;
}

export interface DerivePlanUiOptions extends OfferCopyOptions {
  /** Overridable clock used to decide whether a pending checkout attempt expired. */
  readonly now?: number;
}

function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

function purchaseCtaLabel(entitledPlan: BillingPlanId): string {
  return entitledPlan === "free" ? "Choose Pro" : "Switch to Pro";
}

function pendingCheckoutFor(
  overview: BillingOverview,
  options: DerivePlanUiOptions
): PlanPendingCheckoutState | null {
  const pending =
    overview.pendingCheckout?.status === "pending" ? overview.pendingCheckout : undefined;
  const trialPending = overview.trial?.status === "pending";
  if (pending === undefined && !trialPending) return null;
  const expiresAt = pending?.expiresAt;
  const expiresMs = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  const expired = Number.isFinite(expiresMs) && expiresMs <= (options.now ?? Date.now());
  return {
    active: true,
    title: TRIAL_COPY.pendingTitle,
    detail: TRIAL_COPY.pendingDetail,
    ...(nonEmpty(pending?.url) === undefined ? {} : { url: nonEmpty(pending?.url) }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    expired,
    canRetry: expired && pending !== undefined
  };
}

function paymentRecoveryFor(
  overview: BillingOverview,
  access: OfferAccessCopy
): PlanPaymentRecoveryState | null {
  if (access.state !== "past_due") return null;
  const manage = nonEmpty(overview.manageUrl);
  const support = nonEmpty(overview.supportUrl);
  const target: PlanPaymentTarget =
    manage !== undefined ? "manage" : support !== undefined ? "support" : "settings";
  return {
    target,
    title: `We couldn't renew ${access.name}`,
    detail: access.detail,
    actionLabel: access.action?.label ?? TRIAL_COPY.updatePayment,
    ...(target === "settings" ? { note: "Contact support from Settings." } : {})
  };
}

function proCardFor(
  overview: BillingOverview,
  access: OfferAccessCopy,
  pending: PlanPendingCheckoutState | null,
  trialOffered: boolean
): PlanProCardState {
  if (access.state === "past_due") {
    return {
      kind: "past_due",
      current: overview.plan === "pro",
      purchasable: false,
      ctaLabel: overview.plan === "pro" ? "Current plan" : "Choose Pro",
      ctaKind: "none"
    };
  }
  if (pending !== null || access.state === "trial_pending") {
    return {
      kind: "trial_pending",
      current: false,
      purchasable: false,
      ctaLabel: TRIAL_COPY.pendingTitle,
      ctaKind: "none",
      note: TRIAL_COPY.pendingTitle
    };
  }
  if (access.state === "trial_active") {
    return {
      kind: "trial_active",
      current: true,
      purchasable: false,
      ctaLabel: "Current plan",
      ctaKind: "none",
      pill: "Current plan"
    };
  }
  if (access.state === "trial_exhausted") {
    return {
      kind: "trial_exhausted",
      current: false,
      purchasable: true,
      ctaLabel: TRIAL_COPY.continuePro,
      ctaKind: "checkout"
    };
  }
  if (access.state === "trial_canceled") {
    return {
      kind: "trial_canceled",
      current: true,
      purchasable: false,
      ctaLabel: "Current plan",
      ctaKind: "none",
      pill: "Current plan"
    };
  }
  if (trialOffered || access.state === "trial_available") {
    return {
      kind: "trial_available",
      current: false,
      purchasable: true,
      ctaLabel: TRIAL_COPY.cta,
      ctaKind: "trial",
      pill: "7 days free"
    };
  }
  if (access.state === "reward_active") {
    // Reward access is an entitlement, not a paid subscription. A reward can
    // make `overview.plan` report "pro", so never derive paid-current from it:
    // the user must still be able to subscribe before the reward ends.
    return {
      kind: "reward_active",
      current: false,
      purchasable: true,
      ctaLabel: "Choose Pro",
      ctaKind: "checkout",
      note: "You have Pro from a referral. Subscribe to keep Pro after it ends.",
      optional: true
    };
  }
  const paidCurrent =
    access.state === "paid" &&
    overview.plan === "pro" &&
    (overview.entitlementSource === "paid" ||
      (overview.entitlementSource === undefined && overview.subscription?.status === "active"));
  if (access.state === "team") {
    return {
      kind: "purchase",
      current: false,
      purchasable: true,
      ctaLabel: purchaseCtaLabel(overview.plan),
      ctaKind: "checkout"
    };
  }
  if (paidCurrent) {
    return {
      kind: "current",
      current: true,
      purchasable: false,
      ctaLabel: "Current plan",
      ctaKind: "none"
    };
  }
  return {
    kind: "purchase",
    current: false,
    purchasable: true,
    ctaLabel: purchaseCtaLabel(overview.plan),
    ctaKind: "checkout"
  };
}

/**
 * Pure view model for the plan chooser's offer, trial, pending, and recovery states.
 * Entitlement (`entitledPlan`) and purchase eligibility stay separate so a reward or
 * trial never disables the server's purchasable plans by accident.
 */
export function derivePlanUiState(
  overview: BillingOverview,
  options: DerivePlanUiOptions = {}
): PlanUiState {
  const access = copyForAccess(overview, options);
  const trialOffered =
    overview.trial?.status === "available" &&
    overview.trial.eligible &&
    overview.plan === "free" &&
    access.state === "trial_available";
  const pending = pendingCheckoutFor(overview, options);
  const pro = proCardFor(overview, access, pending, trialOffered);
  return {
    entitledPlan: overview.plan,
    purchasablePlans: overview.plans
      .map((plan) => plan.id)
      .filter((id): id is BillingPaidPlanId => id !== "free"),
    trialOffered,
    defaultCycle: "monthly",
    access,
    pro,
    pendingCheckout: pending,
    paymentRecovery: paymentRecoveryFor(overview, access)
  };
}

export function isPlanPurchasable(state: PlanUiState, planId: BillingPlanId): boolean {
  if (planId === "free") return false;
  if (!state.purchasablePlans.includes(planId)) return false;
  if (planId === "pro") return state.pro.purchasable;
  return true;
}
