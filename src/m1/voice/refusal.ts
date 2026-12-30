/**
 * A turn the mode did not take.
 *
 * Voice mode ends on an error and says why. Some of those are refusals rather
 * than failures — the microphone was not allowed, the recogniser was busy, a
 * call could not be started with its controls — and each carries its own
 * sentence, because "something went wrong" is not what happened.
 *
 * Kept in its own module so the port that refuses and the surface that shows the
 * refusal can share the class without importing each other.
 */
export class VoiceTurnRefused extends Error {
  constructor(sentence: string) {
    super(sentence);
    this.name = "VoiceTurnRefused";
  }
}
