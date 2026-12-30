/**
 * The circle voice mode runs on, in the two sizes the product has.
 *
 * ## One orb, two arrangements
 *
 * The desktop puts a 56/64 px orb in the composer's column; the phone puts a
 * 116 px orb at the centre of the full screen, which the docked deck scales to
 * 104 px as it travels down. Both are the same control with the same name, the
 * same state rings and the same wave contract, so the shape lives here rather
 * than in two files that would drift. The arrangement — where the orb sits and
 * what is around it — belongs to the surface.
 *
 * ## Both measure the input
 *
 * `level` is the microphone's measured peak: when it is `null` or `0` the orb
 * draws no waveform, and when it is positive the five static bars follow that
 * peak. Both the desktop and the phone recognisers publish level samples while
 * the mode listens, so neither surface invents a state wave; a silent room
 * draws a still circle, and only listening can draw bars.
 *
 * A live surface passes `levelActive` and `levelRead` instead of a value. The
 * orb then runs the renderless level loop and writes only the bars' transforms
 * from the frame, so a moving waveform never re-renders the chat around it.
 *
 * The rings are state motion on fixed durations. They are never driven by the
 * audio; with `prefers-reduced-motion: reduce` the stylesheet holds them and
 * the waves still, and the state stays readable because it was never carried
 * by movement alone. See `m1.css` → `m1-voice-*`.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent
} from "react";

import { cn } from "@/utils/utils";
import type { VoiceLoopState } from "../voiceLoop";
import { voiceMuted, voiceOrbLabel } from "./voiceCopy";
import { useM1VoiceLevelSignal, type VoiceLevelFrame } from "./useM1VoiceLevel";

/** The bars a measured level draws, shaped so the row reads as a syllable. */
const WAVE_WEIGHTS = [0.55, 0.82, 1, 0.82, 0.55] as const;

/** One bar's height for a measured peak. */
function barScale(level: number, weight: number): number {
  return Math.min(1, 0.12 + level * weight);
}

/** Where each part of the orb sits, per arrangement. */
interface OrbSize {
  readonly button: string;
  readonly breathe: string;
  readonly thinking: string;
  readonly speakingOuter: string;
  readonly speakingInner: string;
  readonly stoppedRing: string;
  readonly wave: string;
  readonly bar: string;
}

const SIZES: Readonly<Record<"sheet" | "screen", OrbSize>> = {
  sheet: {
    button: "h-14 w-14 md:h-16 md:w-16",
    breathe: "inset-2",
    thinking: "inset-2.5 border-2",
    speakingOuter: "inset-2",
    speakingInner: "inset-3.5",
    stoppedRing: "inset-2",
    wave: "h-7 gap-1",
    bar: "h-7 w-1"
  },
  screen: {
    button: "h-[116px] w-[116px]",
    breathe: "inset-3",
    thinking: "inset-3.5 border-2",
    speakingOuter: "inset-3",
    speakingInner: "inset-6",
    stoppedRing: "inset-3",
    wave: "h-12 gap-2",
    bar: "h-12 w-1.5"
  }
};

export interface M1VoiceOrbProps {
  /** Where the turn is. `off` is only drawn for a held error ring. */
  readonly state: VoiceLoopState;
  /** Why the mode did not start or ended without the reader. */
  readonly error?: string | null;
  /** The microphone's measured peak in `0..1`, or `null` when unmeasured. */
  readonly level?: number | null;
  /** Live source: whether the mode is currently listening. */
  readonly levelActive?: boolean | undefined;
  /** Live source: reads the latest measured peak. Drives bars off the frame. */
  readonly levelRead?: (() => number | null) | undefined;
  /** Test seam for the live source's frame clock. */
  readonly scheduleFrame?: VoiceLevelFrame;
  /** Whether the mode is on with its microphone off. */
  readonly muted?: boolean;
  /** How big the circle is, and how its parts are inset. Defaults to the sheet. */
  readonly variant?: "sheet" | "screen";
  /** The press. Pressed while a reply is spoken it stops the reply. */
  readonly onPress: () => void;
  /**
   * A pointer landing on the orb. The phone screen reads it to tell a drag from
   * a tap; the desktop orb has nothing to drag, so it ignores it.
   */
  readonly onPressStart?: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  /** Movement after `onPressStart`, for a drag that began on the orb. */
  readonly onPressMove?: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  /** The pointer leaving, for a drag that began on the orb. */
  readonly onPressEnd?: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  /** A transform from the surface that moves or scales the whole circle. */
  readonly style?: CSSProperties;
  readonly className?: string;
}

