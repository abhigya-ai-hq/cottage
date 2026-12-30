import type { ReactElement, ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import type { AuthPort, AuthSession } from "@/ports/auth";
import type {
  BillingOverview,
  BillingPort,
  BillingTeamCatalog,
  BillingTeamDetail,
  BillingTeamInvitePreview,
  BillingTeamPort,
  BillingTeamSubscription
} from "@/ports/billing";
import { M1PlanPage } from "@/m1/plan/M1PlanPage";
import { TeamConsole } from "./TeamConsole";
import { TeamCreateSection } from "./TeamCreateSection";
import { TeamInvite } from "./TeamInvite";

const WORKSPACE_ID = "ws-fixture-team-1";
/** Fixture-only placeholder; not a real invite, token, or credential. */
const FIXTURE_INVITE = "fixture-invite-token-placeholder-000000000000";

const CATALOG: BillingTeamCatalog = {
  enabled: true,
  minSeats: 2,
  usageMultiplier: 20,
  prices: {
    USD: { monthlyMinor: 1000, yearlyMinor: 10000, taxIncluded: false },
    INR: {
      monthlyMinor: 118000,
      yearlyMinor: 1180000,
      baseMonthlyMinor: 100000,
      taxMonthlyMinor: 18000,
      baseYearlyMinor: 1000000,
      taxYearlyMinor: 180000,
      taxIncluded: true
    }
  }
};

function teamSubscription(
  overrides: Partial<BillingTeamSubscription> = {}
): BillingTeamSubscription {
  return {
    plan: "team",
    status: "active",
    seatCount: 5,
    billingCycle: "yearly",
    currency: "USD",
    perSeatMinor: 10000,
    amountMinor: 50000,
    baseMinor: 50000,
    taxMinor: 0,
    taxIncluded: false,
    currentPeriodEnd: "2027-01-21T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    trialEndsAt: null,
    ...overrides
  };
}

function teamDetail(
  role: "owner" | "admin" | "member",
  overrides: Partial<BillingTeamDetail> = {}
): BillingTeamDetail {
  const members: BillingTeamDetail["members"] = [
    {
      userId: "user-fixture-owner",
      email: "owner@example.test",
      name: "Maya Owner",
      role: "owner",
      joinedAt: "2026-12-01T00:00:00.000Z"
    },
    {
      userId: "user-fixture-admin",
      email: "admin@example.test",
      name: "Arjun Admin",
      role: "admin",
      joinedAt: "2026-12-02T00:00:00.000Z"
    },
    {
      userId: "user-fixture-member",
      email: "member@example.test",
      name: null,
      role: "member",
      joinedAt: "2026-12-03T00:00:00.000Z"
    }
  ];
  return {
    workspace: {
      id: WORKSPACE_ID,
      name: role === "admin" ? "Northstar Studio" : "Acme Product",
      role,
      createdAt: "2026-12-01T00:00:00.000Z"
    },
    subscription: teamSubscription(),
    members,
    invites:
      role === "member"
        ? []
        : [
            {
              id: "invite-fixture-1",
              email: "newteammate@example.test",
              role: "member",
              status: "pending",
              createdAt: "2026-12-10T00:00:00.000Z",
              expiresAt: "2026-12-17T00:00:00.000Z"
            },
            {
              id: "invite-fixture-2",
              email: "former@example.test",
              role: "admin",
              status: "revoked",
              createdAt: "2026-12-05T00:00:00.000Z",
              expiresAt: "2026-12-12T00:00:00.000Z"
            }
          ],
    seats: { purchased: 5, occupied: 3, pendingInvites: 1, available: 1 },
    ...overrides
  };
}

function teamPort(detail: BillingTeamDetail): BillingTeamPort {
  return {
    async switchWorkspace(id) {
      return { kind: "ok", activeWorkspaceId: id };
    },
    async createCheckout() {
      return { kind: "team-unavailable" };
    },
    async getTeam() {
      return { kind: "ok", detail };
    },
    async inviteMember() {
      return { kind: "ok", invite: detail.invites[0]! };
    },
    async revokeInvite() {
      return { kind: "ok" };
    },
    async previewInvite() {
      return {
        kind: "ok",
        invite: {
          workspaceId: WORKSPACE_ID,
          workspaceName: "Acme Product",
          role: "member",
          expiresAt: "2027-01-15T00:00:00.000Z"
        }
      };
    },
    async acceptInvite() {
      return { kind: "ok", workspaceId: WORKSPACE_ID, role: "member" };
    },
    async updateMemberRole() {
      return { kind: "ok" };
    },
    async removeMember() {
      return { kind: "ok" };
    },
    async leaveTeam() {
      return { kind: "ok" };
    },
    async transferOwnership() {
      return { kind: "ok" };
    },
    async updateSeats() {
      return { kind: "ok" };
    },
    async cancelTeam() {
      return { kind: "ok" };
    }
  };
}

function teamOverview(activeWorkspaceId = "personal"): BillingOverview {
  return {
    plan: "free",
    subscription: null,
    usage: { state: "normal", resetsAt: null },
    plans: [
      {
        id: "free",
        name: "Free",
        tagline: "Try Cottage",
        models: ["GPT-OSS"],
        usageMultiplier: 1,
        prices: null
      },
      {
        id: "pro",
        name: "Pro",
        tagline: "For everyday work",
        models: ["GPT-OSS", "DeepSeek V4.1 Flash"],
        usageMultiplier: 20,
        prices: {
          USD: { monthlyMinor: 2900, yearlyMinor: 29900, taxIncluded: false },
          INR: {
            monthlyMinor: 353900,
            yearlyMinor: 3539900,
            baseMonthlyMinor: 299900,
            taxMonthlyMinor: 54000,
            baseYearlyMinor: 2999900,
            taxYearlyMinor: 540000,
            taxIncluded: true
          }
        }
      }
    ],
    canPurchase: true,
    manageProvider: null,
    manageUrl: null,
    activeWorkspaceId,
    workspaces: [
      {
        id: "personal",
        kind: "personal",
        name: "Personal",
        role: null,
        seatCount: null,
        active: activeWorkspaceId === "personal"
      },
      {
        id: WORKSPACE_ID,
        kind: "team",
        name: "Acme Product",
        role: "owner",
        seatCount: 5,
        active: activeWorkspaceId === WORKSPACE_ID
      }
    ],
    team: CATALOG
  };
}

function teamBilling(detail = teamDetail("owner")): BillingPort {
  return {
    async getOverview() {
      return { kind: "ok", overview: teamOverview() };
    },
    async checkout() {
      return { kind: "unavailable" };
    },
    team: teamPort(detail)
  };
}

const SESSION: AuthSession = {
  userId: "user-fixture-invitee",
  entitled: true,
  email: "invitee@example.test"
};

function storyAuth(session: AuthSession | null): AuthPort {
  return {
    async getSession() {
      return session;
    },
    async mintToken() {
      throw new Error("Storybook fixture does not mint tokens");
    },
    async signIn() {},
    async signUp() {
      return { sessionCreated: true };
    },
    async sendVerificationEmail() {},
    async signOut() {}
  };
}

function previewTeam(
  preview:
    | { readonly kind: "ok"; readonly invite: BillingTeamInvitePreview }
    | { readonly kind: string }
    | null,
  acceptKind: "ok" | "conflict" = "ok"
): BillingTeamPort {
  const base = teamPort(teamDetail("owner"));
  return {
    ...base,
    async switchWorkspace(id) {
      return { kind: "ok", activeWorkspaceId: id };
    },
    async previewInvite() {
      return preview === null
        ? {
            kind: "ok",
            invite: {
              workspaceId: WORKSPACE_ID,
              workspaceName: "Acme Product",
              role: "member",
              expiresAt: "2027-01-15T00:00:00.000Z"
            }
          }
        : (preview as Awaited<ReturnType<BillingTeamPort["previewInvite"]>>);
    },
    async acceptInvite() {
      return acceptKind === "ok"
        ? { kind: "ok", workspaceId: WORKSPACE_ID, role: "member" }
        : { kind: "conflict" };
    }
  };
}

function frame(children: ReactNode): ReactElement {
  return (
    <div data-m1-app className="flex h-dvh min-h-dvh w-full bg-m1-canvas text-m1-ink">
      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-m1-canvas">
        <div className="mx-auto flex w-full max-w-[960px] flex-col gap-6 px-4 py-6 md:px-6">
          {children}
        </div>
      </main>
    </div>
  );
}

const meta = {
  title: "M1/Team",
  parameters: { layout: "fullscreen" }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const CreateTeamWeb: Story = {
  render: () =>
    frame(
      <TeamCreateSection
        billing={teamBilling()}
        overview={teamOverview()}
        defaultCurrency="USD"
        onRefresh={async () => null}
      />
    )
};

export const PlanWithTeam: Story = {
  render: () => (
    <div data-m1-app className="flex h-dvh min-h-dvh w-full bg-m1-canvas text-m1-ink">
      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-m1-canvas">
        <M1PlanPage billing={teamBilling()} initialCurrency="USD" onBack={() => {}} />
      </main>
    </div>
  )
};

export const PlanMobileTeam: Story = {
  render: () => (
    <div data-m1-app className="flex h-dvh min-h-dvh w-full bg-m1-canvas text-m1-ink">
      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-m1-canvas">
        <M1PlanPage
          billing={teamBilling()}
          storePlatform="ios"
          initialCurrency="USD"
          onBack={() => {}}
        />
      </main>
    </div>
  )
};

export const ConsoleOwner: Story = {
  render: () =>
    frame(<TeamConsole team={teamPort(teamDetail("owner"))} workspaceId={WORKSPACE_ID} />)
};

export const ConsoleAdmin: Story = {
  render: () =>
    frame(<TeamConsole team={teamPort(teamDetail("admin"))} workspaceId={WORKSPACE_ID} />)
};

export const ConsoleMember: Story = {
  render: () =>
    frame(<TeamConsole team={teamPort(teamDetail("member"))} workspaceId={WORKSPACE_ID} />)
};

export const ConsoleMobileOwner: Story = {
  render: () =>
    frame(
      <TeamConsole
        team={teamPort(teamDetail("owner"))}
        workspaceId={WORKSPACE_ID}
        storePlatform="ios"
      />
    )
};

export const InvitePreview: Story = {
  render: () => (
    <TeamInvite
      auth={storyAuth(SESSION)}
      team={previewTeam(null)}
      initialToken={FIXTURE_INVITE}
      navigate={() => {}}
    />
  )
};

export const InviteUnverified: Story = {
  render: () => (
    <TeamInvite
      auth={storyAuth(SESSION)}
      team={previewTeam({ kind: "email-unverified" })}
      initialToken={FIXTURE_INVITE}
    />
  )
};

export const InviteDifferentEmail: Story = {
  render: () => (
    <TeamInvite
      auth={storyAuth(SESSION)}
      team={previewTeam({ kind: "forbidden" })}
      initialToken={FIXTURE_INVITE}
    />
  )
};

export const InviteExpired: Story = {
  render: () => (
    <TeamInvite
      auth={storyAuth(SESSION)}
      team={previewTeam({ kind: "expired" })}
      initialToken={FIXTURE_INVITE}
    />
  )
};

export const InviteSignedOut: Story = {
  render: () => (
    <TeamInvite auth={storyAuth(null)} team={previewTeam(null)} initialToken={FIXTURE_INVITE} />
  )
};
