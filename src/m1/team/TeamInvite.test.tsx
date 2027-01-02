import { describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { AuthPort, AuthSession, SignInInput } from "@/ports/auth";
import type {
  BillingTeamAcceptResult,
  BillingTeamDetailResult,
  BillingTeamInvitePreview,
  BillingTeamInviteResult,
  BillingTeamPort,
  BillingTeamPreviewResult,
  BillingTeamSwitchResult
} from "@/ports/billing";
import { M1AuthGate } from "@/m1/M1AuthGate";
import { TeamInvite } from "./TeamInvite";

const TOKEN = "A".repeat(43);
const SESSION: AuthSession = {
  userId: "user-fixture-1",
  entitled: true,
  email: "invitee@example.test"
};
const PREVIEW: BillingTeamInvitePreview = {
  workspaceId: "ws-fixture-team-1",
  workspaceName: "Acme Team",
  role: "member",
  expiresAt: "2027-01-15T00:00:00.000Z"
};

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

function allText(root: ReactTestRenderer): string {
  return text(root.root);
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => text(node).trim() === label);
}

async function flush(ms = 10): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function fakeAuth(initial: AuthSession | null, signUpSessionCreated = true) {
  let current = initial;
  const calls = { getSession: 0, signIn: 0, signOut: 0, sendVerification: 0, mint: 0 };
  const auth: AuthPort = {
    async getSession() {
      calls.getSession += 1;
      return current;
    },
    async mintToken() {
      calls.mint += 1;
      throw new Error("session-only page must not mint an entitlement token");
    },
    async signIn(input: SignInInput) {
      calls.signIn += 1;
      current = { userId: "user-fixture-1", entitled: true, email: input.email };
    },
    async signUp(input) {
      if (!signUpSessionCreated) {
        current = null;
        return { sessionCreated: false };
      }
      current = { userId: "user-fixture-1", entitled: true, email: input.email };
      return { sessionCreated: true };
    },
    async sendVerificationEmail() {
      calls.sendVerification += 1;
    },
    async signOut() {
      calls.signOut += 1;
      current = null;
    }
  };
  return { auth, calls };
}

function fakeTeam(
  options: {
    readonly preview?: (token: string) => Promise<BillingTeamPreviewResult>;
    readonly previews?: readonly BillingTeamPreviewResult[];
    readonly accept?: (token: string) => Promise<BillingTeamAcceptResult>;
    readonly switchWorkspace?: (workspaceId: string) => Promise<BillingTeamSwitchResult>;
  } = {}
) {
  const calls: {
    preview: string[];
    accept: string[];
    switchWorkspace: string[];
  } = { preview: [], accept: [], switchWorkspace: [] };
  const queue = options.previews ? [...options.previews] : null;

  const team: BillingTeamPort = {
    async switchWorkspace(workspaceId) {
      calls.switchWorkspace.push(workspaceId);
      return options.switchWorkspace
        ? options.switchWorkspace(workspaceId)
        : { kind: "ok", activeWorkspaceId: workspaceId };
    },
    async createCheckout() {
      return { kind: "team-unavailable" };
    },
    async getTeam(): Promise<BillingTeamDetailResult> {
      return { kind: "not-found" };
    },
    async inviteMember(): Promise<BillingTeamInviteResult> {
      return { kind: "forbidden" };
    },
    async revokeInvite() {
      return { kind: "ok" };
    },
    async previewInvite(token) {
      calls.preview.push(token);
      if (options.preview) return options.preview(token);
      if (queue) return queue.shift() ?? { kind: "unknown" };
      return { kind: "ok", invite: PREVIEW };
    },
    async acceptInvite(token) {
      calls.accept.push(token);
      return options.accept
        ? options.accept(token)
        : { kind: "ok", workspaceId: PREVIEW.workspaceId, role: PREVIEW.role };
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
  return { team, calls };
}

async function renderInvite(element: ReactElement): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(element);
  });
  await flush();
  return root;
}

