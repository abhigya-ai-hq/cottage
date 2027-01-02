import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode
} from "react";
import { ChevronLeft, ChevronRight, Pencil } from "lucide-react";
import { SpokenReplyText } from "@/m1/spoken/SpokenReplyText";
import { M1Button } from "@/m1/ui/M1Button";
import { M1IconButton } from "@/m1/ui/M1IconButton";
import { M1Textarea } from "@/m1/ui/M1Field";
import { splitComposedMessage, type MessageAttachment } from "@/m1/attachments";
import { MediaExpandBadge, MediaViewer } from "./MediaViewer";
import {
  cachedMessagePhotos,
  loadMessagePhotos,
  localPhotoDataUrl,
  type LocalPhoto
} from "@/m1/photoStore";
import type { ThinkingPart } from "../messageThinking";
import { AgentTrace, type AgentTraceStep } from "./AgentTrace";
import { M1MessageActions } from "./M1MessageActions";
import { M1ThinkingBlock } from "./M1Thinking";
import {
  REVEALED_ON_TURN,
  useMessageActionsReveal,
  type MessageActionsRevealBind
} from "./useMessageActionsReveal";
import { useQuoteDrag, type QuoteDrag, type QuoteDragBind } from "./useQuoteDrag";

/**
 * M1-owned transcript turns. Alignment and rhythm identify the speaker: the
 * user gets one neutral bubble, the assistant gets the reading column. The
 * speaker is also present for screen readers, because the transcript is a live
 * log and the text alone does not say who said it.
 * Copy actions belong to completed turns only; streaming and pending keep their
 * own anatomy.
 *
 * Actions do not occupy layout height where there is room to place them beside
 * or under a turn: the user's controls sit beside the bubble and the assistant's
 * under the text, in the gap before the next exchange, so a one-line message is
 * one line tall. Below 768px the column beside a bubble is too narrow for two
 * targets, so the user's controls become a row under it instead.
 *
 * Every control row opens the same way: the pointer hovering the turn, keyboard
 * focus entering it, or — on a touch screen, which has no hover — a tap on the
 * turn's own body. One turn is open at a time. Tapping elsewhere, scrolling, or
 * opening another turn closes it, which is what keeps a phone transcript from
 * reading as a column of buttons.
 *
 * A reply with versions has its version row in flow, so the nav and the actions
 * share one row under the text. Stacking the hover row under the nav put the
 * two 44px hit areas on top of each other and left the actions painted over the
 * next exchange.
 *
 * Turns carry no outer spacing. The transcript's own containers own the rhythm:
 * 16px between the prompt and its reply, 32px between one exchange and the
 * next. A turn that spaced itself would have to cancel its margin at the first
 * position of a day, which is how the two rules drifted apart before.
 */

export interface M1TurnProps {
  text: string;
  /** Test seam for the clipboard. */
  writeText?: (text: string) => Promise<void>;
  /**
   * Quotes this turn into the composer, when the surface offers it. The turn
   * passes its own text: a prompt without the documents composed into it, or
   * the reply as written.
   */
  onQuote?: (text: string) => void;
  /** The stored turn's message id; shared by read aloud and its word highlight. */
  messageId?: string;
  /** Extra spoken-highlight target, such as the voice-mode reply target. */
  spokenTarget?: string;
  /** Plan/loading lock for read-aloud; every turn control stays inert. */
  readAloudLocked?: boolean;
  /** Pro plan hint for a locked read-aloud control. */
  readAloudHint?: string | null;
}

function turnSpokenTargets(
  messageId: string | undefined,
  spokenTarget: string | undefined
): readonly string[] {
  const targets: string[] = [];
  if (messageId !== undefined && messageId !== "") targets.push(messageId);
  if (spokenTarget !== undefined && spokenTarget !== "") targets.push(spokenTarget);
  return targets;
}

/**
 * Both gestures listen on the turn root: the reveal opens the action row on a
 * tap, and the quote drag follows a rightward pull. React takes one handler per
 * event, so this runs the two in order. Neither claims the other's gesture: a
 * tap travels less than the drag's direction threshold, and a claimed drag is
 * past the reveal's tap slop.
 */
function mergeTurnPointer(
  reveal: MessageActionsRevealBind<HTMLDivElement>,
  quote: QuoteDragBind<HTMLDivElement>
): {
  ref: MessageActionsRevealBind<HTMLDivElement>["ref"];
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => void;
} {
  return {
    ref: reveal.ref,
    onPointerDown: (event) => {
      reveal.onPointerDown(event);
      quote.onPointerDown(event);
    },
    onPointerMove: (event) => {
      quote.onPointerMove(event);
    },
    onPointerUp: (event) => {
      reveal.onPointerUp(event);
      quote.onPointerUp(event);
    },
    onPointerCancel: (event) => {
      reveal.onPointerCancel();
      quote.onPointerCancel(event);
    }
  };
}

/**
 * The turn follows the pull by a transform, so nothing reflows while it moves.
 * The transition is the spring back; while the pull is active it is turned off
 * so the turn tracks the finger exactly.
 */
function quoteDragStyle(drag: QuoteDrag<HTMLDivElement>): CSSProperties | undefined {
  if (drag.dragX === 0) return undefined;
  return {
    transform: `translateX(${drag.dragX}px)`,
    transition: drag.active ? "none" : undefined
  };
}

