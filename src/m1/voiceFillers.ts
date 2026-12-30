/**
 * The canned phrases a hands-free turn says while it waits.
 *
 * ## What this is
 *
 * A conversation with no screen has no spinner. When dictation is settling the
 * tail of what was just said, or the model is still thinking, the only thing
 * that tells the reader the turn is alive is the voice. {@link createFillers}
 * says one short, fixed phrase after a delay. A pending phrase is forgotten on
 * the first token; a phrase already playing is left to the loop, which keeps it
 * until the reply's first audio frame starts.
 *
 * ## Why the list is canned
 *
 * These phrases are not the assistant's words and are never part of the reply:
 * they are not generated, not sent, not stored, and they never enter the
 * transcript. A fixed list keeps that separation obvious — nothing here can
 * leak a prompt, and a test can assert exactly what is said. The rotation is a
 * plain index, so the same phrase does not land twice in a row and no
 * randomness makes a run unrepeatable.
 *
 * ## Why the delay
 *
 * A filler that fires immediately reads as an interruption, and a reply that
 * starts speaking 300 ms later would have two voices in the room. The delay is
 * long enough that a normal turn never hears a filler at all, and short enough
 * that a slow one does not feel like a dropped connection. Time comes from the
 * caller's clock, and the timer is re-checked when it runs: a timer that fires
 * early is not proof that the delay passed.
 */

/** Why a filler is waiting: for the user's words to settle, or for the reply. */
export type VoiceFillerKind = "listening" | "thinking";

/** How long each kind of wait runs before it is worth breaking the silence. */
export const VOICE_FILLER_DELAY_MS: Readonly<Record<VoiceFillerKind, number>> = {
  listening: 400,
  thinking: 800
};

/**
 * What the voice says while it waits. Short, plain, and true: each one is a
 * statement that the turn is still running, not a claim about what it will say.
 */
export const VOICE_FILLERS: readonly string[] = [
  "One moment.",
  "Still working on it.",
  "Bear with me.",
  "Almost there."
];

export interface VoiceFillerOptions {
  /** The caller's clock, in milliseconds. Nothing here reads the wall clock. */
  now(): number;
  /** Schedules `run` and returns a canceller. */
  setTimer(ms: number, run: () => void): () => void;
  /** The phrases to rotate through. Defaults to {@link VOICE_FILLERS}. */
  phrases?: readonly string[];
}

export interface VoiceFillers {
  /**
   * Starts the wait for `kind`. A pending filler is replaced, so a turn that
   * moves from listening to thinking never fires the earlier phrase late.
   */
  schedule(kind: VoiceFillerKind, onSpeak: (text: string) => void): void;
  /** Silences a pending filler. A cancelled filler never speaks. */
  cancel(): void;
}

export function createFillers(options: VoiceFillerOptions): VoiceFillers {
  const phrases =
    options.phrases !== undefined && options.phrases.length > 0 ? options.phrases : VOICE_FILLERS;
  let pending: (() => void) | null = null;
  let next = 0;
  let last: string | null = null;

  /** The next phrase in the rotation, skipping one just said. */
  const phrase = (): string => {
    for (let attempt = 0; attempt < phrases.length; attempt += 1) {
      const candidate = phrases[next % phrases.length] ?? "";
      next += 1;
      if (candidate !== last || phrases.length === 1) {
        last = candidate;
        return candidate;
      }
    }
    return last ?? "";
  };

  const cancel = (): void => {
    pending?.();
    pending = null;
  };

  const schedule = (kind: VoiceFillerKind, onSpeak: (text: string) => void): void => {
    cancel();
    const delay = VOICE_FILLER_DELAY_MS[kind];
    const startedAt = options.now();

    const arm = (remaining: number): void => {
      pending = options.setTimer(remaining, () => {
        pending = null;
        // A timer that ran early is not an answer: wait out the rest, so the
        // phrase is never heard before the delay the caller was promised.
        const elapsed = options.now() - startedAt;
        if (elapsed < delay) {
          arm(delay - elapsed);
          return;
        }
        onSpeak(phrase());
      });
    };

    arm(delay);
  };

  return { schedule, cancel };
}
