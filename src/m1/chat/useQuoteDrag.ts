import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent
} from "react";
import { sidebarEdgeOwnsPress } from "../sidebar/sidebarSwipe";

/**
 * How far a pull must travel before it is read as a direction at all. Under it
 * the gesture is still a press, so a tap keeps its own meaning.
 */
export const DIRECTION_PX = 8;
/** The offset at which the drag is announced as a quote in progress. */
export const ACTIVATE_PX = 24;
/** The travel at which releasing quotes the message. */
export const COMMIT_PX = 56;
/** The visual offset is capped here, so a long pull stops growing the turn. */
export const MAX_PX = 72;
/**
 * A press this long, without moving past {@link DIRECTION_PX}, arms the pull:
 * the push after it commits at {@link ARMED_COMMIT_PX} instead of
 * {@link COMMIT_PX}. Holding is how a thumb says "this message" before it
 * moves, so the drag that follows can be short.
 */
export const HOLD_MS = 300;
/**
 * The travel an armed pull needs to quote. It sits past the action strip's tap
 * slop (`useMessageActionsReveal.ts`), so one press never both quotes and opens
 * the strip.
 */
export const ARMED_COMMIT_PX = 12;

/** The offset follows this share of the finger, which is what makes it feel pulled. */
const FOLLOW = 0.55;

/** A press on one of these acts on what it landed on, not on the turn. */
const INTERACTIVE_SELECTOR =
  "a,button,input,textarea,select,summary,label,[contenteditable],[data-no-quote]";

export interface QuoteDragBind<T extends HTMLElement = HTMLElement> {
  readonly onPointerDown: (event: ReactPointerEvent<T>) => void;
  readonly onPointerMove: (event: ReactPointerEvent<T>) => void;
  readonly onPointerUp: (event: ReactPointerEvent<T>) => void;
  readonly onPointerCancel: (event: ReactPointerEvent<T>) => void;
}

export interface QuoteDrag<T extends HTMLElement = HTMLElement> {
  /**
   * The visual offset: `min(travel * 0.55, MAX_PX)`, and 0 before the gesture
   * claims the pointer. It resets the moment the pull ends.
   */
  readonly dragX: number;
  /**
   * The pull will quote on release: past {@link ACTIVATE_PX} for a drag, or
   * past {@link ARMED_COMMIT_PX} once a hold has armed it.
   */
  readonly active: boolean;
  readonly bind: QuoteDragBind<T>;
}

interface Gesture {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly pointerType: string;
  /** The element the press started on, kept because capture retargets moves. */
  readonly target: EventTarget | null;
  /** A vertical move, a left pull, or a scroller won: this gesture is done. */
  abandoned: boolean;
  claimed: boolean;
  /** A hold armed the pull: it now commits at {@link ARMED_COMMIT_PX}. */
  armed: boolean;
  /**
   * The last travel seen on each axis. A cancel carries no trusted position, so
   * the pull is settled from the travel it had already made.
   */
  travel: number;
  drift: number;
}

function isInteractive(target: EventTarget | null): boolean {
  const candidate = target as (EventTarget & { closest?: (selector: string) => unknown }) | null;
  return (
    typeof candidate?.closest === "function" && candidate.closest(INTERACTIVE_SELECTOR) !== null
  );
}

/**
 * Whether a horizontal scroller between the pressed element and the page edge
 * can still move the way the pull would move it.
 *
 * A rightward pull drags content right, which means scrolling left, so the
 * gesture belongs to the scroller while `scrollLeft > 0`. Reading this at the
 * moment the direction is known (not at the press) is what lets the first pull
 * in a scroller quote once it has reached its edge.
 */
function scrollerCanScrollToward(target: EventTarget | null): boolean {
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") return false;

  let node = target as (EventTarget & { parentElement?: Element | null }) | null;
  while (node !== null && node !== undefined) {
    const element = node as unknown as Element;
    if (typeof element.getBoundingClientRect === "function") {
      const style = window.getComputedStyle(element);
      const overflow = style.overflowX;
      if (
        (overflow === "auto" || overflow === "scroll") &&
        element.scrollWidth > element.clientWidth &&
        element.scrollLeft > 0
      ) {
        return true;
      }
    }
    node = node.parentElement ?? null;
  }
  return false;
}

/** A mouse pull over text selects it; that pull belongs to the selection. */
function hasTextSelection(): boolean {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") return false;
  const selection = window.getSelection();
  return selection !== null && !selection.isCollapsed;
}

