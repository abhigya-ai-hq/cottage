/**
 * The orb a hands-free turn runs on, above the composer.
 *
 * ## What this is
 *
 * A small circle that sits above the composer, in the composer's own column,
 * while voice mode is on. The conversation stays where it is: spoken turns
 * arrive in the transcript as normal messages, the composer keeps its field and
 * controls, and the sidebar keeps its layout. The orb is the mode's only
 * control — pressed while a reply is spoken it stops the reply and reopens the
 * microphone; pressed at any other time it ends the mode.
 *
 * ## Why there is no covering surface
 *
 * A voice mode that hides the conversation takes away the thing a reader wants
 * to do with a spoken turn — read it. On a desktop the reference is a chat with
 * a floating orb, not a screen of its own: nothing is hidden, nothing is marked
 * inert, and the mode ends by turning its own entry control off, by typing in
 * the field, by Escape, or by the orb. The phone is the one realm where the
 * window is too small for both, and its screen lives in `M1VoicePhone`.
 *
 * ## Motion and reduced motion
 *
 * The circle itself is `M1VoiceOrb`: the rings, the measured wave, and the rule
 * that no wave is drawn without a measurement all live there, shared with the
 * phone screen. With `prefers-reduced-motion: reduce` the stylesheet holds the
 * rings still; the state stays readable because it was never carried by
 * movement alone. See `m1.css` → `m1-voice-*`.
 */

import { useEffect } from "react";

import type { VoiceLoopState } from "../voiceLoop";
import { M1VoiceOrb } from "./M1VoiceOrb";
import type { VoiceLevelFrame } from "./useM1VoiceLevel";
import { voiceAnnouncement, voiceCopy, voiceMuted } from "./voiceCopy";

export interface M1VoiceModeProps {
  /** Where the turn is. `off` is only drawn to say why the mode is not running. */
  readonly state: VoiceLoopState;
  /** Why the mode did not start or ended without the reader, in one sentence. */
  readonly error?: string | null;
  /** The microphone's measured peak in `0..1`, or `null` when unmeasured. */
  readonly level?: number | null;
  /** Whether a live measured source may draw bars right now. */
  readonly levelActive?: boolean;
  /** The shell's current measured peak, read directly every animation frame. */
  readonly levelRead?: () => number | null;
  /** Test seam: the frame clock for a live measured source. */
  readonly scheduleFrame?: VoiceLevelFrame;
  /** Whether the mode is on with its microphone off. */
  readonly muted?: boolean;
  /** Whether an agent turn is blocked waiting for the reader's permission. */
  readonly permissionPending?: boolean;
  /** Ends the mode; also dismisses the line that says why it could not start. */
  readonly onStop: () => void;
  /** Stops the reply and returns to the microphone the mode holds. */
  readonly onInterrupt: () => void;
}

export function M1VoiceMode({
  state,
  error = null,
  level = null,
  levelActive = false,
  levelRead,
  scheduleFrame,
  muted = false,
  permissionPending = false,
  onStop,
  onInterrupt
}: M1VoiceModeProps) {
  // Escape leaves the mode from anywhere, including from the field the reader
  // may have tapped: the mode is a mode, not a place to be trapped. The handler
  // runs before the field's own, so Escape never means two things at once.
  useEffect(() => {
    const doc = (globalThis as { readonly document?: Document }).document;
    if (doc === undefined) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation?.();
      onStop();
    };
    doc.addEventListener("keydown", onKeyDown, true);
    return () => {
      doc.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onStop]);

  const offMic = voiceMuted(state, muted);
  const copy = voiceCopy(state, muted, permissionPending);

  // Off with nothing to report is no orb: the mode is over and the chat is the
  // screen again. A caller that passes a stale `off` cannot leave this above
  // the composer.
  if (state === "off" && error === null) return null;

  return (
    <div
      data-testid="m1-voice-mode"
      data-state={state}
      data-muted={offMic ? "" : undefined}
      // A row in the composer's own column, above the sheet: nothing is fixed,
      // nothing covers, and the orb cannot sit over a composer control because
      // it shares no space with one.
      className="relative flex w-full flex-col items-center gap-2"
    >
      {/* One live region per state change, and the only thing that is live: the
          visible words below are the same sentence, so nothing is said twice. */}
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="m1-voice-mode-announcement"
        className="m1-sr-only"
      >
        {voiceAnnouncement(state, error, muted, permissionPending)}
      </p>

      <M1VoiceOrb
        state={state}
        error={error}
        level={level}
        levelActive={levelActive}
        levelRead={levelRead}
        scheduleFrame={scheduleFrame}
        muted={muted}
        onPress={state === "speaking" ? onInterrupt : onStop}
      />

      <div className="flex w-full min-w-0 flex-col items-center gap-1 text-center">
        <p data-testid="m1-voice-mode-copy" className="text-m1-xs leading-5 text-m1-ink-3">
          {copy}
        </p>
        {error === null ? null : (
          <p
            data-testid="m1-voice-mode-error"
            // `pretty` pulls a last word up rather than leaving it alone under
            // the sentence, which is what a one-word second line would be.
            className="w-full max-w-[34rem] text-m1-xs leading-5 text-m1-danger"
          >
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
