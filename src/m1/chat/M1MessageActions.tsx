import { useEffect, useId, useMemo } from "react";
import { Check, Copy, GitBranch, RefreshCw, Square, Volume2 } from "lucide-react";
import { cn } from "@/utils/utils";
import { cancelDictation } from "../dictation";
import { M1IconButton } from "../ui/M1IconButton";
import {
  readableSpeech,
  readAloud as pageReadAloud,
  speechSegments,
  useReadAloud,
  type ReadAloudEngine
} from "../voice";
import { useM1Copy } from "./useM1Copy";
import { VOICE_PLAN_HINT } from "../plan/modelPolicy";
import { REVEALED_ON_TURN } from "./useMessageActionsReveal";

/**
 * A quiet control in the row: a 28px picture carrying the primitive's 44px hit
 * area, invisible and untouchable until the turn is hovered, focused, or opened
 * by a tap. A coarse pointer has no hover to spend, so the tap state on the turn
 * root is the only thing that paints it.
 */
const QUIET_CONTROL =
  "h-7 w-7 opacity-0 transition-[opacity,color,background-color,transform] duration-120 ease-m1-out focus-visible:opacity-100 group-hover/actions:opacity-100 group-hover/turn:opacity-100 [&_svg]:h-3.5 [&_svg]:w-3.5 " +
  REVEALED_ON_TURN;

/**
 * The branch control's picture, which grows to hold its count. It follows the
 * same reveal as the rest of the row: a path that already exists is still
 * content the reader can find in the row and in the control's title, not a
 * permanently painted button.
 */
const BRANCH_CONTROL =
  "m1-press relative inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1 rounded-m1-sm px-1 text-m1-ink-3 transition-[opacity,color,background-color,transform] duration-120 ease-m1-out after:absolute after:-inset-2 after:content-[''] hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-canvas disabled:cursor-default disabled:bg-transparent disabled:text-m1-disabled-ink disabled:hover:bg-transparent [&_svg]:h-3.5 [&_svg]:w-3.5";

/** Reveal on hover, focus, or a tap, like every other action in the row. */
const BRANCH_QUIET =
  "pointer-events-none opacity-0 group-hover/actions:pointer-events-auto group-hover/actions:opacity-100 group-hover/turn:pointer-events-auto group-hover/turn:opacity-100 focus-visible:pointer-events-auto " +
  REVEALED_ON_TURN;

export interface M1MessageActionsProps {
  text: string;
  /** Stable accessible name; the visible feedback is announced separately. */
  label?: string;
  /** Test seam for the clipboard. */
  writeText?: (text: string) => Promise<void>;
  /** Test seam for how long `Copied` / `Couldn't copy` stays visible. */
  timeoutMs?: number;
  /** Test seam for the page-wide engine; production uses the singleton. */
  engine?: ReadAloudEngine;
  /** The turn's message id; read-aloud and the highlighted reply share it. */
  messageId?: string;
  /** Plan/loading lock for read-aloud; keeps the control inert with a Pro hint. */
  readAloudLocked?: boolean;
  /** Pro plan hint for a locked read-aloud control. */
  readAloudHint?: string | null;
  className?: string;
  /**
   * Asks the same prompt again as a sibling branch. Absent on a user turn,
   * which has nothing to regenerate.
   */
  onRegenerate?: () => void;
  /** A reply is arriving or a queue is draining, so a fork would race it. */
  regenerateDisabled?: boolean;
  /**
   * Starts a new chat from this turn. The copied path ends here; the original
   * is untouched. Absent on a turn that cannot be branched from.
   */
  onBranch?: () => void;
  /** A reply is arriving or a queue is draining, so a branch would race it. */
  branchingDisabled?: boolean;
  /** How many live chats already start from this turn. */
  branchCount?: number;
  /**
   * Keep the controls painted and clickable without hover. Used only when a
   * note follows the reply: the row then owns real layout height, and an
   * invisible reserved band above the note is not honest.
   */
  revealed?: boolean;
}

/**
 * The row under a completed turn: one quiet copy control, one read-aloud
 * toggle, one regenerate where a reply can be asked again, and their
 * short-lived status. The controls keep their light DOM footprint while
 * hidden, reveal on hover, keyboard focus, or a tap on the turn, and never
 * intercept a pointer while they are invisible.
 *
 * The speaker names its action once and never renames itself: `aria-pressed`
 * carries whether this turn is the one being read. A label that flipped between
 * "Read aloud" and "Stop" would change the control's accessible name under a
 * screen-reader user mid-press. Regenerate is the same kind of control: it
 * forks, so the reply on screen stays and the new attempt arrives beside it.
 * The branch control is named once too; only its tooltip carries the count.
 */
