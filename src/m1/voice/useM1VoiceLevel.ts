/**
 * The microphone's measured input level, while voice mode listens.
 *
 * ## Why this exists at all
 *
 * The voice surface shows the reader whether they are being heard. That claim
 * is only honest if it comes from a measurement: a waveform on a timer animates
 * exactly the same way in a silent room, and this is the one screen where the
 * reader has no other way to tell. So the surface draws waves from a number
 * this hook reports, and draws nothing when the number does not exist.
 *
 * ## What it reads
 *
 * The voice loop supplies `read`, a function returning the last measured peak in
 * `0..1`, or `null` when there is no measurement to give. The loop subscribes to
 * the dictation engine's level when it takes the microphone: the desktop capture
 * publishes up to about sixty samples a second while a session runs, and the
 * phone recognisers publish their own level samples while listening.
 * A port with no level channel subscribes and never fires, `read` answers
 * `null`, and the orb shows the resting ring, which claims only that the mode
 * is listening. The same path serves tests, which stand a fake engine in the
 * loop's place, so a source removed in a test is a wave that stops in the
 * surface.
 *
 * ## Renderless frame loop
 *
 * `useM1VoiceLevelSignal` reports each smoothed frame to a callback and holds
 * no React state, so an orb can write its bars' transforms straight from the
 * frame loop without re-rendering the chat around it. `useM1VoiceLevel` is the
 * value form for callers and tests that need the number in render.
 *
 * ## Fluid motion from sparse samples
 *
 * The shells publish at most about sixty samples a second, and some publish far
 * fewer. Applying a sample straight as a bar height makes the bars step at the
 * sample rate and then sit still between samples. A critically damped spring
 * carries both the displayed level and its velocity, integrated in closed form
 * over the real frame interval, so every animation frame moves smoothly and a
 * 120 Hz display follows the same curve as a 60 Hz one. Rising toward a louder
 * measurement uses a stiffer spring than releasing toward silence, which keeps
 * syllables quick to appear while the release still clears promptly between
 * syllables instead of lingering. Only the image is smoothed — the reported
 * number is never invented above a measurement that was taken.
 */

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Schedules one animation frame and returns its canceller. A scheduler must not
 * call `run` synchronously: the hook schedules its next frame from inside
 * `run`, and a synchronous scheduler would recurse without end. The browser's
 * `requestAnimationFrame` supplies a high-resolution timestamp; the test seam
 * may call `run` with no time, which advances one nominal 60 Hz frame.
 */
export type VoiceLevelFrame = ((run: (time?: number) => void) => () => void) | null;

/** Angular frequency (rad/s) of the critically damped spring rising to a peak. */
const RISE_OMEGA = 110;
/** Relaxed on the way back to rest, but quick enough to follow phone syllables. */
const FALL_OMEGA = 64;
/** Below this a releasing level is at rest rather than a flicker of noise. */
const FLOOR = 0.02;
const FRAME_MS = 1000 / 60;
/** A backgrounded tab should resume, not take one enormous decay step. */
const MAX_FRAME_MS = 50;

/** The browser's frame clock, or `null` where there is no animation clock. */
export function browserFrame(): VoiceLevelFrame {
  const view = globalThis as {
    readonly requestAnimationFrame?: (run: (time: number) => void) => number;
    readonly cancelAnimationFrame?: (handle: number) => void;
  };
  const request = view.requestAnimationFrame;
  if (typeof request !== "function") return null;
  return (run) => {
    const handle = request(run);
    return () => view.cancelAnimationFrame?.(handle);
  };
}

export interface M1VoiceLevelOptions {
  /** Whether the mode is listening. Off means no frames and no level. */
  readonly active: boolean;
  /** The shell's measured peak in `0..1`, or `null` where it cannot measure. */
  readonly read?: (() => number | null) | undefined;
  /** Test seam: the frame clock. Defaults to `requestAnimationFrame`. */
  readonly scheduleFrame?: VoiceLevelFrame;
}

