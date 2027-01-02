import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Check, ExternalLink, Mail, X } from "lucide-react";
import type {
  BillingCancelResult,
  BillingCheckoutResult,
  BillingCurrency,
  BillingCycle,
  BillingOverview,
  BillingPaidPlanId,
  BillingPlan,
  BillingPlanId,
  BillingPort,
  BillingPurchaseResult,
  BillingPricingPage,
  BillingRotateReferralResult,
  BillingStoreOffer,
  BillingSubscription,
  BillingTeamDetail,
  BillingTeamPort,
  BillingWorkspaceSummary
} from "@/ports/billing";
import { claimReferralFromInput, type ReferralClaimOutcome } from "@/m1/referral/attribution";
import { M1Button } from "@/m1/ui/M1Button";
import { M1IconButton } from "@/m1/ui/M1IconButton";
import { TeamConsole } from "@/m1/team/TeamConsole";
import { TeamCreateSection } from "@/m1/team/TeamCreateSection";
import { TeamWorkspaceSwitcher } from "@/m1/team/TeamWorkspaceSwitcher";
import { StatusPill } from "@/m1/team/TeamUi";
import {
  activeTeamWorkspace,
  teamDetailErrorMessage,
  teamStatusTone,
  teamSubscriptionLabel,
  CYCLE_LABELS
} from "@/m1/team/teamFormat";
import { cn } from "@/utils/utils";
import { openExternalUrl } from "@/utils/openUrl";
import {
  CHANNEL_LABELS,
  STORE_NAMES,
  capitalize,
  dateLabelFor,
  formatBillingDate,
  formatBillingMoney,
  subscriptionStatusLabel
} from "./billingFormat";
import {
  useBillingOverview,
  type BillingLoadState,
  type BillingOverviewController
} from "./useBillingOverview";
import {
  countDistinctModels,
  planModelsHeadline,
  trialChannelFor,
  usageDetail,
  usageHeadline,
  usageLevel
} from "./planFeatures";
import { PlanFeatureList } from "./PlanFeatureList";
import { M1PlanAccessPanel } from "./offers/M1PlanAccessPanel";
import { M1PlanAllowance } from "./offers/M1PlanAllowance";
import { M1PlanCancelSheet } from "./offers/M1PlanCancelSheet";
import {
  M1PlanReferralPanel,
  type ReferralShareOutcome,
  type ReferralSharePayload
} from "./offers/M1PlanReferralPanel";
import { M1PlanTrialTerms } from "./offers/M1PlanTrialTerms";
import {
  CHECKOUT_DISMISSED_COPY,
  TRIAL_COPY,
  derivePlanUiState,
  type PlanUiState
} from "./offers/offerCopy";

export interface M1PlanPageProps {
  /** The billing port from the composition root. Omitted in builds without it. */
  billing?: BillingPort | null;
  /**
   * Native store shell, if this surface is one. Web checkout is never shown on
   * a store platform; native purchase is offered only when the billing port
   * carries a purchase bridge.
   */
  storePlatform?: "android" | "ios" | null;
  /** Story and test seam; production reads the stored region, defaulting to India. */
  initialCurrency?: BillingCurrency;
  /** Story and test seam; production assigns the checkout URL to the window. */
  navigate?: (url: string) => void;
  /** Returns to the chat thread. */
  onBack: () => void;
  /**
   * Shared controller from the shell. When supplied, the page reads and
   * refreshes the shell's overview instead of starting a second request.
   */
  controller?: BillingOverviewController;
  /** Keeps a shell-level summary in step with the page's latest overview. */
  onOverviewChange?: (overview: BillingOverview) => void;
  /** Story and test seam; production polls Team confirmation every 1.5s. */
  teamPollIntervalMs?: number;
  /** Story and test seam; production uses the browser locale and time zone. */
  locale?: string;
  timeZone?: string;
  /** Opens Settings for the support fallback when no provider/support URL exists. */
  onOpenSettings?: () => void;
  /** Story and test seam for the referral clipboard adapter. */
  copyText?: (text: string) => Promise<boolean>;
  /** Story and test seam for the native referral share adapter. */
  nativeShare?: (payload: ReferralSharePayload) => Promise<ReferralShareOutcome>;
  /** Story and test seam for resolving relative referral share paths. */
  shareBaseUrl?: string;
}

type PricingRegion = "in" | "us";

const REGION_STORAGE_KEY = "cottage-region";
/** Website-identical copy used when an older server omits pricing metadata. */
const DEFAULT_PRICING_LEAD = "Every plan includes end-to-end encryption";
const DEFAULT_ANNUAL_BADGE = "Save up to 17%";

const NEXT_PLAN: Readonly<Record<BillingPlanId, BillingPaidPlanId | null>> = {
  free: "pro",
  pro: "max",
  max: "ultra",
  ultra: null
};

const PLAN_ORDER: readonly BillingPlanId[] = ["free", "pro", "max", "ultra"];

const PANEL_CLASS = "rounded-m1-lg border border-m1-line bg-m1-surface p-5";
const EYEBROW_CLASS = "text-m1-2xs font-semibold uppercase tracking-[0.12em] text-m1-ink-3";

function currencyForRegion(region: PricingRegion): BillingCurrency {
  return region === "us" ? "USD" : "INR";
}

function hasOfferOverview(overview: BillingOverview): boolean {
  return (
    overview.billedPlan !== undefined ||
    overview.entitlementSource !== undefined ||
    overview.components !== undefined ||
    overview.trial !== undefined ||
    overview.referral !== undefined ||
    overview.notices !== undefined ||
    overview.capabilities !== undefined ||
    overview.pendingCheckout !== undefined
  );
}

/**
 * Store platforms get trial eligibility and localized terms from the local
 * store offer, never from backend trial availability or ineligibility.
 */
function storeOfferOverviewForPhone(overview: BillingOverview): BillingOverview {
  const trial = overview.trial;
  if (
    trial === undefined ||
    (trial.status !== "available" && trial.status !== "ineligible" && trial.status !== "review")
  ) {
    return overview;
  }
  return { ...overview, trial: undefined };
}

interface StoreTrialTerms {
  readonly localizedPrice: string;
  readonly localizedPeriod: string;
}

function storeTrialTermsFromOffer(offer: BillingStoreOffer | null): StoreTrialTerms | null {
  if (offer === null || !offer.eligibleForTrial) return null;
  const localizedPrice = offer.localizedPrice.trim();
  const localizedPeriod = offer.localizedPeriod.trim();
  if (localizedPrice === "" || localizedPeriod === "") return null;
  return { localizedPrice, localizedPeriod };
}

function regionForCurrency(currency: BillingCurrency): PricingRegion {
  return currency === "INR" ? "in" : "us";
}

/** The website defaults India/INR unless the stored region is `us`. */
function readStoredRegion(): PricingRegion {
  try {
    if (typeof localStorage !== "undefined" && localStorage.getItem(REGION_STORAGE_KEY) === "us") {
      return "us";
    }
  } catch {
    // Private storage access can throw; fall back to the India default.
  }
  return "in";
}

function storeRegion(region: PricingRegion): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(REGION_STORAGE_KEY, region);
  } catch {
    // Storage can be unavailable; selection still applies for this session.
  }
}

function enterpriseMailto(email: string, subject: string): string {
  return `mailto:${email}?subject=${encodeURIComponent(subject)}`;
}

interface PriceDisplayView {
  readonly price: string;
  readonly period: string;
  readonly tax: string | null;
  readonly approx: string | null;
  readonly save: string | null;
}

function legacyTaxLine(
  currency: BillingCurrency,
  prices: NonNullable<BillingPlan["prices"]>[BillingCurrency],
  cycle: BillingCycle
): string {
  if (currency === "INR") {
    const baseMinor = cycle === "yearly" ? prices.baseYearlyMinor : prices.baseMonthlyMinor;
    const taxMinor = cycle === "yearly" ? prices.taxYearlyMinor : prices.taxMonthlyMinor;
    if (baseMinor !== undefined && taxMinor !== undefined) {
      return `Includes 18% GST (${formatBillingMoney(baseMinor, "INR")} + ${formatBillingMoney(taxMinor, "INR")})`;
    }
    return "Includes GST";
  }
  return prices.taxIncluded ? "Tax included" : "Plus applicable tax";
}

/**
 * Renders the server's display strings verbatim when present. Only a server
 * that omits `display` falls back to formatting raw minor units.
 */
function planPriceView(
  plan: Pick<BillingPlan, "display" | "prices">,
  currency: BillingCurrency,
  cycle: BillingCycle
): PriceDisplayView {
  const display = plan.display?.[currency];
  if (display !== undefined) {
    return cycle === "yearly"
      ? {
          price: display.yearlyPrice,
          period: display.yearlyPeriod,
          tax: display.taxLabel,
          approx: display.yearlyApprox,
          save: display.yearlySave
        }
      : {
          price: display.monthlyPrice,
          period: display.monthlyPeriod,
          tax: display.taxLabel,
          approx: null,
          save: null
        };
  }
  if (plan.prices === null) {
    return {
      price: formatBillingMoney(0, currency),
      period: cycle === "yearly" ? "/ year" : "/ month",
      tax: null,
      approx: null,
      save: null
    };
  }
  const prices = plan.prices[currency];
  const amount = cycle === "yearly" ? prices.yearlyMinor : prices.monthlyMinor;
  return {
    price: formatBillingMoney(amount, currency),
    period: cycle === "yearly" ? "/ year" : "/ month",
    tax: legacyTaxLine(currency, prices, cycle),
    approx: null,
    save: null
  };
}

interface SegmentOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly testId: string;
  readonly badge?: string | null;
  readonly badgeTestId?: string;
}

/** Accessible pressed-button segmented control used for period and region. */
function SegmentedControl<T extends string>({
  label,
  value,
  options,
  disabled,
  onChange,
  testId
}: {
  label: string;
  value: T;
  options: readonly SegmentOption<T>[];
  disabled: boolean;
  onChange: (next: T) => void;
  testId: string;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      data-testid={testId}
      className="inline-flex rounded-m1-sm border border-m1-line-strong bg-m1-surface p-0.5"
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            data-testid={option.testId}
            aria-pressed={selected}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            className={cn(
              "relative inline-flex min-h-11 items-center gap-1.5 rounded-m1-xs px-3 text-m1-sm font-medium transition-colors duration-120 ease-m1-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text disabled:pointer-events-none disabled:text-m1-disabled-ink md:min-h-8",
              selected
                ? "bg-m1-signal-soft text-m1-signal-text"
                : "text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink"
            )}
          >
            {option.label}
            {option.badge === null || option.badge === undefined ? null : (
              <>
                {" "}
                <span
                  data-testid={option.badgeTestId}
                  className="rounded-m1-xs border border-m1-line-strong px-1 py-0.5 text-m1-2xs font-semibold leading-none"
                >
                  {option.badge}
                </span>
              </>
            )}
          </button>
        );
      })}
    </div>
  );
}

