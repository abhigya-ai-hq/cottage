import * as React from "react";
import type { RefObject } from "react";
import { M1Button } from "@/m1/ui/M1Button";
import { M1Sheet } from "@/m1/ui/M1Sheet";
import type { BillingCancelResult } from "@/ports/billing";
import { formatOfferMoment } from "./offerCopy";

export interface M1PlanCancelSheetProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** End of the access the user keeps after canceling auto-renew. */
  readonly accessEndsAt?: string;
  /** Date the next charge would have happened, if known. */
  readonly firstChargeAt?: string;
  /** True once the overview confirms auto-renew is off. */
  readonly canceled: boolean;
  /** Calls BillingPort.cancelSubscription. Absent means cancellation is unavailable. */
  readonly onCancel?: () => Promise<BillingCancelResult>;
  readonly onOpenSupport?: () => void;
  readonly supportUrl?: string | null;
  readonly locale?: string;
  readonly timeZone?: string;
  /** Optional control that receives focus when the sheet closes. */
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  /** Stable target used when the return trigger unmounted before close. */
  readonly fallbackFocusRef?: RefObject<HTMLElement | null>;
}

type CancelStage = "idle" | "submitting" | "confirming" | "error";

function errorCopy(kind: Exclude<BillingCancelResult["kind"], "ok">): string {
  switch (kind) {
    case "use-store-management":
      return "Manage this subscription in your app store.";
    case "unauthenticated":
      return "Sign in to see your plan.";
    case "unavailable":
      return "Cancellation isn't available right now. Try again later.";
    case "invalid":
      return "Couldn't cancel auto-renew. Check your plan and try again.";
    case "network":
    case "unknown":
    default:
      return "Couldn't cancel auto-renew. Check your connection and try again.";
  }
}

export function M1PlanCancelSheet({
  open,
  onOpenChange,
  accessEndsAt,
  firstChargeAt,
  canceled,
  onCancel,
  onOpenSupport,
  supportUrl,
  locale = "en-US",
  timeZone,
  returnFocusRef,
  fallbackFocusRef
}: M1PlanCancelSheetProps) {
  const [stage, setStage] = React.useState<CancelStage>("idle");
  const [error, setError] = React.useState<string | null>(null);
  const available = onCancel !== undefined;

  React.useEffect(() => {
    if (open) {
      setStage("idle");
      setError(null);
    }
  }, [open]);

  React.useEffect(() => {
    if (open && canceled && stage === "confirming") {
      onOpenChange(false);
    }
  }, [open, canceled, stage, onOpenChange]);

  const keepUntil =
    accessEndsAt === undefined || accessEndsAt.trim() === ""
      ? undefined
      : formatOfferMoment(accessEndsAt, locale, timeZone);
  const chargeOn =
    firstChargeAt === undefined || firstChargeAt.trim() === ""
      ? undefined
      : formatOfferMoment(firstChargeAt, locale, timeZone);
  const keepLine =
    keepUntil === undefined
      ? "You keep Pro until your trial ends."
      : `You keep Pro until ${keepUntil}.`;
  const chargeLine =
    chargeOn === undefined ? "You will not be charged." : `You will not be charged on ${chargeOn}.`;
  const supportAction =
    onOpenSupport ??
    (supportUrl !== undefined && supportUrl !== null && supportUrl.trim() !== ""
      ? () => {
          if (typeof window === "undefined") return;
          window.open(supportUrl, "_blank", "noopener,noreferrer");
        }
      : undefined);

  async function confirmCancel() {
    if (onCancel === undefined || stage === "submitting" || stage === "confirming") return;
    setStage("submitting");
    setError(null);
    try {
      const result = await onCancel();
      if (result.kind === "ok") {
        setStage("confirming");
        return;
      }
      setError(errorCopy(result.kind));
      setStage("error");
    } catch {
      setError(errorCopy("network"));
      setStage("error");
    }
  }

  const footer =
    stage === "confirming" ? undefined : (
      <div className="flex flex-wrap items-center gap-3">
        {stage === "error" ? (
          <>
            <M1Button variant="primary" size="lg" onClick={() => void confirmCancel()}>
              Try again
            </M1Button>
            <M1Button
              variant="secondary"
              size="lg"
              disabled={supportAction === undefined}
              onClick={supportAction}
            >
              Contact support
            </M1Button>
            <M1Button variant="ghost" size="lg" onClick={() => onOpenChange(false)}>
              Keep trial
            </M1Button>
          </>
        ) : (
          <>
            <M1Button
              variant="primary"
              size="lg"
              disabled={!available || stage === "submitting"}
              aria-busy={stage === "submitting" ? true : undefined}
              onClick={() => void confirmCancel()}
            >
              Cancel auto-renew
            </M1Button>
            <M1Button
              variant="secondary"
              size="lg"
              disabled={stage === "submitting"}
              onClick={() => onOpenChange(false)}
            >
              Keep trial
            </M1Button>
          </>
        )}
      </div>
    );

  return (
    <M1Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="Cancel Pro trial?"
      testId="m1-plan-cancel-sheet"
      footer={footer}
      side="bottom"
      returnFocusRef={returnFocusRef}
      fallbackFocusRef={fallbackFocusRef}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <p data-testid="m1-plan-cancel-keep" className="text-m1-body leading-6 text-m1-ink">
            {keepLine}
          </p>
          <p data-testid="m1-plan-cancel-charge" className="text-m1-body leading-6 text-m1-ink-2">
            {chargeLine}
          </p>
          <p className="text-m1-sm leading-5 text-m1-ink-3">
            Canceling turns off auto-renew. You keep Pro until the date above.
          </p>
        </div>

        {!available ? (
          <p
            role="status"
            data-testid="m1-plan-cancel-unavailable"
            className="text-m1-sm leading-5 text-m1-danger"
          >
            Auto-renew cancellation isn't available here yet.
          </p>
        ) : null}

        {stage === "confirming" ? (
          <div
            role="status"
            data-testid="m1-plan-cancel-status"
            className="rounded-m1-md border border-m1-line bg-m1-surface-2 p-4 text-m1-sm leading-5 text-m1-ink-2"
          >
            Cancellation requested. Waiting for billing to confirm the cancellation.
            {keepUntil === undefined ? null : ` You keep Pro until ${keepUntil}.`}
          </div>
        ) : null}

        {stage === "error" && error !== null ? (
          <p
            role="alert"
            data-testid="m1-plan-cancel-error"
            className="text-m1-sm leading-5 text-m1-danger"
          >
            {error}
          </p>
        ) : null}
      </div>
    </M1Sheet>
  );
}