/**
 * Sibling navigation for one turn. Present only when the turn has siblings, so
 * a linear transcript carries no control at all. `index` is 1-based.
 */
export interface M1BranchControl {
  readonly index: number;
  readonly count: number;
  /** Switches to sibling `target`, 1-based. Out-of-range targets are ignored. */
  readonly onSelect: (target: number) => void;
  /** What the siblings are: `prompt` or `reply`, used for every label. */
  readonly subject: "prompt" | "reply";
  /** The branch point this row controls, used to find it after a panel jump. */
  readonly parentKey?: string;
  /**
   * A reply is arriving. The transcript under it is the live edge, so switching
   * away would append the stream to a branch it does not belong to.
   */
  readonly disabled?: boolean;
}

export interface M1UserTurnProps extends M1TurnProps {
  /**
   * Forks this turn: the edited text starts a new branch and the original and
   * its continuation are kept. Never a delete.
   *
   * Returns whether the fork was stored. The editor closes only on `true`, so
   * a refused save keeps the text the reader typed.
   */
  onEdit?: (text: string) => boolean | Promise<boolean>;
  /** A reply is arriving, so forking now would race it. */
  editDisabled?: boolean;
  /** Starts a new chat from this prompt, ending on it. */
  onBranch?: () => void;
  /** A reply is arriving or a queue is draining, so branching would race it. */
  branchingDisabled?: boolean;
  /** How many live chats already start from this prompt. */
  branchCount?: number;
  /** Sibling navigation, when this turn has siblings. */
  branch?: M1BranchControl;
  /**
   * The recovery line for a prompt that has no answer and no note of its own.
   * The caller owns the copy; the row owns only its place under the bubble.
   */
  status?: ReactNode;
  /** This bubble was just sent, so it plays the shared enter reveal once. */
  enter?: boolean;
  /** Images synced on the stored message row; falls back to legacy local photos. */
  attachments?: readonly MessageAttachment[];
}

export interface M1AssistantTurnProps extends M1TurnProps {
  /**
   * The reply was cut off by Stop or the send timeout. It stays in the
   * transcript; the marker says it is not the whole answer.
   */
  interrupted?: boolean;
  /** Replaces the partial reply. Offered on the latest turn only. */
  onRetry?: () => void;
  /** A reply is in flight, so retrying would race it. */
  retryDisabled?: boolean;
  /**
   * Asks the prompt this reply answers again. The new attempt is a sibling
   * branch, so this reply stays where it is and the arrows switch between them.
   */
  onRegenerate?: () => void;
  /** A reply is arriving or a queue is draining, so forking would race it. */
  regenerateDisabled?: boolean;
  /** Starts a new chat from this reply, ending on it. */
  onBranch?: () => void;
  /** A reply is arriving or a queue is draining, so branching would race it. */
  branchingDisabled?: boolean;
  /** How many live chats already start from this reply. */
  branchCount?: number;
  /** Sibling navigation, when this turn has siblings. */
  branch?: M1BranchControl;
  /** This reply was just forked: put the keyboard on its version row. */
  branchFocus?: boolean;
  /** Clears the one-shot focus request, whether or not focus was taken. */
  onBranchFocus?: () => void;
  /**
   * This reply's control row is real content, so it takes its own line in flow
   * instead of floating under the text. The newest reply sets it so its row
   * clears the composer, and a failure note or an interrupted reply that
   * offers Retry sets it because the note follows the turn: the strip must sit
   * above the note's 44px targets rather than being painted through them.
   * Every older reply keeps its row out of flow.
   */
  actionsInFlow?: boolean;
  /**
   * Paints the control row without hover or tap. The newest reply is the one
   * row a reader can act on immediately, so its controls are already visible
   * when it lands.
   */
  revealed?: boolean;
  /**
   * The tool calls that produced this reply. The trace sits above the text in
   * the same reading column, 8px away, and never above the author row. It is
   * ordered with `thinking` by start time, so a thought before and after a
   * call stays where it happened. Empty or absent renders nothing, so a
   * normal reply is unchanged.
   */
  steps?: readonly AgentTraceStep[];
  /**
   * The reasoning behind this reply, oldest first. Each stretch is a separate
   * folded block, placed by its start time among the tool calls. Absent on a
   * reply that did not reason and on rows written before thinking was kept.
   */
  thinking?: readonly ThinkingPart[];
  /** Opens the trace's failed and denied rows when its list is expanded. */
  verbose?: boolean;
}

/** The blocks above the answer, shared by the stored and the streaming turn. */
function ReplyBlocks({
  thinking,
  steps,
  verbose,
  streaming,
  children
}: {
  readonly thinking?: readonly ThinkingPart[];
  readonly steps?: readonly AgentTraceStep[];
  readonly verbose: boolean;
  readonly streaming: boolean;
  /** The answer itself, so it keeps the same 8px from the last block. */
  readonly children?: ReactNode;
}) {
  const blocks = replyBlocks(thinking, steps);
  if (blocks.length === 0 && children === undefined) return null;

  return (
    <div className="flex min-w-0 max-w-[600px] flex-col gap-2">
      {blocks.map((block) =>
        block.kind === "thinking" ? (
          <M1ThinkingBlock key={block.key} part={block.part} streaming={streaming} />
        ) : (
          <AgentTrace key={block.key} steps={block.steps} verbose={verbose} />
        )
      )}
      {children}
    </div>
  );
}