function BillingPeriodToggle({
  cycle,
  annualBadge,
  showBadge,
  disabled,
  onChange
}: {
  cycle: BillingCycle;
  annualBadge: string;
  showBadge: boolean;
  disabled: boolean;
  onChange: (cycle: BillingCycle) => void;
}) {
  return (
    <SegmentedControl
      label="Billing period"
      testId="m1-plan-cycle-toggle"
      value={cycle}
      disabled={disabled}
      onChange={onChange}
      options={[
        { value: "monthly", label: "Monthly", testId: "m1-plan-cycle-monthly" },
        {
          value: "yearly",
          label: "Annual",
          testId: "m1-plan-cycle-yearly",
          badge: showBadge ? annualBadge : null,
          badgeTestId: "m1-plan-annual-badge"
        }
      ]}
    />
  );
}

function RegionSelector({
  region,
  disabled,
  onChange
}: {
  region: PricingRegion;
  disabled: boolean;
  onChange: (region: PricingRegion) => void;
}) {
  return (
    <SegmentedControl
      label="Region"
      testId="m1-plan-region"
      value={region}
      disabled={disabled}
      onChange={onChange}
      options={[
        { value: "in", label: "India", testId: "m1-plan-region-in" },
        { value: "us", label: "US", testId: "m1-plan-region-us" }
      ]}
    />
  );
}

function resetSentence(resetsAt: string | null): string | null {
  if (resetsAt === null) return null;
  return `Usage resets on ${formatBillingDate(resetsAt)}.`;
}

function UsageNotice({
  overview,
  canUpgrade,
  onUpgrade
}: {
  overview: BillingOverview;
  canUpgrade: boolean;
  onUpgrade: () => void;
}) {
  if (overview.usage.state === "normal") return null;

  if (overview.usage.state === "low") {
    const reset = resetSentence(overview.usage.resetsAt);
    return (
      <p
        role="status"
        data-testid="m1-plan-usage-low"
        className="rounded-m1-md border border-m1-line bg-m1-surface-2 px-4 py-3 text-m1-sm leading-5 text-m1-ink-2"
      >
        You&apos;re nearing this plan&apos;s usage limit.
        {reset === null ? null : ` ${reset}`}
      </p>
    );
  }

  const reset = resetSentence(overview.usage.resetsAt);
  return (
    <div
      role="status"
      data-testid="m1-plan-usage-banner"
      className="flex flex-col items-start gap-3 rounded-m1-md border border-m1-line bg-m1-surface-2 p-4"
    >
      <div className="flex flex-col gap-1">
        <p className="text-m1-body font-semibold leading-6 text-m1-ink">
          You&apos;ve reached this plan&apos;s usage limit for now
        </p>
        <p className="text-m1-sm leading-5 text-m1-ink-2">
          {reset ?? "Refresh later to check whether usage is available again."}
        </p>
      </div>
      {canUpgrade ? (
        <M1Button variant="secondary" size="lg" onClick={onUpgrade}>
          Upgrade plan
        </M1Button>
      ) : null}
    </div>
  );
}

/** Server usage headline, or the legacy multiplier copy for older servers. */
function PlanUsageBlock({
  plan,
  allMultipliers
}: {
  plan: BillingPlan;
  allMultipliers: readonly number[];
}) {
  if (plan.usageHeadline !== undefined) {
    if (plan.usageHeadline === null) return null;
    return (
      <p
        data-testid={`m1-plan-usage-${plan.id}`}
        className="text-m1-sm font-semibold leading-5 text-m1-ink"
      >
        {plan.usageHeadline}
      </p>
    );
  }
  if (plan.usageMultiplier === undefined) return null;
  const multiplier = plan.usageMultiplier;
  const level = usageLevel(multiplier, allMultipliers);
  return (
    <div className="flex flex-col gap-2" data-testid={`m1-plan-usage-${plan.id}`}>
      <p className={EYEBROW_CLASS}>Usage</p>
      <div className="flex items-center gap-2">
        <span aria-hidden="true" className="flex items-center gap-1">
          {[1, 2, 3, 4].map((bar) => (
            <span
              key={bar}
              className={cn(
                "h-3 w-1.5 rounded-full",
                bar <= level ? "bg-m1-signal" : "bg-m1-surface-2"
              )}
            />
          ))}
        </span>
        <span className="text-m1-sm font-semibold leading-5 text-m1-ink">
          {usageHeadline(multiplier)}
        </span>
      </div>
      <p className="text-m1-xs leading-4 text-m1-ink-3">{usageDetail(multiplier)}</p>
    </div>
  );
}