export function M1VoiceOrb({
  state,
  error = null,
  level = null,
  levelActive,
  levelRead,
  scheduleFrame,
  muted = false,
  variant = "sheet",
  onPress,
  onPressStart,
  onPressMove,
  onPressEnd,
  style,
  className
}: M1VoiceOrbProps) {
  const size = SIZES[variant];
  const speaking = state === "speaking";
  const listening = state === "listening";
  const offMic = voiceMuted(state, muted);
  const live = levelRead !== undefined;
  // Only a measured level draws a wave. `0` is a measurement — an open, quiet
  // microphone — and it draws nothing, which is the truth.
  const peak = !live && listening && !offMic && level !== null && level > 0 ? level : 0;

  return (
    <button
      type="button"
      aria-label={voiceOrbLabel(state, error)}
      onClick={onPress}
      onPointerDown={onPressStart}
      onPointerMove={onPressMove}
      onPointerUp={onPressEnd}
      onPointerCancel={onPressEnd}
      style={style}
      className={cn(
        "relative flex shrink-0 items-center justify-center rounded-full bg-m1-surface text-m1-ink-2 transition-[background-color,border-color,transform] duration-120 ease-m1-out hover:bg-m1-surface-2 hover:text-m1-ink active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-canvas",
        variant === "sheet"
          ? "border border-m1-line-strong shadow-m1-pop"
          : "border-2 border-m1-ink shadow-m1-composer",
        // The phone's two orbs are drag surfaces: the vertical pull belongs to
        // the centre/deck transition, not to the browser's pan. The sheet's orb
        // stays a plain button.
        variant !== "sheet" && "touch-none",
        size.button,
        speaking && "text-m1-ink",
        offMic && "text-m1-ink-3",
        className
      )}
    >
      {/* The rings are the state's motion and nothing else. Each one is
          decorative: the sentence and the orb's name carry the state. */}
      {(listening && !offMic) || state === "transcribing" ? (
        <span
          aria-hidden="true"
          className={cn(
            "m1-voice-breathe pointer-events-none absolute rounded-full border border-m1-signal",
            size.breathe
          )}
        />
      ) : null}
      {state === "thinking" ? (
        <span
          aria-hidden="true"
          className={cn(
            "m1-voice-turn pointer-events-none absolute rounded-full border border-m1-line border-t-m1-signal",
            size.thinking
          )}
        />
      ) : null}
      {speaking ? (
        <>
          <span
            aria-hidden="true"
            className={cn(
              "m1-voice-speak pointer-events-none absolute rounded-full border border-m1-signal",
              size.speakingOuter
            )}
          />
          <span
            aria-hidden="true"
            className={cn(
              "m1-voice-speak pointer-events-none absolute rounded-full border border-m1-line-strong",
              size.speakingInner
            )}
          />
        </>
      ) : null}
      {/* A mode that ended without the reader still holds the ring: the error
          state holds still, it does not lose its shape. */}
      {state === "off" && error !== null ? (
        <span
          aria-hidden="true"
          data-testid="m1-voice-mode-ring"
          className={cn(
            "pointer-events-none absolute rounded-full border border-m1-line-strong",
            size.stoppedRing
          )}
        />
      ) : null}

      {/* The waveform is a measurement, so it exists only when there is one
          and stays static while the level moves it. */}
      {live ? (
        <M1VoiceWaveLive
          size={size}
          active={listening && !offMic && levelActive === true}
          read={levelRead}
          scheduleFrame={scheduleFrame}
        />
      ) : peak > 0 ? (
        <span
          aria-hidden="true"
          data-testid="m1-voice-mode-wave"
          data-level={peak.toFixed(2)}
          className={cn("pointer-events-none flex items-center", size.wave)}
        >
          {WAVE_WEIGHTS.map((weight, index) => (
            <span
              key={index}
              data-testid="m1-voice-mode-bar"
              className={cn("block rounded-full bg-m1-signal", size.bar)}
              style={{ transform: `scaleY(${barScale(peak, weight)})` }}
            />
          ))}
        </span>
      ) : null}
    </button>
  );
}

/**
 * The live wave. The frame loop calls `handleLevel` directly; React only renders
 * or unmounts the bars when the room crosses from silence to sound, and every
 * frame in between writes a compositor-only `transform` to five spans.
 */
function M1VoiceWaveLive({
  size,
  active,
  read,
  scheduleFrame
}: {
  size: OrbSize;
  active: boolean;
  read: (() => number | null) | undefined;
  scheduleFrame?: VoiceLevelFrame;
}) {
  const waveRef = useRef<HTMLSpanElement>(null);
  const barRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const currentRef = useRef(0);
  const mountedRef = useRef(true);
  const [shown, setShown] = useState(false);
  const shownRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const paint = useCallback((level: number) => {
    currentRef.current = level;
    const wave = waveRef.current;
    if (wave !== null) wave.dataset.level = level.toFixed(2);
    for (let index = 0; index < WAVE_WEIGHTS.length; index += 1) {
      const bar = barRefs.current[index];
      if (bar !== null && bar !== undefined) {
        bar.style.transform = `scaleY(${barScale(level, WAVE_WEIGHTS[index]!)})`;
      }
    }
  }, []);

  const handleLevel = useCallback(
    (level: number | null) => {
      if (level === null || level <= 0) {
        currentRef.current = 0;
        if (shownRef.current) {
          shownRef.current = false;
          if (mountedRef.current) setShown(false);
        }
        return;
      }
      if (!shownRef.current) {
        currentRef.current = level;
        shownRef.current = true;
        if (mountedRef.current) setShown(true);
        return;
      }
      paint(level);
    },
    [paint]
  );

  useM1VoiceLevelSignal({
    active,
    read,
    scheduleFrame,
    onLevel: handleLevel
  });

  useLayoutEffect(() => {
    if (shown) paint(currentRef.current);
  }, [shown, paint]);

  if (!shown) return null;
  return (
    <span
      ref={waveRef}
      aria-hidden="true"
      data-testid="m1-voice-mode-wave"
      data-level={currentRef.current.toFixed(2)}
      className={cn("pointer-events-none flex items-center", size.wave)}
    >
      {WAVE_WEIGHTS.map((weight, index) => (
        <span
          key={index}
          ref={(element) => {
            barRefs.current[index] = element;
          }}
          data-testid="m1-voice-mode-bar"
          className={cn("block origin-center rounded-full bg-m1-signal", size.bar)}
          style={{
            transform: `scaleY(${barScale(currentRef.current, weight)})`,
            willChange: "transform"
          }}
        />
      ))}
    </span>
  );
}
