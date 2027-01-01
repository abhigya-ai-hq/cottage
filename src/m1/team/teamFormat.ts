/**
 * Team copy, validation, price preview, and fixed error maps. No backend text
 * or provider identifiers reach the UI through these helpers.
 */
import type {
  BillingCurrency,
  BillingCycle,
  BillingOverview,
  BillingTeamCatalog,
  BillingTeamInviteRole,
  BillingTeamInviteStatus,
  BillingTeamSubscription,
  BillingTeamSubscriptionStatus,
  BillingWorkspaceRole,
  BillingWorkspaceSummary
} from "@/ports/billing";
import { formatBillingMoney } from "@/m1/plan/billingFormat";

export const TEAM_NAME_MIN = 1;
export const TEAM_NAME_MAX = 80;
export const TEAM_MIN_SEATS = 2;
export const TEAM_MAX_SEATS = 50;
export const TEAM_INVITE_EMAIL_MAX = 254;

export const ROLE_LABELS: Readonly<Record<BillingWorkspaceRole, string>> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member"
};

export const INVITE_ROLE_LABELS: Readonly<Record<BillingTeamInviteRole, string>> = {
  admin: "Admin",
  member: "Member"
};

export const INVITE_STATUS_LABELS: Readonly<Record<BillingTeamInviteStatus, string>> = {
  pending: "Pending",
  revoked: "Revoked",
  expired: "Expired",
  accepted: "Accepted"
};

export const TEAM_SUBSCRIPTION_LABELS: Readonly<Record<BillingTeamSubscriptionStatus, string>> = {
  pending: "Checkout pending",
  trialing: "Trial active",
  active: "Active",
  past_due: "Payment overdue",
  canceled: "Canceling",
  expired: "Expired"
};

export const CYCLE_LABELS: Readonly<Record<BillingCycle, string>> = {
  monthly: "Monthly",
  yearly: "Annual"
};

/** The active workspace summary when it is a Team workspace, otherwise null. */
export function activeTeamWorkspace(
  overview: Pick<BillingOverview, "activeWorkspaceId" | "workspaces">
): BillingWorkspaceSummary | null {
  const workspaces = overview.workspaces ?? [];
  const activeId =
    overview.activeWorkspaceId ?? workspaces.find((workspace) => workspace.active)?.id;
  const active = workspaces.find((workspace) => workspace.id === activeId);
  return active?.kind === "team" ? active : null;
}

export function canManageTeam(role: BillingWorkspaceRole | null | undefined): boolean {
  return role === "owner" || role === "admin";
}

export function isLiveTeamSubscription(
  subscription: BillingTeamSubscription | null
): subscription is BillingTeamSubscription {
  if (subscription === null) return false;
  return (
    subscription.status === "trialing" ||
    subscription.status === "active" ||
    subscription.status === "past_due"
  );
}

export function isConfirmedTeamSubscription(subscription: BillingTeamSubscription | null): boolean {
  return (
    subscription !== null &&
    (subscription.status === "active" || subscription.status === "trialing")
  );
}

export function clampTeamSeats(value: number, minSeats = TEAM_MIN_SEATS): number {
  const min = Math.max(TEAM_MIN_SEATS, Math.ceil(Number.isFinite(minSeats) ? minSeats : 0));
  const max = Math.max(min, TEAM_MAX_SEATS);
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Control characters are checked by the server; reject them before submit too. */
export function validateTeamName(raw: string): { readonly ok: boolean; readonly value: string } {
  const value = raw.trim();
  if (value.length < TEAM_NAME_MIN || value.length > TEAM_NAME_MAX) return { ok: false, value };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, value };
  return { ok: true, value };
}

export function normalizeInviteEmail(raw: string): string {
  return raw.trim();
}

