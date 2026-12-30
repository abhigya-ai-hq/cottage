import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject
} from "react";
import {
  SIDEBAR_CLICK_SUPPRESS_RELEASE_MS,
  SIDEBAR_CLOSE_MS,
  isInSidebarOpenZone,
  isSidebarEdgePointerType,
  prefersReducedMotion,
  setSidebarEdgeArmed,
  swipeAxis,
  swipeCommits
} from "./sidebarSwipe";

export type DrawerMotion = "enter" | "exit" | "static";

export interface CompactDrawerSwipeBind {
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
}

export interface CompactDrawerSwipe {
  /** Whether the compact drawer root is in the tree. */
  readonly present: boolean;
  /** Which entrance/exit classes, if any, the drawer should carry. */
  readonly motion: DrawerMotion;
  readonly rootRef: RefObject<HTMLDivElement>;
  /** Handlers for the open drawer surface: panel and scrim both swipe left to close. */
  readonly bind: CompactDrawerSwipeBind;
}

type DrawerSurface = {
  readonly present: boolean;
  readonly motion: DrawerMotion;
};

type SidebarGesture = {
  readonly intent: "open" | "close";
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  claimed: boolean;
  captureElement: HTMLElement | null;
};

interface NativePointerLike {
  readonly pointerId: number;
  readonly pointerType?: string;
  readonly button?: number;
  readonly isPrimary?: boolean;
  readonly clientX: number;
  readonly clientY: number;
  readonly defaultPrevented?: boolean;
  readonly target?: EventTarget | null;
}

const OVERLAY_SELECTOR = '[data-m1-portal], [aria-modal="true"], [role="dialog"]';

function targetInsideOverlay(target: EventTarget | null): boolean {
  const candidate = target as (EventTarget & { closest?: (selector: string) => unknown }) | null;
  return typeof candidate?.closest === "function" && candidate.closest(OVERLAY_SELECTOR) !== null;
}

function releaseGestureCapture(gesture: SidebarGesture): void {
  const element = gesture.captureElement;
  if (element === null) return;
  try {
    if (typeof element.releasePointerCapture === "function") {
      element.releasePointerCapture(gesture.pointerId);
    }
  } catch {
    // The element may already be gone, or never have captured. Either way
    // there is nothing left to release.
  }
}

export interface CompactDrawerSwipeOptions {
  readonly compact: boolean;
  readonly open: boolean;
  readonly onOpen: () => void;
  readonly onClose: () => void;
}

/**
 * Owns the compact sidebar drawer's presence, entrance/exit classes, and both
 * swipe gestures.
 *
 * Gestures are discrete. A rightward swipe that starts inside the screen's
 * left open zone opens the drawer after crossing the commit distance; a
 * leftward swipe anywhere on the open drawer surface (panel or scrim) closes
 * it. Nothing follows the finger: release hands the decision to the drawer's
 * normal CSS entrance or exit animation. Reduced motion is handled by the
 * stylesheet, which removes drawer movement, so the same commit paths apply.
 */
