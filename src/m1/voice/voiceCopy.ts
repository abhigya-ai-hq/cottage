/**
 * What the voice surfaces say, in one place.
 *
 * The desktop orb and the phone screen are two arrangements of the same mode,
 * and a mode that named its states differently in two places would be two
 * modes. The copy, the announcement and the orb's accessible name live here so
 * the surfaces cannot drift apart: a state is one sentence, one button name,
 * and one live region on every screen that runs it.
 */

import type { DictationErrorCode } from "../dictation";
import type { VoiceLoopState } from "../voiceLoop";

/** What the surface says, one short line per state. */
export const VOICE_STATE_COPY: Readonly<Record<Exclude<VoiceLoopState, "off">, string>> = {
  listening: "Listening",
  transcribing: "Hearing you",
  thinking: "Thinking",
  speaking: "Speaking"
};

/** What it says when a start or a turn ended without the reader. */
export const VOICE_STOPPED_COPY = "Voice mode stopped";

/** What it says when the microphone is off but the mode is still on. */
export const VOICE_MUTED_COPY = "Microphone muted";

/** What it says when an agent turn is blocked waiting for permission. */
export const VOICE_PERMISSION_COPY = "Permission needed";

/**
 * What it says when a call cannot start because its notification would not be
 * shown. The notification is the call's only Mute and Hang up while the app is
 * in the background, so a call without it is a microphone nobody can stop from
 * the lock screen.
 */
export const VOICE_CALL_NEEDS_NOTIFICATIONS =
  "Allow notifications for Cottage, then start the call again: a call's Mute and Hang up " +
  "live in its notification.";

/**
 * What a start that the engine refused says, one sentence per refusal code.
 *
 * The engine's refusal is the reason the call did not start, so the surface
 * shows that reason: a microphone another app holds, weights that will not
 * load, a recogniser this build does not carry. A single sentence about missing
 * hardware hides a failure the reader could act on, which is how an engine
 * refusal on the phone was reported as "this device doesn't have it".
 */
export const VOICE_START_REFUSALS: Readonly<Record<DictationErrorCode, string>> = {
  unsupported:
    "Voice mode needs on-device dictation, and this build doesn't have it.",
  "permission-denied":
    "Voice mode needs microphone access. Allow it for Cottage in Settings, then start again.",
  "no-input-device": "Voice mode couldn't open the microphone. Another app may be using it.",
  "aec-unavailable":
    "Voice mode couldn't cancel its own echo on this device, so talk-over is off. The Stop control still interrupts replies.",
  "on-device-unavailable": "Voice mode can't recognise speech on this device right now.",
  "too-long": "Voice mode started but could not keep listening. Start it again.",
  "too-short": "Voice mode started but could not keep listening. Start it again.",
  "no-speech": "Voice mode started but heard nothing. Start it again.",
  "model-invalid":
    "Cottage couldn't load its voice-activity model. Reinstalling the app should fix it.",
  "service-unavailable":
    "Voice mode couldn't start on this device. Check the microphone and try again.",
  "no-render-reference":
    "Voice mode needs a speaker to cancel its own reply against, and this device can't give it one.",
  "decode-failed":
    "Voice mode couldn't start. The microphone may still be in use: stop dictating, then start again."
};

/** The sentence for one engine refusal, by the code the engine reported. */
export function voiceStartRefusal(code: DictationErrorCode): string {
  return VOICE_START_REFUSALS[code];
}

/**
 * What a turn that could not be transcribed says. The mode is still on and
 * listening; the failure belongs to the turn, not to the microphone or the
 * mode.
 */
export const VOICE_TRANSCRIBE_FAILED =
  "Cottage couldn't transcribe that turn. Voice mode is still listening.";

export const VOICE_TRANSCRIBE_DEVICE =
  "Cottage couldn't transcribe that turn on this device. " +
  "Voice mode is still listening: try again.";

export const VOICE_TRANSCRIBE_NO_SPEECH =
  "Cottage didn't hear words in that turn. Voice mode is still listening: try again.";

/** The sentence for one failed turn, by the code the engine reported. */
export function voiceTurnFailure(code: string): string {
  switch (code) {
    case "decode-failed":
      return VOICE_TRANSCRIBE_DEVICE;
    case "no-speech":
      return VOICE_TRANSCRIBE_NO_SPEECH;
    default:
      return VOICE_TRANSCRIBE_FAILED;
  }
}

/**
 * The orb's name. It says the action, not the state: while a reply is spoken
 * the same orb is the barge-in, and everywhere else it is the way out of the
 * mode. Off with an error is already out of the mode, so it closes.
 */
export function voiceOrbLabel(state: VoiceLoopState, error: string | null): string {
  if (state === "speaking") return "Stop the reply";
  if (state === "off" && error !== null) return "Close voice mode";
  return "End voice mode";
}

/**
 * Whether the microphone is the off mic of an on mode.
 *
 * Mute is a privacy pause on the whole call, not a state of one phase: pressing
 * it while the reply plays closes the capture then, and the control must say
 * `Unmute microphone` for as long as it stays closed — not only once the loop
 * happens to report `listening` again.
 */
export function voiceMuted(state: VoiceLoopState, muted: boolean): boolean {
  return muted && state !== "off";
}

/** The line the surface shows under the orb. */
export function voiceCopy(
  state: VoiceLoopState,
  muted: boolean,
  permissionPending = false
): string {
  if (state === "off") return VOICE_STOPPED_COPY;
  if (permissionPending) return VOICE_PERMISSION_COPY;
  return voiceMuted(state, muted) ? VOICE_MUTED_COPY : VOICE_STATE_COPY[state];
}

/** The sentence the one live region says once per state change. */
export function voiceAnnouncement(
  state: VoiceLoopState,
  error: string | null,
  muted: boolean,
  permissionPending = false
): string {
  if (state === "off") return error ?? VOICE_STOPPED_COPY;
  if (permissionPending) {
    return error === null
      ? `Voice mode. ${VOICE_PERMISSION_COPY}.`
      : `Voice mode. ${VOICE_PERMISSION_COPY}. ${error}`;
  }
  if (voiceMuted(state, muted)) return `Voice mode. ${VOICE_MUTED_COPY}.`;
  if (error !== null) return `Voice mode. ${VOICE_STATE_COPY[state]}. ${error}`;
  return `Voice mode. ${VOICE_STATE_COPY[state]}.`;
}