/**
 * Pull a turn to the right to quote it.
 *
 * The gesture is claimed only after a move has passed {@link DIRECTION_PX}
 * mostly horizontally, so a vertical scroll is never intercepted: until then
 * nothing is captured and no default is touched. Holding still for
 * {@link HOLD_MS} arms the same pull, so the push after the hold commits at
 * {@link ARMED_COMMIT_PX} instead of {@link COMMIT_PX}: the hold says which
 * message, the push only has to say "quote it". Arming changes the distance it
 * takes to quote, never what counts as a scroll: every move is still checked
 * for a vertical drift, for a scroller that can still move that way, and for a
 * selection, claimed or not, and a long press the platform turns into a
 * selection or its own menu gives the gesture back. A pull that starts on a
 * control, inside a horizontal scroller that can still scroll that way, or
 * inside a mouse text selection is left to that element. Releasing past the
 * commit distance calls `onQuote` with the text of the nearest
 * `[data-quote-text]` element under the press; anything shorter springs back.
 *
 * The pointer is captured on the element the handlers are bound to, so the
 * pull keeps tracking outside it. A cancel settles the pull by the travel it
 * had already made: a browser that takes the pointer over after the pull
 * passed the commit distance still quotes, and one that takes it over earlier
 * drops the gesture. Unmounting and a press on a different pointer drop it
 * too: a gesture that never heard its end must not swallow the next pull.
 */
