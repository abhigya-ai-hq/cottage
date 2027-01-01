import * as React from "react";
import type {
  BillingOverview,
  BillingRewardSummary,
  BillingRotateReferralResult
} from "@/ports/billing";
import type { ReferralClaimOutcome } from "@/m1/referral/attribution";
import { M1Button } from "@/m1/ui/M1Button";
import { M1Field } from "@/m1/ui/M1Field";
import { M1Sheet } from "@/m1/ui/M1Sheet";
import { capitalize } from "../billingFormat";
import { REFERRAL_COPY, formatOfferMoment } from "./offerCopy";

export type ReferralShareOutcome = "shared" | "cancelled" | "unavailable";

export interface ReferralSharePayload {
  readonly title: string;
  readonly text: string;
  readonly url: string;
}

export interface M1PlanReferralPanelProps {
  readonly overview: BillingOverview;
  readonly locale?: string;
  readonly timeZone?: string;
  /** Clipboard adapter. Resolves `false` when the browser denies access. */
  readonly copyText?: (text: string) => Promise<boolean>;
  /** Native share adapter. Missing or `unavailable` falls back to copying. */
  readonly nativeShare?: (payload: ReferralSharePayload) => Promise<ReferralShareOutcome>;
  /** Origin used to make a relative `sharePath` a full URL. */
  readonly shareBaseUrl?: string;
  /** How long the copied button label stays visible. */
  readonly copiedDurationMs?: number;
  /** Reissues the referral code through the billing port. */
  readonly onRotateCode?: () => Promise<BillingRotateReferralResult>;
  /** Claims an invitee code through the shared attribution helper. */
  readonly onClaimCode?: (code: string) => Promise<ReferralClaimOutcome>;
  readonly onOpenSupport?: () => void;
  readonly supportUrl?: string | null;
  /**
   * Store platforms pass false to keep acquisition controls hidden even if a
   * server response omits the capability flag.
   */
  readonly allowAcquisition?: boolean;
}

const PANEL_CLASS = "rounded-m1-lg border border-m1-line bg-m1-surface p-5";
const QUIET_ACTION_CLASS =
  "inline-flex min-h-11 items-center rounded-m1-xs text-m1-sm font-medium text-m1-ink-3 underline decoration-m1-line-strong underline-offset-[3px] transition-colors duration-120 ease-m1-out hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text";

const LADDER_ROW_CLASS =
  "flex items-baseline justify-between gap-4 border-b border-m1-line py-2.5 text-m1-sm leading-5 text-m1-ink last:border-b-0";

async function defaultCopyText(text: string): Promise<boolean> {
  if (
    typeof navigator === "undefined" ||
    navigator.clipboard === undefined ||
    typeof navigator.clipboard.writeText !== "function"
  ) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

async function defaultNativeShare(payload: ReferralSharePayload): Promise<ReferralShareOutcome> {
  if (typeof navigator === "undefined" || typeof navigator.share !== "function") {
    return "unavailable";
  }
  try {
    await navigator.share({ title: payload.title, text: payload.text, url: payload.url });
    return "shared";
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "name" in error &&
      (error as { readonly name?: unknown }).name === "AbortError"
    ) {
      return "cancelled";
    }
    return "unavailable";
  }
}

