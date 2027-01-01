import { describe, expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type {
  BillingOverview,
  BillingTeamPort,
  BillingTeamSwitchResult,
  BillingWorkspaceSummary
} from "@/ports/billing";
import type { BillingLoadState } from "@/m1/plan/useBillingOverview";
import { TeamWorkspaceSwitcher } from "./TeamWorkspaceSwitcher";

const PERSONAL: BillingWorkspaceSummary = {
  id: "personal",
  kind: "personal",
  name: "Personal",
  role: null,
  seatCount: null,
  active: true
};
const TEAM: BillingWorkspaceSummary = {
  id: "ws-fixture-team-1",
  kind: "team",
  name: "Acme Team",
  role: "owner",
  seatCount: 3,
  active: false
};

function overview(
  workspaces: readonly BillingWorkspaceSummary[],
  activeWorkspaceId: string
): BillingOverview {
  return {
    plan: "free",
    subscription: null,
    usage: { state: "normal", resetsAt: null },
    plans: [],
    canPurchase: true,
    manageProvider: null,
    manageUrl: null,
    activeWorkspaceId,
    workspaces
  };
}

function fakeTeam(
  switchWorkspace: (id: string) => Promise<BillingTeamSwitchResult> = async (id) => ({
    kind: "ok",
    activeWorkspaceId: id
  })
) {
  const calls: string[] = [];
  const team: BillingTeamPort = {
    async switchWorkspace(id) {
      calls.push(id);
      return switchWorkspace(id);
    },
    async createCheckout() {
      return { kind: "team-unavailable" };
    },
    async getTeam() {
      return { kind: "not-found" };
    },
    async inviteMember() {
      return { kind: "not-found" };
    },
    async revokeInvite() {
      return { kind: "not-found" };
    },
    async previewInvite() {
      return { kind: "not-found" };
    },
    async acceptInvite() {
      return { kind: "not-found" };
    },
    async updateMemberRole() {
      return { kind: "not-found" };
    },
    async removeMember() {
      return { kind: "not-found" };
    },
    async leaveTeam() {
      return { kind: "not-found" };
    },
    async transferOwnership() {
      return { kind: "not-found" };
    },
    async updateSeats() {
      return { kind: "not-found" };
    },
    async cancelTeam() {
      return { kind: "not-found" };
    }
  };
  return { team, calls };
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

function allText(root: ReactTestRenderer): string {
  return text(root.root);
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => text(node).trim() === label);
}

async function flush(ms = 8): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function mount(element: React.ReactElement): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(element);
  });
  await flush(2);
  return root;
}

describe("TeamWorkspaceSwitcher", () => {
  test("renders personal and team memberships with active state and emits console entry", async () => {
    const { team } = fakeTeam();
    const opened: string[] = [];
    const root = await mount(
      <TeamWorkspaceSwitcher
        overview={overview([PERSONAL, TEAM], "ws-fixture-team-1")}
        team={team}
        onRefresh={async () => ({
          status: "ready",
          overview: overview([PERSONAL, TEAM], "ws-fixture-team-1")
        })}
        onOpenConsole={(id) => opened.push(id)}
      />
    );
    const copy = allText(root);
    expect(copy).toContain("Workspace");
    expect(copy).toContain("Personal");
    expect(copy).toContain("Acme Team");
    expect(copy).toContain("Teams · Owner · 3 seats");
    expect(copy).toContain("Active");
    expect(root.root.findByProps({ "data-testid": "m1-workspace-option-0" }).props.disabled).toBe(
      false
    );
    expect(root.root.findByProps({ "data-testid": "m1-workspace-option-1" }).props.disabled).toBe(
      true
    );
    expect(copy).not.toContain("ws-fixture-team-1");
    expect(root.root.findAllByType("a")).toHaveLength(0);

    await act(async () => {
      button(root, "Open Teams console")?.props.onClick();
    });
    expect(opened).toEqual(["ws-fixture-team-1"]);
    root.unmount();
  });

  test("switching calls the server, refreshes the overview, and shows success", async () => {
    const { team, calls } = fakeTeam();
    let refreshes = 0;
    const root = await mount(
      <TeamWorkspaceSwitcher
        overview={overview([PERSONAL, TEAM], "personal")}
        team={team}
        onRefresh={async (): Promise<BillingLoadState> => {
          refreshes += 1;
          return { status: "ready", overview: overview([PERSONAL, TEAM], "personal") };
        }}
        onOpenConsole={() => {}}
      />
    );
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-workspace-option-1" }).props.onClick();
    });
    await flush();
    expect(calls).toEqual(["ws-fixture-team-1"]);
    expect(refreshes).toBe(1);
    expect(allText(root)).toContain("Switched to Acme Team.");
    root.unmount();
  });

  test("switch errors keep the user on the current workspace with fixed copy", async () => {
    for (const item of [
      { kind: "network" as const, copy: "Couldn't reach the server" },
      { kind: "unauthenticated" as const, copy: "Your session expired" },
      { kind: "invalid" as const, copy: "That workspace is no longer available." },
      { kind: "unknown" as const, copy: "Couldn't switch workspaces" }
    ]) {
      const { team } = fakeTeam(async () => ({ kind: item.kind }));
      let refreshes = 0;
      const root = await mount(
        <TeamWorkspaceSwitcher
          overview={overview([PERSONAL, TEAM], "personal")}
          team={team}
          onRefresh={async () => {
            refreshes += 1;
            return null;
          }}
        />
      );
      await act(async () => {
        root.root.findByProps({ "data-testid": "m1-workspace-option-1" }).props.onClick();
      });
      await flush();
      expect(allText(root)).toContain(item.copy);
      expect(refreshes).toBe(0);
      root.unmount();
    }
  });

  test("does not render without workspaces and reports missing switch capability", async () => {
    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(
        <TeamWorkspaceSwitcher
          overview={overview([], "personal")}
          team={null}
          onRefresh={async () => null}
        />
      );
    });
    expect(root.toJSON()).toBeNull();
    root.unmount();

    const withTeamWorkspace = await mount(
      <TeamWorkspaceSwitcher
        overview={overview([PERSONAL, TEAM], "personal")}
        team={null}
        onRefresh={async () => null}
      />
    );
    await act(async () => {
      button(withTeamWorkspace, "Manage Teams")?.props.onClick();
    });
    // No team port means manage callback is absent; switching explains unavailability.
    expect(allText(withTeamWorkspace)).toContain("Teams · Owner · 3 seats");
    await act(async () => {
      withTeamWorkspace.root
        .findByProps({ "data-testid": "m1-workspace-option-1" })
        .props.onClick();
    });
    await flush();
    expect(allText(withTeamWorkspace)).toContain(
      "Workspace switching isn't available right now. Try again later."
    );
    withTeamWorkspace.unmount();
  });
});
