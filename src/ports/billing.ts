/**
 * Billing port: the Plan tab reads the account's plan, usage, and public price
 * list, and asks the server for a checkout URL. All amounts are minor units and
 * all plans, prices, and model lists come from the server; the client never
 * holds a second price table.
 */

export type BillingPlanId = "free" | "pro" | "max" | "ultra";
export type BillingPaidPlanId = Exclude<BillingPlanId, "free">;
export type BillingCycle = "monthly" | "yearly";
export type BillingCurrency = "USD" | "INR";
export type BillingSubscriptionStatus = "trialing" | "active" | "past_due" | "canceled" | "expired";
export type BillingChannel = "razorpay" | "google_play" | "app_store";
export type BillingUsageState = "normal" | "low" | "exhausted";

export interface BillingCurrencyPrice {
  readonly monthlyMinor: number;
  readonly yearlyMinor: number;
  readonly taxIncluded: boolean;
  readonly baseMonthlyMinor?: number;
  readonly taxMonthlyMinor?: number;
  readonly baseYearlyMinor?: number;
  readonly taxYearlyMinor?: number;
}

export interface BillingPlanPrices {
  readonly USD: BillingCurrencyPrice;
  readonly INR: BillingCurrencyPrice;
}

export interface BillingPlan {
  readonly id: BillingPlanId;
  readonly name: string;
  readonly tagline: string;
  readonly models: readonly string[];
  /** Monthly allowance relative to Free, when the server publishes it. */
  readonly usageMultiplier?: number;
  readonly prices: BillingPlanPrices | null;
}

export interface BillingSubscription {
  readonly plan: BillingPaidPlanId;
  readonly status: BillingSubscriptionStatus;
  readonly billingCycle: BillingCycle;
  readonly currency: BillingCurrency;
  readonly amountMinor: number;
  readonly baseMinor: number;
  readonly taxMinor: number;
  readonly taxIncluded: boolean;
  readonly currentPeriodEnd: string;
  readonly cancelAtPeriodEnd: boolean;
  readonly channel: BillingChannel;
  readonly trialEndsAt: string | null;
}

export interface BillingUsage {
  readonly state: BillingUsageState;
  readonly resetsAt: string | null;
}

export type BillingWorkspaceRole = "owner" | "admin" | "member";
export type BillingWorkspaceKind = "personal" | "team";

export interface BillingWorkspaceSummary {
  readonly id: string;
  readonly kind: BillingWorkspaceKind;
  readonly name: string;
  readonly role: BillingWorkspaceRole | null;
  readonly seatCount: number | null;
  readonly active: boolean;
}

export interface BillingTeamCatalog {
  readonly enabled: true;
  readonly minSeats: number;
  readonly usageMultiplier: number;
  readonly prices: BillingPlanPrices;
}

export type BillingEntitlementSource = "team" | "paid" | "trial" | "reward" | "free";

export interface BillingUsageComponent {
  readonly source: BillingEntitlementSource;
  readonly plan: BillingPlanId;
  readonly state: BillingUsageState;
  readonly resetsAt: string;
}

export type BillingTrialStatus =
  | "available"
  | "pending"
  | "active"
  | "converted"
  | "canceled"
  | "expired"
  | "ineligible"
  | "review";

export interface BillingTrialSummary {
  readonly status: BillingTrialStatus;
  readonly eligible: boolean;
  readonly days: number;
  readonly plan: "pro";
  readonly consentVersion: string;
  readonly endsAt?: string;
  readonly firstChargeAt?: string;
  readonly accessEndsAt?: string;
}

export type BillingRewardStatus = "banked" | "active" | "expired" | "reversed" | "review";

export interface BillingRewardSummary {
  readonly id: string;
  readonly days: number;
  readonly originalDays: number;
  readonly status: BillingRewardStatus;
  readonly startsAt?: string;
  readonly endsAt?: string;
  readonly expiresAt?: string;
}

