import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  BillingTeamAckResult,
  BillingTeamDetail,
  BillingTeamInvite,
  BillingTeamInviteRole,
  BillingTeamMember,
  BillingTeamPort,
  BillingWorkspaceRole
} from "@/ports/billing";
import { formatBillingDate, formatBillingMoney } from "@/m1/plan/billingFormat";
import { M1Button } from "@/m1/ui/M1Button";
import { M1Field } from "@/m1/ui/M1Field";
import { cn } from "@/utils/utils";
import {
  CYCLE_LABELS,
  INVITE_ROLE_LABELS,
  INVITE_STATUS_LABELS,
  ROLE_LABELS,
  TEAM_MAX_SEATS,
  TEAM_MIN_SEATS,
  canManageTeam,
  clampTeamSeats,
  isLiveTeamSubscription,
  isValidInviteEmail,
  normalizeInviteEmail,
  teamAckErrorMessage,
  teamDetailErrorMessage,
  teamInviteErrorMessage,
  teamStatusTone,
  teamSubscriptionLabel
} from "./teamFormat";
import {
  SeatStepper,
  StatusPill,
  TeamNotice,
  TEAM_EYEBROW_CLASS,
  TEAM_PANEL_CLASS,
  TeamSectionHeading
} from "./TeamUi";

const TEAM_POLL_ATTEMPTS = 20;
const TEAM_INVITE_MAX_AGE_DAYS = 7;

type LoadFailure = "not-found" | "unauthenticated" | "network" | "unknown";

type ConfirmAction =
  | { readonly kind: "remove"; readonly member: BillingTeamMember }
  | { readonly kind: "transfer"; readonly member: BillingTeamMember }
  | { readonly kind: "leave" }
  | { readonly kind: "cancel" };

export interface TeamConsoleProps {
  readonly team: BillingTeamPort;
  readonly workspaceId: string;
  readonly storePlatform?: "android" | "ios" | null;
  readonly minSeats?: number;
  /** Test seam; production waits 1.5s between webhook-confirmation reads. */
  readonly pollIntervalMs?: number;
  readonly onBack?: () => void;
  /** Lets the shell refresh its overview after a role, seat, or membership change. */
  readonly onChanged?: () => void | Promise<void>;
}

function displayName(member: Pick<BillingTeamMember, "name" | "email">): string {
  const name = member.name?.trim();
  return name && name.length > 0 ? name : member.email;
}

function cycleSuffix(cycle: "monthly" | "yearly"): string {
  return cycle === "yearly" ? "year" : "month";
}

function subscriptionTaxLine(detail: BillingTeamDetail): string | null {
  const subscription = detail.subscription;
  if (subscription === null) return null;
  if (subscription.currency === "INR") {
    return `Includes 18% GST (${formatBillingMoney(subscription.baseMinor, "INR")} + ${formatBillingMoney(subscription.taxMinor, "INR")})`;
  }
  return subscription.taxIncluded ? "Tax included" : "Plus applicable tax";
}

function renewalLine(detail: BillingTeamDetail): string | null {
  const subscription = detail.subscription;
  if (subscription === null) return null;
  if (subscription.cancelAtPeriodEnd) {
    return `Access ends ${formatBillingDate(subscription.currentPeriodEnd)}`;
  }
  if (subscription.status === "trialing" && subscription.trialEndsAt !== null) {
    return `Trial ends ${formatBillingDate(subscription.trialEndsAt)}`;
  }
  return `Current period ends ${formatBillingDate(subscription.currentPeriodEnd)}`;
}

function revokeErrorMessage(kind: string): string {
  switch (kind) {
    case "forbidden":
      return "You don't have permission to revoke that invite.";
    case "not-found":
      return "That invitation is no longer pending.";
    case "unauthenticated":
      return "Your session expired. Sign in again.";
    case "unavailable":
      return "Invitations aren't available right now. Try again later.";
    case "network":
      return "Couldn't reach the server. Check your connection and try again.";
    default:
      return "Couldn't revoke that invitation. Try again.";
  }
}

/**
 * Role-aware in-app Team admin console. It renders Overview, Members,
 * Invitations, and Billing as plain sections. Every mutation is server
 * authoritative; 202 seat/cancel responses poll for the webhook-backed state.
 * Native store shells hide Team billing mutations and never render links.
 */
