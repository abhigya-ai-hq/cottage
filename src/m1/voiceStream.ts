/**
 * Turning a reply's delta stream into speech, as it arrives.
 *
 * ## What this is
 *
 * A hands-free turn speaks the reply while the model is still writing it.
 * {@link createSpeechFlusher} is the piece that decides when a half-written
 * reply holds enough to say: the first segment may be cut at a clause so audio
 * starts after a few words, and later segments wait for a sentence end so the
 * voice is never handed a fragment it will read with the wrong rhythm.
 *
 * ## Why it does not have its own Markdown rules
 *
 * A reply is Markdown, and reading it aloud already has one renderer:
 * {@link readableSpeech} in `voice.ts`, which drops code fences, speaks a link's
 * text rather than its target, and flattens tables and headings. This module
 * calls it instead of reimplementing it, so the hands-free voice and the Read
 * aloud control say the same words. Segmentation is also shared:
 * {@link speechSegments} wraps a sentence too long for one utterance and enforces
 * {@link READ_ALOUD_SEGMENT_MAX}, which is why nothing here can return a segment
 * the platform might truncate silently.
 *
 * The one thing this module adds is *time*: a reply arrives out of order with
 * respect to its own punctuation, and readable text is only handed out once its
 * ending is known. A code fence that is still arriving is held instead of
 * guessed at, because the readable form of an open fence would read its body as
 * prose; a fence that never closes is dropped, the same way `readableSpeech`
 * drops one that never closes in a finished reply.
 */

import { READ_ALOUD_SEGMENT_MAX, readableSpeech, speechSegments } from "./voice";

/**
 * How many characters of prose the first segment must hold before it may be cut
 * at a clause. About four words: enough to hear a voice rather than a click, and
 * short enough that audio starts well before the first full stop a model writes.
 */
export const VOICE_FIRST_CLAUSE_MIN = 24;

export interface VoiceFlusherOptions {
  /** The longest spoken segment. Defaults to {@link READ_ALOUD_SEGMENT_MAX}. */
  readonly max?: number;
}

export interface SpeechFlusher {
  /**
   * Adds a delta and returns the segments that became speakable. Empty when the
   * delta only completes a word; the next delta may complete the sentence.
   */
  push(delta: string): readonly string[];
  /**
   * Ends the stream and returns what is left, so a reply that stops without a
   * final full stop is still spoken. An empty list is not an error.
   */
  flush(): readonly string[];
}

interface Fence {
  /** The fence character, so a closing `~~~` does not end a ``` fence. */
  readonly marker: string;
}