/** Legacy cumulative model list kept only when a server omits `features`. */
function LegacyModelList({
  models,
  currentModels,
  showNew,
  headline
}: {
  models: readonly string[];
  currentModels: ReadonlySet<string>;
  showNew: boolean;
  headline: string;
}) {
  return (
    <div className="flex flex-1 flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <p className={EYEBROW_CLASS}>Models</p>
        <span className="text-m1-2xs font-medium leading-4 text-m1-ink-3">{headline}</span>
      </div>
      <ul className="flex flex-col gap-2">
        {models.map((model, index) => {
          const isNew = showNew && !currentModels.has(model);
          return (
            <li
              key={`${model}-${index}`}
              className="flex items-center gap-2 text-m1-sm leading-5 text-m1-ink-2"
            >
              <Check
                className="h-3.5 w-3.5 shrink-0 text-m1-signal-text"
                aria-hidden="true"
                strokeWidth={2}
              />
              <span className="min-w-0 break-words">{model}</span>
              {isNew ? (
                <span className="ml-auto shrink-0 rounded-full bg-m1-signal-soft px-1.5 text-m1-2xs font-semibold leading-4 text-m1-signal-text">
                  New
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function PlanFeaturesBlock({
  plan,
  currentModels,
  allModelsCount,
  showNew
}: {
  plan: BillingPlan;
  currentModels: ReadonlySet<string>;
  allModelsCount: number;
  showNew: boolean;
}) {
  if (plan.features !== undefined) {
    return <PlanFeatureList features={plan.features} testId={`m1-plan-features-${plan.id}`} />;
  }
  return (
    <LegacyModelList
      models={plan.models}
      currentModels={currentModels}
      showNew={showNew}
      headline={planModelsHeadline(plan.models.length, allModelsCount)}
    />
  );
}

function PlanPriceBlock({
  planId,
  view,
  cycle
}: {
  planId: BillingPlanId;
  view: PriceDisplayView;
  cycle: BillingCycle;
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span
          data-testid={`m1-plan-price-${planId}`}
          className="text-m1-display font-semibold tracking-[-0.03em] tabular-nums text-m1-ink"
        >
          {view.price}
        </span>
        <span data-testid={`m1-plan-period-${planId}`} className="text-m1-sm text-m1-ink-3">
          {view.period}
        </span>
        {view.tax === null ? null : (
          <span
            data-testid={`m1-plan-tax-${planId}`}
            className="text-m1-xs leading-4 text-m1-ink-3"
          >
            {view.tax}
          </span>
        )}
      </div>
      {cycle === "yearly" && view.approx !== null ? (
        <p
          data-testid={`m1-plan-yearly-approx-${planId}`}
          className="text-m1-xs leading-4 text-m1-ink-3"
        >
          {view.approx}
        </p>
      ) : null}
      {cycle === "yearly" && view.save !== null ? (
        <span
          data-testid={`m1-plan-yearly-save-${planId}`}
          className="self-start rounded-full bg-m1-signal-soft px-2 py-0.5 text-m1-2xs font-semibold leading-4 text-m1-signal-text"
        >
          {view.save}
        </span>
      ) : null}
    </div>
  );
}

function FreePlanCard({
  plan,
  currentPlanId,
  cycle,
  currency
}: {
  plan: BillingPlan;
  currentPlanId: BillingPlanId;
  cycle: BillingCycle;
  currency: BillingCurrency;
}) {
  const isCurrent = currentPlanId === "free";
  const view = planPriceView(plan, currency, cycle);
  const emptyModels = new Set<string>();
  return (
    <article
      data-testid="m1-plan-card-free"
      aria-labelledby="m1-plan-card-title-free"
      className={cn(
        "flex min-w-0 flex-col gap-4 rounded-m1-lg border bg-m1-surface p-5",
        isCurrent ? "border-m1-line-strong" : "border-m1-line"
      )}
    >
      <div className="flex flex-col gap-1.5">
        <div className="flex min-h-5 items-start justify-between gap-2">
          <h3 id="m1-plan-card-title-free" className="text-m1-title font-semibold text-m1-ink">
            {plan.name}
          </h3>
          {isCurrent ? (
            <span className="shrink-0 rounded-full bg-m1-surface-2 px-2 py-0.5 text-m1-2xs font-semibold leading-4 text-m1-ink-2">
              Current
            </span>
          ) : null}
        </div>
        <p className="text-m1-sm leading-5 text-m1-ink-2">{plan.tagline}</p>
      </div>

      <PlanPriceBlock planId="free" view={view} cycle={cycle} />

      {plan.trialNote === undefined || plan.trialNote === null ? null : (
        <p
          data-testid="m1-plan-free-trial"
          className="flex flex-col gap-0.5 text-m1-xs leading-4 text-m1-ink-3"
        >
          <span className="font-semibold text-m1-ink-2">{plan.trialNote.label}</span>
          <span>{plan.trialNote.detail}</span>
        </p>
      )}

      <div className="h-px w-full bg-m1-line" />

      <PlanFeaturesBlock
        plan={plan}
        currentModels={emptyModels}
        allModelsCount={plan.models.length}
        showNew={false}
      />
    </article>
  );
}

interface PlanCardOffer {
  readonly isCurrent?: boolean;
  readonly emphasized?: boolean;
  readonly pill?: string;
  readonly note?: string;
  readonly ctaLabel?: string;
  readonly ctaVariant?: "primary" | "secondary";
  readonly ctaDisabled?: boolean;
  readonly hideCta?: boolean;
  readonly displayCycle?: BillingCycle;
  readonly extraContent?: ReactNode;
  readonly onChoose?: () => void;
  readonly secondaryAction?: {
    readonly label: string;
    readonly onClick?: (trigger: HTMLElement | null) => void;
    readonly disabled?: boolean;
    readonly note?: string;
  };
}

function PlanCard({
  plan,
  planIndex,
  currentPlanId,
  currentModels,
  allModelsCount,
  allUsageMultipliers,
  cycle,
  currency,
  pending,
  pendingPlan,
  externalOpened = false,
  offer,
  onChoose
}: {
  plan: BillingPlan & {
    readonly id: BillingPaidPlanId;
    readonly prices: NonNullable<BillingPlan["prices"]>;
  };
  planIndex: number;
  currentPlanId: BillingPlanId;
  currentModels: ReadonlySet<string>;
  allModelsCount: number;
  allUsageMultipliers: readonly number[];
  cycle: BillingCycle;
  currency: BillingCurrency;
  pending: boolean;
  pendingPlan: BillingPaidPlanId | null;
  externalOpened?: boolean;
  offer?: PlanCardOffer;
  onChoose: (planId: BillingPaidPlanId) => void;
}) {
  const planId = plan.id;
  const displayCycle = offer?.displayCycle ?? cycle;
  const view = planPriceView(plan, currency, displayCycle);
  const isPending = pendingPlan === planId;
  const isCurrent = offer?.isCurrent ?? currentPlanId === planId;
  const emphasized = offer?.emphasized ?? (!isCurrent && NEXT_PLAN[currentPlanId] === planId);
  const currentIndex = ["free", "pro", "max", "ultra"].indexOf(currentPlanId);
  const isUpgrade = planIndex + 1 > currentIndex;
  const cta =
    offer?.ctaLabel ??
    (isCurrent
      ? "Current plan"
      : currentPlanId === "free"
        ? `Choose ${plan.name}`
        : isUpgrade
          ? `Upgrade to ${plan.name}`
          : `Switch to ${plan.name}`);
  const ctaDisabled = offer?.ctaDisabled ?? isCurrent;
  const ctaVariant = offer?.ctaVariant ?? (emphasized ? "primary" : "secondary");
  const badge = offer?.pill ?? (isCurrent ? "Current" : emphasized ? "Recommended" : null);
  const badgeTone = isCurrent
    ? "bg-m1-surface-2 text-m1-ink-2"
    : "bg-m1-signal-soft text-m1-signal-text";
  const choose = offer?.onChoose ?? (() => onChoose(planId));

  return (
    <article
      data-testid={`m1-plan-card-${planId}`}
      aria-labelledby={`m1-plan-card-title-${planId}`}
      className={cn(
        "flex min-w-0 flex-col gap-4 rounded-m1-lg border bg-m1-surface p-5",
        emphasized ? "border-m1-signal" : isCurrent ? "border-m1-line-strong" : "border-m1-line"
      )}
    >
      <div className="flex flex-col gap-1.5">
        <div className="flex min-h-5 items-start justify-between gap-2">
          <h3
            id={`m1-plan-card-title-${planId}`}
            className="text-m1-title font-semibold text-m1-ink"
          >
            {plan.name}
          </h3>
          {badge === null ? null : (
            <span
              data-testid={`m1-plan-pill-${planId}`}
              className={cn(
                "shrink-0 rounded-full px-2 py-0.5 text-m1-2xs font-semibold leading-4",
                badgeTone
              )}
            >
              {badge}
            </span>
          )}
        </div>
        <p className="text-m1-sm leading-5 text-m1-ink-2">{plan.tagline}</p>
      </div>

      <PlanPriceBlock planId={planId} view={view} cycle={displayCycle} />
      {offer?.note === undefined ? null : (
        <p data-testid={`m1-plan-note-${planId}`} className="text-m1-sm leading-5 text-m1-ink-2">
          {offer.note}
        </p>
      )}

      <div className="h-px w-full bg-m1-line" />

      <PlanUsageBlock plan={plan} allMultipliers={allUsageMultipliers} />

      <PlanFeaturesBlock
        plan={plan}
        currentModels={currentModels}
        allModelsCount={allModelsCount}
        showNew={!isCurrent}
      />

      {offer?.secondaryAction === undefined ? (
        offer?.hideCta === true ? null : (
          <M1Button
            variant={ctaVariant}
            size="lg"
            className="w-full"
            disabled={ctaDisabled || pending}
            aria-busy={isPending ? true : undefined}
            onClick={() => {
              if (ctaDisabled || pending) return;
              choose();
            }}
          >
            {isPending
              ? externalOpened
                ? "Complete checkout in your browser…"
                : "Opening checkout…"
              : cta}
          </M1Button>
        )
      ) : (
        <>
          <M1Button
            variant="secondary"
            size="lg"
            className="w-full"
            disabled={offer.secondaryAction.disabled || pending}
            onClick={(event) => {
              if (offer.secondaryAction?.disabled || pending) return;
              offer.secondaryAction?.onClick?.(event?.currentTarget ?? null);
            }}
          >
            {offer.secondaryAction.label}
          </M1Button>
          {offer.secondaryAction.note === undefined ? null : (
            <p
              data-testid={`m1-plan-secondary-note-${planId}`}
              className="text-m1-sm leading-5 text-m1-ink-3"
            >
              {offer.secondaryAction.note}
            </p>
          )}
        </>
      )}

      {offer?.extraContent}
    </article>
  );
}

function NativePlanCard({
  plan,
  planIndex,
  currentPlanId,
  currentModels,
  allModelsCount,
  allUsageMultipliers,
  storeName,
  pending,
  pendingPlan,
  awaitingStore,
  trialOffer,
  renewalTerms,
  onChoose
}: {
  plan: BillingPlan & { readonly id: BillingPaidPlanId };
  planIndex: number;
  currentPlanId: BillingPlanId;
  currentModels: ReadonlySet<string>;
  allModelsCount: number;
  allUsageMultipliers: readonly number[];
  storeName: string;
  pending: boolean;
  pendingPlan: BillingPaidPlanId | null;
  awaitingStore: boolean;
  trialOffer: StoreTrialTerms | null;
  renewalTerms: string;
  onChoose: (planId: BillingPaidPlanId) => void;
}) {
  const planId = plan.id;
  const isPending = pendingPlan === planId;
  const isCurrent = currentPlanId === planId;
  const emphasized = !isCurrent && NEXT_PLAN[currentPlanId] === planId;
  const showStoreTrial = trialOffer !== null && !isCurrent;
  const currentIndex = ["free", "pro", "max", "ultra"].indexOf(currentPlanId);
  const isUpgrade = planIndex + 1 > currentIndex;
  const opening = isPending && awaitingStore;
  const badge = isCurrent
    ? "Current"
    : showStoreTrial
      ? "Free trial"
      : emphasized
        ? "Recommended"
        : null;
  const badgeTone = isCurrent
    ? "bg-m1-surface-2 text-m1-ink-2"
    : "bg-m1-signal-soft text-m1-signal-text";
  const baseLabel = isCurrent
    ? "Current plan"
    : currentPlanId === "free"
      ? `Continue in ${storeName}`
      : isUpgrade
        ? `Upgrade in ${storeName}`
        : `Switch in ${storeName}`;
  const visibleLabel = opening ? `Opening ${storeName}…` : baseLabel;
  const accessibleLabel = `${opening ? `Opening ${storeName}…` : baseLabel} for ${plan.name}`;

  return (
    <article
      data-testid={`m1-plan-native-card-${planId}`}
      aria-labelledby={`m1-plan-native-card-title-${planId}`}
      className={cn(
        "flex min-w-0 flex-col gap-4 rounded-m1-lg border bg-m1-surface p-5",
        emphasized ? "border-m1-signal" : isCurrent ? "border-m1-line-strong" : "border-m1-line"
      )}
    >
      <div className="flex flex-col gap-1.5">
        <div className="flex min-h-5 items-start justify-between gap-2">
          <h3
            id={`m1-plan-native-card-title-${planId}`}
            className="text-m1-title font-semibold text-m1-ink"
          >
            {plan.name}
          </h3>
          {badge === null ? null : (
            <span
              data-testid={`m1-plan-pill-${planId}`}
              className={cn(
                "shrink-0 rounded-full px-2 py-0.5 text-m1-2xs font-semibold leading-4",
                badgeTone
              )}
            >
              {badge}
            </span>
          )}
        </div>
        <p className="text-m1-sm leading-5 text-m1-ink-2">{plan.tagline}</p>
      </div>

      <div className="h-px w-full bg-m1-line" />

      <PlanUsageBlock plan={plan} allMultipliers={allUsageMultipliers} />

      <PlanFeaturesBlock
        plan={plan}
        currentModels={currentModels}
        allModelsCount={allModelsCount}
        showNew={!isCurrent}
      />

      {showStoreTrial && trialOffer !== null ? (
        <p
          data-testid={`m1-plan-store-trial-${planId}`}
          className="rounded-m1-md border border-m1-line bg-m1-surface-2 p-3 text-m1-xs leading-5 text-m1-ink-2"
        >
          Free trial, then {trialOffer.localizedPrice} per {trialOffer.localizedPeriod}.{" "}
          {renewalTerms} {storeName} shows final price before you confirm.
        </p>
      ) : null}

      <M1Button
        variant={emphasized ? "primary" : "secondary"}
        size="lg"
        className="w-full"
        disabled={isCurrent || pending}
        aria-busy={isPending ? true : undefined}
        aria-label={accessibleLabel}
        onClick={() => onChoose(planId)}
      >
        {visibleLabel}
      </M1Button>
    </article>
  );
}

function ComparePlansSection({ compare }: { compare: BillingPricingPage["compare"] }) {
  const titleId = "m1-plan-compare-title";
  return (
    <section
      data-testid="m1-plan-compare"
      aria-labelledby={titleId}
      className="flex min-w-0 flex-col gap-3"
    >
      <div className="flex flex-col gap-1">
        <h2 id={titleId} className="text-m1-title font-semibold text-m1-ink">
          {compare.title}
        </h2>
        <p data-testid="m1-plan-compare-hint" className="text-m1-xs leading-4 text-m1-ink-3">
          {compare.hint} <span aria-hidden="true">→</span>
        </p>
      </div>
      <div
        role="region"
        aria-labelledby={titleId}
        tabIndex={0}
        data-testid="m1-plan-compare-scroll"
        className="max-w-full overflow-x-auto rounded-m1-md border border-m1-line-strong bg-m1-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text"
      >
        <table className="w-full min-w-[640px] border-collapse text-left">
          <caption className="sr-only">{compare.title}</caption>
          <thead>
            <tr>
              <th
                scope="col"
                className="sticky left-0 z-10 border-b border-m1-line-strong bg-m1-surface-2 px-3 py-2.5 text-m1-2xs font-semibold uppercase tracking-[0.12em] text-m1-ink-3"
              >
                <span className="sr-only">Feature</span>
              </th>
              {compare.columns.map((column, index) => (
                <th
                  key={`${column}-${index}`}
                  scope="col"
                  className="border-b border-m1-line-strong bg-m1-surface-2 px-2 py-2.5 text-center text-m1-sm font-semibold text-m1-ink"
                >
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {compare.groups.map((group) => (
              <Fragment key={group.label}>
                <tr>
                  <th
                    colSpan={compare.columns.length + 1}
                    scope="colgroup"
                    className="border-y border-m1-line bg-m1-surface-2 px-3 py-1.5 text-left text-m1-2xs font-semibold uppercase tracking-[0.12em] text-m1-ink-3"
                  >
                    {group.label}
                  </th>
                </tr>
                {group.rows.map((row) => (
                  <tr key={row.label} className="border-b border-m1-line last:border-b-0">
                    <th
                      scope="row"
                      className="sticky left-0 z-10 border-r border-m1-line bg-m1-surface px-3 py-2 text-m1-sm font-medium text-m1-ink"
                    >
                      {row.label}
                    </th>
                    {row.values.map((value, index) => (
                      <td
                        key={`${row.label}-${index}`}
                        className="border-r border-m1-line px-2 py-2 text-center text-m1-sm text-m1-ink-2 last:border-r-0"
                      >
                        {typeof value === "boolean" ? (
                          value ? (
                            <>
                              <Check
                                aria-hidden="true"
                                strokeWidth={2}
                                className="mx-auto h-4 w-4 text-m1-signal-text"
                              />
                              <span className="sr-only">Included</span>
                            </>
                          ) : (
                            <>
                              <X
                                aria-hidden="true"
                                strokeWidth={2}
                                className="mx-auto h-4 w-4 text-m1-ink-3"
                              />
                              <span className="sr-only">Not included</span>
                            </>
                          )
                        ) : (
                          value
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function ReferralsSection({ referrals }: { referrals: BillingPricingPage["referrals"] }) {
  const titleId = "m1-plan-referrals-title";
  return (
    <section
      data-testid="m1-plan-referrals"
      aria-labelledby={titleId}
      className={cn(PANEL_CLASS, "flex flex-col gap-4")}
    >
      <h2 id={titleId} className="text-m1-title font-semibold text-m1-ink">
        {referrals.heading}
      </h2>
      <div
        role="group"
        aria-label="Referral rewards"
        data-testid="m1-plan-referrals-rewards"
        className="overflow-hidden rounded-m1-md border border-m1-line-strong bg-m1-surface"
      >
        <div className="grid grid-cols-2 gap-3 border-b border-m1-line-strong bg-m1-surface-2 px-4 py-2.5 text-m1-2xs font-semibold uppercase tracking-[0.09em] text-m1-ink-3">
          <span>{referrals.nameColumn}</span>
          <span>{referrals.rewardColumn}</span>
        </div>
        <ul>
          {referrals.rewards.map((reward) => (
            <li
              key={reward.plan}
              data-testid={`m1-plan-referral-${reward.plan.toLowerCase()}`}
              className="grid grid-cols-2 items-baseline gap-3 border-t border-m1-line px-4 py-3 first:border-t-0"
            >
              <span className="text-m1-body font-semibold text-m1-ink">{reward.plan}</span>
              <span className="text-m1-body font-semibold text-m1-signal-text">
                {reward.reward}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function EnterpriseRow({ enterprise }: { enterprise: BillingPricingPage["enterprise"] }) {
  const mailto = enterpriseMailto(enterprise.email, enterprise.subject);
  return (
    <section
      data-testid="m1-plan-enterprise"
      aria-labelledby="m1-plan-enterprise-title"
      className={cn(
        PANEL_CLASS,
        "flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between"
      )}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id="m1-plan-enterprise-title" className="text-m1-title font-semibold text-m1-ink">
          {enterprise.name}
        </h2>
        <p className="text-m1-sm leading-5 text-m1-ink-2">{enterprise.note}</p>
      </div>
      <M1Button asChild variant="secondary" size="lg" className="w-full sm:w-auto">
        <a
          href={mailto}
          data-testid="m1-plan-enterprise-cta"
          onClick={(event) => {
            event.preventDefault();
            void openExternalUrl(mailto);
          }}
        >
          <Mail className="h-4 w-4" aria-hidden="true" strokeWidth={1.75} />
          {enterprise.ctaLabel}
        </a>
      </M1Button>
    </section>
  );
}

function CurrentPlanPanel({
  overview,
  planName,
  planTagline,
  statusLabel,
  subscription,
  canUpgrade,
  onUpgrade
}: {
  overview: BillingOverview;
  planName: string;
  planTagline: string | null;
  statusLabel: string;
  subscription: BillingSubscription | null;
  canUpgrade: boolean;
  onUpgrade: () => void;
}) {
  const manageChannel = subscription?.channel ?? overview.manageProvider;
  const manageStore =
    manageChannel === "google_play" || manageChannel === "app_store" ? manageChannel : null;
  const manageLink =
    manageStore !== null && overview.manageUrl !== null ? (
      <M1Button asChild variant="secondary" size="md">
        <a
          href={overview.manageUrl}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="m1-plan-manage-link"
        >
          <ExternalLink className="h-4 w-4" aria-hidden="true" strokeWidth={1.75} />
          Manage in {STORE_NAMES[manageStore]}
        </a>
      </M1Button>
    ) : null;

  const usageState = overview.usage.state;
  const usageLabel =
    usageState === "normal" ? "Normal" : usageState === "low" ? "Running low" : "Limit reached";
  const usageTone = usageState === "normal" ? "text-m1-ink" : "text-m1-signal-text";
  const usageDot = usageState === "normal" ? "bg-m1-ink-3" : "bg-m1-signal";
  const resetDate =
    overview.usage.resetsAt === null ? null : formatBillingDate(overview.usage.resetsAt);
  const dateText =
    subscription === null
      ? null
      : formatBillingDate(
          subscription.status === "trialing" && subscription.trialEndsAt !== null
            ? subscription.trialEndsAt
            : subscription.currentPeriodEnd
        );

  const statusNote =
    subscription === null
      ? null
      : subscription.status === "past_due"
        ? "There's a problem with the last payment. Access may end unless the payment is resolved."
        : subscription.status === "active" && subscription.cancelAtPeriodEnd
          ? "Your plan stays active until the end of the billing period."
          : subscription.status === "trialing"
            ? "Your trial is active. Access continues on the paid plan after the trial ends."
            : subscription.status === "canceled" || subscription.status === "expired"
              ? "This subscription has ended."
              : null;

  return (
    <section
      aria-labelledby="m1-plan-current-title"
      className={cn(PANEL_CLASS, "flex flex-col gap-4")}
    >
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className={EYEBROW_CLASS}>Current plan</span>
            <span
              data-testid="m1-plan-status"
              className="inline-flex items-center rounded-full bg-m1-signal-soft px-2 py-0.5 text-m1-xs font-semibold leading-5 text-m1-signal-text"
            >
              {statusLabel}
            </span>
          </div>
          <div className="flex flex-col gap-1">
            <h2
              id="m1-plan-current-title"
              className="text-m1-heading font-semibold tracking-[-0.01em] text-m1-ink"
            >
              {planName}
            </h2>
            {planTagline === null ? null : (
              <p className="text-m1-sm leading-5 text-m1-ink-2">{planTagline}</p>
            )}
          </div>
        </div>

        {subscription === null ? null : (
          <div className="flex shrink-0 flex-col gap-0.5 sm:items-end">
            <p className="flex items-baseline gap-1 text-m1-ink">
              <span
                data-testid="m1-plan-current-price"
                className="text-m1-heading font-semibold tabular-nums tracking-[-0.01em]"
              >
                {formatBillingMoney(subscription.amountMinor, subscription.currency)}
              </span>
              <span className="text-m1-sm text-m1-ink-3">
                /{subscription.billingCycle === "yearly" ? "year" : "month"}
              </span>
            </p>
            <p className="text-m1-xs leading-4 text-m1-ink-3">
              {subscription.taxIncluded ? "Tax included" : "Plus applicable tax"}
            </p>
          </div>
        )}
      </div>

      <div className="h-px w-full bg-m1-line" />

      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-1">
          <dt className={EYEBROW_CLASS}>Usage</dt>
          <dd className={cn("flex items-center gap-2 text-m1-sm font-medium leading-5", usageTone)}>
            <span
              aria-hidden="true"
              className={cn("h-1.5 w-1.5 shrink-0 rounded-full", usageDot)}
            />
            {usageLabel}
          </dd>
          {resetDate === null ? null : (
            <p className="text-m1-xs leading-4 text-m1-ink-3">Resets {resetDate}</p>
          )}
        </div>

        {subscription === null ? (
          <div className="flex min-w-0 flex-col gap-1">
            <dt className={EYEBROW_CLASS}>Billing</dt>
            <dd className="text-m1-sm font-medium leading-5 text-m1-ink">No subscription</dd>
          </div>
        ) : (
          <>
            <div className="flex min-w-0 flex-col gap-1">
              <dt className={EYEBROW_CLASS}>{dateLabelFor(subscription)}</dt>
              <dd className="text-m1-sm font-medium leading-5 text-m1-ink">{dateText}</dd>
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <dt className={EYEBROW_CLASS}>Channel</dt>
              <dd className="text-m1-sm font-medium leading-5 text-m1-ink">
                {CHANNEL_LABELS[subscription.channel]}
              </dd>
            </div>
          </>
        )}
      </dl>

      {statusNote === null && manageLink === null ? null : (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          {statusNote === null ? null : (
            <p className="text-m1-sm leading-5 text-m1-ink-2">{statusNote}</p>
          )}
          {manageLink}
        </div>
      )}

      <UsageNotice overview={overview} canUpgrade={canUpgrade} onUpgrade={onUpgrade} />
    </section>
  );
}

type TeamSummaryState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly detail: BillingTeamDetail }
  | { readonly status: "error"; readonly failure: string };
const TEAM_PLAN_HEADING_CLASS = "text-m1-heading font-semibold tracking-[-0.01em] text-m1-ink";
function teamRenewalLine(detail: BillingTeamDetail): string | null {
  const subscription = detail.subscription;
  if (subscription === null) return null;
  if (
    subscription.status === "pending" ||
    subscription.status === "canceled" ||
    subscription.status === "expired"
  )
    return null;
  if (subscription.cancelAtPeriodEnd)
    return `Access ends ${formatBillingDate(subscription.currentPeriodEnd)}`;
  if (subscription.status === "trialing" && subscription.trialEndsAt !== null)
    return `Trial ends ${formatBillingDate(subscription.trialEndsAt)}`;
  return `Current period ends ${formatBillingDate(subscription.currentPeriodEnd)}`;
}
function teamPlanMessage(subscription: BillingTeamDetail["subscription"]): string {
  if (subscription === null) return "No Teams plan is active for this workspace yet.";
  if (subscription.status === "pending")
    return "Checkout is pending. Teams access starts after payment is confirmed.";
  if (subscription.status === "past_due")
    return "There's a problem with the last payment. Access may end unless the payment is resolved.";
  if (subscription.status === "trialing")
    return "Your trial is active. Access continues on the Teams plan after the trial ends.";
  if (subscription.status === "canceled" || subscription.status === "expired")
    return "This Teams plan has ended.";
  return subscription.cancelAtPeriodEnd
    ? "Teams access continues until the end of the billing period."
    : "The Teams plan is active for this workspace.";
}
function TeamPlanSummary({
  workspace,
  team
}: {
  readonly workspace: BillingWorkspaceSummary;
  readonly team: BillingTeamPort | null;
}) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<TeamSummaryState>({ status: "loading" });
  useEffect(() => {
    setState({ status: "loading" });
    if (team === null) {
      setState({ status: "error", failure: "unavailable" });
      return;
    }
    let cancelled = false;
    void team
      .getTeam(workspace.id)
      .then((result) => {
        if (cancelled) return;
        if (result.kind === "ok" && result.detail.workspace.id === workspace.id) {
          setState({ status: "ready", detail: result.detail });
          return;
        }
        setState({ status: "error", failure: result.kind === "ok" ? "unknown" : result.kind });
      })
      .catch(() => {
        if (!cancelled) setState({ status: "error", failure: "network" });
      });
    return () => {
      cancelled = true;
    };
  }, [workspace.id, team, attempt]);
  if (state.status !== "ready") {
    const loading = state.status === "loading";
    return (
      <section
        data-testid={`m1-team-plan-${state.status}`}
        role={state.status === "error" ? "alert" : loading ? "status" : undefined}
        aria-live={loading ? "polite" : undefined}
        aria-labelledby="m1-team-plan-title"
        className={cn(PANEL_CLASS, "flex flex-col gap-3")}
      >
        <span className={EYEBROW_CLASS}>Current plan</span>
        <h2 id="m1-team-plan-title" className={TEAM_PLAN_HEADING_CLASS}>
          Teams
        </h2>
        {loading ? (
          <p className="text-m1-sm leading-5 text-m1-ink-2">Loading {workspace.name} plan…</p>
        ) : (
          <>
            <p className="text-m1-body font-semibold leading-6 text-m1-ink">
              Couldn&apos;t load these Teams details
            </p>
            <p className="text-m1-sm leading-5 text-m1-ink-2">
              {teamDetailErrorMessage(state.failure)}
            </p>
            <M1Button
              variant="secondary"
              size="md"
              onClick={() => setAttempt((value) => value + 1)}
            >
              Retry
            </M1Button>
          </>
        )}
      </section>
    );
  }
  const { detail } = state;
  const subscription = detail.subscription;
  const seats = detail.seats;
  const suffix = subscription?.billingCycle === "yearly" ? "year" : "month";
  const renewal = teamRenewalLine(detail);
  return (
    <section
      data-testid="m1-team-plan-summary"
      aria-labelledby="m1-team-plan-title"
      className={cn(PANEL_CLASS, "flex flex-col gap-4")}
    >
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className={EYEBROW_CLASS}>Current plan</span>
            <StatusPill tone={teamStatusTone(subscription)} testId="m1-team-plan-status">
              {teamSubscriptionLabel(subscription)}
            </StatusPill>
          </div>
          <div className="flex flex-col gap-1">
            <h2 id="m1-team-plan-title" className={TEAM_PLAN_HEADING_CLASS}>
              Teams
            </h2>
            <p data-testid="m1-team-plan-name" className="text-m1-sm leading-5 text-m1-ink-2">
              {detail.workspace.name}
            </p>
          </div>
        </div>
        {subscription === null ? null : (
          <div className="flex shrink-0 flex-col gap-0.5 sm:items-end">
            <p className="flex items-baseline gap-1 text-m1-ink">
              <span
                data-testid="m1-team-plan-price"
                className="text-m1-heading font-semibold tabular-nums tracking-[-0.01em]"
              >
                {formatBillingMoney(subscription.amountMinor, subscription.currency)}
              </span>
              <span className="text-m1-sm text-m1-ink-3">/{suffix}</span>
            </p>
            <p className="text-m1-xs leading-4 text-m1-ink-3">
              {formatBillingMoney(subscription.perSeatMinor, subscription.currency)} per seat ·{" "}
              {CYCLE_LABELS[subscription.billingCycle]} billing
            </p>
            {renewal === null ? null : (
              <p className="text-m1-xs leading-4 text-m1-ink-3">{renewal}</p>
            )}
          </div>
        )}
      </div>
      <div className="h-px w-full bg-m1-line" />
      <div className="flex min-w-0 flex-col gap-1">
        <span className={EYEBROW_CLASS}>Seats</span>
        <p className="text-m1-sm font-medium leading-5 text-m1-ink">
          {seats.occupied} of {seats.purchased} seats in use · {seats.available} available
          {seats.pendingInvites > 0 ? ` · ${seats.pendingInvites} pending invites` : ""}
        </p>
      </div>
      <p className="text-m1-sm leading-5 text-m1-ink-2">{teamPlanMessage(subscription)}</p>
    </section>
  );
}

function LoadingPanel() {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="m1-plan-loading"
      className="flex min-h-[176px] flex-col gap-6"
    >
      <div className={cn(PANEL_CLASS, "flex flex-col gap-4")}>
        <p className="text-m1-sm font-medium leading-5 text-m1-ink-2">Loading your plan…</p>
        <p className="text-m1-xs leading-4 text-m1-ink-3">
          Checking your plan, usage, and available options.
        </p>
        <div className="flex flex-col gap-2.5 pt-1">
          <div className="h-6 w-36 rounded-m1-sm bg-m1-surface-2 motion-safe:animate-pulse" />
          <div className="h-4 w-64 max-w-full rounded-m1-xs bg-m1-surface-2 motion-safe:animate-pulse" />
        </div>
      </div>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-4" aria-hidden="true">
        {[0, 1, 2, 3].map((item) => (
          <div
            key={item}
            className="flex min-h-[220px] flex-col gap-4 rounded-m1-lg border border-m1-line bg-m1-surface p-5"
          >
            <div className="flex flex-col gap-2">
              <div className="h-5 w-20 rounded-m1-xs bg-m1-surface-2 motion-safe:animate-pulse" />
              <div className="h-4 w-32 max-w-full rounded-m1-xs bg-m1-surface-2 motion-safe:animate-pulse" />
            </div>
            <div className="h-8 w-24 rounded-m1-sm bg-m1-surface-2 motion-safe:animate-pulse" />
            <div className="h-px w-full bg-m1-line" />
            <div className="flex flex-1 flex-col gap-2">
              <div className="h-3 w-14 rounded-m1-xs bg-m1-surface-2 motion-safe:animate-pulse" />
              <div className="h-4 w-28 max-w-full rounded-m1-xs bg-m1-surface-2 motion-safe:animate-pulse" />
              <div className="h-4 w-24 max-w-full rounded-m1-xs bg-m1-surface-2 motion-safe:animate-pulse" />
            </div>
            <div className="h-10 w-full rounded-m1-sm bg-m1-surface-2 motion-safe:animate-pulse" />
          </div>
        ))}
      </div>
    </div>
  );
}

function StatePanel({ title, hint, action }: { title: string; hint: string; action?: ReactNode }) {
  return (
    <div
      className={cn(
        PANEL_CLASS,
        "flex min-h-[176px] flex-col items-center justify-center gap-4 py-10 text-center"
      )}
    >
      <div className="flex max-w-sm flex-col gap-1.5">
        <p className="text-m1-body font-semibold leading-6 text-m1-ink">{title}</p>
        <p className="text-m1-sm leading-5 text-m1-ink-2">{hint}</p>
      </div>
      {action}
    </div>
  );
}

export function M1PlanPage(props: M1PlanPageProps) {
  if (props.controller !== undefined) {
    return <M1PlanPageView {...props} controller={props.controller} />;
  }
  return <M1PlanPageWithBilling {...props} />;
}

function M1PlanPageWithBilling(props: M1PlanPageProps) {
  const controller = useBillingOverview(props.billing);
  return <M1PlanPageView {...props} controller={controller} />;
}

function M1PlanPageView({
  billing,
  storePlatform = null,
  initialCurrency,
  navigate,
  onBack,
  controller,
  onOverviewChange,
  teamPollIntervalMs,
  locale = "en-US",
  timeZone,
  onOpenSettings,
  copyText,
  nativeShare,
  shareBaseUrl
}: Omit<M1PlanPageProps, "controller"> & { readonly controller: BillingOverviewController }) {
  const { state: loadState, reload, refresh } = controller;
  const isStorePlatform = storePlatform === "android" || storePlatform === "ios";
  const trialChannel = trialChannelFor(storePlatform);
  const [cycleChoice, setCycleChoice] = useState<BillingCycle | null>(null);
  const [currency, setCurrency] = useState<BillingCurrency>(
    () => initialCurrency ?? currencyForRegion(readStoredRegion())
  );
  const region = regionForCurrency(currency);
  const viewOverview =
    loadState.status === "ready"
      ? isStorePlatform
        ? storeOfferOverviewForPhone(loadState.overview)
        : loadState.overview
      : null;
  const readyOfferOverview =
    viewOverview !== null && hasOfferOverview(viewOverview) ? viewOverview : null;
  const derived: PlanUiState | null =
    readyOfferOverview === null
      ? null
      : derivePlanUiState(readyOfferOverview, {
          locale,
          timeZone,
          currency,
          trialChannel
        });
  const requestedCycle: BillingCycle = cycleChoice ?? derived?.defaultCycle ?? "monthly";
  const storeOfferCanLoad =
    isStorePlatform &&
    loadState.status === "ready" &&
    loadState.overview.canPurchase &&
    typeof billing?.getStoreOffer === "function";
  const [pendingPlan, setPendingPlan] = useState<BillingPaidPlanId | null>(null);
  const [checkoutError, setCheckoutError] = useState("");
  const [checkoutNotice, setCheckoutNotice] = useState("");
  const [checkoutConfirming, setCheckoutConfirming] = useState(false);
  const [checkoutExternalOpened, setCheckoutExternalOpened] = useState(false);
  const [cancelSheetOpen, setCancelSheetOpen] = useState(false);
  const [trialTermsOpen, setTrialTermsOpen] = useState(false);
  const [nativePending, setNativePending] = useState<{
    readonly plan: BillingPaidPlanId;
    readonly phase: "store" | "refresh";
  } | null>(null);
  const [purchaseMessage, setPurchaseMessage] = useState("");
  const [purchaseTone, setPurchaseTone] = useState<"info" | "error">("info");
  const [storeTrialState, setStoreTrialState] = useState<{
    readonly billing: BillingPort | null | undefined;
    readonly trial: StoreTrialTerms | null;
  } | null>(null);
  const [consoleWorkspaceId, setConsoleWorkspaceId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const chooserRef = useRef<HTMLDivElement>(null);
  const cancelTriggerRef = useRef<HTMLElement | null>(null);
  const reportedOverviewRef = useRef<BillingOverview | null>(null);

  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  useEffect(() => {
    if (loadState.status !== "ready") return;
    if (reportedOverviewRef.current === loadState.overview) return;
    reportedOverviewRef.current = loadState.overview;
    onOverviewChange?.(loadState.overview);
  }, [loadState, onOverviewChange]);

  function handleRegionChange(next: PricingRegion): void {
    storeRegion(next);
    setCurrency(currencyForRegion(next));
  }

  useEffect(() => {
    if (loadState.status !== "ready") return;
    const overview = loadState.overview;
    const confirmedCanceled =
      overview.trial?.status === "canceled" || overview.subscription?.cancelAtPeriodEnd === true;
    if (!confirmedCanceled) return;
    setCheckoutNotice((notice) =>
      notice === "Cancellation requested. Waiting for billing to confirm." ? "" : notice
    );
  }, [loadState]);

  useEffect(() => {
    if (!storeOfferCanLoad || !billing || typeof billing.getStoreOffer !== "function") return;
    let cancelled = false;
    const loadStoreOffer = billing.getStoreOffer.bind(billing);
    void (async () => {
      let offer: BillingStoreOffer | null = null;
      try {
        offer = await loadStoreOffer("pro", "monthly");
      } catch {
        offer = null;
      }
      if (cancelled) return;
      setStoreTrialState({
        billing,
        trial: storeTrialTermsFromOffer(offer ?? null)
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [billing, storeOfferCanLoad]);

  const storeTrial =
    storeOfferCanLoad && storeTrialState !== null && storeTrialState.billing === billing
      ? storeTrialState.trial
      : null;
  const cycle: BillingCycle = storeTrial !== null ? "monthly" : requestedCycle;

  function handleCycleChange(next: BillingCycle): void {
    if (storeTrial !== null && next === "yearly") return;
    setCycleChoice(next);
  }

  function retry(): void {
    setCheckoutError("");
    setCheckoutNotice("");
    reload();
  }

  useEffect(() => {
    if (!checkoutConfirming) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;

    async function check(): Promise<void> {
      const next = await refresh();
      if (cancelled || next === null) return;
      if (next.status === "ready") {
        const nextOverview = next.overview;
        const live = nextOverview.subscription;
        const pendingTrial =
          nextOverview.pendingCheckout?.status === "pending" ||
          nextOverview.trial?.status === "pending";
        if (pendingTrial) {
          setCheckoutNotice(TRIAL_COPY.pendingDetail);
          setCheckoutConfirming(false);
          return;
        }
        if (nextOverview.trial?.status === "active" || live?.status === "trialing") {
          setCheckoutNotice(
            nextOverview.trial === undefined
              ? "Payment confirmed. Your plan is active."
              : "Your Pro trial is active."
          );
          setCheckoutConfirming(false);
          return;
        }
        if (live !== null && live.status === "active") {
          setCheckoutNotice("Payment confirmed. Your plan is active.");
          setCheckoutConfirming(false);
          return;
        }
      } else if (next.status === "unauthenticated") {
        setCheckoutNotice("");
        setCheckoutConfirming(false);
        return;
      }
      attempts += 1;
      if (attempts >= 20) {
        setCheckoutNotice("Payment received. Your plan will update once confirmation completes.");
        setCheckoutConfirming(false);
        return;
      }
      timer = setTimeout(() => {
        void check();
      }, 1500);
    }

    void check();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [checkoutConfirming, refresh]);

  function goToChooser(): void {
    const target = chooserRef.current;
    if (target === null) return;
    if (typeof target.scrollIntoView === "function") target.scrollIntoView({ block: "start" });
    target.focus?.({ preventScroll: true });
  }

  async function handleCheckout(
    planId: BillingPaidPlanId,
    trialOffer?: { readonly offerId: "pro_monthly_trial"; readonly trialConsentVersion: string }
  ): Promise<void> {
    if (!billing || pendingPlan !== null || checkoutConfirming) return;
    if (trialOffer !== undefined && trialOffer.trialConsentVersion.trim() === "") {
      setCheckoutError("Reload the page to start your trial.");
      return;
    }
    const checkoutCycle: BillingCycle = trialOffer === undefined ? cycle : "monthly";
    setPendingPlan(planId);
    setCheckoutExternalOpened(false);
    setCheckoutError("");
    setCheckoutNotice("");
    let result: BillingCheckoutResult;
    try {
      result = await billing.checkout({
        plan: planId,
        cycle: checkoutCycle,
        currency,
        ...(trialOffer === undefined
          ? {}
          : {
              offerId: trialOffer.offerId,
              trialConsentVersion: trialOffer.trialConsentVersion
            })
      });
    } catch {
      result = { kind: "network" };
    }
    switch (result.kind) {
      case "ok": {
        const external = billing.externalCheckout === true;
        if (result.razorpay && typeof billing.openRazorpayCheckout === "function") {
          const checkout = result.razorpay;
          let successHandled = false;
          let dismissedHandled = false;
          let opened = false;
          try {
            opened = await billing.openRazorpayCheckout({
              keyId: checkout.keyId,
              subscriptionId: checkout.subscriptionId,
              description: `${capitalize(planId)} plan, billed ${checkoutCycle === "yearly" ? "annually" : "monthly"}`,
              onSuccess: () => {
                successHandled = true;
                setPendingPlan(null);
                setCheckoutExternalOpened(false);
                setCheckoutError("");
                setCheckoutNotice(
                  trialOffer === undefined
                    ? "Payment received. Confirming your plan…"
                    : TRIAL_COPY.pendingDetail
                );
                setCheckoutConfirming(true);
              },
              onDismiss: () => {
                dismissedHandled = true;
                if (!successHandled) {
                  setPendingPlan(null);
                  setCheckoutExternalOpened(false);
                  setCheckoutNotice(CHECKOUT_DISMISSED_COPY);
                }
              }
            });
          } catch {
            opened = false;
          }
          if (opened) {
            if (external && !successHandled && !dismissedHandled) {
              setCheckoutExternalOpened(true);
              setCheckoutNotice("Complete checkout in your browser, then return to Cottage.");
            }
            return;
          }
          if (external) {
            if (!successHandled && !dismissedHandled) {
              setPendingPlan(null);
              setCheckoutExternalOpened(false);
              setCheckoutError("Couldn't open checkout in your browser. Try again.");
            }
            return;
          }
        } else if (external) {
          setPendingPlan(null);
          setCheckoutExternalOpened(false);
          setCheckoutError("Couldn't open checkout in your browser. Try again.");
          return;
        }
        setPendingPlan(null);
        const go =
          navigate ??
          ((url: string) => {
            if (typeof window !== "undefined") window.location.assign(url);
          });
        go(result.checkoutUrl);
        return;
      }
      case "already-subscribed":
        setPendingPlan(null);
        retry();
        return;
      case "unavailable":
        setPendingPlan(null);
        setCheckoutError("Payments aren't available right now. Try again later.");
        return;
      case "unauthenticated":
        setPendingPlan(null);
        setCheckoutError("Sign in to see your plan.");
        return;
      case "invalid":
      case "network":
      case "unknown":
        setPendingPlan(null);
        setCheckoutError("Couldn't start checkout. Try again.");
        return;
    }
  }

  async function handlePurchase(planId: BillingPaidPlanId): Promise<void> {
    if (!billing?.purchase || nativePending !== null) return;
    const storeName = storePlatform === "android" ? STORE_NAMES.google_play : STORE_NAMES.app_store;
    setNativePending({ plan: planId, phase: "store" });
    setPurchaseMessage("");
    setPurchaseTone("info");
    let result: BillingPurchaseResult;
    try {
      result = await billing.purchase({ plan: planId, cycle });
    } catch {
      result = { kind: "network" };
    }
    switch (result.kind) {
      case "ok":
        setPurchaseMessage("Purchase confirmed. Updating your plan…");
        setPurchaseTone("info");
        setNativePending({ plan: planId, phase: "refresh" });
        await refresh();
        setNativePending(null);
        setPurchaseMessage("");
        return;
      case "already-subscribed":
        setNativePending({ plan: planId, phase: "refresh" });
        await refresh();
        setNativePending(null);
        return;
      case "pending":
        setNativePending(null);
        setPurchaseMessage(
          `Purchase is pending approval in ${storeName}. Your plan will update after it's confirmed.`
        );
        setPurchaseTone("info");
        return;
      case "cancelled":
        setNativePending(null);
        setPurchaseMessage("");
        setPurchaseTone("info");
        return;
      case "unauthenticated":
        setNativePending(null);
        setPurchaseMessage("Sign in to see your plan.");
        setPurchaseTone("error");
        return;
      case "unavailable":
        setNativePending(null);
        setPurchaseMessage("Payments aren't available right now. Try again later.");
        setPurchaseTone("error");
        return;
      case "invalid":
      case "network":
      case "unknown":
        setNativePending(null);
        setPurchaseMessage("Couldn't start purchase. Try again.");
        setPurchaseTone("error");
        return;
    }
  }

  async function handleCancelTrial(): Promise<BillingCancelResult> {
    if (typeof billing?.cancelSubscription !== "function") return { kind: "unavailable" };
    setCheckoutError("");
    setCheckoutNotice("");
    let result: BillingCancelResult;
    try {
      result = await billing.cancelSubscription();
    } catch {
      result = { kind: "network" };
    }
    if (result.kind === "ok") {
      setCheckoutNotice("Cancellation requested. Waiting for billing to confirm.");
      await refresh();
    }
    return result;
  }

  function openExternalUrl(url: string): void {
    if (navigate !== undefined) {
      navigate(url);
      return;
    }
    if (typeof window !== "undefined") window.location.assign(url);
  }

  function openSupportUrl(url: string): void {
    if (typeof window !== "undefined") {
      window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
    openExternalUrl(url);
  }

  function supportDestination(): (() => void) | undefined {
    const overview = loadState.status === "ready" ? loadState.overview : null;
    const support = overview?.supportUrl?.trim();
    if (support !== undefined && support !== "") {
      return () => openSupportUrl(support);
    }
    if (onOpenSettings !== undefined) return () => onOpenSettings();
    return undefined;
  }

  function handleUpdatePayment(): void {
    const overview = loadState.status === "ready" ? loadState.overview : null;
    const manage = overview?.manageUrl?.trim();
    if (manage !== undefined && manage !== "") {
      openSupportUrl(manage);
      return;
    }
    const support = overview?.supportUrl?.trim();
    if (support !== undefined && support !== "") {
      openSupportUrl(support);
      return;
    }
    onOpenSettings?.();
  }

  function isStorePlatformNow(): boolean {
    return storePlatform === "android" || storePlatform === "ios";
  }

  function handleOpenPendingCheckout(url: string): void {
    if (isStorePlatformNow()) return;
    openExternalUrl(url);
  }

  function handleRetryPendingTrial(): void {
    if (isStorePlatformNow()) return;
    if (loadState.status !== "ready" || derived?.pendingCheckout?.canRetry !== true) return;
    const trial = loadState.overview.trial;
    if (trial === undefined) return;
    void handleCheckout("pro", {
      offerId: "pro_monthly_trial",
      trialConsentVersion: trial.consentVersion
    });
  }

  function handleRefer(): void {
    if (typeof document === "undefined") return;
    const target = document.querySelector('[data-testid="m1-plan-referral"]');
    if (!(target instanceof HTMLElement)) return;
    if (typeof target.scrollIntoView === "function") target.scrollIntoView({ block: "start" });
    target.focus?.({ preventScroll: true });
  }

  async function handleRotateReferralCode(): Promise<BillingRotateReferralResult> {
    if (typeof billing?.rotateReferralCode !== "function") return { kind: "unavailable" };
    let result: BillingRotateReferralResult;
    try {
      result = await billing.rotateReferralCode();
    } catch {
      return { kind: "network" };
    }
    if (result.kind === "ok") await refresh();
    return result;
  }

  async function handleClaimReferralCode(raw: string): Promise<ReferralClaimOutcome> {
    const outcome = await claimReferralFromInput(billing, raw);
    if (outcome.kind === "applied") await refresh();
    return outcome;
  }

  let body: ReactNode;

  if (loadState.status === "loading") {
    body = <LoadingPanel />;
  } else if (loadState.status === "unavailable") {
    body = (
      <StatePanel
        title="Plan details aren't available in this build."
        hint="Your plan and usage still apply on the web."
      />
    );
  } else if (loadState.status === "unauthenticated") {
    body = (
      <StatePanel
        title="Sign in to see your plan"
        hint="Your plan and usage appear after you sign in."
      />
    );
  } else if (loadState.status === "network" || loadState.status === "unknown") {
    const network = loadState.status === "network";
    body = (
      <StatePanel
        title={network ? "Couldn't load your plan." : "Couldn't load your plan right now."}
        hint={
          network
            ? "Check your connection and try again."
            : "Something went wrong. Try again in a moment."
        }
        action={
          <M1Button variant="secondary" size="lg" onClick={retry}>
            Retry
          </M1Button>
        }
      />
    );
  } else {
    const { overview } = loadState;
    const accessOverview = isStorePlatform ? storeOfferOverviewForPhone(overview) : overview;
    const subscription = overview.subscription;
    const planNames = new Map(overview.plans.map((plan) => [plan.id, plan.name] as const));
    const currentPlanId: BillingPlanId = subscription ? subscription.plan : overview.plan;
    const currentPlan = overview.plans.find((plan) => plan.id === currentPlanId) ?? null;
    const planName = planNames.get(currentPlanId) ?? capitalize(currentPlanId);
    const statusLabel =
      subscription === null ? "Free" : subscriptionStatusLabel(subscription, planName);
    const subscriptionLive =
      subscription !== null &&
      (subscription.status === "active" ||
        subscription.status === "trialing" ||
        subscription.status === "past_due");
    const offerOverview = derived !== null;
    const cardCurrentPlanId: BillingPlanId =
      derived !== null
        ? derived.entitledPlan
        : subscription === null
          ? overview.plan
          : subscriptionLive
            ? subscription.plan
            : "free";
    const cardCurrentPlan = overview.plans.find((plan) => plan.id === cardCurrentPlanId) ?? null;
    const currentModels = new Set(cardCurrentPlan?.models ?? []);
    const nativePurchase = isStorePlatform && typeof billing?.purchase === "function";
    const storeName = storePlatform === "android" ? STORE_NAMES.google_play : STORE_NAMES.app_store;
    const canPurchaseOnWeb = overview.canPurchase && !isStorePlatform;
    const canUpgrade =
      overview.plan !== "ultra" && overview.canPurchase && (!isStorePlatform || nativePurchase);
    const planById = new Map(overview.plans.map((plan) => [plan.id, plan] as const));
    const paidPlans = PLAN_ORDER.flatMap((id) => {
      const plan = planById.get(id);
      if (plan === undefined || plan.id === "free" || plan.prices === null) return [];
      return [
        plan as BillingPlan & {
          readonly id: BillingPaidPlanId;
          readonly prices: NonNullable<BillingPlan["prices"]>;
        }
      ];
    });
    const allModelsCount = countDistinctModels(overview.plans.map((plan) => plan.models));
    const allUsageMultipliers = overview.plans.flatMap((plan) =>
      plan.usageMultiplier === undefined ? [] : [plan.usageMultiplier]
    );
    const freePlan = planById.get("free") ?? null;
    const pricingPage = overview.pricingPage;
    const pricingLead = pricingPage?.lead ?? DEFAULT_PRICING_LEAD;
    const annualBadge = pricingPage?.annualBadge ?? DEFAULT_ANNUAL_BADGE;
    const enterprise = pricingPage?.enterprise ?? null;
    const nativeBillingNote =
      cycle === "yearly"
        ? `Billed annually through ${storeName}. Includes 12 monthly usage allowances, not all at once. Auto-renews annually through ${storeName}.`
        : `Billed monthly through ${storeName}. Auto-renews each month through ${storeName}.`;
    const billingNote =
      cycle === "yearly"
        ? `Billed annually. Includes 12 monthly usage allowances, not all at once. Auto-renews annually.${
            currency === "INR"
              ? " For large INR payments, your bank may ask you to approve each renewal."
              : ""
          }`
        : "Billed monthly. Auto-renews each month.";

    const activeTeam = activeTeamWorkspace(overview);
    const canCancel = typeof billing?.cancelSubscription === "function" && derived !== null;
    const hasPaymentDestination =
      (overview.manageUrl?.trim() ?? "") !== "" ||
      (overview.supportUrl?.trim() ?? "") !== "" ||
      onOpenSettings !== undefined;
    const accessPanel = (
      <M1PlanAccessPanel
        overview={accessOverview}
        locale={locale}
        timeZone={timeZone}
        trialChannel={trialChannel}
        onCancel={
          canCancel
            ? (trigger) => {
                cancelTriggerRef.current = trigger ?? null;
                setCancelSheetOpen(true);
              }
            : undefined
        }
        onContinuePro={goToChooser}
        onUpdatePayment={hasPaymentDestination ? handleUpdatePayment : undefined}
        onRefer={handleRefer}
        onOpenPendingCheckout={isStorePlatform ? undefined : handleOpenPendingCheckout}
        onRetryPendingCheckout={isStorePlatform ? undefined : handleRetryPendingTrial}
        allowPendingActions={!isStorePlatform}
        allowAcquisition={!isStorePlatform}
      />
    );
    const showWebChooser =
      canPurchaseOnWeb ||
      (derived !== null &&
        !isStorePlatform &&
        (derived.pro.kind === "trial_active" ||
          derived.pro.kind === "trial_canceled" ||
          derived.pro.kind === "trial_exhausted" ||
          derived.pro.kind === "trial_pending" ||
          derived.pro.kind === "trial_available" ||
          derived.pro.kind === "reward_active"));
    function buildProCardOffer(
      plan: BillingPlan & {
        readonly id: BillingPaidPlanId;
        readonly prices: NonNullable<BillingPlan["prices"]>;
      }
    ): PlanCardOffer | undefined {
      if (derived === null) return undefined;
      const pro = derived.pro;
      const trialSummary = overview.trial;
      switch (pro.kind) {
        case "trial_available": {
          const consentVersion = trialSummary?.consentVersion ?? "";
          const endsAt = trialSummary?.endsAt ?? trialSummary?.accessEndsAt;
          const firstChargeAt = trialSummary?.firstChargeAt;
          const exactMoment = (value: string | undefined): value is string =>
            value !== undefined && value.trim() !== "" && Number.isFinite(Date.parse(value));
          const hasDates = exactMoment(endsAt) && exactMoment(firstChargeAt);
          const hasConsent = consentVersion.trim() !== "";
          const canStartTrial = hasConsent && hasDates;
          const priceView = planPriceView(plan, currency, "monthly");
          const price = priceView.price;
          const taxLine =
            priceView.tax ?? legacyTaxLine(currency, plan.prices[currency], "monthly");
          const terms =
            canStartTrial && trialTermsOpen && trialSummary !== undefined ? (
              <M1PlanTrialTerms
                days={trialSummary.days}
                endsAt={endsAt}
                firstChargeAt={firstChargeAt}
                price={price}
                taxLine={taxLine}
                consentVersion={consentVersion}
                locale={locale}
                timeZone={timeZone}
                pending={pendingPlan !== null || checkoutConfirming}
                onConfirm={() =>
                  void handleCheckout("pro", {
                    offerId: "pro_monthly_trial",
                    trialConsentVersion: consentVersion
                  })
                }
                onClose={() => setTrialTermsOpen(false)}
              />
            ) : canStartTrial ? undefined : (
              <p
                data-testid="m1-plan-trial-reload"
                role="status"
                className="rounded-m1-md border border-m1-line bg-m1-surface-2 p-3 text-m1-sm leading-5 text-m1-ink-2"
              >
                Reload the page to start your trial.
              </p>
            );
          return {
            isCurrent: false,
            emphasized: true,
            pill: pro.pill ?? "7 days free",
            note: `7 days free, then ${price}/month.`,
            ctaLabel: pro.ctaLabel,
            ctaDisabled: !canStartTrial || pendingPlan !== null || checkoutConfirming,
            displayCycle: "monthly",
            hideCta: canStartTrial && trialTermsOpen,
            extraContent: terms,
            onChoose: () => {
              if (!canStartTrial) return;
              setTrialTermsOpen(true);
            }
          };
        }
        case "trial_active":
          return {
            isCurrent: true,
            emphasized: false,
            pill: pro.pill ?? "Current plan",
            hideCta: true,
            secondaryAction: {
              label: "Cancel auto-renew",
              onClick: canCancel
                ? (trigger) => {
                    cancelTriggerRef.current = trigger ?? null;
                    setCancelSheetOpen(true);
                  }
                : undefined,
              disabled: !canCancel,
              note: canCancel ? undefined : "Auto-renew cancellation isn't available here yet."
            }
          };
        case "trial_canceled":
          return {
            isCurrent: true,
            emphasized: false,
            pill: "Current plan",
            ctaLabel: "Current plan",
            ctaDisabled: true
          };
        case "trial_exhausted":
          return {
            isCurrent: false,
            emphasized: false,
            ctaLabel: pro.ctaLabel,
            ctaVariant: "secondary",
            ctaDisabled: false,
            onChoose: () => void handleCheckout("pro")
          };
        case "trial_pending":
          return {
            isCurrent: false,
            emphasized: false,
            ctaLabel: pro.ctaLabel,
            ctaDisabled: true,
            note: pro.note
          };
        case "reward_active":
          return {
            isCurrent: pro.current,
            emphasized: false,
            ctaLabel: pro.ctaLabel,
            ctaVariant: "secondary",
            ctaDisabled: !pro.purchasable,
            note: pro.note,
            onChoose: () => void handleCheckout("pro")
          };
        case "past_due":
          return {
            isCurrent: pro.current,
            emphasized: false,
            ctaLabel: pro.ctaLabel,
            ctaDisabled: true
          };
        default:
          return undefined;
      }
    }

    const referralPanel = (
      <M1PlanReferralPanel
        overview={overview}
        locale={locale}
        timeZone={timeZone}
        allowAcquisition={!isStorePlatform}
        copyText={copyText}
        nativeShare={nativeShare}
        shareBaseUrl={shareBaseUrl}
        onRotateCode={
          typeof billing?.rotateReferralCode === "function" ? handleRotateReferralCode : undefined
        }
        onClaimCode={handleClaimReferralCode}
        onOpenSupport={supportDestination()}
        supportUrl={overview.supportUrl}
      />
    );

    const workspaceSwitcher =
      overview.workspaces !== undefined && overview.workspaces.length > 0 ? (
        <TeamWorkspaceSwitcher
          overview={overview}
          team={billing?.team ?? null}
          onRefresh={refresh}
          onOpenConsole={billing?.team ? setConsoleWorkspaceId : undefined}
        />
      ) : null;

    body =
      activeTeam !== null ? (
        <div className="flex flex-col gap-4 md:gap-6" data-testid="m1-plan-section">
          {offerOverview ? (
            <>
              {accessPanel}
              <M1PlanAllowance overview={accessOverview} locale={locale} timeZone={timeZone} />
              <TeamPlanSummary
                key={activeTeam.id}
                workspace={activeTeam}
                team={billing?.team ?? null}
              />
            </>
          ) : (
            <TeamPlanSummary
              key={activeTeam.id}
              workspace={activeTeam}
              team={billing?.team ?? null}
            />
          )}
          {workspaceSwitcher}
        </div>
      ) : (
        <div className="flex flex-col gap-4 md:gap-6" data-testid="m1-plan-section">
          {offerOverview ? (
            <>
              {accessPanel}
              <M1PlanAllowance overview={accessOverview} locale={locale} timeZone={timeZone} />
            </>
          ) : (
            <CurrentPlanPanel
              overview={accessOverview}
              planName={planName}
              planTagline={currentPlan?.tagline ?? null}
              statusLabel={statusLabel}
              subscription={subscription}
              canUpgrade={canUpgrade}
              onUpgrade={goToChooser}
            />
          )}

          {workspaceSwitcher}

          {isStorePlatform && !nativePurchase && overview.canPurchase ? (
            <div className={cn(PANEL_CLASS, "flex flex-col gap-1")}>
              <p className="text-m1-body font-semibold leading-6 text-m1-ink">
                Purchases aren&apos;t available here
              </p>
              <p className="text-m1-sm leading-5 text-m1-ink-2">
                To subscribe or change plans, use the {storeName} app.
              </p>
            </div>
          ) : null}

          {nativePurchase && overview.canPurchase ? (
            <div
              ref={chooserRef}
              tabIndex={-1}
              data-testid="m1-plan-native-chooser"
              className="flex flex-col gap-4 focus:outline-none"
            >
              <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between md:gap-6">
                <div className="flex flex-col gap-1">
                  <h2 className="text-m1-title font-semibold text-m1-ink">Choose a plan</h2>
                  <p className="text-m1-sm leading-5 text-m1-ink-2">
                    Compare what each plan includes.
                  </p>
                </div>
                <BillingPeriodToggle
                  cycle={cycle}
                  annualBadge={annualBadge}
                  showBadge={false}
                  disabled={nativePending !== null || storeTrial !== null}
                  onChange={handleCycleChange}
                />
              </div>

              <div className="flex flex-col gap-1">
                <p
                  className="text-m1-sm leading-5 text-m1-ink-2"
                  data-testid="m1-plan-store-price-note"
                >
                  Price is shown in {storeName} before you confirm.
                </p>
                <p
                  className="text-m1-xs leading-5 text-m1-ink-3"
                  data-testid="m1-plan-billing-note"
                >
                  {nativeBillingNote}
                </p>
              </div>

              <div data-testid="m1-plan-cards" className="grid grid-cols-1 gap-4 md:grid-cols-3">
                {paidPlans.map((plan, index) => (
                  <NativePlanCard
                    key={plan.id}
                    plan={plan}
                    planIndex={index}
                    currentPlanId={cardCurrentPlanId}
                    currentModels={currentModels}
                    allModelsCount={allModelsCount}
                    allUsageMultipliers={allUsageMultipliers}
                    storeName={storeName}
                    pending={nativePending !== null}
                    pendingPlan={nativePending?.plan ?? null}
                    awaitingStore={nativePending?.phase === "store"}
                    trialOffer={plan.id === "pro" && cycle === "monthly" ? storeTrial : null}
                    renewalTerms={nativeBillingNote}
                    onChoose={(planId) => void handlePurchase(planId)}
                  />
                ))}
              </div>

              <div className="flex flex-col gap-1.5 border-t border-m1-line pt-4">
                <p className="text-m1-xs leading-5 text-m1-ink-3">
                  Access starts after your purchase is confirmed.
                </p>
                <p
                  role="status"
                  aria-live="polite"
                  data-testid="m1-plan-purchase-status"
                  className={
                    purchaseMessage === ""
                      ? "sr-only"
                      : cn(
                          "text-m1-sm leading-5",
                          purchaseTone === "error" ? "text-m1-danger" : "text-m1-ink-2"
                        )
                  }
                >
                  {purchaseMessage}
                </p>
              </div>
            </div>
          ) : null}

          {showWebChooser ? (
            <div
              ref={chooserRef}
              tabIndex={-1}
              data-testid="m1-plan-chooser"
              className="flex flex-col gap-6 focus:outline-none"
            >
              <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between md:gap-6">
                <p
                  data-testid="m1-plan-lead"
                  className="text-m1-title leading-6 text-m1-ink-2 md:text-m1-heading"
                >
                  {pricingLead}
                </p>
                <div className="flex flex-wrap items-center gap-3">
                  <BillingPeriodToggle
                    cycle={cycle}
                    annualBadge={annualBadge}
                    showBadge
                    disabled={pendingPlan !== null || checkoutConfirming}
                    onChange={handleCycleChange}
                  />
                  <RegionSelector
                    region={region}
                    disabled={pendingPlan !== null || checkoutConfirming}
                    onChange={handleRegionChange}
                  />
                </div>
              </div>

              <div
                data-testid="m1-plan-cards"
                className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4"
              >
                {freePlan === null ? null : (
                  <FreePlanCard
                    plan={freePlan}
                    currentPlanId={cardCurrentPlanId}
                    cycle={cycle}
                    currency={currency}
                  />
                )}
                {paidPlans.map((plan, index) => {
                  const offer =
                    derived !== null && plan.id === "pro" ? buildProCardOffer(plan) : undefined;
                  return (
                    <PlanCard
                      key={plan.id}
                      plan={plan}
                      planIndex={index}
                      currentPlanId={cardCurrentPlanId}
                      currentModels={currentModels}
                      allModelsCount={allModelsCount}
                      allUsageMultipliers={allUsageMultipliers}
                      cycle={cycle}
                      currency={currency}
                      pending={pendingPlan !== null || checkoutConfirming}
                      pendingPlan={pendingPlan}
                      externalOpened={checkoutExternalOpened}
                      offer={offer}
                      onChoose={(planId) => void handleCheckout(planId)}
                    />
                  );
                })}
              </div>

              {overview.team?.enabled === true && billing?.team ? (
                <TeamCreateSection
                  billing={billing}
                  overview={overview}
                  onRefresh={refresh}
                  cycle={cycle}
                  currency={currency}
                  pollIntervalMs={teamPollIntervalMs}
                />
              ) : null}

              {enterprise === null ? null : <EnterpriseRow enterprise={enterprise} />}

              <div className="flex flex-col gap-1.5 border-t border-m1-line pt-4">
                <p
                  className="text-m1-xs leading-5 text-m1-ink-3"
                  data-testid="m1-plan-billing-note"
                >
                  {billingNote}
                </p>
                <p className="text-m1-xs leading-5 text-m1-ink-3">
                  Access starts after payment is confirmed.
                </p>
                <p
                  role="status"
                  aria-live="polite"
                  data-testid="m1-plan-checkout-status"
                  className={
                    checkoutError === "" && checkoutNotice === ""
                      ? "sr-only"
                      : cn(
                          "text-m1-sm leading-5",
                          checkoutError !== "" ? "text-m1-danger" : "text-m1-ink-2"
                        )
                  }
                >
                  {checkoutError || checkoutNotice}
                </p>
              </div>

              {pricingPage !== undefined ? (
                <>
                  <ComparePlansSection compare={pricingPage.compare} />
                  <ReferralsSection referrals={pricingPage.referrals} />
                </>
              ) : null}
            </div>
          ) : null}

          {referralPanel}
        </div>
      );
  }

  const consoleOpen =
    consoleWorkspaceId !== null &&
    billing?.team !== undefined &&
    billing.team !== null &&
    loadState.status === "ready";
  if (consoleOpen) {
    body = (
      <TeamConsole
        team={billing.team!}
        workspaceId={consoleWorkspaceId!}
        storePlatform={storePlatform}
        minSeats={loadState.overview.team?.minSeats}
        pollIntervalMs={teamPollIntervalMs}
        onBack={() => setConsoleWorkspaceId(null)}
        onChanged={async () => {
          await refresh();
        }}
      />
    );
  }

  const cancelSheet =
    loadState.status === "ready" && cancelSheetOpen ? (
      <M1PlanCancelSheet
        open={cancelSheetOpen}
        onOpenChange={setCancelSheetOpen}
        accessEndsAt={
          loadState.overview.trial?.accessEndsAt ??
          loadState.overview.trial?.endsAt ??
          loadState.overview.subscription?.trialEndsAt ??
          loadState.overview.subscription?.currentPeriodEnd
        }
        firstChargeAt={loadState.overview.trial?.firstChargeAt}
        canceled={
          loadState.overview.trial?.status === "canceled" ||
          loadState.overview.subscription?.cancelAtPeriodEnd === true
        }
        onCancel={typeof billing?.cancelSubscription === "function" ? handleCancelTrial : undefined}
        onOpenSupport={supportDestination()}
        supportUrl={loadState.overview.supportUrl}
        locale={locale}
        timeZone={timeZone}
        returnFocusRef={cancelTriggerRef}
        fallbackFocusRef={rootRef}
      />
    ) : null;

  return (
    <div
      ref={rootRef}
      data-testid="m1-plan-page"
      tabIndex={-1}
      role="region"
      aria-labelledby="m1-plan-title"
      className="m1-scroll flex min-h-0 min-w-0 flex-1 justify-center overflow-y-auto overflow-x-clip focus:outline-none ![scrollbar-gutter:auto] md:![scrollbar-gutter:stable_both-edges] [@media(max-width:767px)]:![scrollbar-width:none] [@media(max-width:767px)]:[&::-webkit-scrollbar]:hidden"
    >
      <div className="flex w-full max-w-[960px] flex-col gap-6 px-4 py-6 md:px-6 md:py-6">
        <header className="flex min-w-0 items-start gap-2">
          <M1IconButton
            aria-label={consoleOpen ? "Back to plan" : "Back to thread"}
            onClick={consoleOpen ? () => setConsoleWorkspaceId(null) : onBack}
          >
            <ArrowLeft />
          </M1IconButton>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <h1
              id="m1-plan-title"
              data-testid="m1-plan-title"
              tabIndex={-1}
              className="text-m1-display font-semibold text-m1-ink focus:outline-none"
            >
              {consoleOpen ? "Teams" : "Plan"}
            </h1>
            <p className="text-m1-body text-m1-ink-2">
              {consoleOpen
                ? "Manage members, invitations, seats, and billing."
                : "Your plan, usage, and available options."}
            </p>
          </div>
        </header>
        {body}
        {cancelSheet}
      </div>
    </div>
  );
}

export type { BillingLoadState };
