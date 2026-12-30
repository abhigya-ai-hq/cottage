/**
 * Voice mode on a phone: centre stage with the chat hidden, or a bottom deck
 * over the real conversation.
 *
 * ## Two views of one mode
 *
 * While the orb is centred the screen belongs to the mode alone: one orb, its
 * state, mute and end controls, and a pull-down hint. The chat is not painted
 * behind it. Dragging the orb down (or pressing the hint) docks the orb into a
 * paper deck at the bottom of the normal chat, which comes back word for word
 * from `M1Chat`'s own log. There is no copied transcript anywhere: the chat
 * bubble and the model reply shown over the deck are the conversation itself,
 * and the reply text is the same stream the voice loop speaks.
 *
 * ## No transcription-route copy
 *
 * The surface says where the turn is — Listening, Hearing you, Thinking,
 * Speaking — and reports errors when they happen. It does not explain how the
 * phone transcribes a turn; that line was noise in the middle of a call.
 *
 * ## The wave
 *
 * The orb's five bars are the microphone's measured level, the same input the
 * desktop orb draws: they appear only while listening with a positive sample
 * and go quiet when the room is. Transcribing, thinking and speaking draw no
 * bars. See `M1VoiceOrb`.
 *
 * ## Motion
 *
 * Both views live in one overlay and share one orb. While dragging, that orb
 * follows the finger exactly between its centre and deck anchors as the
 * backdrop fades and the deck rises; releasing settles into the chosen view
 * with the 260 ms drawer step from the shared motion tokens. The chat behind
 * is the real one, so it is revealed continuously rather than swapped in.
 * `prefers-reduced-motion: reduce` removes the travel, not the state. See
 * `m1.css` → `m1-voice-*`.
 *
 * ## Exits
 *
 * A phone has no hardware Escape, so the close controls sit beside the orb; the
 * mode's app-wide exits — a conversation switch, sign-out, a hidden page on iOS
 * (Android pauses the capture and keeps the mode) — still run through the loop
 * that owns them. A failed turn reports its reason under the state and keeps
 * listening.
 *
 * ## Permission prompts
 *
 * When an agent turn waits for permission, the mode says `Permission needed`
 * and the active view — centre stage or docked deck — carries the one answer
 * card. The inactive view renders no copy of it, so one request has one set of
 * controls. Answering or denying leaves the mode running.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement
} from "react";
import { ArrowDown, ArrowUp, Mic, MicOff, Volume2, X } from "lucide-react";

import { cn } from "@/utils/utils";
import type { VoiceLoopState } from "../voiceLoop";
import { M1VoiceOrb } from "./M1VoiceOrb";
import { M1Button } from "../ui/M1Button";
import { M1IconButton } from "../ui/M1IconButton";
import { focusableWithin, trapTab } from "./focusTrap";
import { voiceAnnouncement, voiceCopy, voiceMuted } from "./voiceCopy";
import { SpokenReplyText } from "../spoken/SpokenReplyText";
import { useM1VoiceLevelSignal, type VoiceLevelFrame } from "./useM1VoiceLevel";

/** How strong the warm paper wash gets at a full measured peak. */
const WASH_MAX = 0.95;

/**
 * How far a finger travels to open or close the deck. A constant rather than a
 * measured height: the gesture is the same on every phone, and a short pull is
 * already not a decision.
 */
const DRAG_TRAVEL = 240;

/** Past this share of the travel, releasing opens or closes the deck. */
const SNAP_AT = 0.35;

/** The movement that makes a press a drag. */
const DRAG_SLOP = 6;

/** The docked orb is the same 116 px orb scaled down to 104 px. */
const DOCK_SCALE = 104 / 116;

const MOTION =
  "transition-[transform,opacity] duration-260 ease-m1-drawer motion-reduce:transition-none";

interface OrbAnchor {
  readonly x: number;
  readonly y: number;
}