function resolveShareUrl(
  sharePath: string | undefined,
  code: string,
  shareBaseUrl: string | undefined
): string {
  const raw = sharePath?.trim();
  const path = raw === undefined || raw === "" ? `/refer/${encodeURIComponent(code)}` : raw;
  if (/^https?:\/\//i.test(path)) return path;
  const base = (
    shareBaseUrl ?? (typeof window !== "undefined" ? window.location.origin : "")
  ).replace(/\/+$/, "");
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return base === "" ? normalized : `${base}${normalized}`;
}

function shareMessage(code: string, url: string): string {
  return `Join me on Cottage with my referral code ${code}. When you make your first payment, we both get Pro days: ${url}`;
}

function bankedPlanLabel(overview: BillingOverview): string {
  const plan =
    overview.billedPlan ??
    overview.subscription?.plan ??
    (overview.plan !== "free" ? overview.plan : undefined);
  return plan === undefined ? "current" : capitalize(plan);
}

function rewardRowCopy(
  reward: BillingRewardSummary,
  overview: BillingOverview,
  options: { readonly locale: string; readonly timeZone?: string }
): {
  readonly title: string;
  readonly detail?: string;
  readonly reversed?: boolean;
} {
  switch (reward.status) {
    case "banked":
      return {
        title: `${reward.days} Pro days saved — starts after your ${bankedPlanLabel(
          overview
        )} plan ends.`
      };
    case "active": {
      const endsAt = reward.endsAt ?? reward.expiresAt;
      if (endsAt === undefined) return { title: `${reward.days} Pro days active` };
      return {
        title: `${reward.days} Pro days active — ends ${formatOfferMoment(
          endsAt,
          options.locale,
          options.timeZone
        )}`
      };
    }
    case "reversed":
      return {
        title: "Reward reversed",
        detail: "A payment was refunded or disputed. You can keep using what you already spent.",
        reversed: true
      };
    case "review":
      return { title: "Reward pending review — we'll email you when it's checked." };
    case "expired":
      return { title: "Reward expired", detail: "This reward has expired." };
    default:
      return { title: "Reward" };
  }
}

function copyStatusCopy(outcome: ReferralClaimOutcome): string {
  switch (outcome.kind) {
    case "applied":
      return REFERRAL_COPY.applied;
    case "not_applied":
    case "invalid":
      return REFERRAL_COPY.notApplied;
    case "unauthenticated":
      return "Sign in to add a code.";
    case "unavailable":
    case "none":
    default:
      return "Couldn't apply that code right now. Try again.";
  }
}

function RewardRows({
  rewards,
  overview,
  locale,
  timeZone,
  supportUrl,
  onOpenSupport
}: {
  readonly rewards: readonly BillingRewardSummary[];
  readonly overview: BillingOverview;
  readonly locale: string;
  readonly timeZone?: string;
  readonly supportUrl?: string | null;
  readonly onOpenSupport?: () => void;
}) {
  const supportHref = supportUrl?.trim();
  const supportAction =
    onOpenSupport ??
    (supportHref !== undefined && supportHref !== ""
      ? () => {
          if (typeof window === "undefined") return;
          window.open(supportHref, "_blank", "noopener,noreferrer");
        }
      : undefined);

  return (
    <ul data-testid="m1-plan-referral-rewards" className="flex min-w-0 flex-col gap-3">
      {rewards.map((rewardItem) => {
        const copy = rewardRowCopy(rewardItem, overview, { locale, timeZone });
        return (
          <li
            key={rewardItem.id}
            data-testid={`m1-plan-referral-reward-${rewardItem.id}`}
            data-status={rewardItem.status}
            className="flex min-w-0 flex-col gap-1"
          >
            <p className="break-words text-m1-sm font-medium leading-5 text-m1-ink">{copy.title}</p>
            {copy.detail === undefined ? null : (
              <p className="break-words text-m1-sm leading-5 text-m1-ink-2">{copy.detail}</p>
            )}
            {copy.reversed === true && supportAction !== undefined ? (
              supportHref !== undefined && supportHref !== "" && onOpenSupport === undefined ? (
                <a
                  href={supportHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`${QUIET_ACTION_CLASS} self-start`}
                >
                  Contact support
                </a>
              ) : (
                <button
                  type="button"
                  onClick={supportAction}
                  className={`${QUIET_ACTION_CLASS} self-start`}
                >
                  Contact support
                </button>
              )
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export function M1PlanReferralPanel({
  overview,
  locale = "en-US",
  timeZone,
  copyText,
  nativeShare,
  shareBaseUrl,
  copiedDurationMs = 1600,
  onRotateCode,
  onClaimCode,
  onOpenSupport,
  supportUrl,
  allowAcquisition = true
}: M1PlanReferralPanelProps) {
  const titleId = React.useId();
  const claimInputId = React.useId();
  const codeRef = React.useRef<HTMLElement>(null);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const referral = overview.referral;
  const [copied, setCopied] = React.useState(false);
  const [announcement, setAnnouncement] = React.useState("");
  const [rotated, setRotated] = React.useState<{
    readonly code: string;
    readonly sharePath?: string;
  } | null>(null);
  const [replaceOpen, setReplaceOpen] = React.useState(false);
  const [rotating, setRotating] = React.useState(false);
  const [rotateError, setRotateError] = React.useState<string | null>(null);
  const [claimOpen, setClaimOpen] = React.useState(false);
  const [claimValue, setClaimValue] = React.useState("");
  const [claimPending, setClaimPending] = React.useState(false);
  const [claimStatus, setClaimStatus] = React.useState("");

  React.useEffect(() => {
    setRotated(null);
  }, [referral?.code]);

  React.useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  if (referral === undefined) return null;

  const rewards = referral.rewards ?? [];
  const acquisitionAllowed =
    allowAcquisition &&
    referral.enabled === true &&
    overview.capabilities?.referralAcquisition !== false;
  const hasRewards = rewards.length > 0;
  if (!acquisitionAllowed && !hasRewards) return null;

  const displayCode = rotated?.code ?? referral.code;
  const displaySharePath = rotated?.sharePath ?? referral.sharePath;
  const canShowCode = acquisitionAllowed && displayCode !== undefined && displayCode !== "";
  const canClaim = acquisitionAllowed && referral.enabled === true && referral.canClaim === true;

  function clearCopiedSoon(): void {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, copiedDurationMs);
  }

  function selectCode(): void {
    const node = codeRef.current;
    if (
      node === null ||
      typeof window === "undefined" ||
      typeof window.getSelection !== "function" ||
      typeof document === "undefined"
    ) {
      return;
    }
    const selection = window.getSelection();
    if (selection === null) return;
    const range = document.createRange();
    range.selectNodeContents(node);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  async function handleCopy(): Promise<void> {
    if (!canShowCode || displayCode === undefined) return;
    let ok = false;
    try {
      ok = await (copyText ?? defaultCopyText)(displayCode);
    } catch {
      ok = false;
    }
    if (ok) {
      setCopied(true);
      setAnnouncement("Referral code copied");
      clearCopiedSoon();
      return;
    }
    setCopied(false);
    setAnnouncement("Select and copy your code.");
    selectCode();
  }

  async function handleShare(): Promise<void> {
    if (!canShowCode || displayCode === undefined) return;
    const url = resolveShareUrl(displaySharePath, displayCode, shareBaseUrl);
    const message = shareMessage(displayCode, url);
    let outcome: ReferralShareOutcome = "unavailable";
    try {
      outcome = await (nativeShare ?? defaultNativeShare)({
        title: REFERRAL_COPY.title,
        text: message,
        url
      });
    } catch {
      outcome = "unavailable";
    }
    if (outcome === "shared" || outcome === "cancelled") return;

    let ok = false;
    try {
      ok = await (copyText ?? defaultCopyText)(message);
    } catch {
      ok = false;
    }
    if (ok) {
      setCopied(false);
      setAnnouncement("Referral message copied");
      return;
    }
    setCopied(false);
    setAnnouncement("Select and copy your code.");
    selectCode();
  }

  async function handleConfirmReplace(): Promise<void> {
    if (onRotateCode === undefined || rotating) return;
    setRotating(true);
    setRotateError(null);
    let result: BillingRotateReferralResult;
    try {
      result = await onRotateCode();
    } catch {
      result = { kind: "network" };
    }
    setRotating(false);
    if (result.kind === "ok") {
      setRotated({
        code: result.code,
        ...((result.sharePath ?? result.referral?.sharePath)
          ? { sharePath: result.sharePath ?? result.referral?.sharePath }
          : {})
      });
      setReplaceOpen(false);
      setCopied(false);
      setAnnouncement("Referral code replaced.");
      return;
    }
    setRotateError("Couldn't replace your code. Try again.");
  }

  async function handleClaim(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (claimPending || claimValue.trim() === "") return;
    setClaimPending(true);
    let outcome: ReferralClaimOutcome;
    try {
      outcome = onClaimCode === undefined ? { kind: "unavailable" } : await onClaimCode(claimValue);
    } catch {
      outcome = { kind: "unavailable" };
    }
    setClaimPending(false);
    setClaimStatus(copyStatusCopy(outcome));
    if (outcome.kind === "applied") setClaimValue("");
  }

  const ladderRows = [
    { key: "pro", label: "Pro purchase", days: referral.rewardDays.pro },
    { key: "max", label: "Max purchase", days: referral.rewardDays.max },
    { key: "ultra", label: "Ultra purchase", days: referral.rewardDays.ultra }
  ] as const;

  const rewardsContent = (
    <div className="flex min-w-0 flex-col gap-2 border-t border-m1-line pt-4">
      <p className="text-m1-sm font-medium leading-5 text-m1-ink-3">Rewards</p>
      {hasRewards ? (
        <RewardRows
          rewards={rewards}
          overview={overview}
          locale={locale}
          timeZone={timeZone}
          supportUrl={supportUrl}
          onOpenSupport={onOpenSupport}
        />
      ) : (
        <p
          data-testid="m1-plan-referral-empty"
          className="break-words text-m1-sm leading-5 text-m1-ink-2"
        >
          No rewards yet. Share your code to get started.
        </p>
      )}
    </div>
  );

  if (!acquisitionAllowed) {
    return (
      <section
        aria-label="Referral rewards"
        data-testid="m1-plan-referral"
        tabIndex={-1}
        className={`${PANEL_CLASS} flex min-w-0 flex-col focus:outline-none`}
      >
        <RewardRows
          rewards={rewards}
          overview={overview}
          locale={locale}
          timeZone={timeZone}
          supportUrl={supportUrl}
          onOpenSupport={onOpenSupport}
        />
      </section>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <section
        aria-labelledby={titleId}
        data-testid="m1-plan-referral"
        tabIndex={-1}
        className={`${PANEL_CLASS} min-w-0 focus:outline-none`}
      >
        <div className="grid min-w-0 grid-cols-1 gap-6 md:grid-cols-2 md:gap-8">
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex min-w-0 flex-col gap-1.5">
              <h2 id={titleId} className="break-words text-m1-title font-semibold text-m1-ink">
                {REFERRAL_COPY.title}
              </h2>
              <p className="break-words text-m1-body leading-6 text-m1-ink-2">
                {REFERRAL_COPY.body}
              </p>
            </div>

            {canShowCode && displayCode !== undefined ? (
              <div className="flex min-w-0 flex-col gap-3">
                <code
                  ref={codeRef}
                  data-testid="m1-plan-referral-code"
                  className="m1-mono block select-all break-all rounded-m1-xs bg-m1-surface-2 px-3 py-2 text-m1-body leading-6 text-m1-ink"
                >
                  {displayCode}
                </code>
                <div className="flex flex-wrap items-center gap-3">
                  <M1Button variant="secondary" size="lg" onClick={() => void handleCopy()}>
                    {copied ? "Copied" : "Copy code"}
                  </M1Button>
                  <M1Button variant="secondary" size="lg" onClick={() => void handleShare()}>
                    Share
                  </M1Button>
                  {onRotateCode === undefined ? null : (
                    <button
                      type="button"
                      className={QUIET_ACTION_CLASS}
                      onClick={() => {
                        setRotateError(null);
                        setReplaceOpen(true);
                      }}
                    >
                      Replace code
                    </button>
                  )}
                </div>
              </div>
            ) : null}

            {rewardsContent}

            <p
              role="status"
              aria-live="polite"
              data-testid="m1-plan-referral-status"
              className={
                announcement === "" ? "sr-only" : "break-words text-m1-sm leading-5 text-m1-ink-2"
              }
            >
              {announcement}
            </p>
          </div>

          <div className="flex min-w-0 flex-col gap-3">
            <ul data-testid="m1-plan-referral-ladder" className="flex min-w-0 flex-col">
              {ladderRows.map((row) => (
                <li key={row.key} className={LADDER_ROW_CLASS}>
                  <span className="min-w-0 break-words">{row.label}</span>
                  <span className="shrink-0 font-medium tabular-nums">{row.days} days</span>
                </li>
              ))}
            </ul>
            <p className="break-words text-m1-xs leading-4 text-m1-ink-3">
              1 month = 30 days. Teams excluded.
            </p>
          </div>
        </div>
      </section>

      {canClaim || claimStatus !== "" ? (
        <div data-testid="m1-plan-referral-claim" className="flex min-w-0 flex-col gap-2 px-1">
          {canClaim ? (
            <>
              <button
                type="button"
                aria-expanded={claimOpen}
                aria-controls={`${claimInputId}-form`}
                onClick={() => setClaimOpen((open) => !open)}
                className={`${QUIET_ACTION_CLASS} self-start`}
              >
                Have a code?
              </button>
              {claimOpen ? (
                <form
                  id={`${claimInputId}-form`}
                  onSubmit={(event) => void handleClaim(event)}
                  className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-end sm:gap-3"
                >
                  <M1Field
                    containerClassName="min-w-0 flex-1"
                    label="Referral code"
                    value={claimValue}
                    onChange={(event) => setClaimValue(event.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                    autoCapitalize="none"
                    className="m1-mono"
                  />
                  <M1Button
                    variant="secondary"
                    size="lg"
                    type="submit"
                    disabled={claimPending || claimValue.trim() === ""}
                    aria-busy={claimPending ? true : undefined}
                  >
                    Add code
                  </M1Button>
                </form>
              ) : null}
            </>
          ) : null}
          <p
            role="status"
            aria-live="polite"
            data-testid="m1-plan-referral-claim-status"
            className={
              claimStatus === "" ? "sr-only" : "break-words text-m1-sm leading-5 text-m1-ink-2"
            }
          >
            {claimStatus}
          </p>
        </div>
      ) : null}

      {replaceOpen ? (
        <M1Sheet
          open={replaceOpen}
          onOpenChange={(open) => {
            if (!rotating) setReplaceOpen(open);
          }}
          title="Replace referral code?"
          testId="m1-plan-referral-replace-sheet"
          footer={
            <div className="flex flex-wrap items-center gap-3">
              <M1Button
                variant="primary"
                size="lg"
                disabled={rotating}
                aria-busy={rotating ? true : undefined}
                data-testid="m1-plan-referral-replace-confirm"
                onClick={() => void handleConfirmReplace()}
              >
                Replace code
              </M1Button>
              <M1Button
                variant="secondary"
                size="lg"
                disabled={rotating}
                data-testid="m1-plan-referral-replace-cancel"
                onClick={() => setReplaceOpen(false)}
              >
                Keep current code
              </M1Button>
            </div>
          }
        >
          <div className="flex flex-col gap-3">
            <p className="text-m1-sm leading-5 text-m1-ink-2">
              Your current link stops working right away. Anyone using the old code won&apos;t be
              able to claim it.
            </p>
            {rotateError === null ? null : (
              <p
                role="status"
                aria-live="polite"
                data-testid="m1-plan-referral-replace-error"
                className="text-m1-sm leading-5 text-m1-ink-2"
              >
                {rotateError}
              </p>
            )}
          </div>
        </M1Sheet>
      ) : null}
    </div>
  );
}
