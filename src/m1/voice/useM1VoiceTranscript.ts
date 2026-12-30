/**
 * The words a spoken turn is saying, and the reply they caused, as lines.
 *
 * ## Where the text comes from
 *
 * The user's half is the dictation engine, the same stream the loop already
 * reads to end a turn: `subscribeTranscript` delivers an event with `committed`
 * text (stable) and `tentative` text (the recogniser's current guess for what
 * follows). The loop forwards those events here in the order it sees them, so
 * the panel hears exactly the words the microphone is delivering and nothing
 * else. The reply's half is the loop's own delta stream, forwarded as it
 * arrives. Neither half is a second transcript: nothing here calls the shell,
 * decodes audio, or retypes anything.
 *
 * ## What a line is
 *
 * A line is one utterance and who said it. While the person speaks, the line is
 * their current words: committed text never changes under them, and tentative
 * text is replaced each time the recogniser revises it. A `final` event settles
 * the line, and the next utterance opens its own. A decoder that rewrites what
 * it had already committed has started a new utterance by definition — that is
 * the same rule `dictation.ts` uses — so the previous words keep their line
 * instead of being overwritten mid-sentence.
 *
 * A reply is one line too. It grows as tokens arrive, and the line settles when
 * the reply ends. It is stored after the settled lines and before the user's
 * live line, so an interruption reads in the order it happened: what was said,
 * what the reply answered, then the words that cut it off. An empty or
 * filler-only reply never becomes a line, and a failed reply is dropped rather
 * than drawn as a sentence nobody said.
 *
 * ## Why it is bounded
 *
 * A long conversation can be spoken for a long time. The panel only ever shows
 * the tail, and the newest line is the one being read, so the oldest lines are
 * dropped past a generous bound rather than growing a list for the lifetime of
 * the mode.
 */

import { useEffect, useState } from "react";

import { isMarkerChunk, type DictationEngine, type DictationStreamEvent } from "../dictation";

/** Who a transcript line belongs to. */
export type M1VoiceSpeaker = "you" | "agent";

/** One spoken utterance: settled words, and the guess that follows them. */
export interface M1VoiceTranscriptLine {
  readonly speaker: M1VoiceSpeaker;
  readonly committed: string;
  readonly tentative: string;
}

export interface M1VoiceTranscriptState {
  /** Utterances that have settled, oldest first. */
  readonly lines: readonly M1VoiceTranscriptLine[];
  /** The utterance being spoken, or `null` between turns. */
  readonly current: M1VoiceTranscriptLine | null;
  /**
   * The reply still streaming, or `null`. It sits after every settled line and
   * before {@link current}, so the sheet reads in the order things happened.
   */
  readonly reply: string | null;
}

/** The state a mode starts from, and the one it is cleared to. */
export const EMPTY_VOICE_TRANSCRIPT: M1VoiceTranscriptState = {
  lines: [],
  current: null,
  reply: null
};

/** How many settled lines a mode keeps. */
const MAX_LINES = 80;

function hasWords(line: M1VoiceTranscriptLine): boolean {
  return line.committed.trim() !== "" || line.tentative.trim() !== "";
}

/** Whether text is worth drawing: silence markers and punctuation are not. */
function hasSpeech(text: string): boolean {
  return !isMarkerChunk(text) && /[\p{L}\p{N}]/u.test(text);
}

/** The next state after one dictation event. Pure, so the rule is in one place. */
export function nextVoiceTranscript(
  state: M1VoiceTranscriptState,
  event: DictationStreamEvent
): M1VoiceTranscriptState {
  const next: M1VoiceTranscriptLine = {
    speaker: "you",
    committed: event.committed,
    tentative: event.tentative
  };

  if (event.phase === "final") {
    // A final event carries the settled words. A final whose settled half is
    // empty but whose guess is not has still settled those words — drawing the
    // guess as an empty committed line would add a blank row. A final with
    // nothing at all is the shell saying the session ended without speech: it
    // settles whatever was shown.
    const words =
      next.committed.trim() !== "" ? next.committed : (state.current?.tentative ?? next.tentative);
    const settled =
      words.trim() !== ""
        ? { speaker: "you" as const, committed: words, tentative: "" }
        : state.current;
    if (settled === null) return state;
    return { ...state, lines: [...state.lines, settled].slice(-MAX_LINES), current: null };
  }

  if (!hasWords(next)) return state;

  const current = state.current;
  if (current === null) return { ...state, current: next };

  // The decoder rewrote what it had already committed. It said those words, so
  // they keep their line; what it says now is a new utterance.
  if (
    current.committed !== "" &&
    next.committed !== "" &&
    !next.committed.startsWith(current.committed)
  ) {
    return {
      ...state,
      lines: [...state.lines, current].slice(-MAX_LINES),
      current: next
    };
  }

  return { ...state, current: next };
}

/**
 * Appends one reply delta. A reply line opens on the first token and grows in
 * place; whitespace alone does not open one, so a stream that starts with a
 * newline cannot draw an empty agent row.
 */
export function appendReplyDelta(
  state: M1VoiceTranscriptState,
  delta: string
): M1VoiceTranscriptState {
  if (delta === "") return state;
  if (state.reply === null && delta.trim() === "") return state;
  return { ...state, reply: (state.reply ?? "") + delta };
}

/**
 * Ends the reply and folds its text into the settled lines. An empty or
 * filler-only reply leaves nothing behind: the sheet must not invent a line for
 * a turn that said nothing.
 */
export function settleReply(state: M1VoiceTranscriptState): M1VoiceTranscriptState {
  const reply = state.reply;
  if (reply === null) return state;
  if (!hasSpeech(reply)) return { ...state, reply: null };
  return {
    ...state,
    lines: [
      ...state.lines,
      { speaker: "agent" as const, committed: reply.trim(), tentative: "" }
    ].slice(-MAX_LINES),
    reply: null
  };
}

/** Drops the streaming reply, as a failed turn does. */
export function discardReply(state: M1VoiceTranscriptState): M1VoiceTranscriptState {
  if (state.reply === null) return state;
  return { ...state, reply: null };
}

export interface M1VoiceTranscriptOptions {
  /** The engine the mode hears through. */
  readonly engine: DictationEngine;
  /**
   * Whether the mode is on. Off drops the subscription and the words: a mode
   * that ended leaves no transcript behind for the next one to inherit.
   */
  readonly active: boolean;
}

/** The lines a still frame draws, from the stream the engine is delivering. */
export function useM1VoiceTranscript({
  engine,
  active
}: M1VoiceTranscriptOptions): M1VoiceTranscriptState {
  const [state, setState] = useState<M1VoiceTranscriptState>(EMPTY_VOICE_TRANSCRIPT);

  useEffect(() => {
    if (!active) {
      setState(EMPTY_VOICE_TRANSCRIPT);
      return;
    }
    setState(EMPTY_VOICE_TRANSCRIPT);
    // The same owner the loop claims: the engine delivers one session's words
    // to the surface holding it, and this is that surface's reader.
    const unsubscribe = engine.subscribeTranscript((event) => {
      setState((previous) => nextVoiceTranscript(previous, event));
    }, "voice");
    return () => {
      unsubscribe();
      setState(EMPTY_VOICE_TRANSCRIPT);
    };
  }, [active, engine]);

  return active ? state : EMPTY_VOICE_TRANSCRIPT;
}