describe("TeamInvite", () => {
  test("rejects an invalid token with no auth or network calls", async () => {
    const { auth, calls } = fakeAuth(SESSION);
    const { team, calls: teamCalls } = fakeTeam();
    const root = await renderInvite(
      <TeamInvite auth={auth} team={team} initialToken="too-short" />
    );
    expect(allText(root)).toContain("This invite link isn't valid");
    expect(calls.getSession).toBe(0);
    expect(calls.mint).toBe(0);
    expect(teamCalls.preview).toEqual([]);
    expect(teamCalls.accept).toEqual([]);
    root.unmount();
  });

  test("signed-out gate signs in, keeps the invite, and previews only after auth", async () => {
    const { auth, calls } = fakeAuth(null);
    const { team, calls: teamCalls } = fakeTeam();
    const root = await renderInvite(<TeamInvite auth={auth} team={team} initialToken={TOKEN} />);
    expect(teamCalls.preview).toEqual([]);
    const gate = root.root.findByType(M1AuthGate);
    expect(gate.props.status).toBe("signed-out");

    await act(async () => {
      await gate.props.onSignIn({
        email: "invitee@example.test",
        password: "correct horse battery staple"
      });
    });
    await flush();

    expect(calls.signIn).toBe(1);
    expect(teamCalls.preview).toEqual([TOKEN]);
    expect(allText(root)).toContain("You're invited to Acme Team");
    expect(button(root, "Accept invite")).toBeDefined();
    root.unmount();
  });

  test("sign-up verification keeps the invite pending and tells the invitee to reopen the link", async () => {
    const { auth } = fakeAuth(null, false);
    const { team, calls } = fakeTeam();
    const root = await renderInvite(<TeamInvite auth={auth} team={team} initialToken={TOKEN} />);
    const gate = root.root.findByType(M1AuthGate);
    await act(async () => {
      await gate.props.onSignUp({
        email: "invitee@example.test",
        password: "correct horse battery staple",
        name: "Invitee"
      });
    });
    await flush();
    expect(allText(root)).toContain("reopen your invitation link");
    expect(allText(root)).not.toContain(TOKEN);
    expect(calls.preview).toEqual([]);
    root.unmount();
  });

  test("preview is explicit: accept is not automatic, then accept switches and opens Plan", async () => {
    const { auth } = fakeAuth(SESSION);
    const { team, calls } = fakeTeam();
    const navigated: string[] = [];
    const root = await renderInvite(
      <TeamInvite
        auth={auth}
        team={team}
        initialToken={TOKEN}
        navigate={(path) => navigated.push(path)}
      />
    );

    const previewText = allText(root);
    expect(previewText).toContain("You're invited to Acme Team");
    expect(previewText).toContain("Join Acme Team as Member.");
    expect(previewText).toContain("Invitation expires");
    expect(previewText).not.toContain(TOKEN);
    expect(calls.accept).toEqual([]);
    expect(calls.switchWorkspace).toEqual([]);

    const accept = button(root, "Accept invite");
    expect(accept).toBeDefined();
    await act(async () => {
      accept?.props.onClick();
    });
    await flush();

    expect(calls.accept).toEqual([TOKEN]);
    expect(calls.switchWorkspace).toEqual([PREVIEW.workspaceId]);
    expect(allText(root)).toContain("You joined Acme Team");
    expect(allText(root)).toContain("You're now using Acme Team.");
    expect(allText(root)).not.toContain(TOKEN);

    const openPlan = button(root, "Open Plan");
    expect(openPlan).toBeDefined();
    openPlan?.props.onClick();
    expect(navigated).toEqual(["/plan"]);
    root.unmount();
  });

  test("a failed workspace switch after acceptance offers a retry", async () => {
    const { auth } = fakeAuth(SESSION);
    let attempt = 0;
    const { team, calls } = fakeTeam({
      switchWorkspace: async (workspaceId) => {
        attempt += 1;
        return attempt === 1 ? { kind: "network" } : { kind: "ok", activeWorkspaceId: workspaceId };
      }
    });
    const root = await renderInvite(
      <TeamInvite auth={auth} team={team} initialToken={TOKEN} navigate={() => {}} />
    );
    await act(async () => {
      button(root, "Accept invite")?.props.onClick();
    });
    await flush();
    expect(allText(root)).toContain("You joined Acme Team");
    expect(allText(root)).toContain("Couldn't reach the server");
    const retrySwitch = button(root, "Switch to Acme Team");
    expect(retrySwitch).toBeDefined();
    await act(async () => {
      retrySwitch?.props.onClick();
    });
    await flush();
    expect(calls.switchWorkspace).toHaveLength(2);
    expect(allText(root)).toContain("You're now using Acme Team.");
    root.unmount();
  });

  test("maps preview errors to fixed copy and lets the user recover", async () => {
    const cases: Array<{ kind: string; expected: string; retry?: boolean }> = [
      { kind: "expired", expected: "This invite has expired" },
      { kind: "not-found", expected: "This invite is no longer available" },
      { kind: "forbidden", expected: "This invite is for a different email" },
      { kind: "unavailable", expected: "Invitations aren't available right now", retry: true },
      { kind: "network", expected: "Check your connection and try again.", retry: true },
      { kind: "unknown", expected: "Couldn't check this invite", retry: true }
    ];
    for (const item of cases) {
      const { auth } = fakeAuth(SESSION);
      const { team, calls } = fakeTeam({
        preview: async () => ({ kind: item.kind }) as BillingTeamPreviewResult
      });
      const root = await renderInvite(<TeamInvite auth={auth} team={team} initialToken={TOKEN} />);
      expect(allText(root)).toContain(item.expected);
      expect(allText(root)).not.toContain(TOKEN);
      if (item.retry) expect(button(root, "Retry")).toBeDefined();
      expect(calls.preview).toHaveLength(1);
      root.unmount();
    }
  });

  test("email-unverified shows resend and re-checks after verification", async () => {
    const { auth, calls: authCalls } = fakeAuth(SESSION);
    const { team, calls } = fakeTeam({
      previews: [{ kind: "email-unverified" }, { kind: "ok", invite: PREVIEW }]
    });
    const root = await renderInvite(<TeamInvite auth={auth} team={team} initialToken={TOKEN} />);
    expect(allText(root)).toContain("Verify your email to accept");
    await act(async () => {
      button(root, "Resend verification email")?.props.onClick();
    });
    await flush();
    expect(authCalls.sendVerification).toBe(1);
    expect(allText(root)).toContain("Verification email sent.");
    expect(button(root, "Accept invite")).toBeUndefined();

    await act(async () => {
      button(root, "I've verified my email")?.props.onClick();
    });
    await flush();
    expect(calls.preview).toHaveLength(2);
    expect(allText(root)).toContain("You're invited to Acme Team");
    root.unmount();
  });

  test("mismatch sign-out clears the session and keeps the invite link usable", async () => {
    const { auth, calls } = fakeAuth(SESSION);
    const { team } = fakeTeam({ preview: async () => ({ kind: "forbidden" }) });
    const root = await renderInvite(<TeamInvite auth={auth} team={team} initialToken={TOKEN} />);
    await act(async () => {
      button(root, "Sign out")?.props.onClick();
    });
    await flush();
    expect(calls.signOut).toBe(1);
    const gate = root.root.findByType(M1AuthGate);
    expect(gate.props.status).toBe("signed-out");
    root.unmount();
  });

  test("accept errors keep fixed friendly copy and never expose the token", async () => {
    const cases: Array<{ result: BillingTeamAcceptResult; expected: string }> = [
      {
        result: { kind: "conflict" },
        expected: "The team may be full, inactive, or you may already be a member."
      },
      { result: { kind: "expired" }, expected: "This invite has expired." },
      { result: { kind: "forbidden" }, expected: "different email address" },
      { result: { kind: "not-found" }, expected: "This invite is no longer available." },
      { result: { kind: "unavailable" }, expected: "Teams invitations aren't available" },
      { result: { kind: "email-unverified" }, expected: "Verify your email address" },
      { result: { kind: "network" }, expected: "Couldn't reach the server" },
      { result: { kind: "unknown" }, expected: "Couldn't accept this invite. Try again." }
    ];
    for (const item of cases) {
      const { auth } = fakeAuth(SESSION);
      const { team } = fakeTeam({ accept: async () => item.result });
      const root = await renderInvite(<TeamInvite auth={auth} team={team} initialToken={TOKEN} />);
      await act(async () => {
        button(root, "Accept invite")?.props.onClick();
      });
      await flush();
      expect(allText(root)).toContain(item.expected);
      expect(allText(root)).not.toContain(TOKEN);
      root.unmount();
    }
  });

  test("unauthenticated accept returns to the auth gate without losing the invite", async () => {
    const { auth } = fakeAuth(SESSION);
    const { team, calls } = fakeTeam({ accept: async () => ({ kind: "unauthenticated" }) });
    const root = await renderInvite(<TeamInvite auth={auth} team={team} initialToken={TOKEN} />);
    await act(async () => {
      button(root, "Accept invite")?.props.onClick();
    });
    await flush();
    expect(allText(root)).toContain("Your session expired");
    expect(root.root.findByType(M1AuthGate).props.status).toBe("signed-out");
    expect(calls.accept).toEqual([TOKEN]);
    root.unmount();
  });

  test("production entry reads the token from the fragment once, ignores query, and strips hash", async () => {
    const location = {
      href: `https://app.example.test/team-invite?token=query-value#token=${TOKEN}`,
      pathname: "/team-invite",
      search: "?token=query-value",
      hash: `#token=${TOKEN}`
    };
    const replaced: string[] = [];
    const listeners = new Map<string, Array<() => void>>();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        location,
        history: {
          state: null,
          replaceState(_state: unknown, _title: string, url?: string | URL | null) {
            const next = String(url);
            replaced.push(next);
            location.href = `https://app.example.test${next}`;
            location.hash = "";
          }
        },
        addEventListener(type: string, listener: () => void) {
          const list = listeners.get(type) ?? [];
          list.push(listener);
          listeners.set(type, list);
        },
        removeEventListener(type: string, listener: () => void) {
          listeners.set(
            type,
            (listeners.get(type) ?? []).filter((entry) => entry !== listener)
          );
        }
      }
    });

    const { auth } = fakeAuth(SESSION);
    const { team, calls } = fakeTeam();
    let root: ReactTestRenderer | null = null;
    try {
      root = await renderInvite(<TeamInvite auth={auth} team={team} />);
      expect(replaced).toEqual(["/team-invite?token=query-value"]);
      expect(calls.preview).toEqual([TOKEN]);
      expect(allText(root)).toContain("You're invited to Acme Team");
      expect(allText(root)).not.toContain(TOKEN);
      expect(allText(root)).not.toContain("query-value");
      expect(JSON.stringify(root.toJSON())).not.toContain(TOKEN);
    } finally {
      root?.unmount();
      Reflect.deleteProperty(globalThis, "window");
    }
  });
});