/**
 * Actions never occupy layout height in the middle of the transcript. They sit
 * out of flow beside or under the turn and stay invisible until hover,
 * keyboard focus, or a tap, so a one-line message stays one line tall and a
 * hidden row leaves no empty band. Reserving their height in flow added 32px to
 * every turn below the desktop breakpoint, which is what made a short
 * conversation look loose.
 *
 * A reply followed by a failure note, an interrupted reply that offers Retry,
 * and the newest reply are the exceptions: the live edge is real content, so
 * `actionsInFlow` puts its row in the turn's own column 4px under the text. The
 * note then starts below its 44px targets instead of being painted through them,
 * and the newest row clears the composer rather than floating under it.
 *
 * Placement differs by speaker because the available space differs: a user
 * bubble is followed by the 16px gap that opens the next turn inside one
 * exchange, so its control goes in the empty column to its left; an assistant
 * turn is followed by the 32px gap between exchanges.
 *
 * The assistant row carries its 4px offset as padding, and `h-8` keeps the row
 * 32px tall with the button at the same 4px. A margin there leaves a band where
 * the text is no longer hovered and the row is not yet hit-testable, so a
 * one-step pointer jump from the last line to the button centre lands on
 * nothing. The row's own box must touch the text.
 */
const ACTIONS_BELOW_TEXT =
  "absolute left-0 top-full z-10 h-8 pt-1 group-data-[revealed=true]/turn:static md:group-data-[revealed=true]/turn:absolute";

/**
 * The one footer line a reply gets once it has versions. It is out of flow, so
 * an invisible version row reserves no height under the reply. `gap-4` is 16px,
 * not 8: the nav's arrows and the actions each paint a 28px box with a 44px hit
 * area, and at 16px those areas touch without taking part of each other's
 * target.
 */
const REPLY_FOOTER =
  "absolute left-0 top-full z-10 translate-y-1 flex items-center gap-4 group-data-[revealed=true]/turn:static md:group-data-[revealed=true]/turn:absolute";

/**
 * The user turn's controls: copy, and edit when it can be forked.
 *
 * From 768px up they sit beside the bubble, out of flow, so the turn keeps its
 * height. Below that, the column to the left of a bubble is narrower than the
 * two 44px targets, so the same controls float under the bubble instead. The
 * breakpoint is `md`, not `sm`: at 640–767 px the side column plus the bubble's
 * 82% width left the strip overflowing the reading column.
 *
 * Both placements are absolute. The row is a reveal, not content: at rest it
 * must paint nothing and reserve nothing, or every prompt carries a strip of
 * empty height where its controls used to be.
 */
const ACTIONS_BESIDE_BUBBLE =
  // 16px apart, not 8: each control paints a 28px box with a 44px hit area, and
  // at an 8px gap those areas overlapped by 8px, so the copy target stole part
  // of the pencil's and vice versa.
  "absolute right-0 top-full z-10 translate-y-1 flex items-center gap-4 group-data-[revealed=true]/turn:static md:group-data-[revealed=true]/turn:absolute md:right-full md:top-1/2 md:-translate-y-1/2 md:pr-2";

/**
 * A prompt that carries a recovery line keeps its controls in the flow: on a
 * phone the floating strip and the line below it would paint in the same 12px
 * band, and the recovery targets would be covered by the copy buttons. The
 * line is the next thing the reader acts on, so the strip takes its own row
 * above it; from 768px up it stays beside the bubble.
 */
const ACTIONS_WITH_STATUS =
  "static flex items-center gap-4 md:absolute md:right-full md:top-1/2 md:-translate-y-1/2 md:pr-2";

/**
 * The quiet reveal the copy control already uses, repeated for the edit
 * control so the two behave as one row: invisible and untouchable until the
 * turn is hovered, focused, or opened by a tap.
 */
const REVEAL_ON_TURN =
  "pointer-events-none opacity-0 transition-[opacity,color,background-color,transform] duration-120 ease-m1-out focus-visible:opacity-100 group-hover/turn:pointer-events-auto group-hover/turn:opacity-100 " +
  REVEALED_ON_TURN;

/**
 * The version row follows the same reveal as the actions and is out of flow for
 * the same reason. On a phone it sits one row under the action strip; from
 * `md` up the actions are beside the bubble, so it can sit directly under it.
 */
const BRANCH_NAV_PLACEMENT =
  "absolute right-0 top-full z-10 translate-y-14 group-data-[revealed=true]/turn:translate-y-1 group-data-[revealed=true]/turn:static md:group-data-[revealed=true]/turn:absolute md:translate-y-1";
const BRANCH_NAV_REVEAL =
  "pointer-events-none opacity-0 transition-opacity duration-120 ease-m1-out group-hover/turn:pointer-events-auto group-hover/turn:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 " +
  REVEALED_ON_TURN;

/**
 * The quiet arrows used when the version nav shares a row with the message
 * actions. They keep the primitive's 44px hit area; only the painted box
 * shrinks to the 28px the rest of that row uses.
 */
const QUIET_BRANCH_ARROW = "h-7 w-7 [&_svg]:h-3.5 [&_svg]:w-3.5";