export function useCompactDrawerSwipe({
  compact,
  open,
  onOpen,
  onClose
}: CompactDrawerSwipeOptions): CompactDrawerSwipe {
  const [surface, setSurface] = useState<DrawerSurface>(() => ({
    present: compact && open,
    motion: compact && open ? "enter" : "static"
  }));

  const surfaceRef = useRef(surface);
  const openRef = useRef(open);
  const onOpenRef = useRef(onOpen);
  const onCloseRef = useRef(onClose);
  onOpenRef.current = onOpen;
  onCloseRef.current = onClose;

  const rootRef = useRef<HTMLDivElement>(null);
  const gestureRef = useRef<SidebarGesture | null>(null);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clickSuppressorRef = useRef<((event: Event) => void) | null>(null);
  const clickReleaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const commitSurface = useCallback((next: DrawerSurface) => {
    const current = surfaceRef.current;
    if (current.present === next.present && current.motion === next.motion) return;
    surfaceRef.current = next;
    setSurface(next);
  }, []);

  const clearExitTimer = useCallback(() => {
    if (exitTimerRef.current === null) return;
    clearTimeout(exitTimerRef.current);
    exitTimerRef.current = null;
  }, []);

  const removeClickSuppressor = useCallback(() => {
    if (clickReleaseTimerRef.current !== null) {
      clearTimeout(clickReleaseTimerRef.current);
      clickReleaseTimerRef.current = null;
    }
    const handler = clickSuppressorRef.current;
    clickSuppressorRef.current = null;
    if (
      handler !== null &&
      typeof window !== "undefined" &&
      typeof window.removeEventListener === "function"
    ) {
      window.removeEventListener("click", handler, true);
    }
  }, []);

  const installClickSuppressor = useCallback(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    if (clickReleaseTimerRef.current !== null) {
      clearTimeout(clickReleaseTimerRef.current);
      clickReleaseTimerRef.current = null;
    }
    if (clickSuppressorRef.current !== null) return;
    const handler = (event: Event) => {
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopImmediatePropagation === "function") {
        event.stopImmediatePropagation();
      } else if (typeof event.stopPropagation === "function") {
        event.stopPropagation();
      }
      removeClickSuppressor();
    };
    clickSuppressorRef.current = handler;
    window.addEventListener("click", handler, true);
  }, [removeClickSuppressor]);

  const armClickSuppressorRelease = useCallback(() => {
    if (clickReleaseTimerRef.current !== null) clearTimeout(clickReleaseTimerRef.current);
    clickReleaseTimerRef.current = setTimeout(() => {
      clickReleaseTimerRef.current = null;
      removeClickSuppressor();
    }, SIDEBAR_CLICK_SUPPRESS_RELEASE_MS);
  }, [removeClickSuppressor]);

  const dropGesture = useCallback(() => {
    const gesture = gestureRef.current;
    gestureRef.current = null;
    if (gesture !== null) releaseGestureCapture(gesture);
  }, []);

  // The drawer stays mounted through its exit animation, then leaves. Reopening
  // mid-exit cancels the timer and skips the entrance replay. A compact flip
  // drops any in-flight gesture so returning to compact starts clean.
  useEffect(() => {
    const previousOpen = openRef.current;

    if (!compact) {
      dropGesture();
      removeClickSuppressor();
      clearExitTimer();
      openRef.current = false;
      if (surfaceRef.current.present) commitSurface({ present: false, motion: "static" });
      return;
    }

    if (open) {
      openRef.current = true;
      clearExitTimer();
      if (gestureRef.current !== null) {
        dropGesture();
        removeClickSuppressor();
      }
      const current = surfaceRef.current;
      if (!current.present) {
        commitSurface({ present: true, motion: "enter" });
      } else if (!previousOpen && current.motion !== "static") {
        // A drawer asked back mid-exit never left the screen; replaying the
        // entrance would jump it fully off-screen and slide it in again.
        commitSurface({ present: true, motion: "static" });
      }
      return;
    }

    openRef.current = false;
    clearExitTimer();
    if (surfaceRef.current.present === false) return;
    if (gestureRef.current !== null) {
      dropGesture();
      removeClickSuppressor();
    }

    if (prefersReducedMotion()) {
      commitSurface({ present: false, motion: "static" });
      return;
    }

    commitSurface({ present: true, motion: "exit" });
    exitTimerRef.current = setTimeout(() => {
      exitTimerRef.current = null;
      commitSurface({ present: false, motion: "static" });
    }, SIDEBAR_CLOSE_MS);
  }, [clearExitTimer, commitSurface, compact, dropGesture, open, removeClickSuppressor]);

  // While the compact drawer is closed, the left open zone listens for a
  // rightward touch swipe. Starting 24–56 px in leaves Android's system edge
  // to the OS's Back gesture while still catching the thumb's natural swipe.
  useEffect(() => {
    if (!compact || open) return;
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;

    const onPointerDown = (raw: Event) => {
      const event = raw as unknown as NativePointerLike;
      if (event.defaultPrevented === true) return;
      if (gestureRef.current !== null) return;
      if (openRef.current || surfaceRef.current.present) return;
      if (!isSidebarEdgePointerType(event.pointerType)) return;
      if (event.isPrimary === false) return;
      if (event.button !== 0) return;
      if (!isInSidebarOpenZone(event.clientX)) return;
      if (targetInsideOverlay(event.target ?? null)) return;
      gestureRef.current = {
        intent: "open",
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        claimed: false,
        captureElement: null
      };
    };

    const onPointerMove = (raw: Event) => {
      const event = raw as unknown as NativePointerLike;
      const gesture = gestureRef.current;
      if (gesture === null || gesture.intent !== "open") return;
      if (gesture.pointerId !== event.pointerId) return;
      if (gesture.claimed) return;
      const decision = swipeAxis(
        event.clientX - gesture.startX,
        event.clientY - gesture.startY,
        "open"
      );
      if (decision === "pending") return;
      if (decision === "abandon") {
        gestureRef.current = null;
        return;
      }
      gesture.claimed = true;
      installClickSuppressor();
    };

    const onPointerUp = (raw: Event) => {
      const event = raw as unknown as NativePointerLike;
      const gesture = gestureRef.current;
      if (gesture === null || gesture.intent !== "open") return;
      if (gesture.pointerId !== event.pointerId) return;
      gestureRef.current = null;
      if (!gesture.claimed) return;
      armClickSuppressorRelease();
      if (swipeCommits(event.clientX - gesture.startX, event.clientY - gesture.startY, "open")) {
        onOpenRef.current();
      }
    };

    const onPointerCancel = (raw: Event) => {
      const event = raw as unknown as NativePointerLike;
      const gesture = gestureRef.current;
      if (gesture === null || gesture.intent !== "open") return;
      if (gesture.pointerId !== event.pointerId) return;
      gestureRef.current = null;
      if (gesture.claimed) armClickSuppressorRelease();
    };

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerCancel, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerCancel, true);
    };
  }, [armClickSuppressorRelease, compact, installClickSuppressor, open]);

  // The quote pull leaves the open zone alone while a closed compact drawer is
  // waiting for its edge swipe.
  useEffect(() => {
    if (!compact || open) return;
    setSidebarEdgeArmed(true);
    return () => setSidebarEdgeArmed(false);
  }, [compact, open]);

  useEffect(
    () => () => {
      clearExitTimer();
      removeClickSuppressor();
      dropGesture();
    },
    [clearExitTimer, dropGesture, removeClickSuppressor]
  );

  const beginCloseGesture = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (gestureRef.current !== null) return;
    if (!surfaceRef.current.present || surfaceRef.current.motion === "exit") return;
    if (!isSidebarEdgePointerType(event.pointerType)) return;
    if (event.isPrimary === false) return;
    if (event.button !== 0) return;
    gestureRef.current = {
      intent: "close",
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      claimed: false,
      captureElement: null
    };
  }, []);

  const moveCloseGesture = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const gesture = gestureRef.current;
      if (gesture === null || gesture.intent !== "close") return;
      if (gesture.pointerId !== event.pointerId) return;
      if (gesture.claimed) return;
      const decision = swipeAxis(
        event.clientX - gesture.startX,
        event.clientY - gesture.startY,
        "close"
      );
      if (decision === "pending") return;
      if (decision === "abandon") {
        gestureRef.current = null;
        return;
      }
      gesture.claimed = true;
      const element = event.currentTarget;
      gesture.captureElement = element;
      installClickSuppressor();
      if (typeof element.setPointerCapture === "function") {
        try {
          element.setPointerCapture(event.pointerId);
        } catch {
          // The browser can refuse capture; the root still receives the moves
          // while the touch stays inside the viewport.
        }
      }
      if (event.cancelable && typeof event.preventDefault === "function") event.preventDefault();
    },
    [installClickSuppressor]
  );

  const endCloseGesture = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const gesture = gestureRef.current;
      if (gesture === null || gesture.intent !== "close") return;
      if (gesture.pointerId !== event.pointerId) return;
      gestureRef.current = null;
      if (!gesture.claimed) return;
      const commits = swipeCommits(
        event.clientX - gesture.startX,
        event.clientY - gesture.startY,
        "close"
      );
      armClickSuppressorRelease();
      releaseGestureCapture(gesture);
      if (commits) onCloseRef.current();
    },
    [armClickSuppressorRelease]
  );

  const cancelCloseGesture = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const gesture = gestureRef.current;
      if (gesture === null || gesture.intent !== "close") return;
      if (gesture.pointerId !== event.pointerId) return;
      gestureRef.current = null;
      if (!gesture.claimed) return;
      armClickSuppressorRelease();
      releaseGestureCapture(gesture);
    },
    [armClickSuppressorRelease]
  );

  const bind = useMemo<CompactDrawerSwipeBind>(
    () => ({
      onPointerDown: beginCloseGesture,
      onPointerMove: moveCloseGesture,
      onPointerUp: endCloseGesture,
      onPointerCancel: cancelCloseGesture
    }),
    [beginCloseGesture, cancelCloseGesture, endCloseGesture, moveCloseGesture]
  );

  return {
    present: surface.present,
    motion: surface.motion,
    rootRef,
    bind
  };
}