export function M1MessageActions({
  text,
  label = "Copy message",
  writeText,
  timeoutMs,
  engine = pageReadAloud,
  messageId: suppliedMessageId,
  readAloudLocked = false,
  readAloudHint = VOICE_PLAN_HINT,
  className,
  onRegenerate,
  regenerateDisabled = false,
  onBranch,
  branchingDisabled = false,
  branchCount = 0,
  revealed = false
}: M1MessageActionsProps) {
  const { state, copy } = useM1Copy({ writeText, timeoutMs });
  const copied = state === "copied";

  // Stable for this row across renders, and unique among mounted rows. A turn
  // supplies its message id so the reply renderer and the engine share it;
  // rows outside a turn still fall back to a local identity.
  const generatedMessageId = useId();
  const messageId = suppliedMessageId ?? generatedMessageId;
  const readAloud = useReadAloud(engine);
  const reading = readAloud.speakingId === messageId;

  // A reply that is only code has nothing a person would want read out. The
  // control is present but disabled, so its absence cannot be mistaken for a
  // layout bug.
  const speakable = useMemo(() => speechSegments(readableSpeech(text)).length > 0, [text]);

  // A turn that leaves the transcript — a conversation switch, a discarded
  // reply, or the chat unmounting — must not keep speaking for a row nobody can
  // see. The composer stops on send and switch as well; this covers the row.
  useEffect(
    () => () => {
      if (engine.snapshot().messageId === messageId) engine.stop();
    },
    [engine, messageId]
  );

  // A downgrade while speaking stops the reply instead of leaving it running
  // under a locked plan.
  useEffect(() => {
    if (!readAloudLocked) return;
    if (engine.snapshot().messageId === messageId) engine.stop();
  }, [engine, messageId, readAloudLocked]);

  const toggleReadAloud = () => {
    if (readAloudLocked) return;
    if (reading) {
      readAloud.stop();
      return;
    }
    // One document has one audio conversation: speaking while the microphone is
    // open would play the reply into it and dictate it back.
    cancelDictation();
    readAloud.speak(messageId, text);
  };

  return (
    <div
      data-testid="m1-message-actions"
      className={cn(
        // Invisible until wanted, and never intercepting a click while hidden.
        // A coarse pointer has no hover: the turn root writes `data-revealed`
        // when its body is tapped, and that is what opens this row there.
        // The controls are 16px apart, not 4: each paints a 28px box with a
        // 44px hit area, and a tighter gap makes adjacent targets overlap.
        "group/actions pointer-events-none flex h-7 translate-y-1 items-center gap-4 transition-transform duration-120 ease-m1-out group-hover/turn:pointer-events-auto group-hover/turn:translate-y-0 group-has-[:focus-visible]/turn:translate-y-0 " +
          REVEALED_ON_TURN,
        revealed && "pointer-events-auto translate-y-0",
        className
      )}
    >
      <button
        type="button"
        data-testid="m1-copy-message"
        aria-label={label}
        title={label}
        onClick={() => void copy(text)}
        className={cn(
          "m1-press-icon relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-m1-sm text-m1-ink-3 opacity-0 transition-[opacity,color,background-color,transform] duration-120 ease-m1-out after:absolute after:-inset-2 after:content-[''] hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-canvas group-hover/actions:opacity-100 group-hover/turn:opacity-100 " +
            REVEALED_ON_TURN,
          revealed && "opacity-100"
        )}
      >
        {copied ? (
          <Check className="m1-confirm h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
        )}
      </button>
      <M1IconButton
        data-testid="m1-read-aloud"
        aria-label="Read aloud"
        aria-disabled={readAloudLocked ? true : undefined}
        data-locked={readAloudLocked ? "true" : undefined}
        title={readAloudLocked ? (readAloudHint ?? VOICE_PLAN_HINT) : "Read aloud"}
        aria-pressed={reading && !readAloudLocked}
        disabled={!speakable || readAloudLocked}
        onClick={toggleReadAloud}
        className={cn(
          QUIET_CONTROL,
          "aria-pressed:bg-m1-surface-2 aria-pressed:text-m1-ink aria-pressed:opacity-100",
          revealed && "opacity-100"
        )}
      >
        {reading ? (
          <Square className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
        )}
        {/*
         * The name is also a hidden text node, not only `aria-label`. On
         * Android the accessibility tree drops `aria-label` on a control that
         * carries `aria-pressed`, leaving the node unnamed; text content still
         * reaches it, so the button keeps its name there while `aria-label`
         * stays the label browsers and screen readers use.
         */}
        <span className="m1-sr-only">Read aloud</span>
      </M1IconButton>
      {onRegenerate === undefined ? null : (
        <M1IconButton
          data-testid="m1-regenerate-reply"
          aria-label="Regenerate reply"
          title="Regenerate reply"
          disabled={regenerateDisabled}
          onClick={onRegenerate}
          className={cn(QUIET_CONTROL, revealed && "opacity-100")}
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
        </M1IconButton>
      )}
      {onBranch === undefined ? null : (
        <button
          type="button"
          data-testid="m1-branch-message"
          // The count is visual and in the title only, so the accessible name
          // cannot change under a reader mid-press.
          aria-label="Continue in a new thread"
          title={
            branchCount > 0
              ? `Continue in a new thread (${branchCount} ${branchCount === 1 ? "version" : "versions"} from this message)`
              : "Continue in a new thread"
          }
          disabled={branchingDisabled}
          onClick={onBranch}
          className={cn(
            BRANCH_CONTROL,
            BRANCH_QUIET,
            revealed && "pointer-events-auto opacity-100"
          )}
        >
          <GitBranch aria-hidden="true" />
          {branchCount > 0 ? (
            <span
              data-testid="m1-branch-message-count"
              className="m1-tabular text-m1-2xs leading-4 text-m1-ink-3"
            >
              {branchCount}
            </span>
          ) : null}
        </button>
      )}
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className={cn("text-m1-2xs leading-4 text-m1-ink-3", state === "idle" && "m1-sr-only")}
      >
        {state === "copied" ? "Copied" : state === "error" ? "Couldn't copy" : ""}
      </span>
    </div>
  );
}