/**
 * Branch navigation: how many siblings this turn has, and the two controls
 * that switch between them. It is a real control row, opened by the same
 * hover, focus, or tap that opens the turn's actions; the count stays in the
 * live region, so a screen reader reaches it whether or not it is painted.
 *
 * Both buttons are ordinary buttons, so Tab reaches them and Enter or Space
 * switches the branch; ArrowLeft and ArrowRight do the same while focus is in
 * the row. The ends are disabled rather than wrapping, so the count always
 * matches what pressing again would do.
 *
 * `quiet` draws the arrows at the 28px control size the transcript's action
 * rows use, on both the prompt's branch row and the reply footer. The hit area
 * does not shrink: 44px stays the target on every pointer.
 */
export function M1BranchNav({
  index,
  count,
  onSelect,
  subject,
  parentKey,
  disabled = false,
  quiet = false,
  focusOnMount = false,
  standalone = false,
  pinned = false,
  onFocusConsumed
}: M1BranchControl & {
  quiet?: boolean;
  focusOnMount?: boolean;
  /** Not inside another control row: place the nav relative to the turn. */
  standalone?: boolean;
  /**
   * Join the flow instead of floating under the bubble. A recovery line sits
   * below this row, so a floating placement would paint both in the same band
   * and one would steal the other's targets on a phone.
   */
  pinned?: boolean;
  onFocusConsumed?: () => void;
}) {
  const groupRef = useRef<HTMLDivElement>(null);
  const onFocusConsumedRef = useRef(onFocusConsumed);
  useEffect(() => {
    onFocusConsumedRef.current = onFocusConsumed;
  });

  // A fork replaces the reply that carried the Regenerate button, so the
  // keyboard would otherwise land on the body. The version row is the control
  // the reader is most likely to want next, and it names what just happened.
  // Focus is taken only when it is free: a reader typing a queued follow-up
  // keeps the composer. The request is one-shot either way.
  useLayoutEffect(() => {
    if (!focusOnMount) return;
    const active = typeof document === "undefined" ? null : document.activeElement;
    if (active === null || active === document.body) groupRef.current?.focus();
    onFocusConsumedRef.current?.();
  }, [focusOnMount]);
  /**
   * Switching to an end disables the arrow that was just pressed, and a
   * control that becomes disabled loses focus to the body. Remember the step
   * so focus can land on the row itself: the next arrow press still works and
   * the count's live region keeps its home.
   */
  const pendingGroupFocusRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const expected = pendingGroupFocusRef.current;
    if (expected === null || index !== expected) return;
    pendingGroupFocusRef.current = null;
    groupRef.current?.focus();
  }, [count, index]);

  if (count < 2) return null;

  const step = (target: number): void => {
    if (disabled) return;
    if (target >= 1 && target <= count && target !== index) {
      if (target === 1 || target === count) pendingGroupFocusRef.current = target;
      onSelect(target);
    }
  };

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    step(event.key === "ArrowLeft" ? index - 1 : index + 1);
  }

  return (
    <div
      ref={groupRef}
      role="group"
      aria-label={`${count} versions of this ${subject}`}
      data-testid="m1-branch-nav"
      data-branch-parent-key={parentKey}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className={
        "flex items-center gap-2 rounded-m1-xs text-m1-xs text-m1-ink-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-canvas " +
        (pinned ? "" : standalone ? BRANCH_NAV_PLACEMENT + " " : "") +
        BRANCH_NAV_REVEAL
      }
    >
      <M1IconButton
        aria-label={`Previous version of this ${subject}`}
        data-testid="m1-branch-previous"
        disabled={disabled || index <= 1}
        onClick={() => step(index - 1)}
        className={quiet ? QUIET_BRANCH_ARROW : undefined}
      >
        <ChevronLeft aria-hidden="true" />
      </M1IconButton>
      <span data-testid="m1-branch-count" className="tabular-nums" aria-live="polite">
        {index} of {count}
      </span>
      <M1IconButton
        aria-label={`Next version of this ${subject}`}
        data-testid="m1-branch-next"
        disabled={disabled || index >= count}
        onClick={() => step(index + 1)}
        className={quiet ? QUIET_BRANCH_ARROW : undefined}
      >
        <ChevronRight aria-hidden="true" />
      </M1IconButton>
    </div>
  );
}

/**
 * The inline editor for one user turn. Saving forks; cancelling restores the
 * stored text. Enter saves and Escape cancels, because this is a prompt being
 * rewritten rather than a document being composed; Shift+Enter keeps the
 * newline.
 *
 * An accepted save closes the editor from the caller. A refused one — a reply
 * started, or the store rejected the fork — leaves it open with the typed text
 * intact, the way the composer keeps a draft when a send is refused.
 */
