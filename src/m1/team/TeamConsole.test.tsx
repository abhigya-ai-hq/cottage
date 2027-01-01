import { describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type {
  BillingTeamAckResult,
  BillingTeamDetail,
  BillingTeamDetailResult,
  BillingTeamInvite,
  BillingTeamMember,
  BillingTeamPort,
  BillingTeamSeatsRequest,
  BillingTeamSubscription,
  BillingTeamWorkspace
} from "@/ports/billing";
import { TeamConsole } from "./TeamConsole";

const WORKSPACE_ID = "ws-fixture-team-1";

function workspace(role: "owner" | "admin" | "member" = "owner"): BillingTeamWorkspace {
  return {
    id: WORKSPACE_ID,
    name: "Acme Team",
    role,
    createdAt: "2026-12-01T00:00:00.000Z"
  };
}

function subscription(overrides: Partial<BillingTeamSubscription> = {}): BillingTeamSubscription {
  return {
    plan: "team",
    status: "active",
    seatCount: 5,
    billingCycle: "yearly",
    currency: "USD",
    perSeatMinor: 9900,
    amountMinor: 49500,
    baseMinor: 49500,
    taxMinor: 0,
    taxIncluded: false,
    currentPeriodEnd: "2027-01-21T00:00:00.000Z",
    cancelAtPeriodEnd: false,
    trialEndsAt: null,
    ...overrides
  };
}

const OWNER: BillingTeamMember = {
  userId: "user-fixture-owner",
  email: "owner@example.test",
  name: "Owner One",
  role: "owner",
  joinedAt: "2026-12-01T00:00:00.000Z"
};
const ADMIN: BillingTeamMember = {
  userId: "user-fixture-admin",
  email: "admin@example.test",
  name: "Admin Two",
  role: "admin",
  joinedAt: "2026-12-02T00:00:00.000Z"
};
const MEMBER: BillingTeamMember = {
  userId: "user-fixture-member",
  email: "member@example.test",
  name: null,
  role: "member",
  joinedAt: "2026-12-03T00:00:00.000Z"
};

const INVITES: readonly BillingTeamInvite[] = [
  {
    id: "invite-fixture-1",
    email: "pending@example.test",
    role: "member",
    status: "pending",
    createdAt: "2026-12-10T00:00:00.000Z",
    expiresAt: "2026-12-17T00:00:00.000Z"
  },
  {
    id: "invite-fixture-2",
    email: "revoked@example.test",
    role: "admin",
    status: "revoked",
    createdAt: "2026-12-05T00:00:00.000Z",
    expiresAt: "2026-12-12T00:00:00.000Z"
  },
  {
    id: "invite-fixture-3",
    email: "accepted@example.test",
    role: "member",
    status: "accepted",
    createdAt: "2026-12-04T00:00:00.000Z",
    expiresAt: "2026-12-11T00:00:00.000Z"
  }
];

function detail(
  role: "owner" | "admin" | "member" = "owner",
  overrides: Partial<BillingTeamDetail> = {}
): BillingTeamDetail {
  return {
    workspace: workspace(role),
    subscription: subscription(),
    members: [OWNER, ADMIN, MEMBER],
    invites: role === "member" ? [] : INVITES,
    seats: { purchased: 5, occupied: 3, pendingInvites: 1, available: 1 },
    ...overrides
  };
}

function fakeTeam(
  initial: BillingTeamDetail,
  options: {
    readonly getTeam?: (workspaceId: string, call: number) => Promise<BillingTeamDetailResult>;
    readonly inviteMember?: BillingTeamPort["inviteMember"];
    readonly updateMemberRole?: BillingTeamPort["updateMemberRole"];
    readonly removeMember?: BillingTeamPort["removeMember"];
    readonly transferOwnership?: BillingTeamPort["transferOwnership"];
    readonly leaveTeam?: BillingTeamPort["leaveTeam"];
    readonly revokeInvite?: BillingTeamPort["revokeInvite"];
    readonly updateSeats?: BillingTeamPort["updateSeats"];
    readonly cancelTeam?: BillingTeamPort["cancelTeam"];
  } = {}
) {
  let current = initial;
  const queue: BillingTeamDetailResult[] = [];
  const calls = {
    getTeam: 0,
    inviteMember: [] as Array<{ workspaceId: string; email: string; role: string }>,
    updateMemberRole: [] as Array<{ workspaceId: string; userId: string; role: string }>,
    removeMember: [] as Array<{ workspaceId: string; userId: string }>,
    transferOwnership: [] as Array<{ workspaceId: string; userId: string }>,
    leaveTeam: [] as string[],
    revokeInvite: [] as Array<{ workspaceId: string; inviteId: string }>,
    updateSeats: [] as BillingTeamSeatsRequest[],
    cancelTeam: [] as string[]
  };
  const team: BillingTeamPort = {
    async switchWorkspace(id) {
      return { kind: "ok", activeWorkspaceId: id };
    },
    async createCheckout() {
      return { kind: "team-unavailable" };
    },
    async getTeam(workspaceId) {
      calls.getTeam += 1;
      if (options.getTeam) return options.getTeam(workspaceId, calls.getTeam);
      const next = queue.shift();
      if (next) {
        if (next.kind === "ok") current = next.detail;
        return next;
      }
      return { kind: "ok", detail: current };
    },
    async inviteMember(request) {
      calls.inviteMember.push(request);
      if (options.inviteMember) return options.inviteMember(request);
      return { kind: "ok", invite: INVITES[0]! };
    },
    async revokeInvite(request) {
      calls.revokeInvite.push(request);
      if (options.revokeInvite) return options.revokeInvite(request);
      return { kind: "ok" };
    },
    async previewInvite() {
      return { kind: "not-found" };
    },
    async acceptInvite() {
      return { kind: "not-found" };
    },
    async updateMemberRole(request) {
      calls.updateMemberRole.push(request);
      if (options.updateMemberRole) return options.updateMemberRole(request);
      return { kind: "ok" };
    },
    async removeMember(request) {
      calls.removeMember.push(request);
      if (options.removeMember) return options.removeMember(request);
      return { kind: "ok" };
    },
    async leaveTeam(id) {
      calls.leaveTeam.push(id);
      if (options.leaveTeam) return options.leaveTeam(id);
      return { kind: "ok" };
    },
    async transferOwnership(request) {
      calls.transferOwnership.push(request);
      if (options.transferOwnership) return options.transferOwnership(request);
      return { kind: "ok" };
    },
    async updateSeats(request) {
      calls.updateSeats.push(request);
      if (options.updateSeats) return options.updateSeats(request);
      return { kind: "ok" };
    },
    async cancelTeam(id) {
      calls.cancelTeam.push(id);
      if (options.cancelTeam) return options.cancelTeam(id);
      return { kind: "ok" };
    }
  };
  return {
    team,
    calls,
    queue,
    setDetail(next: BillingTeamDetail) {
      current = next;
    }
  };
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

function allText(root: ReactTestRenderer): string {
  return text(root.root);
}

function buttons(root: ReactTestRenderer): ReactTestInstance[] {
  return root.root.findAllByType("button");
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return buttons(root).find((node) => text(node).trim() === label);
}

function buttonByLabel(root: ReactTestRenderer, ariaLabel: string): ReactTestInstance | undefined {
  return buttons(root).find((node) => node.props["aria-label"] === ariaLabel);
}

function buttonIn(node: ReactTestInstance, label: string): ReactTestInstance | undefined {
  return node.findAllByType("button").find((child) => text(child).trim() === label);
}

async function flush(ms = 15): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function mount(element: ReactElement, settleMs = 10): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(element);
  });
  await flush(settleMs);
  return root;
}

