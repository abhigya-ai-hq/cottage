import type { BillingOverview } from "@/ports/billing";
import { M1Button } from "@/m1/ui/M1Button";
import { copyForAccess, formatOfferMoment, type OfferAccessCopy } from "./offerCopy";

export interface M1PlanAccessPanelProps {
  readonly overview: BillingOverview;
  readonly locale?: string;
  readonly timeZone?: string;
  readonly onCancel?: () => void;
  readonly onContinuePro?: () => void;
  readonly onUpdatePayment?: () => void;
  readonly onRefer?: () => void;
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
  handler: (() => void) | undefined
) {
  return (
    <M1Button
      variant={kind === "cancel_trial" ? "secondary" : "primary"}
      size="lg"
      disabled={handler === undefined}
      onClick={handler}
    >
      {label}
    </M1Button>
  );
}

export function M1PlanAccessPanel({
  overview,
  locale = "en-US",
  timeZone,
  onCancel,
  onContinuePro,
  onUpdatePayment,
  onRefer
}: M1PlanAccessPanelProps) {
  const options = { locale, timeZone };
  const copy = copyForAccess(overview, options);
  const marks = timelineMarks(copy, options);
  const rewardActive = copy.state === "reward_active";
  const activeReward = rewardActive
    ? overview.referral?.rewards.find((reward) => reward.status === "active")
    : undefined;
  const bankedRewards =
    overview.referral?.rewards.filter((reward) => reward.status === "banked") ?? [];
  const showRefer =
    onRefer !== undefined &&
    overview.referral?.enabled === true &&
    overview.capabilities?.referralAcquisition !== false;
  const action = copy.action;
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
  const detail = rewardActive ? "When this ends, you return to Free." : copy.detail;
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
        <p className="break-words text-m1-body leading-6 text-m1-ink-2">{detail}</p>
        {rewardActive && rewardEnd !== undefined ? (
          <p data-testid="m1-plan-access-end" className="text-m1-sm leading-5 text-m1-ink-3">
            Ends {moment(rewardEnd, options)}
          </p>
        ) : null}
        {rewardActive && activeReward !== undefined ? (
          <p className="text-m1-sm leading-5 text-m1-ink-3">{activeReward.days} Pro days active</p>
        ) : null}
      </div>

      <AccessTimeline marks={marks} />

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
    </section>
  );
}