function M1UserTurnEditor({
  text,
  busy,
  onSave,
  onCancel
}: {
  text: string;
  /** A reply is arriving, so a fork would race it. */
  busy: boolean;
  /** Resolves to whether the fork was stored. */
  onSave: (text: string) => boolean | Promise<boolean>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(text);
  const [saving, setSaving] = useState(false);
  const fieldRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const field = fieldRef.current;
    if (field === null) return;
    field.focus();
    // The caret belongs at the end of the prompt being edited, not at its
    // start, so typing continues the sentence the reader came to change.
    field.setSelectionRange(field.value.length, field.value.length);
  }, []);

  const trimmed = value.trim();
  const disabled = busy || saving;
  const save = (): void => {
    if (trimmed === "" || disabled) return;
    setSaving(true);
    void (async () => {
      let accepted = false;
      try {
        accepted = await onSave(trimmed);
      } catch {
        accepted = false;
      }
      // The caller unmounts the editor when it accepts, so this is only a
      // meaningful update on the refused path.
      setSaving(false);
      if (!accepted) fieldRef.current?.focus();
    })();
  };

  return (
    <div className="flex w-full flex-col gap-1">
      <M1Textarea
        ref={fieldRef}
        label="Your message"
        data-testid="m1-edit-field"
        rows={3}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onCancel();
            return;
          }
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            save();
          }
        }}
      />
      <div className="flex items-center justify-end gap-3">
        <M1Button variant="ghost" size="md" data-testid="m1-edit-cancel" onClick={onCancel}>
          Cancel
        </M1Button>
        <M1Button
          variant="secondary"
          size="md"
          data-testid="m1-edit-save"
          disabled={trimmed === "" || disabled}
          aria-busy={saving}
          onClick={save}
        >
          Save version
        </M1Button>
      </div>
    </div>
  );
}

/**
 * Photos for one user turn: the synced attachment rows first, or this device's
 * legacy IndexedDB record when the row predates synced photos.
 */
function useMessagePhotos(
  messageId: string | undefined,
  attachments: readonly MessageAttachment[] | undefined
): readonly Pick<LocalPhoto, "id" | "name" | "type" | "size" | "data">[] {
  const synced = attachments !== undefined && attachments.length > 0;
  const [localPhotos, setLocalPhotos] = useState<readonly LocalPhoto[]>(() =>
    synced ? [] : cachedMessagePhotos(messageId)
  );
  useEffect(() => {
    if (synced) return;
    let cancelled = false;
    if (messageId === undefined || messageId === "") {
      setLocalPhotos([]);
      return;
    }
    const cached = cachedMessagePhotos(messageId);
    if (cached.length > 0) {
      setLocalPhotos(cached);
      return;
    }
    void loadMessagePhotos(messageId)
      .then((loaded) => {
        if (!cancelled) setLocalPhotos(loaded);
      })
      .catch(() => {
        if (!cancelled) setLocalPhotos([]);
      });
    return () => {
      cancelled = true;
    };
  }, [messageId, synced]);
  return synced ? attachments : localPhotos;
}

