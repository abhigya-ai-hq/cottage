import { useEffect, useRef, useState } from "react";
import type { BillingCurrency, BillingCycle, BillingOverview, BillingPort } from "@/ports/billing";
import type { BillingLoadState } from "@/m1/plan/useBillingOverview";
import { formatBillingMoney } from "@/m1/plan/billingFormat";
import { M1Button } from "@/m1/ui/M1Button";
import { M1Field } from "@/m1/ui/M1Field";
import {
  clampTeamSeats,
  isConfirmedTeamSubscription,
  teamCreateErrorMessage,
  teamPricePreview,
  TEAM_MAX_SEATS,
  TEAM_MIN_SEATS,
  validateTeamName
} from "./teamFormat";
import {
  ChoiceGroup,
  SeatStepper,
  TeamNotice,
  TEAM_EYEBROW_CLASS,
  TEAM_PANEL_CLASS
} from "./TeamUi";
import { cn } from "@/utils/utils";

const TEAM_POLL_ATTEMPTS = 20;

export interface TeamCreateSectionProps {
  readonly billing: BillingPort;
  readonly overview: BillingOverview;
  readonly onRefresh: () => Promise<BillingLoadState | null>;
  readonly defaultCurrency?: BillingCurrency;
  /** Test seam; production waits 1.5s between confirmation reads. */
  readonly pollIntervalMs?: number;
}

/**
 * Create Team flow for web and desktop. Mobile shells never render this
 * section, and no branch navigates the window to a hosted checkout URL.
 */
