import type { BillingOverview } from "@/ports/billing";
import { M1Button } from "@/m1/ui/M1Button";
import {
  copyForAccess,
  derivePlanUiState,
  formatOfferMoment,
  type OfferAccessCopy,
  type TrialChannel
} from "./offerCopy";

export interface M1PlanAccessPanelProps {
  readonly overview: BillingOverview;
  readonly locale?: string;
  readonly timeZone?: string;
  readonly trialChannel?: TrialChannel;
  readonly onCancel?: (trigger?: HTMLElement | null) => void;
  readonly onContinuePro?: () => void;
  readonly onUpdatePayment?: () => void;
  readonly onRefer?: () => void;
  readonly onOpenPendingCheckout?: (url: string) => void;
  readonly onRetryPendingCheckout?: () => void;
  /**
   * Whether pending-checkout actions may open the web checkout or retry it.
   * Store platforms render the pending state as information only.
   */
  readonly allowPendingActions?: boolean;
  /**
   * Whether referral acquisition is available on this surface. Store platforms
   * pass false so the action never points at a hidden referral panel.
   */
  readonly allowAcquisition?: boolean;
}

const PANEL_CLASS = "rounded-m1-lg border border-m1-line bg-m1-surface p-5";

interface TimelineMark {
  readonly label: string;
  readonly date?: string;
}

function moment(iso: string, options: { locale: string; timeZone?: string }): string {
  return formatOfferMoment(iso, options.locale, options.timeZone);
}

function timelineMarks(
  copy: OfferAccessCopy,
  options: { locale: string; timeZone?: string }
): readonly TimelineMark[] {
  if (copy.endsAt === undefined) return [];
  const end = moment(copy.endsAt, options);
  switch (copy.state) {
    case "trial_active":
    case "trial_exhausted": {
      const nextAt = copy.firstChargeAt ?? copy.endsAt;
      return [
        { label: "Today" },
        { label: "Trial ends", date: end },
        {
          label: copy.firstChargeAt === undefined ? "Pro continues" : "Pro begins",
          date: moment(nextAt, options)
        }
      ];
    }
    case "trial_canceled":
      return [{ label: "Today" }, { label: "Trial ends", date: end }, { label: "Free", date: end }];
    case "reward_active":
      return [
        { label: "Today" },
        { label: "Reward ends", date: end },
        { label: "Return to Free", date: end }
      ];
    default:
      return [];
  }
}