export function M1UserMessage({
  text,
  writeText,
  onEdit,
  editDisabled = false,
  onBranch,
  branchingDisabled = false,
  branchCount = 0,
  branch,
  status,
  onQuote,
  messageId,
  attachments,
  enter = false,
  readAloudLocked = false,
  readAloudHint
}: M1UserTurnProps) {
  const [editing, setEditing] = useState(false);
  const [photoViewerIndex, setPhotoViewerIndex] = useState<number | null>(null);
  const photos = useMessagePhotos(messageId, attachments);
  const composed = splitComposedMessage(text);
  const reveal = useMessageActionsReveal<HTMLDivElement>(useId());
  // The prompt is what the reader sees. Quoting the stored text would carry
  // every attached document's 100k characters into the next message, so a
  // message that is only documents quotes their names instead.
  const quoteText =
    composed.prompt.trim() !== ""
      ? composed.prompt
      : composed.documents.map((document) => document.name).join(", ") || text;
  const quote = useQuoteDrag<HTMLDivElement>(() => onQuote?.(quoteText));
  const pointer = onQuote === undefined ? reveal.bind : mergeTurnPointer(reveal.bind, quote.bind);

  return (
    <div
      data-m1-turn="user"
      data-revealed={reveal.revealed ? "true" : undefined}
      data-quoting={quote.active ? "true" : undefined}
      data-quote-drag={onQuote === undefined ? undefined : "true"}
      data-quote-text={onQuote === undefined ? undefined : quoteText}
      className="group/turn flex justify-end transition-transform duration-180 ease-m1-out"
      style={onQuote === undefined ? undefined : quoteDragStyle(quote)}
      {...pointer}
    >
      {/* The strip belongs to the bubble, not to the column: beside the bubble
          it centres on the bubble's own height, and under it (on a phone) it
          keeps the bubble's edge. The wrapper is content-sized for that reason:
          an absolute strip measured against the full 82%/520px column would
          sit at the far left of every short prompt. Only the editor takes the
          whole column. */}
      {/* Below 768px the action strip floats under the bubble and the version
          row sits one line under it; from `md` up the actions move beside the
          bubble and the version row sits directly beneath it. Both are absolute,
          so neither reserves height at rest. */}
      <div className="relative flex w-full max-w-[min(82%,640px)] flex-col items-end gap-1 [@media(max-width:767px)]:gap-4">
        <span className="m1-sr-only">You said</span>
        <div
          className={
            editing
              ? "relative flex w-full flex-col items-end gap-1"
              : "relative flex w-fit max-w-full flex-col items-end gap-1"
          }
        >
          {editing ? (
            <M1UserTurnEditor
              text={text}
              busy={editDisabled}
              onSave={async (next) => {
                if (onEdit === undefined) return false;
                try {
                  const accepted = await onEdit(next);
                  if (!accepted) return false;
                  setEditing(false);
                  return true;
                } catch {
                  return false;
                }
              }}
              onCancel={() => setEditing(false)}
            />
          ) : (
            <>
              <div
                data-m1-bubble
                className={`max-w-full rounded-m1-bubble border border-m1-line bg-m1-user px-3 py-2 text-m1-body font-medium leading-[1.375rem] text-m1-ink${enter ? " m1-enter" : ""}`}
              >
                <div className="flex min-w-0 flex-col gap-3">
                  {photos.length === 0 ? null : (
                    <div
                      data-testid="m1-user-photos"
                      className={photos.length === 1 ? "grid gap-2" : "grid grid-cols-2 gap-2"}
                    >
                      {photos.map((photo, index) => (
                        <button
                          key={photo.id}
                          type="button"
                          data-testid="m1-user-photo-button"
                          aria-label={`View ${photo.name} larger`}
                          title="View larger"
                          onClick={() => setPhotoViewerIndex(index)}
                          className="group/photo relative block w-full cursor-zoom-in overflow-hidden rounded-m1-sm border border-m1-line focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-user"
                        >
                          <img
                            data-testid="m1-user-photo"
                            src={localPhotoDataUrl(photo)}
                            alt={photo.name}
                            className="block max-h-72 w-full object-cover"
                          />
                          <MediaExpandBadge />
                        </button>
                      ))}
                    </div>
                  )}
                  {composed.prompt === "" ? null : (
                    <span className="whitespace-pre-wrap break-words">{composed.prompt}</span>
                  )}
                  {composed.documents.map((document, index) => (
                    <M1UserDocument
                      key={`${index}-${document.name}`}
                      name={document.name}
                      text={document.text}
                    />
                  ))}
                </div>
              </div>
              <div className={status === undefined ? ACTIONS_BESIDE_BUBBLE : ACTIONS_WITH_STATUS}>
                {onEdit === undefined ? null : (
                  <M1IconButton
                    aria-label="Edit message"
                    data-testid="m1-edit-message"
                    disabled={editDisabled}
                    onClick={() => setEditing(true)}
                    className={REVEAL_ON_TURN}
                  >
                    <Pencil aria-hidden="true" />
                  </M1IconButton>
                )}
                <M1MessageActions
                  text={text}
                  writeText={writeText}
                  messageId={messageId}
                  onBranch={onBranch}
                  branchingDisabled={branchingDisabled}
                  branchCount={branchCount}
                  readAloudLocked={readAloudLocked}
                  readAloudHint={readAloudHint}
                />
              </div>
            </>
          )}
        </div>
        {editing || status === undefined ? null : <div className="pt-1">{status}</div>}
        {editing || branch === undefined ? null : (
          <M1BranchNav {...branch} quiet standalone pinned={status !== undefined} />
        )}
      </div>
      <MediaViewer
        open={photoViewerIndex !== null}
        onOpenChange={(open) => {
          if (!open) setPhotoViewerIndex(null);
        }}
        items={photos.map((photo) => ({
          id: photo.id,
          src: localPhotoDataUrl(photo),
          alt: photo.name,
          title: photo.name
        }))}
        startIndex={photoViewerIndex ?? 0}
        noun="Photo"
      />
    </div>
  );
}

/**
 * One document block inside a sent message, folded by default.
 *
 * A composed message can carry 100,000 characters of extracted text, and the
 * bubble is the reading column: rendering that as a wall of text would push the
 * conversation off screen and make the prompt hard to find. The stored message
 * keeps every character (the model received it, and Copy/Edit work on the
 * whole text); the disclosure only changes what the transcript paints. The
 * block is recognised by {@link splitComposedMessage}, so ordinary text that
 * happens to use the markers stays in the prompt.
 */
function M1UserDocument({ name, text }: { name: string; text: string }) {
  const [open, setOpen] = useState(false);

  return (
    <div
      data-testid="m1-user-document"
      className="flex min-w-0 flex-col gap-2 rounded-m1-sm border border-m1-line bg-m1-surface p-2"
    >
      <button
        type="button"
        aria-expanded={open}
        data-testid="m1-user-document-toggle"
        onClick={() => setOpen((current) => !current)}
        // The header is one 20px line, so the hit area is the pseudo-element
        // rather than a taller row: the card already owns its 8px padding.
        className="relative flex min-w-0 items-center gap-2 rounded-m1-sm text-left after:absolute after:inset-x-0 after:-inset-y-3 after:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-user"
      >
        <span
          title={name}
          className="min-w-0 flex-1 truncate text-m1-sm leading-5 font-medium text-m1-ink-2"
        >
          {name}
        </span>
        <span aria-hidden="true" className="shrink-0 text-m1-2xs uppercase leading-4 text-m1-ink-3">
          {open ? "Hide" : "Show"}
        </span>
      </button>
      {open ? (
        <div className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words text-m1-sm leading-5 text-m1-ink-2">
          {text}
        </div>
      ) : null}
    </div>
  );
}

/** One block above the answer: a separate thought, or a run of tool calls. */
type ReplyBlock =
  | { readonly kind: "thinking"; readonly key: string; readonly part: ThinkingPart }
  | { readonly kind: "trace"; readonly key: string; readonly steps: readonly AgentTraceStep[] };

function blockAt(entry: { readonly at: number }): number {
  return Number.isFinite(entry.at) ? entry.at : Number.MAX_SAFE_INTEGER;
}

