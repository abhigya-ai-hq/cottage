import { useEffect, useState, type CSSProperties } from "react";
import { FileText, PenLine, Scale, type LucideIcon } from "lucide-react";

export const M1_START_COPY = {
  hero: "What are we working on?"
} as const;

export type M1StarterIcon = LucideIcon;

export interface M1Starter {
  id: string;
  /** The seed written into the composer, and the chip's visible label. */
  label: string;
  prompt: string;
  icon: M1StarterIcon;
}

/** Retained for older callers; the start sheet no longer renders starter chips. */
export const M1_STARTERS: readonly M1Starter[] = [
  {
    id: "decide",
    label: "Pressure-test a decision",
    prompt: "Pressure-test a decision",
    icon: Scale
  },
  {
    id: "draft",
    label: "Draft a difficult message",
    prompt: "Draft a difficult message",
    icon: PenLine
  },
  {
    id: "explain",
    label: "Explain a tricky clause",
    prompt: "Explain a tricky clause",
    icon: FileText
  }
];

/**
 * The one entrance on the sheet. One soft settle for the seal and headline,
 * on the existing motion tokens; the composer never moves — it is the
 * instrument, not the content — and keyboard-driven navigation into a cleared
 * chat does not replay it (see `entrancePlayed`).
 */
export const M1_ENTRANCE = {
  /** How far the hero rises, in px. Small enough to read as a settle. */
  rise: 6,
  /** `--m1-dur-3`, the sheet/dialog step. */
  duration: "var(--m1-dur-3)",
  /** The same 260ms as a number, for the total and the reduced-motion guard. */
  durationMs: 260,
  /** Kept for callers that reference the old two-step timing. */
  stepMs: 0,
  ease: "var(--m1-ease-out)"
} as const;

/** The whole moment, deliberately under 400ms. */
export const M1_ENTRANCE_TOTAL_MS = M1_ENTRANCE.durationMs + M1_ENTRANCE.stepMs;

/** The inline style for one entrance step, or nothing when motion is off. */
export function m1EntranceStyle(step: 0 | 1, entered: boolean): CSSProperties {
  const delay = step * M1_ENTRANCE.stepMs;
  const transition = `opacity ${M1_ENTRANCE.duration} ${M1_ENTRANCE.ease} ${delay}ms, transform ${M1_ENTRANCE.duration} ${M1_ENTRANCE.ease} ${delay}ms`;

  if (entered) {
    return { opacity: 1, transform: "none", transition };
  }

  return { opacity: 0, transform: `translateY(${M1_ENTRANCE.rise}px)`, transition };
}

type MediaQueryView = { matchMedia?: (query: string) => { matches: boolean } };

/**
 * Fail closed: a host that cannot answer prefers-motion is treated as asking
 * for stillness, and so is a document without a window (tests, SSR).
 */
export function prefersReducedMotion(view?: MediaQueryView): boolean {
  const target = view ?? (typeof window === "undefined" ? undefined : window);
  if (target === undefined || typeof target.matchMedia !== "function") return true;

  try {
    return target.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return true;
  }
}

/**
 * The entrance is a first impression, not a transition. It plays once per page
 * load, so clearing a chat from the keyboard does not make the sheet leap, and
 * every later start is simply there.
 */
let entrancePlayed = false;

export interface M1EmptyStateProps {
  /** Kept for compatibility; the start sheet no longer has starter chips. */
  onStarter?: (label: string) => void;
  /** Test seam: forces the reduced-motion path. */
  reduceMotion?: boolean;
}

/**
 * The start sheet is the quiet top of the empty chat: the official fingerprint
 * mark and one all-ink question. The composer and its context tray are composed
 * next to it by the chat surface, so the hero only carries the greeting.
 */
export function M1EmptyState({ reduceMotion }: M1EmptyStateProps) {
  const still = reduceMotion ?? prefersReducedMotion();
  const [entered, setEntered] = useState(() => still || entrancePlayed);

  useEffect(() => {
    if (entered) return;
    const settle = () => {
      entrancePlayed = true;
      setEntered(true);
    };

    if (typeof requestAnimationFrame !== "function") {
      settle();
      return;
    }

    const frame = requestAnimationFrame(settle);
    // A hidden tab throttles rAF to nothing. The timer is the backstop that
    // keeps the sheet from staying invisible; both settle the same state.
    const timer = setTimeout(settle, M1_ENTRANCE_TOTAL_MS);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [entered]);

  const entrance = (step: 0 | 1): CSSProperties | undefined =>
    still ? undefined : m1EntranceStyle(step, entered);

  return (
    <section
      aria-labelledby="m1-start-title"
      data-testid="m1-start-sheet"
      className="flex w-full flex-col items-center gap-4 text-center landscape-short:gap-3"
    >
      <div data-m1-entrance="hero" style={entrance(0)} className="flex flex-col items-center gap-4">
        <span
          data-testid="m1-start-seal"
          aria-hidden="true"
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center"
        >
          <img
            src="/brand/cottage-mark-light.svg"
            alt=""
            draggable={false}
            className="block h-10 w-auto select-none dark:hidden"
          />
          <img
            src="/brand/cottage-mark-dark.svg"
            alt=""
            draggable={false}
            className="hidden h-10 w-auto select-none dark:block"
          />
        </span>
        <h1
          id="m1-start-title"
          className="max-w-[22ch] text-balance font-sans text-m1-display font-semibold tracking-[-0.03em] text-m1-ink md:text-m1-hero"
        >
          {M1_START_COPY.hero}
        </h1>
      </div>
    </section>
  );
}
