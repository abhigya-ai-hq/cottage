/**
 * Where a spoken reply stopped, and how to pick it back up.
 *
 * The transcript keeps the full text of every assistant message, whether or
 * not the device played all of it. When playback is cut (a talk-over, the Stop
 * control, the mode closing, or a playback error), a checkpoint records how far
 * the reply was heard so that:
 *
 * - a bare spoken "continue" can speak the unsaid remainder without asking the
 *   model to regenerate it and without adding another transcript entry, and
 * - any other follow-up can be told, for that request only, that the previous
 *   reply was cut short and what part the user actually heard.
 *
 * Checkpoints are kept in memory, per conversation, and are deliberately not
 * persisted across an app reload: playback context does not survive a restart,
 * offering to continue a reply that may already have been read in full would
 * be wrong, and unspoken model text does not belong on disk.
 */
import type { ContextMessage } from "../session";

/** How far a cut reply was heard, and what was never heard. */
export interface VoiceSpeechCheckpoint {
  /** Conversation the cut reply belongs to; `null` before a chat exists. */
  readonly conversationId: string | null;
  /** Every text segment queued for the reply, in playback order. */
  readonly segments: readonly string[];
  /** How many leading segments the device reached (see the loop for precision). */
  readonly heardCount: number;
  /** True when the cut happened while the model was still producing the reply. */
  readonly streaming: boolean;
  /** Full text generated for the reply so far. */
  readonly replyText: string;
  /**
   * Text through the last segment started playing (its tail may not have
   * played yet), joined by single spaces.
   */
  readonly heardText: string;
  /**
   * Word ordinal in the full rendered reply where {@link heardText} ends.
   * Cumulative across repeated continuations, so a later cut still resumes
   * highlighting at the correct word rather than at the remainder's start.
   */
  readonly heardWordOffset?: number;
  /**
   * The exact unsaid remainder once the reply finished generating; `null` when
   * the cut landed mid-stream and the rest is not known yet.
   */
  readonly remainder: string | null;
  /** Remainder split into playback segments, when {@link remainder} is known. */
  readonly remainderSegments?: readonly string[];
}

/** Per-conversation, in-memory checkpoints for one app session. */
export interface VoiceCheckpointStore {
  get(conversationId: string | null): VoiceSpeechCheckpoint | null;
  set(checkpoint: VoiceSpeechCheckpoint): void;
  clear(conversationId: string | null): void;
  take(conversationId: string | null): VoiceSpeechCheckpoint | null;
}

function conversationKey(conversationId: string | null): string {
  return conversationId ?? "\u0000null";
}

/** Creates an in-memory checkpoint store. Nothing here survives a reload. */
export function createVoiceCheckpointStore(): VoiceCheckpointStore {
  const map = new Map<string, VoiceSpeechCheckpoint>();
  return {
    get(conversationId) {
      return map.get(conversationKey(conversationId)) ?? null;
    },
    set(checkpoint) {
      map.set(conversationKey(checkpoint.conversationId), checkpoint);
    },
    clear(conversationId) {
      map.delete(conversationKey(conversationId));
    },
    take(conversationId) {
      const key = conversationKey(conversationId);
      const value = map.get(key) ?? null;
      map.delete(key);
      return value;
    },
  };
}

const CONTINUATION_PHRASES = new Set([
  "continue",
  "go on",
  "keep going",
  "carry on",
  "resume",
]);

const LEADING_POLITE = [
  "go ahead and",
  "go ahead",
  "can you",
  "could you",
  "would you",
  "will you",
  "please",
  "kindly",
  "just",
  "ok",
  "okay",
  "alright",
  "now",
];

const TRAILING_POLITE = ["please", "kindly", "thanks", "thank you", "now", "again"];

function normalizeSpeech(text: string): string {
  return text
    .toLowerCase()
    .replace(/[,.!?;:\u2026"'\u201c\u201d\u2018\u2019]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripPhrase(input: string, phrase: string, edge: "start" | "end"): string {
  if (edge === "start") {
    if (input === phrase) return "";
    if (input.startsWith(`${phrase} `)) return input.slice(phrase.length + 1).trim();
    return input;
  }
  if (input === phrase) return "";
  if (input.endsWith(` ${phrase}`)) return input.slice(0, input.length - phrase.length - 1).trim();
  return input;
}

/**
 * Whether a final spoken turn is only a request to continue the previous
 * reply: "continue", "go on", "keep going", "carry on", or "resume", with
 * polite padding and punctuation, and no other content.
 */
export function isContinuationRequest(text: string): boolean {
  let normalized = normalizeSpeech(text);
  if (normalized === "") return false;
  let changed = true;
  while (changed) {
    changed = false;
    for (const phrase of LEADING_POLITE) {
      const next = stripPhrase(normalized, phrase, "start");
      if (next !== normalized) {
        normalized = next;
        changed = true;
        break;
      }
    }
  }
  changed = true;
  while (changed) {
    changed = false;
    for (const phrase of TRAILING_POLITE) {
      const next = stripPhrase(normalized, phrase, "end");
      if (next !== normalized) {
        normalized = next;
        changed = true;
        break;
      }
    }
  }
  return CONTINUATION_PHRASES.has(normalized);
}

/**
 * The one-turn system note that tells the model its previous reply was cut
 * short. It is added to the outgoing request context only and never stored in
 * visible message history.
 */
export function continuationCutNote(checkpoint: VoiceSpeechCheckpoint): string {
  const heard = checkpoint.heardText.trim();
  if (checkpoint.streaming || checkpoint.remainder === null) {
    return [
      "Your previous reply was cut off before it finished and while it was still being generated, so the rest of it is unknown.",
      `The user only heard the reply up to: "${heard}".`,
      "Do not assume the user heard anything after that point.",
      "If the user asks you to continue, continue naturally from where that heard text stops instead of repeating what they already heard.",
    ].join(" ");
  }
  const remainder = checkpoint.remainder.trim();
  return [
    "Your previous reply was cut off before it finished playing aloud.",
    `The user only heard it up to: "${heard}".`,
    `The part the user did not hear was: "${remainder}".`,
    "Do not assume the user heard the unsaid remainder.",
    "If the user asks you to continue, start from the unsaid part instead of repeating what they already heard.",
  ].join(" ");
}

/**
 * The prompt one agent turn sends: the reader's own message, with the cut note
 * prepended for that turn only when a previous reply was cut short. Agent
 * runtimes take one prompt string and no system-message channel, so this is the
 * one place that builds it; callers keep the saved user message as `text`
 * alone, and later turns with no checkpoint pass an unchanged prompt.
 */
export function withAgentCutNote(
  text: string,
  checkpoint: VoiceSpeechCheckpoint | null | undefined,
): string {
  if (checkpoint === null || checkpoint === undefined) return text;
  return `${continuationCutNote(checkpoint)}\n\n${text}`;
}

/**
 * Returns request context with `note` inserted as an ephemeral system message
 * just before the final user message. The note lives in this request only and
 * is never written to the transcript.
 */
export function withCutNote(
  context: readonly ContextMessage[],
  note: string,
): ContextMessage[] {
  const entry: ContextMessage = { role: "system", content: note };
  const result = [...context];
  let lastUser = -1;
  for (let index = result.length - 1; index >= 0; index -= 1) {
    if (result[index]?.role === "user") {
      lastUser = index;
      break;
    }
  }
  if (lastUser >= 0) {
    result.splice(lastUser, 0, entry);
  } else {
    result.push(entry);
  }
  return result;
}