/**
 * Places reasoning and tool calls in the order they happened.
 *
 * A reply keeps the tool calls it issued as `steps` and its reasoning as
 * `thinking`; both carry a start time. Sorting them before grouping is what
 * lets thinking appear between two calls instead of being pushed above the
 * whole trace. Consecutive calls stay one folded trace, so a run interrupted
 * by a thought reads as two runs rather than one list out of order.
 */
function replyBlocks(
  thinking: readonly ThinkingPart[] | undefined,
  steps: readonly AgentTraceStep[] | undefined
): readonly ReplyBlock[] {
  const thoughts = thinking ?? [];
  const calls = steps ?? [];
  if (thoughts.length === 0) {
    return calls.length === 0 ? [] : [{ kind: "trace", key: "trace", steps: calls }];
  }

  const entries: Array<
    | {
        readonly kind: "thinking";
        readonly at: number;
        readonly part: ThinkingPart;
        readonly key: string;
      }
    | {
        readonly kind: "step";
        readonly at: number;
        readonly step: AgentTraceStep;
        readonly key: string;
      }
  > = [];
  thoughts.forEach((part, index) => {
    entries.push({
      kind: "thinking",
      at: Date.parse(part.startedAt),
      part,
      key: `thinking-${part.startedAt}-${index}`
    });
  });
  for (const step of calls) {
    entries.push({
      kind: "step",
      at: Date.parse(step.startedAt),
      step,
      key: `step-${step.id}`
    });
  }
  entries.sort((left, right) => blockAt(left) - blockAt(right));

  const blocks: ReplyBlock[] = [];
  let run: AgentTraceStep[] = [];
  const flush = (): void => {
    if (run.length === 0) return;
    blocks.push({ kind: "trace", key: `trace-${run[0]?.id ?? blocks.length}`, steps: run });
    run = [];
  };
  for (const entry of entries) {
    if (entry.kind === "thinking") {
      flush();
      blocks.push({ kind: "thinking", key: entry.key, part: entry.part });
    } else {
      run.push(entry.step);
    }
  }
  flush();
  return blocks;
}

