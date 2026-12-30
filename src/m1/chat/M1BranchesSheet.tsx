import { Fragment } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/utils/utils";
import { useIsCompactLayout } from "../useIsCompactLayout";
import { M1Sheet } from "../ui/M1Sheet";

/** One sibling turn inside a version group. */
export interface M1BranchesVersion {
  readonly id: string;
  /** One line of the turn, truncated by the row. */
  readonly excerpt: string;
}

/** Every version at one branch point, and the prompt they share. */
export interface M1BranchesVersionGroup {
  /** The branch point, passed back with the chosen version. */
  readonly key: string;
  readonly label: string;
  readonly versions: readonly M1BranchesVersion[];
  /** The version on screen. */
  readonly currentId: string;
}

/** A chat that starts from this one. */
export interface M1BranchesChat {
  readonly id: string;
  readonly title: string;
  readonly messageCount: number;
  readonly activityAt: string;
}

/** One chat on the way to this one, oldest first; the last is this chat. */
export interface M1BranchesAncestor {
  readonly id: string;
  readonly title: string;
  readonly current?: boolean;
}

export interface M1BranchesSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The conversation the panel describes. */
  conversationTitle: string;
  ancestry: readonly M1BranchesAncestor[];
  versionGroups: readonly M1BranchesVersionGroup[];
  branches: readonly M1BranchesChat[];
  onSelectVersion: (branchPoint: string, messageId: string) => void;
  onSelectBranch: (conversationId: string) => void;
  /** A reply is arriving, so switching the transcript would race it. */
  versionsDisabled?: boolean;
  /** Injected clock for the branch rows' relative time. */
  now: Date;
  testId?: string;
}

const SECTION_LABEL = "m1-mono text-m1-2xs font-semibold uppercase tracking-[0.12em] text-m1-ink-3";

const ROW =
  "m1-press flex min-h-11 w-full min-w-0 items-center gap-2 rounded-m1-xs px-3 py-2 text-left transition-colors duration-120 ease-m1-out hover:bg-m1-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface disabled:pointer-events-none disabled:text-m1-disabled-ink";

/** The 20 px text line with a 44 px target: the pseudo-element, not a margin. */
const ANCESTRY_HIT_AREA = "relative after:absolute after:-inset-y-3 after:content-['']";

function startOfLocalDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** `Today`, `Yesterday`, or `3 days ago` for a branch row. */
function relativeWhen(iso: string, now: Date): string {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return "";

  const days = Math.round((startOfLocalDay(now) - startOfLocalDay(at)) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  return `${days} days ago`;
}

/**
 * The map of one chat, in list form: where it came from, the versions at each
 * branch point on the path, and the chats that start from it. It composes the
 * existing sheet, so the scrim, focus trap, exit and reduced motion stay in one
 * place; this file owns only the rows and their order.
 *
 * Every datum arrives as a prop. The panel never reaches into a store, because
 * a surface that can still render a deleted row is a surface that can navigate
 * to nothing.
 */
export function M1BranchesSheet({
  open,
  onOpenChange,
  conversationTitle,
  ancestry,
  versionGroups,
  branches,
  onSelectVersion,
  onSelectBranch,
  versionsDisabled = false,
  now,
  testId = "m1-branches-sheet"
}: M1BranchesSheetProps) {
  const compact = useIsCompactLayout();
  const empty = ancestry.length === 0 && versionGroups.length === 0 && branches.length === 0;

  return (
    <M1Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="Versions"
      description={conversationTitle}
      side={compact ? "bottom" : "right"}
      testId={testId}
    >
      {empty ? (
        <p className="text-m1-sm leading-5 text-m1-ink-2">No other versions yet.</p>
      ) : (
        <div className="flex flex-col gap-6">
          {ancestry.length > 1 ? (
            <nav
              aria-label="Continued from"
              data-testid="m1-branches-ancestry"
              className="flex min-w-0 items-center gap-2 overflow-hidden text-m1-sm leading-5"
            >
              {ancestry.map((entry, index) => (
                <Fragment key={entry.id}>
                  {index > 0 ? (
                    <span aria-hidden="true" className="shrink-0 text-m1-ink-3">
                      {"\u2190"}
                    </span>
                  ) : null}
                  {entry.current === true ? (
                    <span
                      aria-current="true"
                      title={entry.title}
                      className="min-w-0 max-w-[60%] shrink-0 truncate font-medium text-m1-ink"
                    >
                      {entry.title}
                    </span>
                  ) : (
                    <button
                      type="button"
                      aria-label={`Open ${entry.title}`}
                      title={entry.title}
                      onClick={() => {
                        onOpenChange(false);
                        onSelectBranch(entry.id);
                      }}
                      className={`min-w-0 truncate rounded-m1-xs text-left text-m1-ink-2 underline-offset-2 hover:text-m1-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface ${ANCESTRY_HIT_AREA}`}
                    >
                      {entry.title}
                    </button>
                  )}
                </Fragment>
              ))}
            </nav>
          ) : null}

          {versionGroups.length === 0 ? null : (
            <section
              aria-labelledby="m1-branches-versions"
              data-testid="m1-branches-versions"
              className="flex flex-col gap-4"
            >
              <h3 id="m1-branches-versions" className={SECTION_LABEL}>
                Versions
              </h3>
              <div className="flex flex-col gap-4">
                {versionGroups.map((group) => (
                  <div key={group.key} className="flex flex-col gap-2">
                    <div className="flex items-baseline gap-2">
                      <p
                        title={group.label}
                        className="min-w-0 flex-1 truncate text-m1-sm font-medium leading-5 text-m1-ink-2"
                      >
                        {group.label}
                      </p>
                      <span className="m1-tabular shrink-0 text-m1-2xs leading-4 text-m1-ink-3">
                        {`${group.versions.length} ${
                          group.versions.length === 1 ? "version" : "versions"
                        }`}
                      </span>
                    </div>
                    <div className="flex flex-col gap-1">
                      {group.versions.map((version) => {
                        const current = version.id === group.currentId;
                        return (
                          <button
                            key={version.id}
                            type="button"
                            data-testid="m1-branches-version"
                            aria-current={current ? "true" : undefined}
                            disabled={versionsDisabled}
                            title={version.excerpt}
                            onClick={() => {
                              onOpenChange(false);
                              onSelectVersion(group.key, version.id);
                            }}
                            className={cn(ROW, "group/version")}
                          >
                            <span className="min-w-0 flex-1 truncate text-m1-sm leading-5 text-m1-ink group-disabled/version:text-m1-disabled-ink">
                              {version.excerpt}
                            </span>
                            {current ? (
                              <span className="shrink-0 text-m1-2xs leading-4 text-m1-ink-3 group-disabled/version:text-m1-disabled-ink">
                                Current
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {branches.length === 0 ? null : (
            <section
              aria-labelledby="m1-branches-chats"
              data-testid="m1-branches-chats"
              className="flex flex-col gap-4"
            >
              <h3 id="m1-branches-chats" className={SECTION_LABEL}>
                Branched chats
              </h3>
              <div className="flex flex-col gap-1">
                {branches.map((branch) => (
                  <button
                    key={branch.id}
                    type="button"
                    data-testid="m1-branches-chat"
                    title={branch.title}
                    onClick={() => {
                      onOpenChange(false);
                      onSelectBranch(branch.id);
                    }}
                    className={`group/branch ${ROW}`}
                  >
                    <span className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="min-w-0 truncate text-m1-sm leading-5 text-m1-ink">
                        {branch.title}
                      </span>
                      <span className="m1-tabular min-w-0 truncate text-m1-2xs leading-4 text-m1-ink-3">
                        {`${branch.messageCount} ${
                          branch.messageCount === 1 ? "message" : "messages"
                        } \u00b7 ${relativeWhen(branch.activityAt, now)}`}
                      </span>
                    </span>
                    <ChevronRight
                      className="h-3.5 w-3.5 shrink-0 text-m1-ink-3 opacity-0 transition-opacity duration-120 ease-m1-out group-focus-visible/branch:opacity-100 group-hover/branch:opacity-100 [@media(hover:none)]:opacity-100"
                      aria-hidden="true"
                    />
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </M1Sheet>
  );
}