function AccessTimeline({ marks }: { readonly marks: readonly TimelineMark[] }) {
  if (marks.length === 0) return null;
  return (
    <ol data-testid="m1-plan-access-timeline" className="flex flex-col gap-3 sm:flex-row sm:gap-4">
      {marks.map((mark, index) => (
        <li
          key={`${mark.label}-${index}`}
          data-testid="m1-plan-access-mark"
          className="flex min-w-0 flex-1 items-start gap-2 sm:flex-col sm:gap-2"
        >
          <span className="flex h-5 shrink-0 items-center sm:w-full">
            <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-m1-signal" />
            {index < marks.length - 1 ? (
              <span aria-hidden="true" className="hidden h-px flex-1 bg-m1-line sm:block" />
            ) : null}
          </span>
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="text-m1-sm font-medium leading-5 text-m1-ink">{mark.label}</span>
            {mark.date === undefined ? null : (
              <span className="break-words text-m1-sm leading-5 text-m1-ink-3">{mark.date}</span>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}

function actionButton(
  kind: "cancel_trial" | "continue_pro" | "update_payment",
  label: string,
  handler: ((trigger?: HTMLElement | null) => void) | undefined
) {
  return (
    <M1Button
      variant={kind === "cancel_trial" ? "secondary" : "primary"}
      size="lg"
      disabled={handler === undefined}
      onClick={(event) => {
        if (handler === undefined) return;
        handler(event?.currentTarget ?? null);
      }}
    >
      {label}
    </M1Button>
  );
}

export function M1PlanAccessPanel({
  overview,
  locale = "en-US",
  timeZone,
  trialChannel,
  onCancel,
  onContinuePro,
  onUpdatePayment,
  onRefer,
  onOpenPendingCheckout,
  onRetryPendingCheckout,
  allowPendingActions = true,
  allowAcquisition = true
}: M1PlanAccessPanelProps) {
  const options = { locale, timeZone, trialChannel };
  const copy = copyForAccess(overview, options);
  const derived = derivePlanUiState(overview, options);
  const pending = derived.pendingCheckout;
  const pendingUrl = allowPendingActions ? pending?.url : undefined;
  const pendingRetry = allowPendingActions ? pending?.canRetry === true : false;
  const pastDueNeedsSettingsFallback =
    copy.state === "past_due" &&
    (overview.manageUrl === null ||
      overview.manageUrl === undefined ||
      overview.manageUrl.trim() === "") &&
    (overview.supportUrl === null ||
      overview.supportUrl === undefined ||
      overview.supportUrl.trim() === "");
  const marks = timelineMarks(copy, options);
  const rewardActive = copy.state === "reward_active";
  const activeReward = rewardActive
    ? overview.referral?.rewards.find((reward) => reward.status === "active")
    : undefined;
  const bankedRewards =
    overview.referral?.rewards.filter((reward) => reward.status === "banked") ?? [];
  const showRefer =
    allowAcquisition &&
    onRefer !== undefined &&
    overview.referral?.enabled === true &&
    overview.capabilities?.referralAcquisition !== false;
  const action = copy.action;
  const cancelUnavailable = action?.kind === "cancel_trial" && onCancel === undefined;
  const actionControl =
    action === undefined || action.kind === "start_trial"
      ? null
      : actionButton(
          action.kind,
          action.label,
          action.kind === "cancel_trial"
            ? onCancel
            : action.kind === "continue_pro"
              ? onContinuePro
              : onUpdatePayment
        );
  const detail =
    pending !== null
      ? undefined
      : rewardActive
        ? "When this ends, you return to Free."
        : copy.detail;
  const rewardEnd = rewardActive ? copy.endsAt : undefined;

  return (
    <section
      aria-labelledby="m1-plan-access-title"
      data-testid="m1-plan-access-panel"
      className={`${PANEL_CLASS} flex flex-col gap-4`}
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <p className="text-m1-sm font-medium leading-5 text-m1-ink-3">Current access</p>
        <h2
          id="m1-plan-access-title"
          data-testid="m1-plan-access-name"
          className="text-m1-title font-semibold text-m1-ink"
        >
          {copy.name}
        </h2>
        {copy.title !== copy.name ? (
          <p className="text-m1-body font-semibold leading-6 text-m1-ink">{copy.title}</p>
        ) : null}
        {detail === undefined ? null : (
          <p className="break-words text-m1-body leading-6 text-m1-ink-2">{detail}</p>
        )}
        {rewardActive && rewardEnd !== undefined ? (
          <p data-testid="m1-plan-access-end" className="text-m1-sm leading-5 text-m1-ink-3">
            Ends {moment(rewardEnd, options)}.
          </p>
        ) : null}
        {rewardActive && activeReward !== undefined ? (
          <p className="text-m1-sm leading-5 text-m1-ink-3">{activeReward.days} Pro days active</p>
        ) : null}
      </div>

      <AccessTimeline marks={marks} />

      {pending === null ? null : (
        <div
          data-testid="m1-plan-pending-checkout"
          className="flex flex-col gap-3 rounded-m1-md border border-m1-line bg-m1-surface-2 p-4"
        >
          <p className="text-m1-sm leading-5 text-m1-ink-2">{pending.detail}</p>
          {pendingUrl === undefined && !pendingRetry ? null : (
            <div className="flex flex-wrap items-center gap-3">
              {pendingUrl === undefined ? null : (
                <M1Button
                  variant="primary"
                  size="lg"
                  onClick={() => {
                    if (pendingUrl === undefined) return;
                    if (onOpenPendingCheckout !== undefined) {
                      onOpenPendingCheckout(pendingUrl);
                    } else if (typeof window !== "undefined") {
                      window.open(pendingUrl, "_blank", "noopener,noreferrer");
                    }
                  }}
                >
                  Open checkout
                </M1Button>
              )}
              {pendingRetry ? (
                <M1Button
                  variant={pendingUrl === undefined ? "primary" : "secondary"}
                  size="lg"
                  disabled={onRetryPendingCheckout === undefined}
                  onClick={onRetryPendingCheckout}
                >
                  Try again
                </M1Button>
              ) : null}
            </div>
          )}
        </div>
      )}

      {bankedRewards.length === 0 ? null : (
        <div className="flex flex-col gap-2 border-t border-m1-line pt-4">
          {bankedRewards.map((reward) => (
            <div
              key={reward.id}
              data-testid="m1-plan-banked-reward"
              className="flex min-w-0 flex-col gap-0.5"
            >
              <p className="text-m1-sm font-medium leading-5 text-m1-ink">
                {reward.days} Pro days saved
              </p>
              <p className="text-m1-sm leading-5 text-m1-ink-2">
                Starts after your current plan ends.
              </p>
            </div>
          ))}
        </div>
      )}

      {actionControl === null && !showRefer ? null : (
        <div className="flex flex-wrap items-center gap-3">
          {actionControl}
          {showRefer ? (
            <M1Button variant="secondary" size="lg" onClick={onRefer}>
              Refer a friend
            </M1Button>
          ) : null}
        </div>
      )}

      {cancelUnavailable ? (
        <p
          data-testid="m1-plan-cancel-unavailable-note"
          className="text-m1-sm leading-5 text-m1-ink-3"
        >
          Auto-renew cancellation isn't available here yet.
        </p>
      ) : null}

      {pastDueNeedsSettingsFallback ? (
        <p data-testid="m1-plan-support-fallback" className="text-m1-sm leading-5 text-m1-ink-3">
          Contact support from Settings.
        </p>
      ) : null}
    </section>
  );
}