export function M1AssistantMessage({
  text,
  writeText,
  interrupted = false,
  onRetry,
  retryDisabled = false,
  onRegenerate,
  regenerateDisabled = false,
  onBranch,
  branchingDisabled = false,
  branchCount = 0,
  branch,
  branchFocus = false,
  onBranchFocus,
  actionsInFlow = false,
  revealed = false,
  steps,
  thinking,
  verbose = false,
  onQuote,
  messageId,
  spokenTarget,
  readAloudLocked = false,
  readAloudHint
}: M1AssistantTurnProps) {
  const reveal = useMessageActionsReveal<HTMLDivElement>(useId());
  const open = reveal.revealed || revealed;
  const quote = useQuoteDrag<HTMLDivElement>(() => onQuote?.(text));
  const pointer = onQuote === undefined ? reveal.bind : mergeTurnPointer(reveal.bind, quote.bind);

  return (
    <div
      data-m1-turn="assistant"
      data-revealed={open ? "true" : undefined}
      data-quoting={quote.active ? "true" : undefined}
      data-quote-drag={onQuote === undefined ? undefined : "true"}
      data-quote-text={onQuote === undefined ? undefined : text}
      className="group/turn relative flex min-w-0 flex-col gap-2 text-m1-body leading-[1.625rem] text-m1-ink transition-transform duration-180 ease-m1-out"
      style={onQuote === undefined ? undefined : quoteDragStyle(quote)}
      {...pointer}
    >
      {/* The reply's box, and the containing block for its out-of-flow rows.
          Anchoring them here rather than to the turn root is what puts them on
          the message's left edge, which is the reading column's own edge: the
          turn is one column at every width. The y is unchanged either way:
          this column is the turn's last child and its own bottom. */}
      <div className="relative flex min-w-0 flex-1 flex-col gap-1">
        <span className="m1-sr-only">Cottage said</span>
        <ReplyBlocks
          thinking={thinking}
          steps={steps}
          verbose={verbose}
          streaming={false}
          // A tool-only turn has no text: the blocks are the whole answer, so
          // an empty Markdown block must not add its 8px gap.
          children={
            text.trim() === "" ? undefined : (
              <SpokenReplyText
                text={text}
                target={turnSpokenTargets(messageId, spokenTarget)}
                className="markdown-body max-w-[600px]"
              />
            )
          }
        />
        {interrupted ? (
          <p
            data-testid="m1-turn-interrupted"
            className="flex items-center gap-2 text-m1-xs leading-5 text-m1-ink-2"
          >
            <span className="h-1 w-1 shrink-0 rounded-full bg-m1-ink-3" aria-hidden="true" />
            Reply interrupted.
            {onRetry ? (
              <button
                type="button"
                data-testid="m1-retry-interrupted"
                aria-label="Retry interrupted reply"
                disabled={retryDisabled}
                onClick={onRetry}
                className="relative rounded-m1-sm font-medium text-m1-ink-2 transition-colors duration-120 ease-m1-out after:absolute after:-inset-3 after:content-[''] enabled:hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-canvas disabled:cursor-default disabled:text-m1-disabled-ink"
              >
                Retry
              </button>
            ) : null}
          </p>
        ) : null}
        {branch === undefined ? (
          actionsInFlow ? (
            // The row is real content for the live edge and for the recovery
            // states: the newest reply, a failure note, or an interrupted reply
            // that offers Retry. It joins the turn's column 4px under the text,
            // so the composer and the note are never painted through the icons'
            // 44px targets. Every older reply keeps its row out of flow.
            <div className="flex items-center">
              <M1MessageActions
                text={text}
                writeText={writeText}
                messageId={messageId}
                onRegenerate={onRegenerate}
                regenerateDisabled={regenerateDisabled}
                onBranch={onBranch}
                branchingDisabled={branchingDisabled}
                branchCount={branchCount}
                revealed={open}
                readAloudLocked={readAloudLocked}
                readAloudHint={readAloudHint}
              />
            </div>
          ) : (
            <M1MessageActions
              text={text}
              writeText={writeText}
              messageId={messageId}
              onRegenerate={onRegenerate}
              regenerateDisabled={regenerateDisabled}
              onBranch={onBranch}
              branchingDisabled={branchingDisabled}
              branchCount={branchCount}
              className={ACTIONS_BELOW_TEXT}
              readAloudLocked={readAloudLocked}
              readAloudHint={readAloudHint}
            />
          )
        ) : (
          <div data-testid="m1-reply-footer" className={REPLY_FOOTER}>
            {/* The footer is out of flow, so a hidden nav and action row reserve
              no height. On a phone the tap that opens them returns the row to
              flow below the reply; on desktop it floats under the text. */}
            <M1BranchNav
              {...branch}
              quiet
              focusOnMount={branchFocus}
              onFocusConsumed={onBranchFocus}
            />
            <M1MessageActions
              text={text}
              writeText={writeText}
              messageId={messageId}
              onRegenerate={onRegenerate}
              regenerateDisabled={regenerateDisabled}
              onBranch={onBranch}
              branchingDisabled={branchingDisabled}
              branchCount={branchCount}
              revealed={open}
              readAloudLocked={readAloudLocked}
              readAloudHint={readAloudHint}
            />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The live reply goes through the same Markdown pipeline as a committed one, so
 * the transcript does not re-render from source the moment the stream ends.
 * Nothing is appended after the Markdown: the last block keeps its
 * `:last-child` margin while streaming and at completion.
 */
export function M1AssistantStreaming({
  text,
  steps,
  thinking,
  verbose = false,
  messageId,
  spokenTarget,
  reservedActionRow = "row"
}: {
  text: string;
  /** The calls behind the live reply; drawn in the reply's own column. */
  steps?: readonly AgentTraceStep[];
  /** Reasoning that has streamed so far, one block per stretch. */
  thinking?: readonly ThinkingPart[];
  /** Opens the trace's failed and denied rows when its list is expanded. */
  verbose?: boolean;
  /** The stored turn's message id; shared by read aloud and its word highlight. */
  messageId?: string;
  /** Extra spoken-highlight target, such as the voice-mode reply target. */
  spokenTarget?: string;
  /**
   * Which footer the committed turn will draw below the reply: its plain
   * in-flow action row, or the version footer a reply with siblings uses. The
   * version footer is in flow only on a phone; on desktop it floats under the
   * turn and reserves nothing.
   */
  reservedActionRow?: "row" | "versions";
}) {
  return (
    <div
      data-m1-turn="assistant"
      className="flex min-w-0 flex-col gap-2 text-m1-body leading-[1.625rem] text-m1-ink"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <ReplyBlocks
          thinking={thinking}
          steps={steps}
          verbose={verbose}
          streaming
          children={
            text.trim() === "" ? undefined : (
              <SpokenReplyText
                text={text}
                target={turnSpokenTargets(messageId, spokenTarget)}
                className="markdown-body min-w-0 max-w-[600px]"
                streaming
              />
            )
          }
        />
        {/* Reserve the exact footer the committed turn will draw (h-7 after
            the column's gap-1) while streaming so the handoff to the stored
            turn cannot change the log's height or scroll position. A reply
            with versions keeps that footer out of flow from md up. */}
        <div
          data-testid="m1-streaming-actions-space"
          aria-hidden="true"
          className={`h-7 shrink-0${reservedActionRow === "versions" ? " md:hidden" : ""}`}
        />
      </div>
    </div>
  );
}

export function M1AssistantPending({
  thinking = false,
  label
}: {
  readonly thinking?: boolean;
  readonly label?: string;
}) {
  const statusLabel = label ?? (thinking ? "Cottage is thinking" : "Cottage is responding");
  return (
    <div
      data-m1-turn="assistant"
      className="flex h-[1.625rem] items-center gap-1.5"
      role="status"
      aria-label={statusLabel}
    >
      {label !== undefined ? (
        <span
          data-testid="m1-assistant-pending-label"
          className="text-m1-sm leading-5 text-m1-ink-3"
          aria-hidden="true"
        >
          {label}
        </span>
      ) : thinking ? (
        <span className="text-m1-sm leading-5 text-m1-ink-3" aria-hidden="true">
          Thinking…
        </span>
      ) : null}
      <span className="m1-thinking-dot h-1 w-1 rounded-full bg-m1-ink-3" aria-hidden="true" />
      <span className="m1-thinking-dot h-1 w-1 rounded-full bg-m1-ink-3" aria-hidden="true" />
      <span className="m1-thinking-dot h-1 w-1 rounded-full bg-m1-ink-3" aria-hidden="true" />
    </div>
  );
}