export interface BillingReferralSummary {
  readonly enabled: boolean;
  readonly canClaim: boolean;
  readonly code?: string;
  readonly sharePath?: string;
  readonly rewards: readonly BillingRewardSummary[];
  readonly rewardDays: {
    readonly pro: number;
    readonly max: number;
    readonly ultra: number;
  };
}

export type BillingNoticeKind =
  | "trial_charge_soon"
  | "reward_activated"
  | "reward_expiring"
  | "reward_reversed"
  | "payment_failed";

export interface BillingNotice {
  readonly id: string;
  readonly kind: BillingNoticeKind;
  readonly dueAt?: string;
}

export interface BillingCapabilities {
  readonly trial: {
    readonly web: boolean;
    readonly desktop: boolean;
    readonly phone: boolean;
  };
  readonly referralAcquisition: boolean;
}

export interface BillingPendingCheckout {
  readonly status: "pending";
  readonly url?: string;
  readonly expiresAt?: string;
}

export interface BillingStoreOffer {
  readonly productId: string;
  readonly eligibleForTrial: boolean;
  readonly localizedPrice: string;
  readonly localizedPeriod: string;
  readonly title?: string;
}

export interface BillingOverview {
  readonly plan: BillingPlanId;
  readonly subscription: BillingSubscription | null;
  readonly usage: BillingUsage;
  readonly plans: readonly BillingPlan[];
  readonly canPurchase: boolean;
  readonly manageProvider: BillingChannel | null;
  readonly manageUrl: string | null;
  readonly activeWorkspaceId?: string;
  readonly workspaces?: readonly BillingWorkspaceSummary[];
  readonly team?: BillingTeamCatalog | null;
  readonly billedPlan?: BillingPaidPlanId;
  readonly entitlementSource?: BillingEntitlementSource;
  readonly components?: readonly BillingUsageComponent[];
  readonly trial?: BillingTrialSummary;
  readonly referral?: BillingReferralSummary;
  readonly notices?: readonly BillingNotice[];
  readonly capabilities?: BillingCapabilities;
  readonly pendingCheckout?: BillingPendingCheckout;
  readonly supportUrl?: string | null;
}

export interface BillingCheckoutRequest {
  readonly plan: BillingPaidPlanId;
  readonly cycle: BillingCycle;
  readonly currency: BillingCurrency;
  readonly offerId?: "pro_monthly_trial";
  readonly trialConsentVersion?: string;
}

export type BillingOverviewResult =
  | { readonly kind: "ok"; readonly overview: BillingOverview }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "network" }
  | { readonly kind: "unknown" };

export interface BillingRazorpayCheckout {
  readonly keyId: string;
  readonly subscriptionId: string;
}

export type BillingCheckoutResult =
  | {
      readonly kind: "ok";
      readonly checkoutUrl: string;
      readonly razorpay?: BillingRazorpayCheckout;
    }
  | { readonly kind: "already-subscribed" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "invalid" }
  | { readonly kind: "network" }
  | { readonly kind: "unknown" };

export interface BillingPurchaseRequest {
  readonly plan: BillingPaidPlanId;
  readonly cycle: BillingCycle;
}

export type BillingPurchaseResult =
  | { readonly kind: "ok" }
  | { readonly kind: "pending" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "already-subscribed" }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "invalid" }
  | { readonly kind: "network" }
  | { readonly kind: "unknown" };

export type BillingCancelResult =
  | { readonly kind: "ok"; readonly status: "pending" | "canceled" }
  | { readonly kind: "use-store-management" }
  | { readonly kind: "invalid" }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "network" }
  | { readonly kind: "unknown" };

export type BillingClaimReferralResult =
  | { readonly kind: "applied" }
  | { readonly kind: "not_applied" }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "unavailable" };

export type BillingReferralResult =
  | { readonly kind: "ok"; readonly referral: BillingReferralSummary }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "network" }
  | { readonly kind: "unknown" };