export function TeamConsole({
  team,
  workspaceId,
  storePlatform = null,
  minSeats = TEAM_MIN_SEATS,
  pollIntervalMs = 1500,
  onBack,
  onChanged
}: TeamConsoleProps) {
  const [detail, setDetail] = useState<BillingTeamDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailure, setLoadFailure] = useState<LoadFailure | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const [actionError, setActionError] = useState("");
  const [actionNotice, setActionNotice] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [left, setLeft] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);

  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<BillingTeamInviteRole>("member");
  const [inviteFieldError, setInviteFieldError] = useState("");
  const [inviteError, setInviteError] = useState("");
  const [inviteNotice, setInviteNotice] = useState("");

  const [seatsDraft, setSeatsDraft] = useState(() => clampTeamSeats(TEAM_MIN_SEATS, minSeats));
  const [seatsWaiting, setSeatsWaiting] = useState<number | null>(null);
  const [cancelWaiting, setCancelWaiting] = useState(false);

  const mountedRef = useRef(true);
  const onChangedRef = useRef(onChanged);

  useEffect(() => {
    onChangedRef.current = onChanged;
  }, [onChanged]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadFailure(null);
    setDetail(null);
    void (async () => {
      let result;
      try {
        result = await team.getTeam(workspaceId);
      } catch {
        if (!cancelled) {
          setLoading(false);
          setLoadFailure("unknown");
        }
        return;
      }
      if (cancelled) return;
      if (result.kind === "ok") {
        setDetail(result.detail);
        setLoading(false);
      } else {
        setLoading(false);
        setLoadFailure(
          result.kind === "not-found" || result.kind === "unauthenticated"
            ? result.kind
            : result.kind === "network"
              ? "network"
              : "unknown"
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [team, workspaceId, reloadKey]);

  const fetchDetail = useCallback(async (): Promise<BillingTeamDetail | null> => {
    try {
      const result = await team.getTeam(workspaceId);
      if (!mountedRef.current) return null;
      if (result.kind === "ok") {
        setDetail(result.detail);
        return result.detail;
      }
      return null;
    } catch {
      return null;
    }
  }, [team, workspaceId]);

  const baseMinSeats = Math.max(TEAM_MIN_SEATS, minSeats);
  const minSeatsForUpdate =
    detail === null
      ? baseMinSeats
      : Math.min(
          TEAM_MAX_SEATS,
          Math.max(baseMinSeats, detail.seats.occupied + detail.seats.pendingInvites)
        );

  const seatWorkspaceId = detail?.workspace.id ?? null;
  const seatPurchased = detail?.seats.purchased ?? 0;
  const seatOccupied = detail?.seats.occupied ?? 0;
  const seatPending = detail?.seats.pendingInvites ?? 0;
  const seatsSnapshot = useMemo(
    () =>
      seatWorkspaceId === null
        ? null
        : {
            workspaceId: seatWorkspaceId,
            purchased: seatPurchased,
            occupied: seatOccupied,
            pendingInvites: seatPending
          },
    [seatWorkspaceId, seatPurchased, seatOccupied, seatPending]
  );

  useEffect(() => {
    if (seatsSnapshot === null) return;
    const floor = Math.min(
      TEAM_MAX_SEATS,
      Math.max(baseMinSeats, seatsSnapshot.occupied + seatsSnapshot.pendingInvites)
    );
    setSeatsDraft(clampTeamSeats(Math.max(seatsSnapshot.purchased, floor), floor));
  }, [seatsSnapshot, baseMinSeats]);

  useEffect(() => {
    if (seatsWaiting === null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const target = seatsWaiting;

    async function check(): Promise<void> {
      const next = await fetchDetail();
      if (cancelled) return;
      if (
        next !== null &&
        (next.subscription?.seatCount === target || next.seats.purchased === target)
      ) {
        if (!mountedRef.current) return;
        setSeatsWaiting(null);
        setActionNotice(`Seats updated to ${target}.`);
        try {
          await onChangedRef.current?.();
        } catch {
          // The console already reflects the confirmed seats.
        }
        return;
      }
      attempts += 1;
      if (attempts >= TEAM_POLL_ATTEMPTS) {
        if (!mountedRef.current) return;
        setSeatsWaiting(null);
        setActionNotice(
          "Seat update received. It will appear once payment confirmation completes."
        );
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
  }, [seatsWaiting, pollIntervalMs, fetchDetail]);

  useEffect(() => {
    if (!cancelWaiting) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;

    async function check(): Promise<void> {
      const next = await fetchDetail();
      if (cancelled) return;
      const subscription = next?.subscription ?? null;
      if (
        next !== null &&
        (subscription === null ||
          subscription.cancelAtPeriodEnd ||
          subscription.status === "canceled" ||
          subscription.status === "expired")
      ) {
        if (!mountedRef.current) return;
        setCancelWaiting(false);
        setActionNotice("Teams plan will cancel at the end of the billing period.");
        try {
          await onChangedRef.current?.();
        } catch {
          // The refreshed detail still reflects the confirmed cancellation.
        }
        return;
      }
      attempts += 1;
      if (attempts >= TEAM_POLL_ATTEMPTS) {
        if (!mountedRef.current) return;
        setCancelWaiting(false);
        setActionNotice(
          "Cancellation received. It will appear once payment confirmation completes."
        );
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
  }, [cancelWaiting, pollIntervalMs, fetchDetail]);

  async function handleRefresh(): Promise<void> {
    if (refreshing) return;
    setRefreshing(true);
    setActionError("");
    setActionNotice("");
    const next = await fetchDetail();
    if (!mountedRef.current) return;
    setRefreshing(false);
    if (next === null) setActionError("Couldn't refresh this team. Try again.");
  }

  async function handleRoleChange(
    member: BillingTeamMember,
    role: BillingTeamInviteRole
  ): Promise<void> {
    if (busyAction !== null || detail === null) return;
    setActionError("");
    setActionNotice("");
    setBusyAction(`role:${member.userId}`);
    let result: BillingTeamAckResult;
    try {
      result = await team.updateMemberRole({ workspaceId, userId: member.userId, role });
    } catch {
      if (mountedRef.current) {
        setActionError(teamAckErrorMessage("unknown", "role"));
        setBusyAction(null);
      }
      return;
    }
    if (!mountedRef.current) return;
    if (result.kind === "ok") {
      await fetchDetail();
      if (!mountedRef.current) return;
      setActionNotice("Member role updated.");
      try {
        await onChangedRef.current?.();
      } catch {
        // The console detail is already current.
      }
    } else {
      setActionError(teamAckErrorMessage(result.kind, "role"));
    }
    if (mountedRef.current) setBusyAction(null);
  }

  async function handleRevokeInvite(invite: BillingTeamInvite): Promise<void> {
    if (busyAction !== null) return;
    setActionError("");
    setActionNotice("");
    setBusyAction(`revoke:${invite.id}`);
    let result: BillingTeamAckResult;
    try {
      result = await team.revokeInvite({ workspaceId, inviteId: invite.id });
    } catch {
      if (mountedRef.current) {
        setActionError(revokeErrorMessage("unknown"));
        setBusyAction(null);
      }
      return;
    }
    if (!mountedRef.current) return;
    if (result.kind === "ok") {
      await fetchDetail();
      if (!mountedRef.current) return;
      setActionNotice("Invitation revoked.");
      try {
        await onChangedRef.current?.();
      } catch {
        // The invite list is already refreshed.
      }
    } else {
      setActionError(revokeErrorMessage(result.kind));
    }
    if (mountedRef.current) setBusyAction(null);
  }

  async function handleInviteSubmit(): Promise<void> {
    if (busyAction !== null || detail === null) return;
    setInviteError("");
    setInviteNotice("");
    const email = normalizeInviteEmail(inviteEmail);
    if (!isValidInviteEmail(email)) {
      setInviteFieldError("Enter a valid email address.");
      return;
    }
    setInviteFieldError("");
    const seatsFull =
      detail.seats.available <= 0 &&
      detail.seats.occupied + detail.seats.pendingInvites >= detail.seats.purchased;
    if (!isLiveTeamSubscription(detail.subscription)) {
      setInviteError("You can invite teammates once the Teams plan is active.");
      return;
    }
    if (seatsFull) {
      setInviteError("No seats are available. Update seats in Billing or remove a member.");
      return;
    }

    setBusyAction("invite");
    let result;
    try {
      result = await team.inviteMember({ workspaceId, email, role: inviteRole });
    } catch {
      if (mountedRef.current) {
        setInviteError(teamInviteErrorMessage("unknown"));
        setBusyAction(null);
      }
      return;
    }
    if (!mountedRef.current) return;
    if (result.kind === "ok") {
      setInviteEmail("");
      await fetchDetail();
      if (!mountedRef.current) return;
      setInviteNotice("Invitation sent.");
      try {
        await onChangedRef.current?.();
      } catch {
        // The refreshed detail still shows the pending invitation.
      }
    } else if (result.kind === "invalid") {
      setInviteFieldError("Enter a valid email address.");
    } else if (result.kind === "conflict") {
      const lower = email.toLowerCase();
      if (detail.members.some((member) => member.email.toLowerCase() === lower)) {
        setInviteError("That email is already a member of this team.");
      } else if (
        detail.invites.some(
          (invite) => invite.status === "pending" && invite.email.toLowerCase() === lower
        )
      ) {
        setInviteError("An invitation is already pending for that email address.");
      } else if (seatsFull) {
        setInviteError("No seats are available. Update seats in Billing or remove a member.");
      } else {
        setInviteError(teamInviteErrorMessage(result.kind));
      }
    } else {
      setInviteError(teamInviteErrorMessage(result.kind));
    }
    if (mountedRef.current) setBusyAction(null);
  }

  async function handleUpdateSeats(): Promise<void> {
    if (busyAction !== null || seatsWaiting !== null || cancelWaiting || detail === null) {
      return;
    }
    setActionError("");
    setActionNotice("");
    const target = clampTeamSeats(seatsDraft, baseMinSeats);
    if (target < minSeatsForUpdate || target < baseMinSeats || target > TEAM_MAX_SEATS) {
      setActionError(
        "Choose at least the seats in use and pending invites, and make sure the Teams plan is active."
      );
      return;
    }
    setBusyAction("seats");
    let result: BillingTeamAckResult;
    try {
      result = await team.updateSeats({ workspaceId, seats: target });
    } catch {
      if (mountedRef.current) {
        setActionError(teamAckErrorMessage("unknown", "seats"));
        setBusyAction(null);
      }
      return;
    }
    if (!mountedRef.current) return;
    if (result.kind === "ok") {
      setSeatsWaiting(target);
      setActionNotice("Updating seats. Waiting for payment confirmation…");
    } else {
      setActionError(teamAckErrorMessage(result.kind, "seats"));
    }
    if (mountedRef.current) setBusyAction(null);
  }

  function openConfirm(action: ConfirmAction): void {
    if (busyAction !== null) return;
    setActionError("");
    setActionNotice("");
    setConfirmAction(action);
  }

  async function handleConfirm(): Promise<void> {
    if (confirmAction === null || detail === null || busyAction !== null) return;
    const action = confirmAction;
    setActionError("");
    setActionNotice("");
    setBusyAction(`confirm:${action.kind}`);
    let result: BillingTeamAckResult;
    try {
      switch (action.kind) {
        case "remove":
          result = await team.removeMember({
            workspaceId,
            userId: action.member.userId
          });
          break;
        case "transfer":
          result = await team.transferOwnership({
            workspaceId,
            userId: action.member.userId
          });
          break;
        case "leave":
          result = await team.leaveTeam(workspaceId);
          break;
        case "cancel":
          result = await team.cancelTeam(workspaceId);
          break;
      }
    } catch {
      if (mountedRef.current) {
        setConfirmAction(null);
        setActionError(teamAckErrorMessage("unknown", action.kind));
        setBusyAction(null);
      }
      return;
    }
    if (!mountedRef.current) return;

    if (action.kind === "leave" && result.kind === "ok") {
      setConfirmAction(null);
      setBusyAction(null);
      setLeft(true);
      try {
        await onChangedRef.current?.();
      } catch {
        // The shell's next refresh removes the workspace.
      }
      return;
    }
    if (action.kind === "cancel" && result.kind === "ok") {
      setConfirmAction(null);
      setBusyAction(null);
      setCancelWaiting(true);
      setActionNotice("Cancellation received. Waiting for payment confirmation…");
      return;
    }
    if (result.kind === "ok") {
      setConfirmAction(null);
      await fetchDetail();
      if (!mountedRef.current) return;
      setActionNotice(
        action.kind === "remove"
          ? "Member removed."
          : action.kind === "transfer"
            ? "Ownership transferred."
            : "Teams updated."
      );
      try {
        await onChangedRef.current?.();
      } catch {
        // The refreshed detail still reflects the mutation.
      }
    } else {
      setConfirmAction(null);
      setActionError(teamAckErrorMessage(result.kind, action.kind));
    }
    if (mountedRef.current) setBusyAction(null);
  }

  if (left) {
    return (
      <section
        data-testid="m1-team-console"
        className={cn(TEAM_PANEL_CLASS, "flex flex-col gap-3")}
      >
        <h2 className="text-m1-title font-semibold text-m1-ink">You&apos;ve left the team</h2>
        <p className="text-m1-sm leading-5 text-m1-ink-2">
          You no longer have access to {detail?.workspace.name ?? "this team"}. Your personal
          workspace and chats are unchanged.
        </p>
        {onBack ? (
          <div>
            <M1Button variant="secondary" size="md" onClick={onBack}>
              Back to plan
            </M1Button>
          </div>
        ) : null}
      </section>
    );
  }

  if (loading) {
    return (
      <div data-testid="m1-team-console" className="flex flex-col gap-4">
        <section
          className={cn(TEAM_PANEL_CLASS, "flex items-center gap-3")}
          role="status"
          aria-live="polite"
        >
          <p className="text-m1-sm text-m1-ink-2">Loading team…</p>
        </section>
      </div>
    );
  }

  if (detail === null) {
    return (
      <div data-testid="m1-team-console" className="flex flex-col gap-4">
        <section
          data-testid="m1-team-console-error"
          className={cn(TEAM_PANEL_CLASS, "flex flex-col gap-3")}
          role="alert"
        >
          <h2 className="text-m1-title font-semibold text-m1-ink">Couldn&apos;t load this team</h2>
          <p className="text-m1-sm leading-5 text-m1-ink-2">
            {teamDetailErrorMessage(loadFailure ?? "unknown")}
          </p>
          <div>
            <M1Button
              variant="secondary"
              size="md"
              onClick={() => setReloadKey((value) => value + 1)}
            >
              Retry
            </M1Button>
          </div>
        </section>
      </div>
    );
  }

  const role: BillingWorkspaceRole = detail.workspace.role;
  const isOwner = role === "owner";
  const canInvite = canManageTeam(role);
  const subscription = detail.subscription;
  const liveSub = isLiveTeamSubscription(subscription);
  const busy = busyAction !== null || seatsWaiting !== null || cancelWaiting;
  const isStorePlatform = storePlatform === "android" || storePlatform === "ios";
  const canManageBilling = isOwner && !isStorePlatform;
  const seatsFull =
    detail.seats.available <= 0 &&
    detail.seats.occupied + detail.seats.pendingInvites >= detail.seats.purchased;
  const taxLine = subscriptionTaxLine(detail);
  const renewal = renewalLine(detail);
  const priceSuffix = subscription === null ? "" : cycleSuffix(subscription.billingCycle);

  let confirmTitle = "";
  let confirmDescription = "";
  let confirmLabel = "Confirm";
  if (confirmAction !== null) {
    switch (confirmAction.kind) {
      case "remove": {
        const label = displayName(confirmAction.member);
        confirmTitle = "Remove this member?";
        confirmDescription = `Remove ${label}? They will lose access to ${detail.workspace.name} immediately.`;
        confirmLabel = "Remove member";
        break;
      }
      case "transfer": {
        const label = displayName(confirmAction.member);
        confirmTitle = "Transfer ownership?";
        confirmDescription = `Make ${label} the owner? You will become an admin.`;
        confirmLabel = "Transfer ownership";
        break;
      }
      case "leave":
        confirmTitle = "Leave this team?";
        confirmDescription = `Leave ${detail.workspace.name}? You will lose access to the team unless you are invited back.`;
        confirmLabel = "Leave team";
        break;
      case "cancel":
        confirmTitle = "Cancel the Teams plan?";
        confirmDescription = `Cancel the Teams plan at the end of the billing period? Teams access continues until ${formatBillingDate(detail.subscription?.currentPeriodEnd ?? "")}.`;
        confirmLabel = "Cancel at period end";
        break;
    }
  }

  return (
    <div data-testid="m1-team-console" className="flex flex-col gap-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <p className={TEAM_EYEBROW_CLASS}>Teams console</p>
          <h2 className="truncate text-m1-title font-semibold text-m1-ink">
            {detail.workspace.name}
          </h2>
          <div className="flex flex-wrap items-center gap-2 text-m1-sm text-m1-ink-2">
            <StatusPill>{ROLE_LABELS[role]}</StatusPill>
            <StatusPill tone={teamStatusTone(subscription)} testId="m1-team-status">
              {teamSubscriptionLabel(subscription)}
            </StatusPill>
          </div>
        </div>
        <M1Button
          variant="secondary"
          size="md"
          data-testid="m1-team-refresh"
          disabled={refreshing}
          onClick={() => void handleRefresh()}
        >
          {refreshing ? "Refreshing…" : "Refresh"}
        </M1Button>
      </header>

      <TeamNotice tone="error" testId="m1-team-action-error">
        {actionError}
      </TeamNotice>
      <TeamNotice tone="success" testId="m1-team-action-notice">
        {actionNotice}
      </TeamNotice>

      {confirmAction !== null ? (
        <div
          role="alertdialog"
          aria-modal="false"
          aria-labelledby="m1-team-confirm-title"
          aria-describedby="m1-team-confirm-desc"
          data-testid="m1-team-confirm"
          className="flex flex-col gap-3 rounded-m1-lg border border-m1-line-strong bg-m1-surface p-5"
        >
          <h2 id="m1-team-confirm-title" className="text-m1-title font-semibold text-m1-ink">
            {confirmTitle}
          </h2>
          <p id="m1-team-confirm-desc" className="text-m1-sm leading-5 text-m1-ink-2">
            {confirmDescription}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <M1Button
              variant="danger"
              size="md"
              data-testid="m1-team-confirm-action"
              disabled={busyAction !== null}
              onClick={() => void handleConfirm()}
            >
              {confirmLabel}
            </M1Button>
            <M1Button
              variant="secondary"
              size="md"
              data-testid="m1-team-confirm-dismiss"
              disabled={busyAction !== null}
              onClick={() => setConfirmAction(null)}
            >
              {confirmAction.kind === "cancel" ? "Keep plan" : "Cancel"}
            </M1Button>
          </div>
        </div>
      ) : null}

      <section
        data-testid="m1-team-overview"
        aria-labelledby="m1-team-overview-title"
        className={cn(TEAM_PANEL_CLASS, "flex flex-col gap-4")}
      >
        <TeamSectionHeading
          id="m1-team-overview-title"
          description="Your Teams plan and seats at a glance."
        >
          Overview
        </TeamSectionHeading>
        <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 md:grid-cols-3">
          <div className="flex flex-col gap-0.5">
            <dt className="text-m1-xs text-m1-ink-3">Subscription</dt>
            <dd className="text-m1-body font-medium text-m1-ink">
              {teamSubscriptionLabel(subscription)}
            </dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-m1-xs text-m1-ink-3">Your role</dt>
            <dd className="text-m1-body font-medium text-m1-ink">{ROLE_LABELS[role]}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-m1-xs text-m1-ink-3">Seats purchased</dt>
            <dd className="text-m1-body font-medium tabular-nums text-m1-ink">
              {detail.seats.purchased}
            </dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-m1-xs text-m1-ink-3">Occupied seats</dt>
            <dd className="text-m1-body font-medium tabular-nums text-m1-ink">
              {detail.seats.occupied}
            </dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-m1-xs text-m1-ink-3">Pending invites</dt>
            <dd className="text-m1-body font-medium tabular-nums text-m1-ink">
              {detail.seats.pendingInvites}
            </dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-m1-xs text-m1-ink-3">Available seats</dt>
            <dd className="text-m1-body font-medium tabular-nums text-m1-ink">
              {detail.seats.available}
            </dd>
          </div>
        </dl>
        {subscription === null ? (
          <p className="text-m1-xs leading-5 text-m1-ink-3">
            No Teams subscription is active for this workspace.
          </p>
        ) : (
          <div className="flex flex-col gap-1 border-t border-m1-line pt-3">
            <p className="text-m1-sm font-medium text-m1-ink">
              {formatBillingMoney(subscription.amountMinor, subscription.currency)} / {priceSuffix}{" "}
              · {CYCLE_LABELS[subscription.billingCycle]} billing
            </p>
            {renewal ? <p className="text-m1-xs leading-5 text-m1-ink-3">{renewal}</p> : null}
            {subscription.status === "pending" ? (
              <p className="text-m1-xs leading-5 text-m1-ink-3">
                Payment confirmation is pending. Refresh in a moment.
              </p>
            ) : null}
            {subscription.cancelAtPeriodEnd ? (
              <p className="text-m1-xs leading-5 text-m1-ink-3">
                Teams access continues until the end of the current billing period.
              </p>
            ) : null}
          </div>
        )}
      </section>

      <section
        data-testid="m1-team-members"
        aria-labelledby="m1-team-members-title"
        className={cn(TEAM_PANEL_CLASS, "flex flex-col gap-4")}
      >
        <TeamSectionHeading
          id="m1-team-members-title"
          description="Owners and admins can manage the roster."
        >
          Members
        </TeamSectionHeading>
        <ul className="flex flex-col gap-2">
          {detail.members.map((member, index) => {
            const label = displayName(member);
            const canChangeRole = isOwner && member.role !== "owner";
            const canRemove = isOwner
              ? member.role !== "owner"
              : role === "admin" && member.role === "member";
            return (
              <li
                key={member.userId}
                data-testid={`m1-team-member-${index}`}
                className="flex flex-col gap-3 rounded-m1-md border border-m1-line px-3 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <p className="truncate text-m1-body font-medium text-m1-ink">{label}</p>
                  {member.name?.trim() ? (
                    <p className="truncate text-m1-xs text-m1-ink-3">{member.email}</p>
                  ) : null}
                  <p className="text-m1-xs text-m1-ink-3">
                    Joined {formatBillingDate(member.joinedAt)}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {canChangeRole ? (
                    <>
                      <label htmlFor={`m1-team-member-role-${index}`} className="sr-only">
                        Role for {label}
                      </label>
                      <select
                        id={`m1-team-member-role-${index}`}
                        data-testid={`m1-team-member-role-${index}`}
                        aria-label={`Role for ${label}`}
                        value={member.role}
                        disabled={busy}
                        onChange={(event) =>
                          void handleRoleChange(member, event.target.value as BillingTeamInviteRole)
                        }
                        className="m1-field-input h-11 !w-auto sm:h-10"
                      >
                        <option value="admin">Admin</option>
                        <option value="member">Member</option>
                      </select>
                      <M1Button
                        variant="secondary"
                        size="sm"
                        aria-label={`Transfer ownership to ${label}`}
                        disabled={busy}
                        onClick={() => openConfirm({ kind: "transfer", member })}
                      >
                        Transfer ownership
                      </M1Button>
                    </>
                  ) : (
                    <StatusPill>{ROLE_LABELS[member.role]}</StatusPill>
                  )}
                  {canRemove ? (
                    <M1Button
                      variant="ghost"
                      size="sm"
                      className="text-m1-danger hover:bg-m1-danger-soft hover:text-m1-danger"
                      aria-label={`Remove ${label}`}
                      disabled={busy}
                      onClick={() => openConfirm({ kind: "remove", member })}
                    >
                      Remove
                    </M1Button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
        {isOwner ? (
          <p
            data-testid="m1-team-owner-leave-note"
            className="border-t border-m1-line pt-3 text-m1-xs leading-5 text-m1-ink-3"
          >
            You&apos;re the owner. Transfer ownership before you can leave the team.
          </p>
        ) : (
          <div className="border-t border-m1-line pt-3">
            <M1Button
              variant="secondary"
              size="md"
              data-testid="m1-team-leave"
              disabled={busy}
              onClick={() => openConfirm({ kind: "leave" })}
            >
              Leave team
            </M1Button>
          </div>
        )}
      </section>

      {canInvite ? (
        <section
          data-testid="m1-team-invitations"
          aria-labelledby="m1-team-invitations-title"
          className={cn(TEAM_PANEL_CLASS, "flex flex-col gap-4")}
        >
          <TeamSectionHeading
            id="m1-team-invitations-title"
            description={`Invite teammates by email. Pending invitations hold a seat for ${TEAM_INVITE_MAX_AGE_DAYS} days.`}
          >
            Invitations
          </TeamSectionHeading>

          <p data-testid="m1-team-seat-capacity" className="text-m1-sm leading-5 text-m1-ink-2">
            {detail.seats.available} of {detail.seats.purchased} seats available.
            {detail.seats.pendingInvites > 0
              ? ` ${detail.seats.pendingInvites} pending ${
                  detail.seats.pendingInvites === 1 ? "invitation" : "invitations"
                }.`
              : ""}
          </p>

          {!liveSub ? (
            <p data-testid="m1-team-invite-inactive" className="text-m1-xs leading-5 text-m1-ink-3">
              You can invite teammates once the Teams plan is active.
            </p>
          ) : seatsFull ? (
            <p data-testid="m1-team-invite-full" className="text-m1-xs leading-5 text-m1-ink-3">
              No seats are available. Update seats in Billing or remove a member.
            </p>
          ) : null}

          {liveSub ? (
            <form
              className="flex flex-col gap-3 rounded-m1-md border border-m1-line bg-m1-surface-2/40 p-4"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                void handleInviteSubmit();
              }}
            >
              <div className="flex flex-col gap-3 md:flex-row md:items-end">
                <M1Field
                  id="m1-team-invite-email"
                  data-testid="m1-team-invite-email"
                  label="Email address"
                  type="email"
                  value={inviteEmail}
                  autoComplete="email"
                  placeholder="teammate@example.com"
                  error={inviteFieldError}
                  disabled={busy || seatsFull}
                  onChange={(event) => {
                    setInviteEmail(event.target.value);
                    if (inviteFieldError !== "") setInviteFieldError("");
                  }}
                  containerClassName="min-w-0 flex-1"
                />
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="m1-team-invite-role"
                    className="text-m1-xs font-medium text-m1-ink-2"
                  >
                    Role
                  </label>
                  <select
                    id="m1-team-invite-role"
                    data-testid="m1-team-invite-role"
                    value={inviteRole}
                    disabled={busy || seatsFull}
                    onChange={(event) => setInviteRole(event.target.value as BillingTeamInviteRole)}
                    className="m1-field-input h-11 md:h-10"
                  >
                    <option value="member">Member</option>
                    <option value="admin">Admin</option>
                  </select>
                </div>
                <M1Button
                  type="button"
                  variant="primary"
                  size="md"
                  data-testid="m1-team-invite-submit"
                  disabled={busy || seatsFull}
                  onClick={() => void handleInviteSubmit()}
                >
                  {busyAction === "invite" ? "Sending…" : "Send invite"}
                </M1Button>
              </div>
              <TeamNotice tone="error" testId="m1-team-invite-error">
                {inviteError}
              </TeamNotice>
              <TeamNotice tone="success" testId="m1-team-invite-notice">
                {inviteNotice}
              </TeamNotice>
            </form>
          ) : null}

          {detail.invites.length === 0 ? (
            <p data-testid="m1-team-invites-empty" className="text-m1-sm text-m1-ink-3">
              No invitations yet.
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {detail.invites.map((invite) => (
                <li
                  key={invite.id}
                  data-testid="m1-team-invite-row"
                  className="flex flex-col gap-2 rounded-m1-md border border-m1-line px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <p className="flex flex-wrap items-center gap-2 text-m1-sm font-medium text-m1-ink">
                      <span className="truncate">{invite.email}</span>
                      <StatusPill
                        tone={
                          invite.status === "accepted"
                            ? "positive"
                            : invite.status === "pending"
                              ? "warning"
                              : "neutral"
                        }
                      >
                        {INVITE_STATUS_LABELS[invite.status]}
                      </StatusPill>
                    </p>
                    <p className="text-m1-xs text-m1-ink-3">
                      {INVITE_ROLE_LABELS[invite.role]}
                      {invite.status === "pending"
                        ? ` · Expires ${formatBillingDate(invite.expiresAt)}`
                        : ""}
                    </p>
                  </div>
                  {invite.status === "pending" ? (
                    <M1Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Revoke invite for ${invite.email}`}
                      disabled={busy}
                      onClick={() => void handleRevokeInvite(invite)}
                    >
                      Revoke
                    </M1Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}

      <section
        data-testid="m1-team-billing"
        aria-labelledby="m1-team-billing-title"
        className={cn(TEAM_PANEL_CLASS, "flex flex-col gap-4")}
      >
        <TeamSectionHeading
          id="m1-team-billing-title"
          description="Seats, price, and renewal for the Teams plan."
        >
          Billing
        </TeamSectionHeading>

        <div data-testid="m1-team-billing-summary" className="flex flex-col gap-3">
          <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 md:grid-cols-3">
            <div className="flex flex-col gap-0.5">
              <dt className="text-m1-xs text-m1-ink-3">Plan</dt>
              <dd className="text-m1-body font-medium text-m1-ink">Teams</dd>
            </div>
            <div className="flex flex-col gap-0.5">
              <dt className="text-m1-xs text-m1-ink-3">Status</dt>
              <dd className="text-m1-body font-medium text-m1-ink">
                {teamSubscriptionLabel(subscription)}
              </dd>
            </div>
            <div className="flex flex-col gap-0.5">
              <dt className="text-m1-xs text-m1-ink-3">Seats</dt>
              <dd className="text-m1-body font-medium text-m1-ink">
                {detail.seats.purchased} purchased
              </dd>
              <dd className="text-m1-xs text-m1-ink-3">
                {detail.seats.occupied} occupied · {detail.seats.pendingInvites} pending invites ·{" "}
                {detail.seats.available} available
              </dd>
            </div>
            {subscription !== null ? (
              <>
                <div className="flex flex-col gap-0.5">
                  <dt className="text-m1-xs text-m1-ink-3">Price per seat</dt>
                  <dd className="text-m1-body font-medium text-m1-ink">
                    {formatBillingMoney(subscription.perSeatMinor, subscription.currency)} /{" "}
                    {priceSuffix}
                  </dd>
                </div>
                <div className="flex flex-col gap-0.5">
                  <dt className="text-m1-xs text-m1-ink-3">Total</dt>
                  <dd className="text-m1-body font-medium text-m1-ink">
                    {formatBillingMoney(subscription.amountMinor, subscription.currency)} /{" "}
                    {priceSuffix}
                  </dd>
                  {taxLine ? (
                    <dd data-testid="m1-team-billing-tax" className="text-m1-xs text-m1-ink-3">
                      {taxLine}
                    </dd>
                  ) : null}
                </div>
                <div className="flex flex-col gap-0.5">
                  <dt className="text-m1-xs text-m1-ink-3">Renewal</dt>
                  <dd className="text-m1-body font-medium text-m1-ink">{renewal ?? "—"}</dd>
                  <dd className="text-m1-xs text-m1-ink-3">
                    {CYCLE_LABELS[subscription.billingCycle]} billing
                  </dd>
                </div>
              </>
            ) : null}
          </dl>
        </div>

        {!isOwner ? (
          <p
            data-testid="m1-team-billing-readonly"
            className="border-t border-m1-line pt-3 text-m1-xs leading-5 text-m1-ink-3"
          >
            Only the team owner can change seats or cancel the plan.
          </p>
        ) : null}

        {isOwner && isStorePlatform ? (
          <p
            data-testid="m1-team-billing-store-note"
            className="border-t border-m1-line pt-3 text-m1-xs leading-5 text-m1-ink-3"
          >
            Teams billing can only be changed on the web or desktop.
          </p>
        ) : null}

        {canManageBilling ? (
          subscription === null ? (
            <p
              data-testid="m1-team-billing-inactive"
              className="border-t border-m1-line pt-3 text-m1-xs leading-5 text-m1-ink-3"
            >
              Teams billing isn&apos;t active yet.
            </p>
          ) : !liveSub ? (
            <p
              data-testid="m1-team-billing-inactive"
              className="border-t border-m1-line pt-3 text-m1-xs leading-5 text-m1-ink-3"
            >
              Seats and cancellation can be changed while the Teams plan is active.
            </p>
          ) : (
            <div className="flex flex-col gap-5 border-t border-m1-line pt-4">
              <div className="flex flex-col gap-2">
                <span className="text-m1-sm font-medium text-m1-ink">Seats</span>
                <SeatStepper
                  testId="m1-team-seats"
                  value={clampTeamSeats(seatsDraft, minSeatsForUpdate)}
                  min={minSeatsForUpdate}
                  max={TEAM_MAX_SEATS}
                  disabled={busy}
                  decreaseLabel="Decrease team seats"
                  increaseLabel="Increase team seats"
                  onChange={(next) => setSeatsDraft(clampTeamSeats(next, minSeatsForUpdate))}
                />
                <p className="text-m1-xs leading-4 text-m1-ink-3">
                  At least {minSeatsForUpdate} seats to cover occupied members and pending invites.
                  Seat changes appear after payment confirmation.
                </p>
                <div>
                  <M1Button
                    variant="secondary"
                    size="md"
                    data-testid="m1-team-seats-update"
                    disabled={busy}
                    onClick={() => void handleUpdateSeats()}
                  >
                    {busyAction === "seats"
                      ? "Updating seats…"
                      : seatsWaiting !== null
                        ? "Waiting for confirmation…"
                        : "Update seats"}
                  </M1Button>
                </div>
                {seatsWaiting !== null ? (
                  <p role="status" aria-live="polite" className="text-m1-xs text-m1-ink-3">
                    Updating seats. Waiting for payment confirmation…
                  </p>
                ) : null}
              </div>

              <div className="flex flex-col gap-2">
                {subscription.cancelAtPeriodEnd ? (
                  <p
                    data-testid="m1-team-cancels-at-period-end"
                    className="text-m1-sm leading-5 text-m1-ink-2"
                  >
                    Cancels at period end. Teams access continues until{" "}
                    {formatBillingDate(subscription.currentPeriodEnd)}.
                  </p>
                ) : cancelWaiting ? (
                  <p
                    role="status"
                    aria-live="polite"
                    className="text-m1-sm leading-5 text-m1-ink-2"
                  >
                    Cancellation received. Waiting for payment confirmation…
                  </p>
                ) : (
                  <div>
                    <M1Button
                      variant="danger"
                      size="md"
                      data-testid="m1-team-cancel"
                      disabled={busy}
                      onClick={() => openConfirm({ kind: "cancel" })}
                    >
                      Cancel at period end
                    </M1Button>
                  </div>
                )}
              </div>
            </div>
          )
        ) : null}
      </section>
    </div>
  );
}
