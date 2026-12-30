import { useEffect, useRef, type ReactElement } from "react";

/**
 * The microphone's measured level while dictation runs.
 *
 * A waveform is a claim that the app is hearing something. The only honest
 * source is the level the capture already publishes, so this draws 48 buckets
 * of measured peaks and leaves them at the baseline when no measurement
 * arrives. It never animates on a timer: a silent room is a dotted line.
 *
 * The bars are written straight to their DOM nodes in one animation frame, so a
 * sample does not re-render React. Speech is smoothed with a fast attack and a
 * slower release; the image may lag, the number never rises above a measurement.
 */

const BAR_COUNT = 48;
const BAR_HEIGHT = 24;
const BASELINE = 2 / BAR_HEIGHT;
const BUCKET_MS = 50;
const ATTACK = 0.55;
const RELEASE = 0.14;

function reducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function M1DictationWave({
  active,
  levels,
  subscribe
}: {
  active: boolean;
  levels?: readonly number[];
  subscribe?: (listener: (level: number) => void) => () => void;
}): ReactElement {
  const barsRef = useRef<Array<HTMLSpanElement | null>>([]);
  const historyRef = useRef<Float32Array>(new Float32Array(BAR_COUNT));
  const smoothedRef = useRef<Float32Array>(new Float32Array(BAR_COUNT));
  const latestRef = useRef(0);
  const lastBucketRef = useRef(0);

  useEffect(() => {
    if (!active || subscribe === undefined || levels !== undefined || reducedMotion()) return;

    let frame = 0;
    let stopped = false;
    const reset = () => {
      historyRef.current.fill(0);
      smoothedRef.current.fill(0);
      latestRef.current = 0;
      lastBucketRef.current = 0;
      for (const bar of barsRef.current) {
        if (bar !== null && bar !== undefined) {
          bar.style.transform = `scaleY(${BASELINE})`;
        }
      }
    };
    reset();
    const unsubscribe = subscribe((level) => {
      latestRef.current = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
    });

    const draw = (now: number) => {
      if (stopped) return;
      if (now - lastBucketRef.current >= BUCKET_MS) {
        const bucket = Math.round((now - lastBucketRef.current) / BUCKET_MS);
        lastBucketRef.current = now;
        const history = historyRef.current;
        history.copyWithin(0, Math.min(bucket, BAR_COUNT));
        history.fill(0, Math.max(0, BAR_COUNT - bucket));
        history[BAR_COUNT - 1] = latestRef.current;
        latestRef.current = 0;
      }

      const history = historyRef.current;
      const smoothed = smoothedRef.current;
      for (let index = 0; index < BAR_COUNT; index += 1) {
        const target = history[index] ?? 0;
        const current = smoothed[index] ?? 0;
        const next =
          target > current
            ? current + (target - current) * ATTACK
            : current + (target - current) * RELEASE;
        smoothed[index] = next;
        const bar = barsRef.current[index];
        if (bar !== null && bar !== undefined) {
          bar.style.transform = `scaleY(${Math.max(BASELINE, next)})`;
        }
      }
      frame = window.requestAnimationFrame(draw);
    };

    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      frame = window.requestAnimationFrame(draw);
    }

    return () => {
      stopped = true;
      unsubscribe();
      if (frame !== 0) window.cancelAnimationFrame(frame);
      reset();
    };
  }, [active, levels, subscribe]);

  return (
    <div
      data-testid="m1-dictation-wave"
      aria-hidden="true"
      className="flex h-6 items-center gap-1 overflow-hidden opacity-40"
    >
      {Array.from({ length: BAR_COUNT }, (_, index) => {
        const value = levels?.[index] ?? 0;
        return (
          <span
            key={index}
            data-bar="true"
            ref={(node) => {
              barsRef.current[index] = node;
            }}
            className="h-6 w-0.5 shrink-0 rounded-full bg-m1-ink-3"
            style={{ transform: `scaleY(${Math.max(BASELINE, Math.min(1, value))})` }}
          />
        );
      })}
    </div>
  );
}
