import { SPOKEN_WORD_PATTERN, wordAtChar, wordStarts } from "./highlight";

export interface WordClockDeps {
  now(): number;
  setTimer(ms: number, run: () => void): () => void;
  onWord(word: number): void;
  charsPerSecond?: number;
  intervalMs?: number;
}

export interface WordClock {
  start(segments: readonly string[], firstWord: number): void;
  exact(charIndex: number): void;
  stop(): void;
}

interface SpokenWord {
  readonly text: string;
  readonly start: number;
}

function wordsOf(segments: readonly string[]): SpokenWord[] {
  const text = segments.join(" ");
  const starts = wordStarts(text);
  const pattern = new RegExp(SPOKEN_WORD_PATTERN.source, "gu");
  const words: SpokenWord[] = [];
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = pattern.exec(text)) !== null) {
    words.push({ text: match[0], start: starts[index] ?? match.index });
    index += 1;
  }
  return words;
}

export function createWordClock(deps: WordClockDeps): WordClock {
  const charsPerSecond = deps.charsPerSecond ?? 14;
  const intervalMs = deps.intervalMs ?? 80;
  const msPerWeight = 1000 / charsPerSecond;

  let active = false;
  let segments: readonly string[] = [];
  let base = 0;
  let words: readonly SpokenWord[] = [];
  let current = 0;
  let anchorIndex = 0;
  let anchorTime = 0;
  let cancel: (() => void) | null = null;

  const clearTimer = () => {
    if (cancel !== null) {
      cancel();
      cancel = null;
    }
  };

  const stop = () => {
    active = false;
    clearTimer();
    segments = [];
    words = [];
  };

  const emit = (index: number) => {
    if (index === current) return;
    current = index;
    if (active) deps.onWord(base + index);
  };

  const tick = () => {
    cancel = null;
    if (!active) return;
    const elapsed = Math.max(0, deps.now() - anchorTime);
    let accumulated = 0;
    let target = anchorIndex;
    for (let index = anchorIndex; index < words.length; index += 1) {
      if (elapsed < accumulated) break;
      target = index;
      accumulated += (words[index].text.length + 1) * msPerWeight;
    }
    emit(target);
    if (elapsed >= accumulated && target >= words.length - 1) {
      active = false;
      return;
    }
    cancel = deps.setTimer(intervalMs, tick);
  };

  const start = (nextSegments: readonly string[], firstWord: number) => {
    clearTimer();
    active = true;
    segments = [...nextSegments];
    base = firstWord;
    current = 0;
    anchorIndex = 0;
    anchorTime = deps.now();
    words = wordsOf(segments);
    deps.onWord(base);
    if (words.length === 0) return;
    cancel = deps.setTimer(intervalMs, tick);
  };

  const exact = (charIndex: number) => {
    if (!active || !words.length || segments.length === 0) return;
    const firstSegmentWords = wordStarts(segments[0]).length;
    const local = Math.min(Math.max(0, firstSegmentWords - 1), wordAtChar(segments[0], charIndex));
    const previous = current;
    current = local;
    anchorIndex = local;
    anchorTime = deps.now();
    if (local !== previous) deps.onWord(base + local);
  };

  return { start, exact, stop };
}
