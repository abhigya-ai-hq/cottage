import { useEffect, useRef, useState } from "react";

export interface M1Presence {
  /** The surface is in the tree: open, or still playing its exit. */
  readonly mounted: boolean;
  /** The surface is mounted only to play its exit. */
  readonly exiting: boolean;
  /** A surface asked back mid-exit is still on screen; replaying the entrance would drop it to opacity 0. */
  readonly reopened: boolean;
}

/** The same check the stylesheet's reduced-motion block makes. */
function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Holds a closing surface in the tree for the length of its exit so
 * `animate-out` has something to animate. Reopening mid-exit cancels the timer,
 * so a surface that is asked back never leaves. Reduced motion collapses the
 * animation to 0.01 ms, so the surface goes in the same frame instead of
 * holding an invisible node.
 */
export function useM1Presence(open: boolean, exitMs = 180): M1Presence {
  const [mounted, setMounted] = useState(open);
  const [reopened, setReopened] = useState(false);
  // Tells a first open (`mounted` already true because it starts as `open`)
  // apart from a surface asked back while its exit is still playing.
  const wasOpenRef = useRef(open);

  useEffect(() => {
    if (open) {
      // A surface asked back mid-exit never left the screen; replaying the
      // entrance would drop it to opacity 0 instead of holding where it is.
      if (mounted && !wasOpenRef.current) setReopened(true);
      wasOpenRef.current = true;
      setMounted(true);
      return;
    }
    wasOpenRef.current = false;
    if (!mounted) return;

    if (prefersReducedMotion()) {
      setMounted(false);
      setReopened(false);
      return;
    }

    const timer = setTimeout(() => {
      setMounted(false);
      setReopened(false);
    }, exitMs);
    return () => clearTimeout(timer);
  }, [mounted, open]);

  return { mounted, exiting: mounted && !open, reopened };
}
