import { useState } from "react";
import type { BillingOverview, BillingTeamPort, BillingWorkspaceSummary } from "@/ports/billing";
import type { BillingLoadState } from "@/m1/plan/useBillingOverview";
import { M1Button } from "@/m1/ui/M1Button";
import { cn } from "@/utils/utils";
import { ROLE_LABELS, teamSwitchErrorMessage } from "./teamFormat";
import { StatusPill, TeamNotice, TEAM_EYEBROW_CLASS, TEAM_PANEL_CLASS } from "./TeamUi";

export interface TeamWorkspaceSwitcherProps {
  readonly overview: BillingOverview;
  readonly team?: BillingTeamPort | null;
  readonly onRefresh: () => Promise<BillingLoadState | null>;
  /** Opens the Teams console for a team workspace. */
  readonly onOpenConsole?: (workspaceId: string) => void;
}

function workspaceKindLabel(workspace: BillingWorkspaceSummary): string {
  if (workspace.kind === "personal") return "Personal";
  const role = workspace.role ? ROLE_LABELS[workspace.role] : null;
  const seats =
    workspace.seatCount === null
      ? null
      : `${workspace.seatCount} ${workspace.seatCount === 1 ? "seat" : "seats"}`;
  return ["Teams", role, seats].filter(Boolean).join(" · ");
}

/**
 * Workspace switcher for personal and team workspaces. The active workspace is
 * always visible; switching calls the server and refreshes the shared overview.
 */
export function TeamWorkspaceSwitcher({
  overview,
  team = null,
  onRefresh,
  onOpenConsole
}: TeamWorkspaceSwitcherProps) {
  const workspaces = overview.workspaces ?? [];
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  if (workspaces.length === 0) return null;

  const activeId =
    overview.activeWorkspaceId ?? workspaces.find((workspace) => workspace.active)?.id ?? null;
  const activeWorkspace = workspaces.find((workspace) => workspace.id === activeId) ?? null;

  async function switchTo(workspace: BillingWorkspaceSummary): Promise<void> {
    if (switchingId !== null || workspace.id === activeId) return;
    setNotice("");
    setError("");
    if (team === null) {
      setError("Workspace switching isn't available right now. Try again later.");
      return;
    }
    setSwitchingId(workspace.id);
    let result;
    try {
      result = await team.switchWorkspace(workspace.id);
    } catch {
      setSwitchingId(null);
      setError(teamSwitchErrorMessage("unknown"));
      return;
    }
    if (result.kind !== "ok") {
      setSwitchingId(null);
      setError(teamSwitchErrorMessage(result.kind));
      return;
    }
    try {
      await onRefresh();
    } catch {
      // The switch already succeeded; the notice remains accurate.
    }
    setSwitchingId(null);
    setNotice(`Switched to ${workspace.name}.`);
  }

  return (
    <section
      data-testid="m1-workspace-switcher"
      aria-labelledby="m1-workspace-switcher-title"
      className={cn(TEAM_PANEL_CLASS, "flex flex-col gap-3")}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="m1-workspace-switcher-title" className={TEAM_EYEBROW_CLASS}>
          Workspace
        </h2>
        {switchingId !== null ? (
          <span role="status" aria-live="polite" className="text-m1-xs text-m1-ink-3">
            Switching workspace…
          </span>
        ) : null}
      </div>

      <ul className="flex flex-col gap-2">
        {workspaces.map((workspace, index) => {
          const active = workspace.id === activeId;
          const busy = switchingId !== null;
          const isTeam = workspace.kind === "team";
          return (
            <li
              key={workspace.id}
              className={cn(
                "flex flex-wrap items-center justify-between gap-2 rounded-m1-md border px-3 py-2.5",
                active ? "border-m1-signal bg-m1-signal-soft/40" : "border-m1-line bg-m1-surface"
              )}
            >
              <button
                type="button"
                data-testid={`m1-workspace-option-${index}`}
                aria-pressed={active}
                disabled={busy || active}
                onClick={() => void switchTo(workspace)}
                className="flex min-h-11 min-w-0 flex-1 flex-col items-start gap-0.5 rounded-m1-xs text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text disabled:cursor-default md:min-h-0"
              >
                <span className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-m1-body font-semibold text-m1-ink">
                    {workspace.name}
                  </span>
                  {active ? (
                    <StatusPill tone="positive" testId="m1-workspace-active">
                      Active
                    </StatusPill>
                  ) : (
                    <span className="text-m1-xs text-m1-ink-3">Switch</span>
                  )}
                </span>
                <span className="text-m1-xs leading-4 text-m1-ink-3">
                  {workspaceKindLabel(workspace)}
                </span>
              </button>
              {isTeam && !active && onOpenConsole ? (
                <M1Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Manage ${workspace.name}`}
                  disabled={busy}
                  onClick={() => onOpenConsole(workspace.id)}
                >
                  Manage Teams
                </M1Button>
              ) : null}
            </li>
          );
        })}
      </ul>

      <TeamNotice tone="error" testId="m1-workspace-switch-error">
        {error}
      </TeamNotice>
      <TeamNotice tone="success" testId="m1-workspace-switch-status">
        {notice}
      </TeamNotice>

      {activeWorkspace?.kind === "team" && onOpenConsole && team !== null ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-m1-line pt-3">
          <p className="text-m1-sm leading-5 text-m1-ink-2">
            Manage members, invitations, seats, and billing for {activeWorkspace.name}.
          </p>
          <M1Button
            variant="secondary"
            size="md"
            data-testid="m1-team-open-console"
            onClick={() => onOpenConsole(activeWorkspace.id)}
          >
            Open Teams console
          </M1Button>
        </div>
      ) : null}
    </section>
  );
}