export function TeamCreateSection({
  billing,
  overview,
  onRefresh,
  defaultCurrency = "USD",
  pollIntervalMs = 1500
}: TeamCreateSectionProps) {
  const team = billing.team ?? null;
  const catalog = overview.team?.enabled ? overview.team : null;
  const minSeats = Math.max(TEAM_MIN_SEATS, catalog?.minSeats ?? TEAM_MIN_SEATS);

  const [name, setName] = useState("");
  const [seats, setSeats] = useState(() => clampTeamSeats(minSeats, minSeats));
  const [cycle, setCycle] = useState<BillingCycle>("yearly");
  const [currency, setCurrency] = useState<BillingCurrency>(defaultCurrency);
  const [pending, setPending] = useState(false);
  const [externalOpened, setExternalOpened] = useState(false);
  const [confirming, setConfirming] = useState<{
    readonly workspaceId: string;
    readonly seats: number;
  } | null>(null);
  const [nameError, setNameError] = useState("");
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (confirming === null || team === null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const { workspaceId } = confirming;

    async function check(): Promise<void> {
      let next: BillingLoadState | null = null;
      try {
        next = await onRefresh();
      } catch {
        next = null;
      }
      if (cancelled) return;
      if (next?.status === "unauthenticated") {
        setNotice("Your session expired. Sign in again.");
        setConfirming(null);
        return;
      }

      let detail;
      try {
        detail = await team!.getTeam(workspaceId);
      } catch {
        detail = { kind: "network" } as const;
      }
      if (cancelled) return;
      if (detail.kind === "unauthenticated") {
        setNotice("Your session expired. Sign in again.");
        setConfirming(null);
        return;
      }

      if (detail.kind === "ok" && isConfirmedTeamSubscription(detail.detail.subscription)) {
        const workspaceName = detail.detail.workspace.name;
        setNotice("Team created. Your plan is active.");

        const refreshedOverview = next?.status === "ready" ? next.overview : null;
        const activeId =
          refreshedOverview !== null
            ? (refreshedOverview.activeWorkspaceId ??
              refreshedOverview.workspaces?.find((workspace) => workspace.active)?.id ??
              null)
            : null;

        if (activeId !== workspaceId) {
          try {
            const switched = await team!.switchWorkspace(workspaceId);
            if (cancelled) return;
            if (switched.kind === "ok") {
              try {
                await onRefresh();
              } catch {
                // The workspace is switched; a stale overview refreshes on return.
              }
              if (cancelled) return;
              setNotice(`Team created. You're now using ${workspaceName}.`);
            } else if (switched.kind === "unauthenticated") {
              setNotice("Your session expired. Sign in again.");
            } else {
              setNotice(
                "Team created, but we couldn't switch workspaces. Choose it under Workspace."
              );
            }
          } catch {
            if (cancelled) return;
            setNotice(
              "Team created, but we couldn't switch workspaces. Choose it under Workspace."
            );
          }
        }
        if (!cancelled) setConfirming(null);
        return;
      }

      attempts += 1;
      if (attempts >= TEAM_POLL_ATTEMPTS) {
        setNotice("Payment received. Your team will update once confirmation completes.");
        setConfirming(null);
        return;
      }
      timer = setTimeout(() => {
        void check();
      }, pollIntervalMs);
    }

    void check();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [confirming, onRefresh, pollIntervalMs, team]);

  if (team === null || catalog === null) return null;

  const seatsValue = clampTeamSeats(seats, minSeats);
  const preview = teamPricePreview(catalog, cycle, currency, seatsValue);
  const busy = pending || confirming !== null;
  const billingNote =
    cycle === "yearly"
      ? `Billed yearly. Includes 12 monthly usage allowances, not all at once. Auto-renews each year.${
          currency === "INR"
            ? " For large INR payments, your bank may ask you to approve each renewal."
            : ""
        }`
      : "Billed monthly. Auto-renews each month.";

  async function handleSubmit(): Promise<void> {
    if (busy || pending || confirming !== null || team === null || catalog === null) return;

    const validation = validateTeamName(name);
    if (!validation.ok) {
      setNameError("Enter a team name between 1 and 80 characters.");
      return;
    }
    setNameError("");
    setFormError("");
    setNotice("");
    setExternalOpened(false);

    if (seatsValue < minSeats || seatsValue > TEAM_MAX_SEATS) {
      setFormError("Choose between 2 and 50 seats.");
      return;
    }

    setPending(true);
    let result;
    try {
      result = await team.createCheckout({
        name: validation.value,
        seats: seatsValue,
        billingCycle: cycle,
        currency
      });
    } catch {
      if (!mountedRef.current) return;
      setPending(false);
      setFormError(teamCreateErrorMessage("unknown"));
      return;
    }
    if (!mountedRef.current) return;
    if (result.kind !== "ok") {
      setPending(false);
      setFormError(teamCreateErrorMessage(result.kind));
      return;
    }

    const razorpay = result.razorpay;
    if (razorpay === undefined || razorpay.keyId === "" || razorpay.subscriptionId === "") {
      setPending(false);
      setFormError("Checkout isn't available right now. Try again.");
      return;
    }
    if (typeof billing.openRazorpayCheckout !== "function") {
      setPending(false);
      setFormError("Checkout isn't available right now. Try again.");
      return;
    }

    let successHandled = false;
    let opened = false;
    try {
      opened = await billing.openRazorpayCheckout({
        keyId: razorpay.keyId,
        subscriptionId: razorpay.subscriptionId,
        description: `Team plan, ${seatsValue} seats, billed ${cycle}`,
        onSuccess: () => {
          if (successHandled || !mountedRef.current) return;
          successHandled = true;
          setPending(false);
          setExternalOpened(false);
          setFormError("");
          setNotice("Payment received. Confirming your team…");
          setConfirming({ workspaceId: result.workspaceId, seats: seatsValue });
        },
        onDismiss: () => {
          if (successHandled || !mountedRef.current) return;
          setPending(false);
          setExternalOpened(false);
          setFormError("");
          setNotice("");
        }
      });
    } catch {
      opened = false;
    }
    if (!mountedRef.current) return;
    if (successHandled) return;
    if (!opened) {
      setPending(false);
      setExternalOpened(false);
      setFormError("Couldn't open checkout. Try again.");
      return;
    }
    if (billing.externalCheckout === true) {
      setExternalOpened(true);
      setNotice("Complete checkout in your browser, then return to Cottage.");
    } else {
      setNotice("Complete payment in the checkout window.");
    }
  }

  return (
    <section
      data-testid="m1-team-create"
      aria-labelledby="m1-team-create-title"
      className={cn(TEAM_PANEL_CLASS, "flex flex-col gap-5")}
    >
      <div className="flex flex-col gap-1">
        <p className={TEAM_EYEBROW_CLASS}>Team plan</p>
        <h2 id="m1-team-create-title" className="text-m1-title font-semibold text-m1-ink">
          Create a Team
        </h2>
        <p className="text-m1-sm leading-5 text-m1-ink-2">
          Share one Team plan with your teammates. Seats include you, and every member gets their
          own private chats.
        </p>
      </div>

      <form
        className="flex flex-col gap-5"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        <div className="flex flex-col gap-4 md:flex-row md:items-start md:gap-6">
          <M1Field
            id="m1-team-create-name"
            data-testid="m1-team-name"
            label="Team name"
            value={name}
            maxLength={80}
            autoComplete="organization"
            placeholder="e.g. Acme Product"
            hint="1–80 characters."
            error={nameError}
            disabled={busy}
            onChange={(event) => {
              setName(event.target.value);
              if (nameError !== "") setNameError("");
            }}
            containerClassName="min-w-0 flex-1"
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="text-m1-xs font-medium text-m1-ink-2">Seats</span>
          <SeatStepper
            testId="m1-team-seats"
            value={seatsValue}
            min={minSeats}
            max={TEAM_MAX_SEATS}
            disabled={busy}
            onChange={(next) => setSeats(clampTeamSeats(next, minSeats))}
          />
          <p className="text-m1-xs leading-4 text-m1-ink-3">
            {minSeats}–{TEAM_MAX_SEATS} seats. Seats include you.
          </p>
        </div>

        <div className="flex flex-wrap items-start gap-5">
          <div className="flex flex-col gap-1.5">
            <span className="text-m1-xs font-medium text-m1-ink-2">Billing cycle</span>
            <ChoiceGroup
              label="Billing cycle"
              testId="m1-team-cycle"
              value={cycle}
              disabled={busy}
              onChange={setCycle}
              options={[
                { value: "monthly", label: "Monthly", testId: "m1-team-cycle-monthly" },
                { value: "yearly", label: "Yearly", testId: "m1-team-cycle-yearly" }
              ]}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-m1-xs font-medium text-m1-ink-2">Currency</span>
            <ChoiceGroup
              label="Currency"
              testId="m1-team-currency"
              value={currency}
              disabled={busy}
              onChange={setCurrency}
              options={[
                { value: "USD", label: "USD", testId: "m1-team-currency-USD" },
                { value: "INR", label: "INR", testId: "m1-team-currency-INR" }
              ]}
            />
          </div>
        </div>

        <div
          data-testid="m1-team-preview"
          className="flex flex-col gap-2 rounded-m1-md border border-m1-line bg-m1-surface-2/60 p-4"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="text-m1-sm text-m1-ink-2">
              <span data-testid="m1-team-price-per-seat">
                {formatBillingMoney(preview.perSeatMinor, currency)}
              </span>{" "}
              per seat / {cycle === "yearly" ? "year" : "month"}
            </span>
            <span className="text-m1-body font-semibold text-m1-ink">
              Total:{" "}
              <span data-testid="m1-team-price-total">
                {formatBillingMoney(preview.totalMinor, currency)}
              </span>
              {cycle === "yearly" ? " / year" : " / month"}
            </span>
          </div>
          <p className="text-m1-xs leading-4 text-m1-ink-3">{preview.taxLine}</p>
          <p className="text-m1-xs leading-4 text-m1-ink-3" data-testid="m1-team-allowance">
            Includes {catalog.usageMultiplier}× the Free plan&apos;s usage allowance.
          </p>
          <p className="text-m1-xs leading-4 text-m1-ink-3" data-testid="m1-team-billing-note">
            {billingNote}
          </p>
        </div>

        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <M1Button
              type="button"
              variant="primary"
              size="lg"
              data-testid="m1-team-create-submit"
              disabled={busy}
              onClick={() => void handleSubmit()}
            >
              {pending
                ? "Starting checkout…"
                : confirming !== null
                  ? "Confirming…"
                  : "Create Team plan"}
            </M1Button>
            {externalOpened ? (
              <span className="text-m1-xs leading-4 text-m1-ink-3">
                Checkout opens in your browser.
              </span>
            ) : null}
          </div>
          <TeamNotice tone="error" testId="m1-team-create-error">
            {formError}
          </TeamNotice>
          <TeamNotice
            tone={confirming !== null ? "info" : "success"}
            testId="m1-team-create-status"
          >
            {notice}
          </TeamNotice>
        </div>
      </form>
    </section>
  );
}