/** A sentence end, with the whitespace that proves it is not `3.5`. */
const SENTENCE_END = /[.!?…]+["'”’)\]]*[ \t\n]+/;
/** A paragraph break: a heading or list item that ends without punctuation. */
const PARAGRAPH_END = /\n[ \t]*\n/;
/** A clause end, eligible only for the first segment. */
const CLAUSE_END = /[,;:—–][ \t\n]/;

/** The first clause boundary at or past `min`, or `-1`. */
function firstClauseEnd(text: string, min: number): number {
  // Built per call: a shared `/g` regex carries `lastIndex` between callers.
  const clause = new RegExp(CLAUSE_END.source, "g");
  for (let match = clause.exec(text); match !== null; match = clause.exec(text)) {
    const end = match.index + match[0].length;
    if (end >= min) return end;
  }
  return -1;
}

/**
 * Where a chunk may end, or `-1` while the reply is still mid-thought.
 *
 * `clauseMin` is set only until the first segment is out. After that, cutting at
 * a comma would chop every reply into its clauses, which sounds like reading a
 * list rather than speaking a sentence.
 */
function nextBoundary(text: string, clauseMin: number | null): number {
  let cut = -1;
  for (const pattern of [SENTENCE_END, PARAGRAPH_END]) {
    const match = pattern.exec(text);
    if (match === null) continue;
    const end = match.index + match[0].length;
    if (cut < 0 || end < cut) cut = end;
  }
  if (clauseMin !== null) {
    const clause = firstClauseEnd(text, clauseMin);
    if (clause >= 0 && (cut < 0 || clause < cut)) cut = clause;
  }
  return cut;
}

/** The opening fence line in a buffer, if one is present. */
function findFenceOpen(text: string): { start: number; after: number; fence: Fence } | null {
  const match = /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*(?:\n|$)/.exec(text);
  if (match === null) return null;
  const lead = match[1] ?? "";
  const marker = match[2] ?? "```";
  return {
    // The leading newline stays with the prose; the fence is the line itself.
    start: match.index + lead.length,
    after: match.index + match[0].length,
    fence: { marker }
  };
}

/** One past the line that closes this fence, or `-1` while it is open. */
function findFenceClose(text: string, fence: Fence): number {
  const char = fence.marker.startsWith("`") ? "`" : "~";
  // CommonMark: the closing run is at least as long as the opening one, so a
  // three-backtick line inside a four-backtick sample does not end it early.
  const close = new RegExp(`(^|\\n)[ \\t]*${char}{${fence.marker.length},}[ \\t]*(?:\\n|$)`);
  const match = close.exec(text);
  return match === null ? -1 : match.index + match[0].length;
}

export function createSpeechFlusher(options: VoiceFlusherOptions = {}): SpeechFlusher {
  const max = options.max ?? READ_ALOUD_SEGMENT_MAX;
  let buffer = "";
  /** Set while the reply is inside a code fence, which is not read aloud. */
  let fence: Fence | null = null;
  /** Whether any segment has been returned yet; only the first cuts at a clause. */
  let emitted = false;

  /**
   * Reads one finished chunk and appends its utterances. A chunk that has no
   * words — Markdown that is all syntax — produces nothing.
   */
  const speak = (chunk: string, out: string[]): void => {
    const cooked = readableSpeech(chunk);
    if (cooked === "") return;
    for (const segment of speechSegments(cooked, max)) {
      const text = segment.trim();
      if (text === "") continue;
      out.push(text);
      emitted = true;
    }
  };

  /**
   * A cut that keeps the cap when the reply has no punctuation to cut on. It
   * prefers the last space or clause mark in the window, and falls back to the
   * limit rather than leaving a stub of a word.
   */
  const overflowCut = (text: string): number => {
    const window = text.slice(0, max);
    const boundary = Math.max(
      window.lastIndexOf(" "),
      window.lastIndexOf(","),
      window.lastIndexOf(";"),
      window.lastIndexOf(":")
    );
    return boundary > max / 4 ? boundary + 1 : Math.min(max, text.length);
  };

  const drain = (): string[] => {
    const out: string[] = [];
    for (;;) {
      if (fence !== null) {
        const close = findFenceClose(buffer, fence);
        if (close < 0) {
          // Still inside it. The body is not words, so nothing is kept.
          buffer = "";
          break;
        }
        buffer = buffer.slice(close);
        fence = null;
        continue;
      }

      const open = findFenceOpen(buffer);
      const prose = open === null ? buffer : buffer.slice(0, open.start);
      const clauseMin = emitted ? null : VOICE_FIRST_CLAUSE_MIN;
      const cut = nextBoundary(prose, clauseMin);

      if (cut >= 0) {
        speak(prose.slice(0, cut), out);
        buffer = prose.slice(cut) + (open === null ? "" : buffer.slice(open.start));
        continue;
      }

      if (open !== null) {
        // Everything before the fence is finished prose, even without a full
        // stop: the fence itself is the boundary.
        speak(prose, out);
        buffer = buffer.slice(open.after);
        fence = open.fence;
        continue;
      }

      if (readableSpeech(buffer).length > max) {
        const limit = overflowCut(buffer);
        speak(buffer.slice(0, limit), out);
        buffer = buffer.slice(limit);
        continue;
      }

      break;
    }
    return out;
  };

  return {
    push(delta) {
      buffer += delta;
      return drain();
    },
    flush() {
      const out: string[] = [];
      if (fence !== null) {
        // A fence with no closing line is code the reader never hears.
        buffer = "";
        fence = null;
      }
      speak(buffer, out);
      buffer = "";
      return out;
    }
  };
}
