/**
 * Paces the displayed answer text of a streaming reply.
 *
 * Tokens arrive at whatever cadence the model produces; painting a burst whole
 * makes the paragraph jump. The pacer reveals complete words from the received
 * text as frames allow, at a natural source-like speed, and lets the per-word
 * entrance fade in the live Markdown carry the motion. A burst drains faster
 * the longer it waits, so the reveal stays close to the network without ever
 * falling into a slow character typewriter. The final word of the buffer is
 * shown whole; the stored reply, voice tap, thinking and agent steps never go
 * through this module.
 */

export interface StreamRevealStep {
  /** UTF-16 code units of the received text to display. */
  readonly shown: number;
  /** True once the whole received text is shown. */
  readonly done: boolean;
  /** Fractional advance carried into the next frame so slow rates stay even. */
  readonly carry: number;
}

/** Natural stream speed in characters per millisecond. */
const BASE_CHARS_PER_MS = 0.28;
/** Backlog is drained with this time constant in milliseconds. */
const BACKLOG_DRAIN_MS = 140;
/** Softens the boost when only a few characters wait. */
const BACKLOG_SOFTNESS = 28;
/** Ceiling for the backlog boost, keeping a burst to a short soft cascade. */
const MAX_BACKLOG_BOOST_CHARS_PER_MS = 1.5;
/**
 * A token with no whitespace eventually flows by grapheme instead of holding:
 * URLs, hashes and scripts without spaces still reveal while streaming.
 */
const WORD_SYNC_LIMIT = 24;
/** Characters of context used to find the grapheme that contains a cut. */
const GRAPHEME_WINDOW = 64;

interface GraphemeSegment {
  readonly index: number;
  readonly segment: string;
}

interface GraphemeSegmenter {
  segment(input: string): Iterable<GraphemeSegment>;
}

type SegmenterCtor = new (
  locales?: string | string[],
  options?: { granularity: "grapheme" }
) => GraphemeSegmenter;

let segmenter: GraphemeSegmenter | null | undefined;

function graphemeSegmenter(): GraphemeSegmenter | null {
  if (segmenter !== undefined) return segmenter;
  try {
    const Ctor = (Intl as unknown as { Segmenter?: SegmenterCtor }).Segmenter;
    segmenter = Ctor === undefined ? null : new Ctor(undefined, { granularity: "grapheme" });
  } catch {
    segmenter = null;
  }
  return segmenter;
}

function isCombining(codePoint: number): boolean {
  return (
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0x1f3fb && codePoint <= 0x1f3ff) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  );
}

function isRegionalIndicator(codePoint: number): boolean {
  return codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff;
}

function codePointBefore(text: string, index: number): { codePoint: number; start: number } {
  const low = text.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) {
      return { codePoint: ((high - 0xd800) << 10) + (low - 0xdc00) + 0x10000, start: index - 2 };
    }
  }
  return { codePoint: low, start: index - 1 };
}

/**
 * Steps a proposed cut back so it never splits a grapheme cluster. Segmenter
 * handles combining marks, flags, skin tones and ZWJ emoji; the fallback keeps
 * surrogate pairs and combining marks intact where it is unavailable.
 */
function floorToGraphemeBoundary(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const engine = graphemeSegmenter();
  if (engine !== null) {
    const start = Math.max(0, index - GRAPHEME_WINDOW);
    const end = Math.min(text.length, index + GRAPHEME_WINDOW);
    for (const part of engine.segment(text.slice(start, end))) {
      const partStart = start + part.index;
      const partEnd = partStart + part.segment.length;
      if (partStart < index && index < partEnd) return partStart;
    }
    return index;
  }

  let cut = index;
  while (cut > 0) {
    if (cut < text.length) {
      const at = text.charCodeAt(cut);
      if (at >= 0xdc00 && at <= 0xdfff) {
        cut -= 1;
        continue;
      }
    }
    const previous = codePointBefore(text, cut);
    if (previous.codePoint === 0x200d) {
      cut = previous.start;
      if (cut > 0) {
        const joined = codePointBefore(text, cut);
        cut = joined.start;
      }
      continue;
    }
    if (isCombining(previous.codePoint)) {
      cut = previous.start;
      continue;
    }
    if (isRegionalIndicator(previous.codePoint)) {
      let indicators = 1;
      let cursor = previous.start;
      while (cursor > 0) {
        const earlier = codePointBefore(text, cursor);
        if (!isRegionalIndicator(earlier.codePoint)) break;
        indicators += 1;
        cursor = earlier.start;
      }
      if (indicators % 2 === 1) return cursor;
    }
    break;
  }
  return cut;
}

const WHITESPACE = /\s/;

function isWhitespace(character: string | undefined): boolean {
  return character !== undefined && WHITESPACE.test(character);
}

/**
 * Cuts a proposed reveal at the latest completed word: a word only appears
 * once its trailing whitespace has arrived, unless the whole buffer is being
 * shown (its final word has no trailing space). An unbroken token longer than
 * WORD_SYNC_LIMIT falls back to grapheme cuts so URLs and spaceless scripts
 * still stream.
 */
function cutAtWordBoundary(fullText: string, from: number, target: number): number {
  if (target >= fullText.length) return fullText.length;
  let cut = target;
  while (cut > from && !isWhitespace(fullText[cut - 1])) cut -= 1;
  if (cut > from) return cut;

  const continuingToken = from > 0 && !isWhitespace(fullText[from - 1]);
  if (continuingToken || target - from >= WORD_SYNC_LIMIT) {
    return floorToGraphemeBoundary(fullText, target);
  }
  return from;
}

/**
 * Reveal speed for a given waiting backlog, in characters per millisecond.
 * The proportional term drains large bursts faster without a hard step, and
 * the ceiling keeps the advance per frame a short cascade.
 */
export function streamRevealRate(backlog: number): number {
  if (backlog <= 0) return BASE_CHARS_PER_MS;
  const proportional = backlog / BACKLOG_DRAIN_MS;
  const softened = proportional * (backlog / (backlog + BACKLOG_SOFTNESS));
  return BASE_CHARS_PER_MS + Math.min(MAX_BACKLOG_BOOST_CHARS_PER_MS, softened);
}

export function advanceStreamReveal(
  fullText: string,
  shown: number,
  elapsedMs: number,
  reducedMotion = false,
  carry = 0
): StreamRevealStep {
  const length = fullText.length;
  const from = Math.max(0, Math.min(shown, length));
  if (length === 0) return { shown: 0, done: true, carry: 0 };
  if (reducedMotion) return { shown: length, done: true, carry: 0 };
  if (from >= length) return { shown: length, done: true, carry: 0 };

  const carryIn = Number.isFinite(carry) ? Math.max(0, carry) : 0;
  const elapsed = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  const backlog = length - from;
  const total = carryIn + elapsed * streamRevealRate(backlog);
  const advance = Math.floor(total);
  if (advance <= 0) return { shown: from, done: false, carry: total };

  const target = Math.min(length, from + advance);
  if (target >= length) return { shown: length, done: true, carry: 0 };

  const cut = cutAtWordBoundary(fullText, from, target);
  if (cut <= from) return { shown: from, done: false, carry: total };

  // Keep time that did not paint a whole word, so a boundary hold does not
  // make the next word wait an extra frame.
  const carryOut = Math.max(0, total - (cut - from));
  return { shown: cut, done: cut >= length, carry: cut >= length ? 0 : carryOut };
}
