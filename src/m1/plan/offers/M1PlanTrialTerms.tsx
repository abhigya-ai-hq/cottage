import * as React from "react";
import { M1Button } from "@/m1/ui/M1Button";
import { TRIAL_COPY, trialConsentCopy, trialDisclosureCopy } from "./offerCopy";

export interface M1PlanTrialTermsProps {
  /** Trial length in days from the server trial summary. */
  readonly days?: number;
  /** ISO instant the trial ends; shown in the disclosure. */
  readonly endsAt?: string;
  /** ISO instant the first recurring charge happens; shown in the disclosure. */
  readonly firstChargeAt?: string;
  /** Formatted recurring monthly price from server prices, e.g. `$29`. */
  readonly price: string;
  /** Tax/currency line for the recurring monthly price. */
  readonly taxLine: string;
  /** Server trial consent version; blank blocks checkout and asks for reload. */
  readonly consentVersion: string;
  readonly locale?: string;
  readonly timeZone?: string;
  readonly pending?: boolean;
  readonly onConfirm: () => void;
  readonly onClose?: () => void;
}

function isExactMoment(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "" && Number.isFinite(Date.parse(value));
}

export function M1PlanTrialTerms({
  endsAt,
  firstChargeAt,
  price,
  taxLine,
  consentVersion,
  locale = "en-US",
  timeZone,
  pending = false,
  onConfirm,
  onClose
}: M1PlanTrialTermsProps) {
  const [checked, setChecked] = React.useState(false);
  const generatedId = React.useId();
  const disclosureId = `m1-trial-disclosure-${generatedId}`;
  const priceId = `m1-trial-price-${generatedId}`;
  const checkboxId = `m1-trial-consent-${generatedId}`;
  const consentReady = consentVersion.trim() !== "";
  const endsReady = isExactMoment(endsAt);
  const chargeReady = isExactMoment(firstChargeAt);
  const datesReady = endsReady && chargeReady;
  const disclosure =
    endsReady && chargeReady
      ? trialDisclosureCopy({ endsAt, firstChargeAt, price }, { locale, timeZone })
      : "Trial charge dates aren't available. Reload the page to try again.";
  const canConfirm = consentReady && datesReady && checked && !pending;

  return (
    <div
      data-testid="m1-plan-trial-terms"
      className="flex flex-col gap-3 rounded-m1-md border border-m1-line bg-m1-surface-2 p-4"
    >
      <p
        id={disclosureId}
        data-testid="m1-plan-trial-disclosure"
        className="text-m1-sm leading-5 text-m1-ink-2"
      >
        {disclosure}
      </p>
      <p
        id={priceId}
        data-testid="m1-plan-trial-price"
        className="text-m1-sm font-medium leading-5 text-m1-ink"
      >
        {price}/month · {taxLine}
      </p>

      <label
        htmlFor={checkboxId}
        className="flex min-h-11 cursor-pointer items-start gap-3 py-2 text-m1-sm leading-5 text-m1-ink"
      >
        <input
          id={checkboxId}
          type="checkbox"
          checked={checked}
          onChange={(event) => setChecked(event.target.checked)}
          disabled={pending}
          aria-describedby={`${disclosureId} ${priceId}`}
          className="h-5 w-5 shrink-0 cursor-pointer rounded border border-m1-line accent-m1-signal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-1 focus-visible:ring-offset-m1-surface-2"
        />
        <span className="min-w-0">{trialConsentCopy(price)}</span>
      </label>

      {consentReady && datesReady ? null : (
        <p
          role="status"
          data-testid="m1-plan-trial-reload"
          className="text-m1-sm leading-5 text-m1-danger"
        >
          Reload the page to start your trial.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <M1Button
          variant="primary"
          size="lg"
          disabled={!canConfirm}
          aria-busy={pending ? true : undefined}
          onClick={() => {
            if (canConfirm) onConfirm();
          }}
        >
          {TRIAL_COPY.cta}
        </M1Button>
        {onClose === undefined ? null : (
          <M1Button variant="ghost" size="lg" onClick={onClose}>
            Hide trial details
          </M1Button>
        )}
      </div>
    </div>
  );
}