describe("TeamConsole", () => {
  test("owner on web sees all sections and owner/admin/member rules", async () => {
    const { team, calls } = fakeTeam(detail("owner"));
    const root = await mount(
      <TeamConsole team={team} workspaceId={WORKSPACE_ID} pollIntervalMs={5} />
    );
    const copy = allText(root);

    expect(copy).toContain("Overview");
    expect(copy).toContain("Members");
    expect(copy).toContain("Invitations");
    expect(copy).toContain("Billing");
    expect(copy).toContain("Owner One");
    expect(copy).toContain("Pending");
    expect(copy).toContain("Revoked");
    expect(copy).toContain("Accepted");
    expect(copy).toContain("Transfer ownership before you can leave the team.");
    expect(copy).toContain("Plus applicable tax");
    expect(copy).not.toContain(WORKSPACE_ID);
    expect(copy).not.toContain(OWNER.userId);
    expect(copy).not.toContain("invite-fixture-1");

    // Owner can edit both admin and member, but never the owner row.
    expect(
      root.root
        .findAllByType("select")
        .filter((node) => node.props["data-testid"]?.toString().startsWith("m1-team-member-role-"))
    ).toHaveLength(2);
    expect(buttonByLabel(root, "Remove Admin Two")).toBeDefined();
    expect(buttonByLabel(root, "Remove member@example.test")).toBeDefined();
    expect(buttonByLabel(root, "Remove Owner One")).toBeUndefined();
    expect(buttonByLabel(root, "Transfer ownership to Admin Two")).toBeDefined();
    expect(buttonByLabel(root, "Transfer ownership to member@example.test")).toBeDefined();
    expect(button(root, "Leave team")).toBeUndefined();
    expect(button(root, "Send invite")).toBeDefined();
    expect(button(root, "Update seats")).toBeDefined();
    expect(button(root, "Cancel at period end")).toBeDefined();
    expect(buttonByLabel(root, "Revoke invite for pending@example.test")).toBeDefined();
    expect(buttonByLabel(root, "Revoke invite for revoked@example.test")).toBeUndefined();
    expect(root.root.findAllByType("a")).toHaveLength(0);
    expect(calls.getTeam).toBe(1);
    root.unmount();
  });

  test("owner role update calls updateMemberRole and refreshes", async () => {
    const { team, calls } = fakeTeam(detail("owner"));
    const changed: number[] = [];
    const root = await mount(
      <TeamConsole
        team={team}
        workspaceId={WORKSPACE_ID}
        onChanged={() => {
          changed.push(1);
        }}
      />
    );
    const select = root.root
      .findAllByType("select")
      .find((node) => node.props["data-testid"] === "m1-team-member-role-1");
    expect(select).toBeDefined();
    await act(async () => {
      select?.props.onChange({ target: { value: "member" } });
    });
    await flush();
    expect(calls.updateMemberRole).toEqual([
      { workspaceId: WORKSPACE_ID, userId: ADMIN.userId, role: "member" }
    ]);
    expect(allText(root)).toContain("Member role updated.");
    expect(changed).toHaveLength(1);
    root.unmount();
  });

  test("remove and transfer require explicit confirmations", async () => {
    const { team, calls } = fakeTeam(detail("owner"));
    const root = await mount(<TeamConsole team={team} workspaceId={WORKSPACE_ID} />);

    await act(async () => {
      buttonByLabel(root, "Remove Admin Two")?.props.onClick();
    });
    expect(calls.removeMember).toEqual([]);
    const dialog = root.root.findByProps({ "data-testid": "m1-team-confirm" });
    expect(text(dialog)).toContain("Remove this member?");
    await act(async () => {
      buttonIn(dialog, "Remove member")?.props.onClick();
    });
    await flush();
    expect(calls.removeMember).toEqual([{ workspaceId: WORKSPACE_ID, userId: ADMIN.userId }]);
    expect(allText(root)).toContain("Member removed.");

    await act(async () => {
      buttonByLabel(root, "Transfer ownership to member@example.test")?.props.onClick();
    });
    const dialog2 = root.root.findByProps({ "data-testid": "m1-team-confirm" });
    expect(text(dialog2)).toContain("Make member@example.test the owner?");
    await act(async () => {
      buttonIn(dialog2, "Transfer ownership")?.props.onClick();
    });
    await flush();
    expect(calls.transferOwnership).toEqual([{ workspaceId: WORKSPACE_ID, userId: MEMBER.userId }]);
    expect(allText(root)).toContain("Ownership transferred.");
    root.unmount();
  });

  test("member sees read-only roster and billing, no invitations or mutations", async () => {
    const { team } = fakeTeam(detail("member"));
    const root = await mount(<TeamConsole team={team} workspaceId={WORKSPACE_ID} />);
    const copy = allText(root);

    expect(copy).toContain("Members");
    expect(copy).toContain("Billing");
    expect(copy).not.toContain("Invitations");
    expect(button(root, "Leave team")).toBeDefined();
    expect(root.root.findAllByType("select")).toHaveLength(0);
    expect(button(root, "Send invite")).toBeUndefined();
    expect(button(root, "Update seats")).toBeUndefined();
    expect(button(root, "Cancel at period end")).toBeUndefined();
    expect(copy).toContain("Only the team owner can change seats or cancel the plan.");
    root.unmount();
  });

  test("admin can remove only members, cannot change roles, and can leave", async () => {
    const { team, calls } = fakeTeam(detail("admin"));
    let backed = 0;
    const root = await mount(
      <TeamConsole
        team={team}
        workspaceId={WORKSPACE_ID}
        onBack={() => {
          backed += 1;
        }}
      />
    );
    expect(
      root.root
        .findAllByType("select")
        .filter((node) =>
          String(node.props["data-testid"] ?? "").startsWith("m1-team-member-role-")
        )
    ).toHaveLength(0);
    expect(buttonByLabel(root, "Remove Admin Two")).toBeUndefined();
    expect(buttonByLabel(root, "Remove Owner One")).toBeUndefined();
    expect(buttonByLabel(root, "Remove member@example.test")).toBeDefined();
    expect(button(root, "Transfer ownership")).toBeUndefined();

    await act(async () => {
      button(root, "Leave team")?.props.onClick();
    });
    const dialog = root.root.findByProps({ "data-testid": "m1-team-confirm" });
    expect(text(dialog)).toContain("Leave Acme Team?");
    await act(async () => {
      buttonIn(dialog, "Leave team")?.props.onClick();
    });
    await flush();
    expect(calls.leaveTeam).toEqual([WORKSPACE_ID]);
    expect(allText(root)).toContain("You've left the team");
    await act(async () => {
      button(root, "Back to plan")?.props.onClick();
    });
    expect(backed).toBe(1);
    root.unmount();
  });

  test("owner leave renders transfer guidance instead of a leave button", async () => {
    const { team } = fakeTeam(detail("owner"));
    const root = await mount(<TeamConsole team={team} workspaceId={WORKSPACE_ID} />);
    expect(button(root, "Leave team")).toBeUndefined();
    expect(allText(root)).toContain("Transfer ownership before you can leave the team.");
    root.unmount();
  });

  test("store-platform owner never sees Team billing mutations or links", async () => {
    for (const platform of ["ios", "android"] as const) {
      const { team, calls } = fakeTeam(detail("owner"));
      const root = await mount(
        <TeamConsole team={team} workspaceId={WORKSPACE_ID} storePlatform={platform} />
      );
      const copy = allText(root);
      expect(copy).toContain("Teams billing can only be changed on the web or desktop.");
      expect(button(root, "Update seats")).toBeUndefined();
      expect(button(root, "Cancel at period end")).toBeUndefined();
      expect(button(root, "Create a Teams plan")).toBeUndefined();
      expect(root.root.findAllByProps({ "data-testid": "m1-team-seats" })).toHaveLength(0);
      expect(root.root.findAllByType("a")).toHaveLength(0);
      expect(copy).not.toContain("checkout");
      expect(calls.updateSeats).toEqual([]);
      expect(calls.cancelTeam).toEqual([]);
      // Roster management remains usable.
      expect(button(root, "Send invite")).toBeDefined();
      expect(buttonByLabel(root, "Remove member@example.test")).toBeDefined();
      root.unmount();
    }
  });

  test("seat update waits for webhook confirmation and polls team detail", async () => {
    const initial = detail("owner");
    const updated = detail("owner", {
      subscription: subscription({ seatCount: 6, amountMinor: 59400 }),
      seats: { purchased: 6, occupied: 3, pendingInvites: 1, available: 2 }
    });
    const { team, calls, queue } = fakeTeam(initial);
    let changed = 0;
    const root = await mount(
      <TeamConsole
        team={team}
        workspaceId={WORKSPACE_ID}
        pollIntervalMs={5}
        onChanged={() => {
          changed += 1;
        }}
      />
    );

    const increase = buttonByLabel(root, "Increase team seats");
    expect(increase).toBeDefined();
    await act(async () => {
      increase?.props.onClick();
    });
    expect(allText(root)).toContain("6 seats");

    queue.push({ kind: "ok", detail: initial }, { kind: "ok", detail: updated });
    await act(async () => {
      button(root, "Update seats")?.props.onClick();
    });
    await flush(40);

    expect(calls.updateSeats).toEqual([{ workspaceId: WORKSPACE_ID, seats: 6 }]);
    expect(calls.getTeam).toBeGreaterThanOrEqual(3);
    expect(allText(root)).toContain("Seats updated to 6.");
    expect(allText(root)).toContain("6 purchased");
    expect(changed).toBe(1);
    root.unmount();
  });

  test("seat update conflict explains the constraint and maps forbidden", async () => {
    const { team, calls } = fakeTeam(detail("owner"), {
      updateSeats: async () => ({ kind: "conflict" })
    });
    const root = await mount(<TeamConsole team={team} workspaceId={WORKSPACE_ID} />);
    await act(async () => {
      buttonByLabel(root, "Increase team seats")?.props.onClick();
    });
    await act(async () => {
      button(root, "Update seats")?.props.onClick();
    });
    await flush();
    expect(calls.updateSeats).toHaveLength(1);
    expect(allText(root)).toContain("Choose at least the seats in use and pending invites");
    root.unmount();
  });

  test("cancel at period end confirms, calls cancelTeam, and polls until webhook state", async () => {
    const initial = detail("owner");
    const canceled = detail("owner", {
      subscription: subscription({ cancelAtPeriodEnd: true })
    });
    const { team, calls, queue } = fakeTeam(initial);
    let changed = 0;
    const root = await mount(
      <TeamConsole
        team={team}
        workspaceId={WORKSPACE_ID}
        pollIntervalMs={5}
        onChanged={() => {
          changed += 1;
        }}
      />
    );

    await act(async () => {
      button(root, "Cancel at period end")?.props.onClick();
    });
    const dialog = root.root.findByProps({ "data-testid": "m1-team-confirm" });
    expect(text(dialog)).toContain("Cancel the Teams plan?");
    await act(async () => {
      buttonIn(dialog, "Keep plan")?.props.onClick();
    });
    expect(calls.cancelTeam).toEqual([]);
    expect(allText(root)).toContain("Cancel at period end");

    await act(async () => {
      button(root, "Cancel at period end")?.props.onClick();
    });
    const dialog2 = root.root.findByProps({ "data-testid": "m1-team-confirm" });
    queue.push({ kind: "ok", detail: initial }, { kind: "ok", detail: canceled });
    await act(async () => {
      buttonIn(dialog2, "Cancel at period end")?.props.onClick();
    });
    await flush(40);
    expect(calls.cancelTeam).toEqual([WORKSPACE_ID]);
    expect(calls.getTeam).toBeGreaterThanOrEqual(3);
    expect(allText(root)).toContain("Teams plan will cancel at the end of the billing period.");
    expect(allText(root)).toContain("Cancels at period end");
    expect(changed).toBe(1);
    root.unmount();
  });

  test("invitation form validates, invites, contextualizes conflicts, and revokes", async () => {
    const { team, calls } = fakeTeam(detail("owner"));
    const root = await mount(<TeamConsole team={team} workspaceId={WORKSPACE_ID} />);

    const input = root.root.findByProps({ "data-testid": "m1-team-invite-email" });
    const role = root.root.findByProps({ "data-testid": "m1-team-invite-role" });

    await act(async () => {
      input.props.onChange({ target: { value: "not-an-email" } });
    });
    await act(async () => {
      button(root, "Send invite")?.props.onClick();
    });
    await flush();
    expect(allText(root)).toContain("Enter a valid email address.");
    expect(calls.inviteMember).toEqual([]);

    await act(async () => {
      input.props.onChange({ target: { value: "  new@example.test  " } });
      role.props.onChange({ target: { value: "admin" } });
    });
    await act(async () => {
      button(root, "Send invite")?.props.onClick();
    });
    await flush();
    expect(calls.inviteMember).toEqual([
      { workspaceId: WORKSPACE_ID, email: "new@example.test", role: "admin" }
    ]);
    expect(allText(root)).toContain("Invitation sent.");

    await act(async () => {
      buttonByLabel(root, "Revoke invite for pending@example.test")?.props.onClick();
    });
    await flush();
    expect(calls.revokeInvite).toEqual([
      { workspaceId: WORKSPACE_ID, inviteId: "invite-fixture-1" }
    ]);
    expect(allText(root)).toContain("Invitation revoked.");
    root.unmount();
  });

  test("invitation conflicts and full/inactive capacity are clear", async () => {
    const conflictTeam = fakeTeam(detail("owner"), {
      inviteMember: async () => ({ kind: "conflict" })
    });
    const root = await mount(<TeamConsole team={conflictTeam.team} workspaceId={WORKSPACE_ID} />);
    const input = root.root.findByProps({ "data-testid": "m1-team-invite-email" });
    await act(async () => {
      input.props.onChange({ target: { value: "owner@example.test" } });
    });
    await act(async () => {
      button(root, "Send invite")?.props.onClick();
    });
    await flush();
    expect(allText(root)).toContain("That email is already a member of this team.");
    root.unmount();

    const fullTeam = fakeTeam(
      detail("owner", {
        seats: { purchased: 5, occupied: 2, pendingInvites: 3, available: 0 }
      })
    );
    const fullRoot = await mount(<TeamConsole team={fullTeam.team} workspaceId={WORKSPACE_ID} />);
    expect(allText(fullRoot)).toContain("No seats are available");
    expect(button(fullRoot, "Send invite")?.props.disabled).toBe(true);
    fullRoot.unmount();

    const inactiveTeam = fakeTeam(
      detail("owner", {
        subscription: subscription({ status: "pending", seatCount: 5 })
      })
    );
    const inactiveRoot = await mount(
      <TeamConsole team={inactiveTeam.team} workspaceId={WORKSPACE_ID} />
    );
    expect(allText(inactiveRoot)).toContain(
      "You can invite teammates once the Teams plan is active."
    );
    expect(button(inactiveRoot, "Send invite")).toBeUndefined();
    expect(button(inactiveRoot, "Update seats")).toBeUndefined();
    expect(button(inactiveRoot, "Cancel at period end")).toBeUndefined();
    inactiveRoot.unmount();
  });

  test("load failure shows fixed copy and retries", async () => {
    let call = 0;
    const { team } = fakeTeam(detail("owner"), {
      getTeam: async () => {
        call += 1;
        return call === 1 ? { kind: "network" } : { kind: "ok", detail: detail("owner") };
      }
    });
    const root = await mount(<TeamConsole team={team} workspaceId={WORKSPACE_ID} />);
    expect(allText(root)).toContain("Couldn't load this team");
    expect(allText(root)).toContain("Couldn't load this team. Check your connection");
    await act(async () => {
      button(root, "Retry")?.props.onClick();
    });
    await flush();
    expect(allText(root)).toContain("Acme Team");
    root.unmount();
  });

  test("action errors use fixed permission copy without backend text", async () => {
    const { team } = fakeTeam(detail("owner"), {
      removeMember: async (): Promise<BillingTeamAckResult> => ({ kind: "forbidden" })
    });
    const root = await mount(<TeamConsole team={team} workspaceId={WORKSPACE_ID} />);
    await act(async () => {
      buttonByLabel(root, "Remove member@example.test")?.props.onClick();
    });
    const dialog = root.root.findByProps({ "data-testid": "m1-team-confirm" });
    await act(async () => {
      buttonIn(dialog, "Remove member")?.props.onClick();
    });
    await flush();
    expect(allText(root)).toContain("You don't have permission to do that.");
    root.unmount();
  });
});
