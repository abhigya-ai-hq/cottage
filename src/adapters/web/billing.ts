/**
 * Web billing transport: same-origin, cookie-authenticated reads and checkout.
 *
 * Overview bodies are allowlisted field by field, so an internal accounting
 * field can never reach component state. Checkout accepts only the three named
 * error codes; everything else falls back to the HTTP status.
 */

import {
  type BillingChannel,
  type BillingCheckoutRequest,
  type BillingCheckoutResult,
  type BillingCurrency,
  type BillingCurrencyPrice,
  type BillingCycle,
  type BillingOverview,
  type BillingOverviewResult,
  type BillingPaidPlanId,
  type BillingPlan,
  type BillingPlanId,
  type BillingPlanPrices,
  type BillingPort,
  type BillingRazorpayCheckout,
  type BillingRazorpayOpenOptions,
  type BillingSubscription,
  type BillingSubscriptionStatus,
  type BillingTeamAcceptResult,
  type BillingTeamAckResult,
  type BillingTeamCatalog,
  type BillingTeamCheckoutRequest,
  type BillingTeamCheckoutResult,
  type BillingTeamDetail,
  type BillingTeamDetailResult,
  type BillingTeamInvite,
  type BillingTeamInvitePreview,
  type BillingTeamInviteRequest,
  type BillingTeamInviteResult,
  type BillingTeamInviteRole,
  type BillingTeamInviteStatus,
  type BillingTeamMember,
  type BillingTeamMemberRequest,
  type BillingTeamMemberRoleRequest,
  type BillingTeamPort,
  type BillingTeamPreviewResult,
  type BillingTeamRevokeInviteRequest,
  type BillingTeamSeats,
  type BillingTeamSeatsRequest,
  type BillingTeamSubscription,
  type BillingTeamSubscriptionStatus,
  type BillingTeamSwitchResult,
  type BillingTeamWorkspace,
  type BillingUsage,
  type BillingUsageState,
  type BillingWorkspaceKind,
  type BillingWorkspaceRole,
  type BillingWorkspaceSummary
} from "@/ports/billing";
import { openRazorpayCheckout as openRazorpayCheckoutModal } from "./razorpayCheckout";

export const BILLING_OVERVIEW_PATH = "/api/billing/overview";
export const BILLING_CHECKOUT_PATH = "/api/billing/checkout";
export const BILLING_WORKSPACES_ACTIVE_PATH = "/api/billing/workspaces/active";
export const BILLING_TEAM_CHECKOUT_PATH = "/api/billing/team/checkout";
export const BILLING_TEAM_INVITES_PATH = "/api/billing/team/invites";
export const BILLING_TEAM_INVITES_REVOKE_PATH = "/api/billing/team/invites/revoke";
export const BILLING_TEAM_INVITES_PREVIEW_PATH = "/api/billing/team/invites/preview";
export const BILLING_TEAM_INVITES_ACCEPT_PATH = "/api/billing/team/invites/accept";
export const BILLING_TEAM_MEMBERS_ROLE_PATH = "/api/billing/team/members/role";
export const BILLING_TEAM_MEMBERS_REMOVE_PATH = "/api/billing/team/members/remove";
export const BILLING_TEAM_LEAVE_PATH = "/api/billing/team/leave";
export const BILLING_TEAM_TRANSFER_PATH = "/api/billing/team/transfer";
export const BILLING_TEAM_SEATS_PATH = "/api/billing/team/seats";
export const BILLING_TEAM_CANCEL_PATH = "/api/billing/team/cancel";

export function billingTeamPath(workspaceId: string): string {
  return `/api/billing/team/${workspaceId}`;
}

export type BillingFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface BillingClientOptions {
  readonly fetch?: BillingFetch;
}

const PLAN_IDS: readonly BillingPlanId[] = ["free", "pro", "max", "ultra"];
const PAID_PLAN_IDS: readonly BillingPaidPlanId[] = ["pro", "max", "ultra"];
const CYCLES: readonly BillingCycle[] = ["monthly", "yearly"];
const CURRENCIES: readonly BillingCurrency[] = ["USD", "INR"];
const SUBSCRIPTION_STATUSES: readonly BillingSubscriptionStatus[] = [
  "trialing",
  "active",
  "past_due",
  "canceled",
  "expired"
];
const CHANNELS: readonly BillingChannel[] = ["razorpay", "google_play", "app_store"];
const USAGE_STATES: readonly BillingUsageState[] = ["normal", "low", "exhausted"];
const WORKSPACE_ROLES: readonly BillingWorkspaceRole[] = ["owner", "admin", "member"];
const WORKSPACE_KINDS: readonly BillingWorkspaceKind[] = ["personal", "team"];
const INVITE_ROLES: readonly BillingTeamInviteRole[] = ["admin", "member"];
const INVITE_STATUSES: readonly BillingTeamInviteStatus[] = [
  "pending",
  "revoked",
  "expired",
  "accepted"
];
const TEAM_SUBSCRIPTION_STATUSES: readonly BillingTeamSubscriptionStatus[] = [
  "pending",
  "trialing",
  "active",
  "past_due",
  "canceled",
  "expired"
];
const BOUNDED_ID = /^[A-Za-z0-9_-]{1,128}$/;
const INVITE_TOKEN = /^[A-Za-z0-9_-]{32,128}$/;

type BillingTeamAckOperation =
  | "revokeInvite"
  | "updateMemberRole"
  | "removeMember"
  | "leaveTeam"
  | "transferOwnership"
  | "updateSeats"
  | "cancelTeam";

