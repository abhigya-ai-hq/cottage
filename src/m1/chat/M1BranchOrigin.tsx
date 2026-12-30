import { GitBranch } from "lucide-react";

/**
 * Where a branched chat came from, above the first day of its transcript.
 *
 * It is provenance, not a toast: it stays, and it degrades instead of
 * disappearing. A live origin is one button whose name is the whole sentence;
 * a deleted or not-yet-synced origin is plain text, because a control that
 * cannot go anywhere is worse than a sentence that says so.
 */
export type M1BranchOriginProps =
  | {
      readonly state: "live";
      readonly title: string;
      readonly onOpen: () => void;
    }
  | { readonly state: "deleted" }
  | { readonly state: "archived" }
  | { readonly state: "absent" };

const LINE = "flex min-w-0 items-center gap-1 text-m1-sm leading-5 text-m1-ink-3";

/**
 * The whole caption is one control, glyph included, so a press anywhere on the
 * line goes back. The text stays on the 20 px line; a 12 px pseudo-element on
 * each side gives the row its 44 px target without moving a pixel of type.
 */
const HIT_AREA = "relative after:absolute after:-inset-y-3 after:content-['']";

export function M1BranchOrigin(props: M1BranchOriginProps) {
  if (props.state === "live") {
    return (
      <p data-testid="m1-branch-origin" data-state="live" className={LINE}>
        <button
          type="button"
          aria-label={`Open the thread this version came from: ${props.title}`}
          title={props.title}
          onClick={props.onOpen}
          className={`group/origin flex min-w-0 flex-1 items-center gap-1 rounded-m1-xs text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-canvas ${HIT_AREA}`}
        >
          <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="shrink-0">Continued from</span>
          <span className="min-w-0 truncate text-m1-ink-2 underline-offset-2 group-hover/origin:underline group-focus-visible/origin:underline">
            {`\u201c${props.title}\u201d`}
          </span>
        </button>
      </p>
    );
  }

  return (
    <p data-testid="m1-branch-origin" data-state={props.state} className={LINE}>
      <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">
        {props.state === "deleted"
          ? "Continued from a deleted thread"
          : props.state === "archived"
            ? "Continued from an archived thread"
            : "Continued from a thread that isn't here yet"}
      </span>
    </p>
  );
}