export function isValidInviteEmail(raw: string): boolean {
  const email = normalizeInviteEmail(raw);
  if (email.length === 0 || email.length > TEAM_INVITE_EMAIL_MAX) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export interface TeamPricePreview {
  readonly perSeatMinor: number;
  readonly totalMinor: number;
  readonly taxLine: string;
}

/** Per-seat and total preview derived only from the public catalog. */
export function teamPricePreview(
  catalog: Pick<BillingTeamCatalog, "prices">,
  cycle: BillingCycle,
  currency: BillingCurrency,
  seats: number
): TeamPricePreview {
  const price = catalog.prices[currency];
  const perSeatMinor = cycle === "yearly" ? price.yearlyMinor : price.monthlyMinor;
  const totalMinor = perSeatMinor * seats;
  let taxLine: string;
  if (currency === "INR") {
    const base = cycle === "yearly" ? price.baseYearlyMinor : price.baseMonthlyMinor;
    const tax = cycle === "yearly" ? price.taxYearlyMinor : price.taxMonthlyMinor;
    if (base !== undefined && tax !== undefined) {
      const baseTotal = base * seats;
      const taxTotal = tax * seats;
      taxLine = `Includes 18% GST (${formatBillingMoney(baseTotal, "INR")} + ${formatBillingMoney(taxTotal, "INR")})`;
    } else {
      taxLine = "Includes GST";
    }
  } else {
    taxLine = price.taxIncluded ? "Tax included" : "Plus applicable tax";
  }
  return { perSeatMinor, totalMinor, taxLine };
}

export function teamSubscriptionLabel(subscription: BillingTeamSubscription | null): string {
  if (subscription === null) return "No subscription";
  if (subscription.cancelAtPeriodEnd && subscription.status === "active") {
    return "Cancels at period end";
  }
  return TEAM_SUBSCRIPTION_LABELS[subscription.status];
}

export function teamStatusTone(
  subscription: BillingTeamSubscription | null
): "neutral" | "positive" | "warning" | "danger" {
  if (subscription === null) return "neutral";
  switch (subscription.status) {
    case "active":
      return "positive";
    case "trialing":
      return "positive";
    case "past_due":
      return "danger";
    case "pending":
    case "canceled":
      return "warning";
    default:
      return "neutral";
  }
}

export type TeamActionKind = "role" | "remove" | "leave" | "transfer" | "seats" | "cancel";

export function teamAckErrorMessage(kind: string, action: TeamActionKind): string {
  switch (kind) {
    case "forbidden":
      return "You don't have permission to do that.";
    case "not-found":
      return "That team or member is no longer available.";
    case "unauthenticated":
      return "Your session expired. Sign in again.";
    case "unavailable":
      return "Teams changes aren't available right now. Try again later.";
    case "network":
      return "Couldn't reach the server. Check your connection and try again.";
    case "invalid":
      return "Check that entry and try again.";
    case "conflict":
      switch (action) {
        case "leave":
          return "Transfer ownership before leaving the team.";
        case "role":
          return "The team owner's role can't be changed.";
        case "remove":
          return "That member can't be removed.";
        case "seats":
          return "Choose at least the seats in use and pending invites, and make sure the Teams plan is active.";
        case "cancel":
          return "Teams billing isn't active.";
        default:
          return "That change conflicts with the team's current state. Refresh and try again.";
      }
    default:
      return "Couldn't complete that change. Try again.";
  }
}

export function teamInviteErrorMessage(kind: string): string {
  switch (kind) {
    case "invalid":
      return "Check the email address and try again.";
    case "forbidden":
      return "You don't have permission to invite teammates.";
    case "not-found":
      return "That team is no longer available.";
    case "conflict":
      return "Couldn't send that invite. They may already be a member or invited, or the team may be full or inactive.";
    case "unavailable":
      return "Invitations aren't available right now. Try again later.";
    case "unauthenticated":
      return "Your session expired. Sign in again.";
    case "network":
      return "Couldn't reach the server. Check your connection and try again.";
    default:
      return "Couldn't send that invite. Try again.";
  }
}

export function teamDetailErrorMessage(kind: string): string {
  switch (kind) {
    case "not-found":
      return "This team isn't available or you no longer have access.";
    case "unauthenticated":
      return "Your session expired. Sign in again.";
    case "network":
      return "Couldn't load this team. Check your connection and try again.";
    default:
      return "Couldn't load this team. Try again.";
  }
}

export function teamCreateErrorMessage(kind: string): string {
  switch (kind) {
    case "invalid":
      return "Check your team name and seats, then try again.";
    case "team-unavailable":
      return "Teams plans aren't available right now. Try again later.";
    case "unavailable":
      return "Payments aren't available right now. Try again later.";
    case "already-subscribed":
      return "You're already subscribed to a Teams plan. Refresh to see your team.";
    case "unauthenticated":
      return "Sign in to create a Teams plan.";
    case "network":
      return "Couldn't reach the server. Check your connection and try again.";
    default:
      return "Couldn't start Teams checkout. Try again.";
  }
}

export function teamSwitchErrorMessage(kind: string): string {
  switch (kind) {
    case "invalid":
    case "not-found":
      return "That workspace is no longer available.";
    case "unauthenticated":
      return "Your session expired. Sign in again.";
    case "network":
      return "Couldn't reach the server. Check your connection and try again.";
    default:
      return "Couldn't switch workspaces. Try again.";
  }
}