export function useQuoteDrag<T extends HTMLElement = HTMLElement>(
  onQuote: (text: string) => void
): QuoteDrag<T> {
  const [drag, setDrag] = useState<{ x: number; active: boolean }>({ x: 0, active: false });
  const gesture = useRef<Gesture | null>(null);
  const capture = useRef<{ element: HTMLElement; pointerId: number } | null>(null);
  const hold = useRef<ReturnType<typeof setTimeout> | null>(null);
  const browserWatch = useRef<(() => void) | null>(null);
  const onQuoteRef = useRef(onQuote);
  useEffect(() => {
    onQuoteRef.current = onQuote;
  });

  const clearHold = useCallback(() => {
    if (hold.current === null) return;
    clearTimeout(hold.current);
    hold.current = null;
  }, []);

  const releaseBrowserWatch = useCallback(() => {
    const watch = browserWatch.current;
    browserWatch.current = null;
    if (watch === null || typeof document === "undefined") return;
    document.removeEventListener("selectstart", watch, true);
    document.removeEventListener("contextmenu", watch, true);
  }, []);

  const releaseCapture = useCallback(() => {
    const held = capture.current;
    capture.current = null;
    if (held === null) return;
    try {
      if (held.element.hasPointerCapture?.(held.pointerId) !== false) {
        held.element.releasePointerCapture(held.pointerId);
      }
    } catch {
      // The element may already be gone, or never have captured. Either way
      // there is nothing left to release.
    }
  }, []);

  const reset = useCallback(() => {
    clearHold();
    releaseBrowserWatch();
    gesture.current = null;
    releaseCapture();
    setDrag({ x: 0, active: false });
  }, [clearHold, releaseBrowserWatch, releaseCapture]);

  const claim = useCallback((element: HTMLElement, pointerId: number) => {
    try {
      element.setPointerCapture(pointerId);
      capture.current = { element, pointerId };
    } catch {
      // No capture support: the handlers still receive moves while the
      // pointer stays over the turn.
    }
  }, []);

  /**
   * Give the gesture back: the browser took the press for a scroll, a
   * selection or its own menu, so it was never a pull.
   */
  const yieldGesture = useCallback(() => {
    const current = gesture.current;
    clearHold();
    releaseBrowserWatch();
    if (current === null || current.abandoned) return;
    current.abandoned = true;
    // A claimed pull drops its offset; the browser owns this move.
    setDrag({ x: 0, active: false });
  }, [clearHold, releaseBrowserWatch]);

  /**
   * The text to quote when the gesture ends, or `""` when it was not a pull.
   * An armed pull commits at {@link ARMED_COMMIT_PX}.
   */
  const settle = useCallback((current: Gesture): string => {
    if (current.abandoned || !current.claimed) return "";
    // A press that turned into a vertical move belongs to the scroll, whatever
    // it did before that.
    if (Math.abs(current.drift) >= Math.abs(current.travel)) return "";
    if (current.travel < (current.armed ? ARMED_COMMIT_PX : COMMIT_PX)) return "";
    if (current.pointerType === "mouse" && hasTextSelection()) return "";
    // A scroller that can still move the way the pull would move it keeps the
    // gesture: a hold is not a reason to take its content.
    if (scrollerCanScrollToward(current.target)) return "";
    // The payload is the turn's own text, carried on the element the press
    // started in, so the hook never has to guess from rendered labels.
    const carrier =
      typeof (current.target as Element | null)?.closest === "function"
        ? (current.target as Element).closest("[data-quote-text]")
        : null;
    return carrier?.getAttribute("data-quote-text") ?? "";
  }, []);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<T>) => {
      if (gesture.current !== null) {
        if (gesture.current.pointerId === event.pointerId) return;
        // A press on another pointer is a new gesture. The one being tracked
        // lost its up or its cancel, so keeping it would swallow every later
        // press; drop it and let this one take over.
        reset();
      }
      // One press, one gesture: a right click or a middle click is not a pull.
      if (event.pointerType === "mouse" && event.button !== 0) return;
      // On a phone a press in the left-edge strip belongs to the drawer's
      // swipe-to-open gesture. Leaving it alone here keeps one press from
      // opening the drawer and starting a quote at the same time.
      if (sidebarEdgeOwnsPress(event.clientX, event.pointerType)) return;
      if (isInteractive(event.target)) return;
      if (event.pointerType === "mouse" && hasTextSelection()) return;

      gesture.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        pointerType: event.pointerType,
        target: event.target,
        abandoned: false,
        claimed: false,
        armed: false,
        travel: 0,
        drift: 0
      };

      // A thumb that rests on a message before pulling it has already chosen
      // the message. Arming here, rather than on the move that claims the
      // pull, is what lets the push that follows be short. A mouse never arms:
      // a held mouse button over text is how a selection starts.
      if (event.pointerType === "mouse") return;
      const element = event.currentTarget;
      const pointerId = event.pointerId;
      hold.current = setTimeout(() => {
        hold.current = null;
        const current = gesture.current;
        if (current === null || current.pointerId !== pointerId) return;
        if (current.abandoned || current.claimed) return;
        // A hold inside a scroller that can still scroll that way is a press
        // on the content, not on the turn.
        if (scrollerCanScrollToward(current.target)) return;
        current.armed = true;
        current.claimed = true;
        claim(element, pointerId);
        // A long press over text is also how the platform starts a selection
        // or opens its own menu. When it does, the press was never a pull, so
        // the first sign of either gives the gesture back.
        if (typeof document === "undefined") return;
        browserWatch.current = yieldGesture;
        document.addEventListener("selectstart", yieldGesture, true);
        document.addEventListener("contextmenu", yieldGesture, true);
      }, HOLD_MS);
    },
    [claim, reset, yieldGesture]
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<T>) => {
      const current = gesture.current;
      if (current === null || event.pointerId !== current.pointerId) return;
      if (current.abandoned) return;

      const dx = event.clientX - current.startX;
      const dy = event.clientY - current.startY;
      current.travel = dx;
      current.drift = dy;

      // A sample inside the slop is noise, not a direction: it changes nothing,
      // claimed or not. Without this an armed pull, which is claimed at zero
      // travel, would abandon on the first 1 px of thumb tremor and quote
      // nothing for the rest of the press.
      if (Math.abs(dx) <= DIRECTION_PX && Math.abs(dy) <= DIRECTION_PX) {
        return;
      }
      // Vertical wins: leave the scroll alone for the rest of the press. This
      // holds for an armed pull too, or a pause before a scroll would quote.
      if (Math.abs(dy) >= Math.abs(dx)) {
        yieldGesture();
        return;
      }
      // Only a rightward pull quotes. A leftward one may be a scroller's.
      if (dx <= 0) {
        yieldGesture();
        return;
      }
      if (scrollerCanScrollToward(current.target)) {
        yieldGesture();
        return;
      }
      if (current.pointerType === "mouse" && hasTextSelection()) {
        yieldGesture();
        return;
      }
      if (!current.claimed) {
        current.claimed = true;
        clearHold();
        claim(event.currentTarget, event.pointerId);
      }

      // Claimed: the pull is ours. Stop the compatibility mouse events from
      // growing a selection underneath the moving turn where the browser
      // allows it.
      if (event.cancelable) event.preventDefault();
      const x = Math.min(Math.max(dx, 0) * FOLLOW, MAX_PX);
      // An armed pull has already said which message, so it announces itself
      // as a quote at its own commit distance instead of the longer one.
      const announced = current.armed ? ARMED_COMMIT_PX : ACTIVATE_PX;
      setDrag({ x, active: dx >= announced });
    },
    [claim, clearHold, yieldGesture]
  );

  const onPointerUp = useCallback(
    (event: ReactPointerEvent<T>) => {
      const current = gesture.current;
      if (current === null || event.pointerId !== current.pointerId) return;
      current.travel = event.clientX - current.startX;
      current.drift = event.clientY - current.startY;
      const text = settle(current);
      reset();
      if (text !== "") onQuoteRef.current(text);
    },
    [reset, settle]
  );

  const onPointerCancel = useCallback(
    (event: ReactPointerEvent<T>) => {
      const current = gesture.current;
      if (current === null || event.pointerId !== current.pointerId) return;
      // A cancel carries no position, so the travel already recorded decides.
      const text = settle(current);
      reset();
      if (text !== "") onQuoteRef.current(text);
    },
    [reset, settle]
  );

  useEffect(
    () => () => {
      clearHold();
      releaseBrowserWatch();
      gesture.current = null;
      releaseCapture();
    },
    [clearHold, releaseBrowserWatch, releaseCapture]
  );

  const bind = useMemo<QuoteDragBind<T>>(
    () => ({ onPointerDown, onPointerMove, onPointerUp, onPointerCancel }),
    [onPointerCancel, onPointerDown, onPointerMove, onPointerUp]
  );

  return { dragX: drag.x, active: drag.active, bind };
}