export type BillingRotateReferralResult =
  | {
      readonly kind: "ok";
      readonly code: string;
      readonly sharePath?: string;
      readonly referral?: BillingReferralSummary;
    }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "network" }
  | { readonly kind: "unknown" };

export interface BillingRazorpayOpenOptions {
  readonly keyId: string;
  readonly subscriptionId: string;
  readonly description: string;
  readonly onSuccess: () => void;
  readonly onDismiss: () => void;
}

export type BillingTeamSubscriptionStatus =
  | "pending"
  | "trialing"
  | "active"
  | "past_due"
  | "canceled"
  | "expired";

export type BillingTeamInviteRole = "admin" | "member";
export type BillingTeamInviteStatus = "pending" | "revoked" | "expired" | "accepted";

export interface BillingTeamWorkspace {
  readonly id: string;
  readonly name: string;
  readonly role: BillingWorkspaceRole;
  readonly createdAt: string;
}

export interface BillingTeamSubscription {
  readonly plan: "team";
  readonly status: BillingTeamSubscriptionStatus;
  readonly seatCount: number;
  readonly billingCycle: BillingCycle;
  readonly currency: BillingCurrency;
  readonly perSeatMinor: number;
  readonly amountMinor: number;
  readonly baseMinor: number;
  readonly taxMinor: number;
  readonly taxIncluded: boolean;
  readonly currentPeriodEnd: string;
  readonly cancelAtPeriodEnd: boolean;
  readonly trialEndsAt: string | null;
}

export interface BillingTeamMember {
  readonly userId: string;
  readonly email: string;
  readonly name: string | null;
  readonly role: BillingWorkspaceRole;
  readonly joinedAt: string;
}

export interface BillingTeamInvite {
  readonly id: string;
  readonly email: string;
  readonly role: BillingTeamInviteRole;
  readonly status: BillingTeamInviteStatus;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface BillingTeamSeats {
  readonly purchased: number;
  readonly occupied: number;
  readonly pendingInvites: number;
  readonly available: number;
}

export interface BillingTeamDetail {
  readonly workspace: BillingTeamWorkspace;
  readonly subscription: BillingTeamSubscription | null;
  readonly members: readonly BillingTeamMember[];
  readonly invites: readonly BillingTeamInvite[];
  readonly seats: BillingTeamSeats;
}

export interface BillingTeamInvitePreview {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly role: BillingTeamInviteRole;
  readonly expiresAt: string;
}

export interface BillingTeamCheckoutRequest {
  readonly name: string;
  readonly seats: number;
  readonly billingCycle: BillingCycle;
  readonly currency: BillingCurrency;
}

export interface BillingTeamInviteRequest {
  readonly workspaceId: string;
  readonly email: string;
  readonly role: BillingTeamInviteRole;
}

export interface BillingTeamRevokeInviteRequest {
  readonly workspaceId: string;
  readonly inviteId: string;
}

export interface BillingTeamMemberRoleRequest {
  readonly workspaceId: string;
  readonly userId: string;
  readonly role: BillingTeamInviteRole;
}

export interface BillingTeamMemberRequest {
  readonly workspaceId: string;
  readonly userId: string;
}

export interface BillingTeamSeatsRequest {
  readonly workspaceId: string;
  readonly seats: number;
}

export type BillingTeamSwitchResult =
  | { readonly kind: "ok"; readonly activeWorkspaceId: string }
  | { readonly kind: "invalid" }
  | { readonly kind: "not-found" }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "network" }
  | { readonly kind: "unknown" };

export type BillingTeamCheckoutResult =
  | {
      readonly kind: "ok";
      readonly workspaceId: string;
      readonly checkoutUrl: string;
      readonly razorpay?: BillingRazorpayCheckout;
    }
  | { readonly kind: "invalid" }
  | { readonly kind: "team-unavailable" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "already-subscribed" }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "network" }
  | { readonly kind: "unknown" };