function clamp(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** The vertical layout offset of an element inside an ancestor, ignoring transforms. */
function offsetTopWithin(element: HTMLElement, ancestor: HTMLElement): number | null {
  let total = 0;
  let node: HTMLElement | null = element;
  while (node !== null && node !== ancestor) {
    total += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  return node === ancestor ? total : null;
}

function washOpacity(level: number | null): number {
  if (level === null || !Number.isFinite(level) || level <= 0) return 0;
  return Math.min(1, level) * WASH_MAX;
}

/**
 * The live wash reads the same measured peak as the orb and writes only the
 * layer's opacity, outside React. It never mounts, moves or unmounts content,
 * so a syllable costs one style write on an already promoted layer.
 */
function M1VoiceWashLive({
  active,
  read,
  scheduleFrame
}: {
  readonly active: boolean;
  readonly read: () => number | null;
  readonly scheduleFrame?: VoiceLevelFrame;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const paint = useCallback((level: number | null): void => {
    const node = ref.current;
    if (node !== null) node.style.opacity = washOpacity(level).toFixed(3);
  }, []);
  useM1VoiceLevelSignal({ active, read, scheduleFrame, onLevel: paint });
  return (
    <div
      ref={ref}
      aria-hidden="true"
      data-testid="m1-voice-wash"
      className="m1-voice-wash pointer-events-none absolute inset-0 z-0"
      style={{ opacity: 0 }}
    />
  );
}

function M1VoiceWash({
  active,
  level,
  levelRead,
  scheduleFrame
}: {
  readonly active: boolean;
  readonly level: number | null;
  readonly levelRead?: () => number | null;
  readonly scheduleFrame?: VoiceLevelFrame;
}) {
  if (levelRead !== undefined) {
    return <M1VoiceWashLive active={active} read={levelRead} scheduleFrame={scheduleFrame} />;
  }
  return (
    <div
      aria-hidden="true"
      data-testid="m1-voice-wash"
      className="m1-voice-wash pointer-events-none absolute inset-0 z-0"
      style={{ opacity: washOpacity(active ? level : null) }}
    />
  );
}

/** The short line under the deck's state, or the centre-stage pull hint. */
function stateHint(state: VoiceLoopState, muted: boolean, open: boolean): string {
  if (!open) return "Drag down for thread";
  if (muted) return "Tap Unmute to speak again";
  if (state === "speaking") return "Tap orb to interrupt";
  if (state === "thinking") return "Wait for the reply";
  return "Drag orb up for centre stage";
}

export interface M1VoicePhoneProps {
  /** Where the turn is. `off` is only drawn to say why the mode is not running. */
  readonly state: VoiceLoopState;
  /** Why the mode did not start, ended without the reader, or failed a turn. */
  readonly error?: string | null;
  /** Whether the mode is on with its microphone off. */
  readonly muted?: boolean;
  /** The microphone's measured peak in `0..1`, or `null` when unmeasured. */
  readonly level?: number | null;
  /** Whether a live measured source may draw bars right now. */
  readonly levelActive?: boolean;
  /** The shell's current measured peak, read directly every animation frame. */
  readonly levelRead?: () => number | null;
  /** Test seam: the frame clock for a live measured source. */
  readonly scheduleFrame?: VoiceLevelFrame;
  /** The reply being spoken; shown on centre stage while speaking. */
  readonly speakingReply?: string | null;
  /** Ends the mode. */
  readonly onStop: () => void;
  /** Stops the reply and returns to the microphone the mode holds. */
  readonly onInterrupt: () => void;
  /** Turns the microphone off without ending the mode, or back on. */
  readonly onToggleMute: () => void;
  /** The pending agent permission card, shown only in the active view. */
  readonly permission?: ReactElement | null;
  /** Controlled deck state: false is centre stage, true is the docked deck. */
  readonly open?: boolean;
  /** Called when a drag or the hint asks for the other view. */
  readonly onOpenChange?: (open: boolean) => void;
  /** Story and test seam: draw the deck already open. */
  readonly initialOpen?: boolean;
}

export function M1VoicePhone({
  state,
  error = null,
  muted = false,
  level = null,
  levelActive = false,
  levelRead,
  scheduleFrame,
  speakingReply = null,
  onStop,
  onInterrupt,
  onToggleMute,
  permission = null,
  open: controlledOpen,
  onOpenChange,
  initialOpen = false
}: M1VoicePhoneProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(initialOpen);
  const open = controlledOpen ?? uncontrolledOpen;

  // One overlay tree holds both views. `progress` runs 0 (centre stage) to 1
  // (docked deck): it follows the finger while dragging and moves straight to
  // the open target on release so the drawer transition starts in that render,
  // with no intermediate frame at the old value.
  const rootRef = useRef<HTMLDivElement>(null);
  const centreSlotRef = useRef<HTMLDivElement>(null);
  const centreContentRef = useRef<HTMLDivElement>(null);
  const deckLayerRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [anchors, setAnchors] = useState<{ centre: OrbAnchor; deck: OrbAnchor }>({
    centre: { x: 0, y: 0 },
    deck: { x: 0, y: 0 }
  });
  const [progress, setProgress] = useState(open ? 1 : 0);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ id: number; startY: number; moved: boolean } | null>(null);
  const suppressPress = useRef(false);

  const offMic = voiceMuted(state, muted);
  const permissionPending = permission !== null;
  const copy = voiceCopy(state, muted, permissionPending);
  const stopped = state === "off";
  // A stopped mode has no deck to dock into: its reason and one way out are
  // the whole surface, wherever the mode was when it ended.
  const onCentre = stopped || !open;

  const setOpen = useCallback(
    (next: boolean): void => {
      if (controlledOpen === undefined) {
        setUncontrolledOpen(next);
        setProgress(next ? 1 : 0);
      }
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange]
  );

  // Settle the progress to the open target after a release, a hint press or a
  // controlled prop change. A layout effect runs before paint, so the drawer
  // starts from the frame the source of truth changed in.
  useLayoutEffect(() => {
    if (dragging) return;
    setProgress(open ? 1 : 0);
  }, [open, dragging]);

  const measureAnchors = useCallback(() => {
    const root = rootRef.current;
    if (root === null || typeof root.getBoundingClientRect !== "function") return;
    const rootRect = root.getBoundingClientRect();
    if (rootRect.width === 0 || rootRect.height === 0) return;
    const slot = centreSlotRef.current;
    const slotRect =
      slot !== null && typeof slot.getBoundingClientRect === "function"
        ? slot.getBoundingClientRect()
        : null;
    const panel = panelRef.current;
    const deckTop = panel === null ? null : offsetTopWithin(panel, root);
    const centre =
      slotRect !== null && slotRect.width > 0
        ? { x: slotRect.left + slotRect.width / 2, y: slotRect.top + slotRect.height / 2 }
        : { x: rootRect.left + rootRect.width / 2, y: rootRect.top + rootRect.height / 2 };
    const deck = {
      x: rootRect.left + rootRect.width / 2,
      y: rootRect.top + (deckTop ?? rootRect.height - 176)
    };
    setAnchors((previous) =>
      Math.abs(previous.centre.x - centre.x) < 0.5 &&
      Math.abs(previous.centre.y - centre.y) < 0.5 &&
      Math.abs(previous.deck.x - deck.x) < 0.5 &&
      Math.abs(previous.deck.y - deck.y) < 0.5
        ? previous
        : { centre, deck }
    );
  }, []);

  // The centre column is vertically centred, so a reply card or error appearing
  // moves the orb slot without resizing it. Re-measure before paint whenever
  // that content changes; the slot itself never resizes.
  useLayoutEffect(() => {
    measureAnchors();
  }, [measureAnchors, state, speakingReply, error, muted, open, permissionPending]);

  // The anchors depend on layout, which fonts and rotation can change. Ref
  // measurement runs before paint; a resize or element resize re-measures.
  useLayoutEffect(() => {
    measureAnchors();
    if (typeof window === "undefined") return;
    window.addEventListener("resize", measureAnchors);
    const Observer = globalThis.ResizeObserver;
    let observer: ResizeObserver | null = null;
    if (typeof Observer === "function") {
      observer = new Observer(() => measureAnchors());
      for (const element of [
        rootRef.current,
        centreSlotRef.current,
        centreContentRef.current,
        panelRef.current
      ]) {
        if (element !== null) observer.observe(element);
      }
    }
    let cancelled = false;
    const fonts = typeof document === "undefined" ? undefined : document.fonts;
    if (fonts !== undefined) {
      void fonts.ready.then(() => {
        if (!cancelled) measureAnchors();
      });
    }
    return () => {
      cancelled = true;
      window.removeEventListener("resize", measureAnchors);
      observer?.disconnect();
    };
  }, [measureAnchors]);

  const beginDrag = useCallback((event: ReactPointerEvent<HTMLButtonElement>): void => {
    suppressPress.current = false;
    drag.current = { id: event.pointerId, startY: event.clientY, moved: false };
    setDragging(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }, []);

  const moveDrag = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>): void => {
      const current = drag.current;
      if (current === null || current.id !== event.pointerId) return;
      const dy = event.clientY - current.startY;
      if (Math.abs(dy) > DRAG_SLOP) current.moved = true;
      if (!current.moved) return;
      // Centre stage pulls down; the docked orb pulls up.
      if (!open && dy > 0) setProgress(clamp(dy / DRAG_TRAVEL));
      else if (open && dy < 0) setProgress(clamp(1 + dy / DRAG_TRAVEL));
    },
    [open]
  );

  const endDrag = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>): void => {
      const current = drag.current;
      if (current === null || current.id !== event.pointerId) return;
      drag.current = null;
      setDragging(false);
      suppressPress.current = current.moved;
      const dy = event.clientY - current.startY;
      if (!current.moved) return;
      if (!open && dy >= DRAG_TRAVEL * SNAP_AT) setOpen(true);
      else if (open && -dy >= DRAG_TRAVEL * SNAP_AT) setOpen(false);
      else setProgress(open ? 1 : 0);
    },
    [open, setOpen]
  );

  /** The orb's press, with the release of a drag filtered out first. */
  const press = (action: () => void): void => {
    if (suppressPress.current) {
      suppressPress.current = false;
      return;
    }
    action();
  };

  const pressHint = (): void => {
    setOpen(!open);
  };

  // While the centre screen is up it is a modal: it takes focus when it opens
  // and gives it back when it leaves. The covered chat body is inert, so a
  // focus left there would drop the reader on BODY behind the dialog.
  useEffect(() => {
    if (!onCentre) return;
    const dialog = rootRef.current;
    const document = (globalThis as { readonly document?: Document }).document;
    if (dialog === null) return;
    const previous = (document?.activeElement as HTMLElement | null) ?? null;
    dialog.focus();
    return () => {
      previous?.focus?.();
    };
  }, [onCentre]);

  // When the deck opens the dialog leaves the modal state; hand focus to the
  // voice region so the reader stays on the voice controls instead of the body.
  useEffect(() => {
    if (onCentre) return;
    rootRef.current?.focus();
  }, [onCentre]);

  // Tab is trapped in the centre dialog because the app shell is its ancestor
  // and cannot be marked inert without covering the dialog too. The docked deck
  // is part of the chat again, so tab moves through both normally.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (open) return;
    const dialog = rootRef.current;
    if (dialog === null) return;
    const document = dialog.ownerDocument;
    trapTab(event, focusableWithin(dialog), document.activeElement, dialog);
  };

  const motion = dragging ? "" : MOTION;
  const orbX = anchors.centre.x + (anchors.deck.x - anchors.centre.x) * progress;
  const orbY = anchors.centre.y + (anchors.deck.y - anchors.centre.y) * progress;
  const orbScale = 1 - (1 - DOCK_SCALE) * progress;
  // The orb lives at the overlay's origin and moves only through transform, so
  // a release transitions the same property that followed the finger.
  const orbStyle = {
    transform: `translate(${orbX}px, ${orbY}px) translate(-50%, -50%) scale(${orbScale})`,
    willChange: "transform, opacity"
  };
  // The deck arrives a little ahead of the orb's landing so the paper is
  // already rising under it instead of appearing after the drop.
  const deckReveal = Math.min(1, progress * 1.35);
  const orbPress = (): void => press(state === "speaking" ? onInterrupt : onStop);

  const announcement = (
    <p
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid="m1-voice-phone-announcement"
      className="m1-sr-only"
    >
      {voiceAnnouncement(state, error, muted, permissionPending)}
    </p>
  );

  // A mode that ended without the reader keeps the reason and one way out.
  if (stopped) {
    return (
      <div
        ref={rootRef}
        data-testid="m1-voice-phone"
        data-voice-state={state}
        data-state="closed"
        data-view="centre"
        role="dialog"
        aria-modal="true"
        aria-label="Voice mode"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="fixed inset-0 z-50 flex flex-col overflow-hidden bg-m1-canvas text-m1-ink"
      >
        {announcement}
        <header className="shrink-0 px-4 pb-2 pt-[calc(var(--m1-safe-t)+8px)]">
          <div className="mx-auto flex w-full max-w-[34rem] items-center justify-center gap-4">
            <h1 className="text-m1-title font-semibold text-m1-ink">Voice mode</h1>
          </div>
        </header>
        <main className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-4 pb-[calc(var(--m1-safe-b)+24px)] text-center">
          <p data-testid="m1-voice-phone-copy" className="text-m1-body leading-6 text-m1-ink-2">
            {copy}
          </p>
          {error === null ? null : (
            <p
              data-testid="m1-voice-phone-error"
              className="max-w-[34rem] text-m1-sm leading-5 text-m1-danger"
            >
              {error}
            </p>
          )}
          <M1Button variant="secondary" size="lg" onClick={onStop}>
            <X aria-hidden="true" className="h-4 w-4" />
            Close voice mode
          </M1Button>
        </main>
      </div>
    );
  }

  const mutedLabel = offMic ? "Unmute microphone" : "Mute microphone";
  const hint = stateHint(state, offMic, open);
  const deckTop = (1 - progress) * 100;

  return (
    <div
      ref={rootRef}
      data-testid="m1-voice-phone"
      data-voice-state={state}
      data-state="open"
      data-view={open ? "deck" : "centre"}
      data-progress={progress.toFixed(3)}
      data-muted={offMic ? "" : undefined}
      role={open ? "region" : "dialog"}
      aria-modal={open ? undefined : "true"}
      aria-label={open ? "Voice mode controls" : "Voice mode"}
      onKeyDown={onKeyDown}
      tabIndex={-1}
      className={cn(
        "fixed inset-0 z-50 overflow-hidden text-m1-ink focus:outline-none",
        open ? "pointer-events-none" : "pointer-events-auto"
      )}
    >
      {announcement}

      {/* The canvas fades away as the deck rises, revealing the real chat. */}
      <div
        aria-hidden="true"
        data-testid="m1-voice-phone-backdrop"
        className={cn("absolute inset-0 z-0 bg-m1-canvas", motion)}
        style={{ opacity: 1 - progress }}
      />

      {/* One orb for both views: it follows the finger between the two anchors
          and scales from 116 px on the centre stage to 104 px in the deck. */}
      <div
        className={cn("absolute left-0 top-0 z-20 pointer-events-auto", motion)}
        style={orbStyle}
      >
        <M1VoiceOrb
          variant="screen"
          state={state}
          error={error}
          level={level}
          levelActive={levelActive}
          levelRead={levelRead}
          scheduleFrame={scheduleFrame}
          muted={muted}
          onPress={orbPress}
          onPressStart={beginDrag}
          onPressMove={moveDrag}
          onPressEnd={endDrag}
        />
      </div>

      {/* Centre stage: a modal canvas over the hidden chat. */}
      <div
        aria-hidden={open ? "true" : undefined}
        {...(open ? ({ inert: "" } as Record<string, string>) : {})}
        className={cn(
          "absolute inset-0 z-10 flex flex-col",
          motion,
          open ? "pointer-events-none" : "pointer-events-auto"
        )}
        // The centre copy leaves quickly so it never ghosts behind the moving
        // orb; the canvas behind it fades over the full travel.
        style={{ opacity: Math.max(0, 1 - progress * 2) }}
      >
        <M1VoiceWash
          active={state === "listening" && !offMic && !open}
          level={level}
          levelRead={levelRead}
          scheduleFrame={scheduleFrame}
        />
        <header className="relative z-10 shrink-0 px-4 pb-2 pt-[calc(var(--m1-safe-t)+8px)]">
          <div className="mx-auto flex w-full max-w-[34rem] items-center justify-center gap-4">
            <h1 className="text-m1-title font-semibold text-m1-ink">Voice mode</h1>
          </div>
        </header>

        <main className="relative z-10 flex min-h-0 flex-1 flex-col items-center justify-center px-4 pb-[calc(var(--m1-safe-b)+24px)]">
          <div ref={centreContentRef} className="flex w-full flex-col items-center gap-6">
            <div className="flex flex-col items-center gap-2">
              <div
                ref={centreSlotRef}
                aria-hidden="true"
                className="h-[116px] w-[116px] shrink-0"
              />
              <span
                data-testid={open ? undefined : "m1-voice-phone-pill"}
                className="inline-flex items-center gap-2"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "block h-2 w-2 shrink-0 rounded-full",
                    offMic ? "bg-m1-ink-3" : "bg-m1-signal"
                  )}
                />
                <span
                  key={copy}
                  data-testid={open ? undefined : "m1-voice-phone-copy"}
                  className="m1-swap text-m1-title font-semibold leading-[1.375rem] text-m1-ink"
                >
                  {copy}
                </span>
              </span>
              <button
                type="button"
                data-testid={open ? undefined : "m1-voice-phone-hint"}
                onClick={pressHint}
                aria-label="Drag down for thread"
                title="Show thread"
                className="m1-hint relative inline-flex items-center gap-1 rounded-m1-xs px-2 text-m1-xs leading-5 text-m1-ink-3 transition-colors duration-120 ease-m1-out after:absolute after:left-0 after:top-1/2 after:h-11 after:w-full after:-translate-y-1/2 after:content-[''] hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-canvas"
              >
                <ArrowDown aria-hidden="true" className="h-4 w-4" />
                Drag down for thread
              </button>
              {error === null ? null : (
                <p
                  data-testid={open ? undefined : "m1-voice-phone-error"}
                  className="max-w-[34rem] text-center text-m1-sm leading-5 text-m1-danger"
                >
                  {error}
                </p>
              )}
            </div>

            {/* The reply stage holds its height in every centre state, so a
                reply arriving (and growing as it streams) never moves the orb,
                the state caption, the hint or the controls. A pending permission
                card takes the stage's place in the active view and sizes to
                its own content. */}
            <div
              data-testid="m1-voice-phone-reply-slot"
              className={cn(
                "flex w-full max-w-[34rem] min-h-0 flex-col items-stretch",
                permissionPending ? "" : "h-[clamp(5rem,calc(50dvh-12rem),min(34dvh,16rem))]"
              )}
            >
              {!open && permissionPending ? (
                permission
              ) : !open &&
                state === "speaking" &&
                speakingReply !== null &&
                speakingReply.trim() !== "" ? (
                <div
                  data-testid="m1-voice-phone-reply"
                  role="region"
                  aria-label="Reply being read aloud"
                  tabIndex={0}
                  className="m1-scroll flex max-h-full w-full min-h-0 max-w-[34rem] flex-col gap-2 overflow-y-auto rounded-m1-sm border border-m1-line bg-m1-surface p-4 text-left text-m1-body leading-[1.625rem] text-m1-ink shadow-m1-pop focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-canvas"
                >
                  <div className="flex items-center gap-2 text-m1-signal-text">
                    <Volume2 aria-hidden="true" className="h-4 w-4 shrink-0" />
                    <span className="text-m1-2xs font-semibold uppercase leading-4 tracking-[0.06em] text-m1-ink-3">
                      Reading aloud
                    </span>
                  </div>
                  <SpokenReplyText text={speakingReply} target="voice" className="markdown-body" />
                </div>
              ) : null}
            </div>

            <div className="flex items-center gap-3">
              <M1IconButton
                variant="surface"
                aria-label={mutedLabel}
                aria-pressed={offMic}
                title={
                  offMic
                    ? "Turn voice mode's microphone back on"
                    : "Turn voice mode's microphone off"
                }
                onClick={onToggleMute}
                className={cn(
                  "h-11 w-11 rounded-m1-xs border-2 border-m1-ink shadow-m1-pop [&_svg]:h-5 [&_svg]:w-5",
                  offMic && "text-m1-danger"
                )}
              >
                {offMic ? <MicOff aria-hidden="true" /> : <Mic aria-hidden="true" />}
                <span className="m1-sr-only">{mutedLabel}</span>
              </M1IconButton>
              <M1IconButton
                variant="surface"
                aria-label="Close voice mode"
                onClick={onStop}
                className="h-11 w-11 rounded-m1-xs border-2 border-m1-ink text-m1-danger shadow-m1-pop hover:text-m1-danger [&_svg]:h-5 [&_svg]:w-5"
              >
                <X aria-hidden="true" />
              </M1IconButton>
            </div>
          </div>
        </main>
      </div>

      {/* Docked deck: a paper panel that rises over the real chat. */}
      <div
        ref={deckLayerRef}
        aria-hidden={open ? undefined : "true"}
        {...(open ? {} : ({ inert: "" } as Record<string, string>))}
        className={cn(
          "absolute inset-x-0 bottom-0 z-10 px-3 pb-[calc(var(--m1-safe-b)+12px)] pt-2",
          motion,
          open ? "pointer-events-auto" : "pointer-events-none"
        )}
        style={{
          opacity: deckReveal,
          transform: `translateY(${deckTop}%)`,
          willChange: "transform, opacity"
        }}
      >
        <div className="mx-auto w-full max-w-[34rem]">
          <div
            ref={panelRef}
            className="flex flex-col items-center gap-3 rounded-m1-2xl border-2 border-m1-ink bg-m1-surface px-3 pb-3 pt-16 shadow-m1-composer"
          >
            <div className="flex flex-col items-center gap-2 text-center">
              <p
                data-testid={open ? "m1-voice-phone-copy" : undefined}
                className="text-m1-sm font-semibold leading-5 text-m1-ink"
              >
                {copy}
              </p>
              <button
                type="button"
                data-testid={open ? "m1-voice-phone-hint" : undefined}
                onClick={pressHint}
                title="Show centre stage"
                className="m1-hint relative inline-flex items-center gap-1 rounded-m1-xs px-2 text-m1-2xs leading-4 text-m1-ink-3 transition-colors duration-120 ease-m1-out after:absolute after:left-0 after:top-1/2 after:h-11 after:w-full after:-translate-y-1/2 after:content-[''] hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface"
              >
                <ArrowUp aria-hidden="true" className="h-4 w-4" />
                {hint}
              </button>
              {error === null ? null : (
                <p
                  data-testid={open ? "m1-voice-phone-error" : undefined}
                  className="max-w-[34rem] px-1 text-m1-sm leading-5 text-m1-danger"
                >
                  {error}
                </p>
              )}
            </div>

            {open && permission !== null ? (
              <div className="w-full max-w-[34rem]">{permission}</div>
            ) : null}

            <div className="flex items-center justify-center gap-2">
              <M1Button
                variant="secondary"
                size="default"
                aria-pressed={offMic}
                onClick={onToggleMute}
              >
                {offMic ? (
                  <MicOff aria-hidden="true" className="h-4 w-4" />
                ) : (
                  <Mic aria-hidden="true" className="h-4 w-4" />
                )}
                {offMic ? "Unmute" : "Mute"}
              </M1Button>
              <M1Button
                variant="secondary"
                size="default"
                onClick={onStop}
                className="text-m1-danger hover:text-m1-danger"
              >
                <X aria-hidden="true" className="h-4 w-4" />
                End
              </M1Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