export interface M1VoiceLevelSignalOptions extends M1VoiceLevelOptions {
  /** Receives each smoothed frame, and `null` when there is no measurement. */
  readonly onLevel: (level: number | null) => void;
}

interface SpringLevel {
  readonly value: number;
  /** Rate of change in level units per second. */
  readonly velocity: number;
}

/**
 * Advance a critically damped spring toward one measured peak by `dtMs`.
 *
 * The closed-form step assumes the target is constant over the interval:
 * for damping ratio one, `x(t) = target + (y0 + (v0 + w*y0)*t) * exp(-w*t)`.
 * It is exact at any frame rate and settles without oscillation.
 */
function stepSpring(state: SpringLevel, sample: number, dtMs: number): SpringLevel {
  const target = Math.min(1, Math.max(0, sample));
  const dt = dtMs / 1000;
  const omega = target > state.value ? RISE_OMEGA : FALL_OMEGA;
  const offset = state.value - target;
  const decay = Math.exp(-omega * dt);
  const velocity = state.velocity;
  const slope = velocity + omega * offset;
  let next = target + (offset + slope * dt) * decay;
  let speed = (velocity - omega * slope * dt) * decay;
  if (next > 1) {
    next = 1;
    speed = 0;
  } else if (next < 0) {
    next = 0;
    speed = 0;
  } else if (target === 0 && next < FLOOR) {
    next = 0;
    speed = 0;
  }
  return { value: next, velocity: speed };
}

/**
 * Run the level frame loop and hand each smoothed value to `onLevel` directly.
 * No React state changes on a frame, so this is safe to use above a large
 * surface: the consumer can mutate only the bar nodes that move.
 */
export function useM1VoiceLevelSignal(options: M1VoiceLevelSignalOptions): void {
  const onLevelRef = useRef(options.onLevel);
  onLevelRef.current = options.onLevel;
  const readRef = useRef(options.read);
  readRef.current = options.read;
  // The default clock is resolved once: a fresh function per render would be a
  // new dependency on every render and would restart the frame loop each time.
  const defaultFrame = useRef<VoiceLevelFrame | undefined>(undefined);
  if (defaultFrame.current === undefined) defaultFrame.current = browserFrame();
  const schedule = options.scheduleFrame ?? defaultFrame.current;
  const active = options.active;
  const measurable = options.read !== undefined;

  useEffect(() => {
    if (!active || !measurable || schedule === null) {
      onLevelRef.current(null);
      return;
    }
    let live = true;
    let cancel: (() => void) | null = null;
    let held: SpringLevel = { value: 0, velocity: 0 };
    let lastTime: number | null = null;

    const step = (time?: number): void => {
      if (!live) return;
      let dt = FRAME_MS;
      if (typeof time === "number" && Number.isFinite(time)) {
        if (lastTime !== null) dt = Math.min(MAX_FRAME_MS, Math.max(0, time - lastTime));
        lastTime = time;
      }
      const sample = readRef.current?.() ?? null;
      if (sample === null || !Number.isFinite(sample)) {
        // No measurement this frame: say so, rather than reporting a zero that
        // would read as "the microphone is open and quiet".
        held = { value: 0, velocity: 0 };
        onLevelRef.current(null);
      } else {
        held = stepSpring(held, sample, dt);
        onLevelRef.current(held.value);
      }
      cancel = schedule(step);
    };

    step();
    return () => {
      live = false;
      cancel?.();
      onLevelRef.current(null);
    };
  }, [active, measurable, schedule]);
}

/**
 * The input level to draw, or `null` when there is nothing measured to draw.
 * `0` is a real answer — the microphone is open and quiet — and draws no waves.
 * Prefer `useM1VoiceLevelSignal` on a large surface; this state form re-renders
 * its caller on each frame.
 */
export function useM1VoiceLevel(options: M1VoiceLevelOptions): number | null {
  const [level, setLevel] = useState<number | null>(null);
  const onLevel = useCallback((next: number | null) => setLevel(next), []);
  useM1VoiceLevelSignal({ ...options, onLevel });
  return level;
}