export type BillingTeamDetailResult =
  | { readonly kind: "ok"; readonly detail: BillingTeamDetail }
  | { readonly kind: "not-found" }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "network" }
  | { readonly kind: "unknown" };

export type BillingTeamInviteResult =
  | { readonly kind: "ok"; readonly invite: BillingTeamInvite }
  | { readonly kind: "invalid" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "not-found" }
  | { readonly kind: "conflict" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "network" }
  | { readonly kind: "unknown" };

export type BillingTeamPreviewResult =
  | { readonly kind: "ok"; readonly invite: BillingTeamInvitePreview }
  | { readonly kind: "invalid" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "not-found" }
  | { readonly kind: "expired" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "email-unverified" }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "network" }
  | { readonly kind: "unknown" };

export type BillingTeamAcceptResult =
  | {
      readonly kind: "ok";
      readonly workspaceId: string;
      readonly role: BillingTeamInviteRole;
    }
  | { readonly kind: "invalid" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "not-found" }
  | { readonly kind: "expired" }
  | { readonly kind: "conflict" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "email-unverified" }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "network" }
  | { readonly kind: "unknown" };

export type BillingTeamAckResult =
  | { readonly kind: "ok" }
  | { readonly kind: "invalid" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "not-found" }
  | { readonly kind: "conflict" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "network" }
  | { readonly kind: "unknown" };

export interface BillingTeamPort {
  switchWorkspace(workspaceId: string): Promise<BillingTeamSwitchResult>;
  createCheckout(request: BillingTeamCheckoutRequest): Promise<BillingTeamCheckoutResult>;
  getTeam(workspaceId: string): Promise<BillingTeamDetailResult>;
  inviteMember(request: BillingTeamInviteRequest): Promise<BillingTeamInviteResult>;
  revokeInvite(request: BillingTeamRevokeInviteRequest): Promise<BillingTeamAckResult>;
  previewInvite(token: string): Promise<BillingTeamPreviewResult>;
  acceptInvite(token: string): Promise<BillingTeamAcceptResult>;
  updateMemberRole(request: BillingTeamMemberRoleRequest): Promise<BillingTeamAckResult>;
  removeMember(request: BillingTeamMemberRequest): Promise<BillingTeamAckResult>;
  leaveTeam(workspaceId: string): Promise<BillingTeamAckResult>;
  transferOwnership(request: BillingTeamMemberRequest): Promise<BillingTeamAckResult>;
  updateSeats(request: BillingTeamSeatsRequest): Promise<BillingTeamAckResult>;
  cancelTeam(workspaceId: string): Promise<BillingTeamAckResult>;
}

export interface BillingPort {
  getOverview(): Promise<BillingOverviewResult>;
  checkout(request: BillingCheckoutRequest): Promise<BillingCheckoutResult>;
  /**
   * True when checkout opens outside the webview (desktop system browser).
   * The page must open checkout through `openRazorpayCheckout` and must never
   * navigate the webview to `checkoutUrl`. The browser callback is only a
   * navigation signal; the webhook grants access.
   */
  readonly externalCheckout?: boolean;
  /**
   * Opens Razorpay Standard Checkout in-page so the reader can return to the
   * plan page. Returns false when the checkout script or modal is unavailable.
   * The browser callback is only a navigation signal; the webhook grants access.
   */
  openRazorpayCheckout?(options: BillingRazorpayOpenOptions): Promise<boolean>;
  purchase?(request: BillingPurchaseRequest): Promise<BillingPurchaseResult>;
  cancelSubscription?(): Promise<BillingCancelResult>;
  claimReferral?(code: string): Promise<BillingClaimReferralResult>;
  getReferral?(): Promise<BillingReferralResult>;
  rotateReferralCode?(): Promise<BillingRotateReferralResult>;
  getStoreOffer?(plan: BillingPaidPlanId, cycle: BillingCycle): Promise<BillingStoreOffer | null>;
  team?: BillingTeamPort;
}