const ACK_CONFLICT_CODES: Readonly<Record<BillingTeamAckOperation, readonly string[]>> = {
  revokeInvite: [],
  updateMemberRole: ["cannot_change_owner", "conflict"],
  removeMember: ["cannot_remove_owner", "conflict"],
  leaveTeam: ["owner_must_transfer", "conflict"],
  transferOwnership: ["conflict"],
  updateSeats: ["team_not_active", "seats_below_usage", "conflict"],
  cancelTeam: ["team_not_active", "conflict"]
};

const UNAVAILABLE_CODES: readonly string[] = [
  "team_unavailable",
  "billing_unavailable",
  "invite_delivery_failed"
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textField(value: unknown, max = 160): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" || trimmed.length > max ? null : trimmed;
}

function minorField(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function booleanField(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function dateField(value: unknown): string | null {
  const raw = textField(value, 64);
  if (raw === null) return null;
  return Number.isNaN(new Date(raw).getTime()) ? null : raw;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : null;
}

function errorField(body: unknown): string | null {
  if (!isRecord(body)) return null;
  return typeof body.error === "string" ? body.error : null;
}

function parsePrice(raw: unknown, currency: BillingCurrency): BillingCurrencyPrice | null {
  if (!isRecord(raw)) return null;
  const monthlyMinor = minorField(raw.monthlyMinor);
  const yearlyMinor = minorField(raw.yearlyMinor);
  const taxIncluded = booleanField(raw.taxIncluded);
  if (monthlyMinor === null || yearlyMinor === null || taxIncluded === null) return null;

  if (currency === "INR") {
    const baseMonthlyMinor = minorField(raw.baseMonthlyMinor);
    const taxMonthlyMinor = minorField(raw.taxMonthlyMinor);
    const baseYearlyMinor = minorField(raw.baseYearlyMinor);
    const taxYearlyMinor = minorField(raw.taxYearlyMinor);
    if (
      baseMonthlyMinor === null ||
      taxMonthlyMinor === null ||
      baseYearlyMinor === null ||
      taxYearlyMinor === null
    ) {
      return null;
    }
    return {
      monthlyMinor,
      yearlyMinor,
      taxIncluded,
      baseMonthlyMinor,
      taxMonthlyMinor,
      baseYearlyMinor,
      taxYearlyMinor
    };
  }

  return { monthlyMinor, yearlyMinor, taxIncluded };
}

function parsePrices(raw: unknown): BillingPlanPrices | null {
  if (!isRecord(raw)) return null;
  const USD = parsePrice(raw.USD, "USD");
  const INR = parsePrice(raw.INR, "INR");
  return USD === null || INR === null ? null : { USD, INR };
}

/** A checkout target is only ever an http(s) URL, never a script or data URL. */
function parseUrl(raw: unknown): string | null {
  const text = textField(raw, 2048);
  if (text === null) return null;
  try {
    const url = new URL(text);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function parsePlan(raw: unknown): BillingPlan | null {
  if (!isRecord(raw)) return null;
  const id = oneOf(raw.id, PLAN_IDS);
  const name = textField(raw.name, 64);
  const tagline = textField(raw.tagline, 160);
  if (id === null || name === null || tagline === null) return null;
  if (!Array.isArray(raw.models)) return null;

  const models: string[] = [];
  for (const entry of raw.models) {
    const model = textField(entry, 80);
    if (model !== null && models.length < 12) models.push(model);
  }

  let usageMultiplier: number | undefined;
  if (raw.usageMultiplier !== undefined) {
    if (
      typeof raw.usageMultiplier !== "number" ||
      !Number.isSafeInteger(raw.usageMultiplier) ||
      raw.usageMultiplier < 1 ||
      raw.usageMultiplier > 100000
    ) {
      return null;
    }
    usageMultiplier = raw.usageMultiplier;
  }

  const prices = raw.prices === null ? null : parsePrices(raw.prices);
  if (raw.prices !== null && prices === null) return null;
  if (id !== "free" && prices === null) return null;

  return {
    id,
    name,
    tagline,
    models,
    ...(usageMultiplier === undefined ? {} : { usageMultiplier }),
    prices
  };
}

function parseSubscription(raw: unknown): BillingSubscription | null {
  if (!isRecord(raw)) return null;
  const plan = oneOf(raw.plan, PAID_PLAN_IDS);
  const status = oneOf(raw.status, SUBSCRIPTION_STATUSES);
  const billingCycle = oneOf(raw.billingCycle, CYCLES);
  const currency = oneOf(raw.currency, CURRENCIES);
  const amountMinor = minorField(raw.amountMinor);
  const baseMinor = minorField(raw.baseMinor);
  const taxMinor = minorField(raw.taxMinor);
  const taxIncluded = booleanField(raw.taxIncluded);
  const currentPeriodEnd = dateField(raw.currentPeriodEnd);
  const cancelAtPeriodEnd = booleanField(raw.cancelAtPeriodEnd);
  const channel = oneOf(raw.channel, CHANNELS);
  const trialEndsAt = raw.trialEndsAt === null ? null : dateField(raw.trialEndsAt);
  if (
    plan === null ||
    status === null ||
    billingCycle === null ||
    currency === null ||
    amountMinor === null ||
    baseMinor === null ||
    taxMinor === null ||
    taxIncluded === null ||
    currentPeriodEnd === null ||
    cancelAtPeriodEnd === null ||
    channel === null ||
    (raw.trialEndsAt !== null && trialEndsAt === null)
  ) {
    return null;
  }

  return {
    plan,
    status,
    billingCycle,
    currency,
    amountMinor,
    baseMinor,
    taxMinor,
    taxIncluded,
    currentPeriodEnd,
    cancelAtPeriodEnd,
    channel,
    trialEndsAt
  };
}

function parseUsage(raw: unknown): BillingUsage | null {
  if (!isRecord(raw)) return null;
  const state = oneOf(raw.state, USAGE_STATES);
  if (state === null) return null;
  const resetsAt = raw.resetsAt === null ? null : dateField(raw.resetsAt);
  if (raw.resetsAt !== null && resetsAt === null) return null;
  return { state, resetsAt };
}

function boundedIdField(value: unknown): string | null {
  return typeof value === "string" && BOUNDED_ID.test(value) ? value : null;
}

function inviteTokenField(value: unknown): string | null {
  return typeof value === "string" && INVITE_TOKEN.test(value) ? value : null;
}

function nonNegativeIntField(value: unknown, max = 100000): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max
    ? value
    : null;
}

function teamSeatsField(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 2 && value <= 50
    ? value
    : null;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function teamNameField(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (hasControlCharacter(value)) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed.length > 80 ? null : trimmed;
}

function emailField(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const lower = value.trim().toLowerCase();
  if (lower.length === 0 || lower.length > 254) return null;
  if (/\s/.test(lower) || hasControlCharacter(lower)) return null;
  const parts = lower.split("@");
  if (parts.length !== 2) return null;
  const local = parts[0] ?? "";
  const domain = parts[1] ?? "";
  if (local.length === 0 || domain.length === 0 || domain.length > 253) return null;
  const labels = domain.split(".");
  if (labels.length < 2) return null;
  if (labels.some((label) => label.length === 0 || label.length > 63)) return null;
  return lower;
}

function parseTeamCatalog(raw: unknown): BillingTeamCatalog | null {
  if (!isRecord(raw)) return null;
  if (raw.enabled !== true) return null;
  const minSeats = teamSeatsField(raw.minSeats);
  const usageMultiplier =
    typeof raw.usageMultiplier === "number" &&
    Number.isSafeInteger(raw.usageMultiplier) &&
    raw.usageMultiplier >= 1 &&
    raw.usageMultiplier <= 100000
      ? raw.usageMultiplier
      : null;
  const prices = parsePrices(raw.prices);
  if (minSeats === null || usageMultiplier === null || prices === null) return null;
  return { enabled: true, minSeats, usageMultiplier, prices };
}

function parseWorkspaceSummary(raw: unknown): BillingWorkspaceSummary | null {
  if (!isRecord(raw)) return null;
  const id = boundedIdField(raw.id);
  const kind = oneOf(raw.kind, WORKSPACE_KINDS);
  const name = textField(raw.name, 80);
  const active = booleanField(raw.active);
  const role = raw.role === null ? null : oneOf(raw.role, WORKSPACE_ROLES);
  const seatCount = raw.seatCount === null ? null : nonNegativeIntField(raw.seatCount, 1000);
  if (id === null || kind === null || name === null || active === null) return null;
  if (raw.role !== null && role === null) return null;
  if (raw.seatCount !== null && seatCount === null) return null;
  if (kind === "personal") {
    if (role !== null || seatCount !== null) return null;
  } else if (role === null) {
    return null;
  }
  return { id, kind, name, role, seatCount, active };
}

function parseTeamWorkspace(raw: unknown): BillingTeamWorkspace | null {
  if (!isRecord(raw)) return null;
  const id = boundedIdField(raw.id);
  const name = textField(raw.name, 80);
  const role = oneOf(raw.role, WORKSPACE_ROLES);
  const createdAt = dateField(raw.createdAt);
  if (id === null || name === null || role === null || createdAt === null) return null;
  return { id, name, role, createdAt };
}

function parseTeamSubscription(raw: unknown): BillingTeamSubscription | null {
  if (!isRecord(raw)) return null;
  if (raw.plan !== "team") return null;
  const status = oneOf(raw.status, TEAM_SUBSCRIPTION_STATUSES);
  const seatCount =
    typeof raw.seatCount === "number" &&
    Number.isSafeInteger(raw.seatCount) &&
    raw.seatCount >= 1 &&
    raw.seatCount <= 100
      ? raw.seatCount
      : null;
  const billingCycle = oneOf(raw.billingCycle, CYCLES);
  const currency = oneOf(raw.currency, CURRENCIES);
  const perSeatMinor = minorField(raw.perSeatMinor);
  const amountMinor = minorField(raw.amountMinor);
  const baseMinor = minorField(raw.baseMinor);
  const taxMinor = minorField(raw.taxMinor);
  const taxIncluded = booleanField(raw.taxIncluded);
  const currentPeriodEnd = dateField(raw.currentPeriodEnd);
  const cancelAtPeriodEnd = booleanField(raw.cancelAtPeriodEnd);
  const trialEndsAt = raw.trialEndsAt === null ? null : dateField(raw.trialEndsAt);
  if (
    status === null ||
    seatCount === null ||
    billingCycle === null ||
    currency === null ||
    perSeatMinor === null ||
    amountMinor === null ||
    baseMinor === null ||
    taxMinor === null ||
    taxIncluded === null ||
    currentPeriodEnd === null ||
    cancelAtPeriodEnd === null ||
    (trialEndsAt === null && raw.trialEndsAt !== null)
  ) {
    return null;
  }
  return {
    plan: "team",
    status,
    seatCount,
    billingCycle,
    currency,
    perSeatMinor,
    amountMinor,
    baseMinor,
    taxMinor,
    taxIncluded,
    currentPeriodEnd,
    cancelAtPeriodEnd,
    trialEndsAt
  };
}

function parseTeamMember(raw: unknown): BillingTeamMember | null {
  if (!isRecord(raw)) return null;
  const userId = boundedIdField(raw.userId);
  const email = emailField(raw.email);
  const name = raw.name === null ? null : textField(raw.name, 160);
  const role = oneOf(raw.role, WORKSPACE_ROLES);
  const joinedAt = dateField(raw.joinedAt);
  if (
    userId === null ||
    email === null ||
    role === null ||
    joinedAt === null ||
    (raw.name !== null && name === null)
  ) {
    return null;
  }
  return { userId, email, name, role, joinedAt };
}

function parseTeamInvite(raw: unknown): BillingTeamInvite | null {
  if (!isRecord(raw)) return null;
  const id = boundedIdField(raw.id);
  const email = emailField(raw.email);
  const role = oneOf(raw.role, INVITE_ROLES);
  const status = oneOf(raw.status, INVITE_STATUSES);
  const createdAt = dateField(raw.createdAt);
  const expiresAt = dateField(raw.expiresAt);
  if (
    id === null ||
    email === null ||
    role === null ||
    status === null ||
    createdAt === null ||
    expiresAt === null
  ) {
    return null;
  }
  return { id, email, role, status, createdAt, expiresAt };
}

function parseTeamSeats(raw: unknown): BillingTeamSeats | null {
  if (!isRecord(raw)) return null;
  const purchased = nonNegativeIntField(raw.purchased, 10000);
  const occupied = nonNegativeIntField(raw.occupied, 10000);
  const pendingInvites = nonNegativeIntField(raw.pendingInvites, 10000);
  const available = nonNegativeIntField(raw.available, 10000);
  if (purchased === null || occupied === null || pendingInvites === null || available === null) {
    return null;
  }
  return { purchased, occupied, pendingInvites, available };
}

function parseTeamDetail(body: unknown): BillingTeamDetail | null {
  if (!isRecord(body)) return null;
  const workspace = parseTeamWorkspace(body.workspace);
  if (workspace === null) return null;
  const subscription = body.subscription === null ? null : parseTeamSubscription(body.subscription);
  if (body.subscription !== null && subscription === null) return null;
  if (!Array.isArray(body.members) || !Array.isArray(body.invites)) return null;
  const members: BillingTeamMember[] = [];
  for (const entry of body.members) {
    const member = parseTeamMember(entry);
    if (member === null) return null;
    members.push(member);
  }
  const invites: BillingTeamInvite[] = [];
  for (const entry of body.invites) {
    const invite = parseTeamInvite(entry);
    if (invite === null) return null;
    invites.push(invite);
  }
  const seats = parseTeamSeats(body.seats);
  if (seats === null) return null;
  return { workspace, subscription, members, invites, seats };
}

function parseInvitePreview(body: unknown): BillingTeamInvitePreview | null {
  if (!isRecord(body)) return null;
  const workspaceId = boundedIdField(body.workspaceId);
  const workspaceName = textField(body.workspaceName, 80);
  const role = oneOf(body.role, INVITE_ROLES);
  const expiresAt = dateField(body.expiresAt);
  if (workspaceId === null || workspaceName === null || role === null || expiresAt === null) {
    return null;
  }
  return { workspaceId, workspaceName, role, expiresAt };
}

function parseAcceptReply(
  body: unknown
): { workspaceId: string; role: BillingTeamInviteRole } | null {
  if (!isRecord(body)) return null;
  const workspaceId = boundedIdField(body.workspaceId);
  const role = oneOf(body.role, INVITE_ROLES);
  return workspaceId === null || role === null ? null : { workspaceId, role };
}

function parseOverview(body: unknown): BillingOverview | null {
  if (!isRecord(body)) return null;
  const plan = oneOf(body.plan, PLAN_IDS);
  const subscription = body.subscription === null ? null : parseSubscription(body.subscription);
  const usage = parseUsage(body.usage);
  const canPurchase = booleanField(body.canPurchase);
  const manageProvider = body.manageProvider === null ? null : oneOf(body.manageProvider, CHANNELS);
  const manageUrl = body.manageUrl === null ? null : parseUrl(body.manageUrl);
  if (
    plan === null ||
    (body.subscription !== null && subscription === null) ||
    usage === null ||
    canPurchase === null ||
    (body.manageProvider !== null && manageProvider === null) ||
    (body.manageUrl !== null && manageUrl === null) ||
    !Array.isArray(body.plans)
  ) {
    return null;
  }

  const plans: BillingPlan[] = [];
  for (const entry of body.plans) {
    const parsed = parsePlan(entry);
    if (parsed === null) return null;
    plans.push(parsed);
  }

  let activeWorkspaceId: string | undefined;
  if (body.activeWorkspaceId !== undefined) {
    const parsed = boundedIdField(body.activeWorkspaceId);
    if (parsed === null) return null;
    activeWorkspaceId = parsed;
  }

  let workspaces: BillingWorkspaceSummary[] | undefined;
  if (body.workspaces !== undefined) {
    if (!Array.isArray(body.workspaces)) return null;
    const parsedWorkspaces: BillingWorkspaceSummary[] = [];
    for (const entry of body.workspaces) {
      const parsed = parseWorkspaceSummary(entry);
      if (parsed === null) return null;
      parsedWorkspaces.push(parsed);
    }
    workspaces = parsedWorkspaces;
  }

  let team: BillingTeamCatalog | null | undefined;
  if (body.team !== undefined) {
    if (body.team === null) {
      team = null;
    } else {
      const parsed = parseTeamCatalog(body.team);
      if (parsed === null) return null;
      team = parsed;
    }
  }

  return {
    plan,
    subscription,
    usage,
    plans,
    canPurchase,
    manageProvider,
    manageUrl,
    ...(activeWorkspaceId === undefined ? {} : { activeWorkspaceId }),
    ...(workspaces === undefined ? {} : { workspaces }),
    ...(team === undefined ? {} : { team })
  };
}

/**
 * Parses a raw JSON overview body through the same allowlist the web fetch
 * uses. Native transports share this gate so no internal field can reach
 * component state through a different parser.
 */
export function parseBillingOverviewBody(raw: string): BillingOverview | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  return parseOverview(body);
}

function overviewErrorKind(status: number): BillingOverviewResult {
  return status === 401 ? { kind: "unauthenticated" } : { kind: "unknown" };
}

function checkoutErrorKind(status: number, error: string | null): BillingCheckoutResult {
  if (status === 409 && error === "already_subscribed") return { kind: "already-subscribed" };
  if (status === 503 && error === "billing_unavailable") return { kind: "unavailable" };
  if (status === 400 && error === "invalid_request") return { kind: "invalid" };
  if (status === 401) return { kind: "unauthenticated" };
  return { kind: "unknown" };
}

/** Validates and normalizes a checkout selection against the public catalog. */
export function parseBillingCheckoutRequest(
  request: BillingCheckoutRequest
): BillingCheckoutRequest | null {
  const plan = oneOf(request.plan, PAID_PLAN_IDS);
  const cycle = oneOf(request.cycle, CYCLES);
  const currency = oneOf(request.currency, CURRENCIES);
  return plan === null || cycle === null || currency === null ? null : { plan, cycle, currency };
}

/**
 * Parses one checkout body and status through the allowlist every transport
 * shares. Only the public checkout URL and Razorpay key/subscription ids leave
 * this function; every other field is dropped.
 */
export function parseBillingCheckoutBody(status: number, body: unknown): BillingCheckoutResult {
  if (status < 200 || status > 299) return checkoutErrorKind(status, errorField(body));
  const checkoutUrl = isRecord(body) ? parseUrl(body.checkoutUrl) : null;
  if (checkoutUrl === null) return { kind: "unknown" };
  const razorpay = isRecord(body) ? parseRazorpayCheckout(body.razorpay) : null;
  return razorpay === null ? { kind: "ok", checkoutUrl } : { kind: "ok", checkoutUrl, razorpay };
}

/**
 * Parses a raw JSON checkout reply from a native bridge using the same
 * allowlist as the web fetch. Malformed JSON falls through to the fixed error
 * kind for the status.
 */
export function parseBillingCheckoutReply(status: number, raw: string): BillingCheckoutResult {
  let body: unknown = null;
  try {
    body = JSON.parse(raw);
  } catch {
    body = null;
  }
  return parseBillingCheckoutBody(status, body);
}

function parseRazorpayCheckout(value: unknown): BillingRazorpayCheckout | null {
  if (!isRecord(value)) return null;
  const keyId = textField(value.keyId, 128);
  const subscriptionId = textField(value.subscriptionId, 128);
  if (keyId === null || subscriptionId === null) return null;
  const bounded = /^[A-Za-z0-9_-]+$/;
  if (!bounded.test(keyId) || !bounded.test(subscriptionId)) return null;
  return { keyId, subscriptionId };
}

export function parseBillingWorkspaceId(value: unknown): string | null {
  return boundedIdField(value);
}

export function parseBillingInviteToken(value: unknown): string | null {
  return inviteTokenField(value);
}

export function parseBillingTeamCheckoutRequest(
  request: unknown
): BillingTeamCheckoutRequest | null {
  if (!isRecord(request)) return null;
  const name = teamNameField(request.name);
  const seats = teamSeatsField(request.seats);
  const billingCycle = oneOf(request.billingCycle, CYCLES);
  const currency = oneOf(request.currency, CURRENCIES);
  if (name === null || seats === null || billingCycle === null || currency === null) return null;
  return { name, seats, billingCycle, currency };
}

export function parseBillingTeamInviteRequest(request: unknown): BillingTeamInviteRequest | null {
  if (!isRecord(request)) return null;
  const workspaceId = boundedIdField(request.workspaceId);
  const email = emailField(request.email);
  const role = oneOf(request.role, INVITE_ROLES);
  if (workspaceId === null || email === null || role === null) return null;
  return { workspaceId, email, role };
}

export function parseBillingTeamRevokeInviteRequest(
  request: unknown
): BillingTeamRevokeInviteRequest | null {
  if (!isRecord(request)) return null;
  const workspaceId = boundedIdField(request.workspaceId);
  const inviteId = boundedIdField(request.inviteId);
  if (workspaceId === null || inviteId === null) return null;
  return { workspaceId, inviteId };
}

export function parseBillingTeamMemberRoleRequest(
  request: unknown
): BillingTeamMemberRoleRequest | null {
  if (!isRecord(request)) return null;
  const workspaceId = boundedIdField(request.workspaceId);
  const userId = boundedIdField(request.userId);
  const role = oneOf(request.role, INVITE_ROLES);
  if (workspaceId === null || userId === null || role === null) return null;
  return { workspaceId, userId, role };
}

export function parseBillingTeamMemberRequest(request: unknown): BillingTeamMemberRequest | null {
  if (!isRecord(request)) return null;
  const workspaceId = boundedIdField(request.workspaceId);
  const userId = boundedIdField(request.userId);
  if (workspaceId === null || userId === null) return null;
  return { workspaceId, userId };
}

export function parseBillingTeamSeatsRequest(request: unknown): BillingTeamSeatsRequest | null {
  if (!isRecord(request)) return null;
  const workspaceId = boundedIdField(request.workspaceId);
  const seats = teamSeatsField(request.seats);
  if (workspaceId === null || seats === null) return null;
  return { workspaceId, seats };
}

function parseJsonUnknown(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function successStatus(status: number): boolean {
  return status >= 200 && status <= 299;
}

function errorMatches(body: unknown, codes: readonly string[]): boolean {
  const error = errorField(body);
  return error !== null && codes.includes(error);
}

function unavailableResult(body: unknown): boolean {
  return errorMatches(body, UNAVAILABLE_CODES);
}

function parseTeamSwitchResult(status: number, body: unknown): BillingTeamSwitchResult {
  if (successStatus(status)) {
    const activeWorkspaceId = isRecord(body) ? boundedIdField(body.activeWorkspaceId) : null;
    return activeWorkspaceId === null ? { kind: "unknown" } : { kind: "ok", activeWorkspaceId };
  }
  if (status === 401) return { kind: "unauthenticated" };
  if (status === 400 && errorMatches(body, ["invalid_request"])) return { kind: "invalid" };
  if (status === 404 && errorMatches(body, ["workspace_not_found"])) {
    return { kind: "not-found" };
  }
  return { kind: "unknown" };
}

function parseTeamCheckoutResult(status: number, body: unknown): BillingTeamCheckoutResult {
  if (successStatus(status)) {
    if (!isRecord(body)) return { kind: "unknown" };
    const workspaceId = boundedIdField(body.workspaceId);
    const checkoutUrl = parseUrl(body.checkoutUrl);
    if (workspaceId === null || checkoutUrl === null) return { kind: "unknown" };
    const razorpay = parseRazorpayCheckout(body.razorpay);
    return razorpay === null
      ? { kind: "ok", workspaceId, checkoutUrl }
      : { kind: "ok", workspaceId, checkoutUrl, razorpay };
  }
  if (status === 401) return { kind: "unauthenticated" };
  if (status === 400 && errorMatches(body, ["invalid_request"])) return { kind: "invalid" };
  if (status === 409 && errorMatches(body, ["already_subscribed", "conflict"])) {
    return { kind: "already-subscribed" };
  }
  if (status === 503 && errorMatches(body, ["team_unavailable"])) {
    return { kind: "team-unavailable" };
  }
  if (status === 503 && errorMatches(body, ["billing_unavailable"])) {
    return { kind: "unavailable" };
  }
  return { kind: "unknown" };
}

function parseTeamDetailResult(status: number, body: unknown): BillingTeamDetailResult {
  if (successStatus(status)) {
    const detail = parseTeamDetail(body);
    return detail === null ? { kind: "unknown" } : { kind: "ok", detail };
  }
  if (status === 401) return { kind: "unauthenticated" };
  if (status === 404 && errorMatches(body, ["workspace_not_found"])) {
    return { kind: "not-found" };
  }
  return { kind: "unknown" };
}

function parseTeamInviteResult(status: number, body: unknown): BillingTeamInviteResult {
  if (successStatus(status)) {
    const invite = isRecord(body) ? parseTeamInvite(body.invite) : null;
    return invite === null ? { kind: "unknown" } : { kind: "ok", invite };
  }
  if (status === 401) return { kind: "unauthenticated" };
  if (status === 400 && errorMatches(body, ["invalid_request"])) return { kind: "invalid" };
  if (status === 403 && errorMatches(body, ["forbidden"])) return { kind: "forbidden" };
  if (status === 404 && errorMatches(body, ["workspace_not_found"])) {
    return { kind: "not-found" };
  }
  if (
    status === 409 &&
    errorMatches(body, [
      "member_exists",
      "invite_exists",
      "team_not_active",
      "team_full",
      "conflict"
    ])
  ) {
    return { kind: "conflict" };
  }
  if (status === 503 && unavailableResult(body)) return { kind: "unavailable" };
  return { kind: "unknown" };
}

function parseTeamPreviewResult(status: number, body: unknown): BillingTeamPreviewResult {
  if (successStatus(status)) {
    const invite = parseInvitePreview(body);
    return invite === null ? { kind: "unknown" } : { kind: "ok", invite };
  }
  if (status === 401) return { kind: "unauthenticated" };
  if (status === 400 && errorMatches(body, ["invalid_request"])) return { kind: "invalid" };
  if (status === 403 && errorMatches(body, ["email_unverified"])) {
    return { kind: "email-unverified" };
  }
  if (status === 403 && errorMatches(body, ["invite_email_mismatch", "forbidden"])) {
    return { kind: "forbidden" };
  }
  if (status === 404 && errorMatches(body, ["invite_not_found"])) {
    return { kind: "not-found" };
  }
  if (status === 410 && errorMatches(body, ["invite_expired"])) return { kind: "expired" };
  if (status === 503 && unavailableResult(body)) return { kind: "unavailable" };
  return { kind: "unknown" };
}

function parseTeamAcceptResult(status: number, body: unknown): BillingTeamAcceptResult {
  if (successStatus(status)) {
    const accepted = parseAcceptReply(body);
    return accepted === null ? { kind: "unknown" } : { kind: "ok", ...accepted };
  }
  if (status === 401) return { kind: "unauthenticated" };
  if (status === 400 && errorMatches(body, ["invalid_request"])) return { kind: "invalid" };
  if (status === 403 && errorMatches(body, ["email_unverified"])) {
    return { kind: "email-unverified" };
  }
  if (status === 403 && errorMatches(body, ["invite_email_mismatch", "forbidden"])) {
    return { kind: "forbidden" };
  }
  if (status === 404 && errorMatches(body, ["invite_not_found"])) {
    return { kind: "not-found" };
  }
  if (status === 410 && errorMatches(body, ["invite_expired"])) return { kind: "expired" };
  if (
    status === 409 &&
    errorMatches(body, ["team_not_active", "team_full", "member_exists", "conflict"])
  ) {
    return { kind: "conflict" };
  }
  if (status === 503 && unavailableResult(body)) return { kind: "unavailable" };
  return { kind: "unknown" };
}

function parseTeamAckResult(
  operation: BillingTeamAckOperation,
  status: number,
  body: unknown
): BillingTeamAckResult {
  if (successStatus(status)) {
    return isRecord(body) && body.ok === true ? { kind: "ok" } : { kind: "unknown" };
  }
  if (status === 401) return { kind: "unauthenticated" };
  if (status === 400 && errorMatches(body, ["invalid_request"])) return { kind: "invalid" };
  if (status === 403 && errorMatches(body, ["forbidden"])) return { kind: "forbidden" };
  if (status === 404 && errorMatches(body, ["workspace_not_found", "invite_not_found"])) {
    return { kind: "not-found" };
  }
  if (status === 409 && errorMatches(body, ACK_CONFLICT_CODES[operation])) {
    return { kind: "conflict" };
  }
  if (status === 503 && unavailableResult(body)) return { kind: "unavailable" };
  return { kind: "unknown" };
}

/** Allowlisted Team detail parser shared by web and native bridges. */
export function parseBillingTeamDetailBody(raw: string): BillingTeamDetail | null {
  return parseTeamDetail(parseJsonUnknown(raw));
}

export function parseBillingTeamSwitchReply(status: number, raw: string): BillingTeamSwitchResult {
  return parseTeamSwitchResult(status, parseJsonUnknown(raw));
}

export function parseBillingTeamCheckoutReply(
  status: number,
  raw: string
): BillingTeamCheckoutResult {
  return parseTeamCheckoutResult(status, parseJsonUnknown(raw));
}

export function parseBillingTeamDetailReply(status: number, raw: string): BillingTeamDetailResult {
  return parseTeamDetailResult(status, parseJsonUnknown(raw));
}

export function parseBillingTeamInviteReply(status: number, raw: string): BillingTeamInviteResult {
  return parseTeamInviteResult(status, parseJsonUnknown(raw));
}

export function parseBillingTeamPreviewReply(
  status: number,
  raw: string
): BillingTeamPreviewResult {
  return parseTeamPreviewResult(status, parseJsonUnknown(raw));
}

export function parseBillingTeamAcceptReply(status: number, raw: string): BillingTeamAcceptResult {
  return parseTeamAcceptResult(status, parseJsonUnknown(raw));
}

export function parseBillingTeamAckReply(
  operation: BillingTeamAckOperation,
  status: number,
  raw: string
): BillingTeamAckResult {
  return parseTeamAckResult(operation, status, parseJsonUnknown(raw));
}

export function createWebBillingClient(options: BillingClientOptions = {}): BillingPort {
  const fetchImpl: BillingFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function send(path: string, init: RequestInit): Promise<Response | null> {
    try {
      return await fetchImpl(path, {
        ...init,
        credentials: "include",
        cache: "no-store",
        mode: "same-origin",
        redirect: "error",
        referrerPolicy: "no-referrer"
      });
    } catch {
      return null;
    }
  }

  async function readBody(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      return null;
    }
  }

  async function postTeamJson(path: string, payload: unknown): Promise<Response | null> {
    return send(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
  }

  const team: BillingTeamPort = {
    async switchWorkspace(workspaceId: string): Promise<BillingTeamSwitchResult> {
      const id = parseBillingWorkspaceId(workspaceId);
      if (id === null) return { kind: "invalid" };
      const response = await postTeamJson(BILLING_WORKSPACES_ACTIVE_PATH, { workspaceId: id });
      if (response === null) return { kind: "network" };
      return parseTeamSwitchResult(response.status, await readBody(response));
    },

    async createCheckout(request: BillingTeamCheckoutRequest): Promise<BillingTeamCheckoutResult> {
      const safe = parseBillingTeamCheckoutRequest(request);
      if (safe === null) return { kind: "invalid" };
      const response = await postTeamJson(BILLING_TEAM_CHECKOUT_PATH, safe);
      if (response === null) return { kind: "network" };
      return parseTeamCheckoutResult(response.status, await readBody(response));
    },

    async getTeam(workspaceId: string): Promise<BillingTeamDetailResult> {
      const id = parseBillingWorkspaceId(workspaceId);
      if (id === null) return { kind: "unknown" };
      const response = await send(billingTeamPath(id), { method: "GET" });
      if (response === null) return { kind: "network" };
      return parseTeamDetailResult(response.status, await readBody(response));
    },

    async inviteMember(request: BillingTeamInviteRequest): Promise<BillingTeamInviteResult> {
      const safe = parseBillingTeamInviteRequest(request);
      if (safe === null) return { kind: "invalid" };
      const response = await postTeamJson(BILLING_TEAM_INVITES_PATH, safe);
      if (response === null) return { kind: "network" };
      return parseTeamInviteResult(response.status, await readBody(response));
    },

    async revokeInvite(request: BillingTeamRevokeInviteRequest): Promise<BillingTeamAckResult> {
      const safe = parseBillingTeamRevokeInviteRequest(request);
      if (safe === null) return { kind: "invalid" };
      const response = await postTeamJson(BILLING_TEAM_INVITES_REVOKE_PATH, safe);
      if (response === null) return { kind: "network" };
      return parseTeamAckResult("revokeInvite", response.status, await readBody(response));
    },

    async previewInvite(token: string): Promise<BillingTeamPreviewResult> {
      const safe = parseBillingInviteToken(token);
      if (safe === null) return { kind: "invalid" };
      const response = await postTeamJson(BILLING_TEAM_INVITES_PREVIEW_PATH, { token: safe });
      if (response === null) return { kind: "network" };
      return parseTeamPreviewResult(response.status, await readBody(response));
    },

    async acceptInvite(token: string): Promise<BillingTeamAcceptResult> {
      const safe = parseBillingInviteToken(token);
      if (safe === null) return { kind: "invalid" };
      const response = await postTeamJson(BILLING_TEAM_INVITES_ACCEPT_PATH, { token: safe });
      if (response === null) return { kind: "network" };
      return parseTeamAcceptResult(response.status, await readBody(response));
    },

    async updateMemberRole(request: BillingTeamMemberRoleRequest): Promise<BillingTeamAckResult> {
      const safe = parseBillingTeamMemberRoleRequest(request);
      if (safe === null) return { kind: "invalid" };
      const response = await postTeamJson(BILLING_TEAM_MEMBERS_ROLE_PATH, safe);
      if (response === null) return { kind: "network" };
      return parseTeamAckResult("updateMemberRole", response.status, await readBody(response));
    },

    async removeMember(request: BillingTeamMemberRequest): Promise<BillingTeamAckResult> {
      const safe = parseBillingTeamMemberRequest(request);
      if (safe === null) return { kind: "invalid" };
      const response = await postTeamJson(BILLING_TEAM_MEMBERS_REMOVE_PATH, safe);
      if (response === null) return { kind: "network" };
      return parseTeamAckResult("removeMember", response.status, await readBody(response));
    },

    async leaveTeam(workspaceId: string): Promise<BillingTeamAckResult> {
      const id = parseBillingWorkspaceId(workspaceId);
      if (id === null) return { kind: "invalid" };
      const response = await postTeamJson(BILLING_TEAM_LEAVE_PATH, { workspaceId: id });
      if (response === null) return { kind: "network" };
      return parseTeamAckResult("leaveTeam", response.status, await readBody(response));
    },

    async transferOwnership(request: BillingTeamMemberRequest): Promise<BillingTeamAckResult> {
      const safe = parseBillingTeamMemberRequest(request);
      if (safe === null) return { kind: "invalid" };
      const response = await postTeamJson(BILLING_TEAM_TRANSFER_PATH, safe);
      if (response === null) return { kind: "network" };
      return parseTeamAckResult("transferOwnership", response.status, await readBody(response));
    },

    async updateSeats(request: BillingTeamSeatsRequest): Promise<BillingTeamAckResult> {
      const safe = parseBillingTeamSeatsRequest(request);
      if (safe === null) return { kind: "invalid" };
      const response = await postTeamJson(BILLING_TEAM_SEATS_PATH, safe);
      if (response === null) return { kind: "network" };
      return parseTeamAckResult("updateSeats", response.status, await readBody(response));
    },

    async cancelTeam(workspaceId: string): Promise<BillingTeamAckResult> {
      const id = parseBillingWorkspaceId(workspaceId);
      if (id === null) return { kind: "invalid" };
      const response = await postTeamJson(BILLING_TEAM_CANCEL_PATH, { workspaceId: id });
      if (response === null) return { kind: "network" };
      return parseTeamAckResult("cancelTeam", response.status, await readBody(response));
    }
  };

  return {
    async getOverview(): Promise<BillingOverviewResult> {
      const response = await send(BILLING_OVERVIEW_PATH, { method: "GET" });
      if (response === null) return { kind: "network" };
      const body = await readBody(response);
      if (!response.ok) return overviewErrorKind(response.status);
      const overview = parseOverview(body);
      return overview === null ? { kind: "unknown" } : { kind: "ok", overview };
    },

    async checkout(request: BillingCheckoutRequest): Promise<BillingCheckoutResult> {
      const safe = parseBillingCheckoutRequest(request);
      if (safe === null) return { kind: "invalid" };
      const response = await send(BILLING_CHECKOUT_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(safe)
      });
      if (response === null) return { kind: "network" };
      const body = await readBody(response);
      return parseBillingCheckoutBody(response.status, body);
    },

    async openRazorpayCheckout(options: BillingRazorpayOpenOptions): Promise<boolean> {
      return openRazorpayCheckoutModal(options);
    },

    team
  };
}
