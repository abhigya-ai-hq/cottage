import { describe, expect, test } from "bun:test";
import { createWordClock } from "./clock";
import {
  countSpokenWords,
  spokenHighlight,
  SpokenHighlightStore,
  wordAtChar,
  wordStarts,
  wordsBeforeSegment
} from "./highlight";

describe("SpokenHighlightStore", () => {
  test("begin activates a target at its first word and notifies subscribers", () => {
    const store = new SpokenHighlightStore();
    const seen: string[] = [];
    const unsubscribe = store.subscribe(() => seen.push(String(store.snapshot().targetId)));
    expect(store.snapshot()).toEqual({ targetId: null, word: 0 });

    store.begin("turn-1");
    expect(store.snapshot()).toEqual({ targetId: "turn-1", word: 0 });
    expect(seen).toEqual(["turn-1"]);
    expect(store.snapshot()).toBe(store.snapshot());

    store.begin("turn-1");
    expect(seen).toEqual(["turn-1"]);

    unsubscribe();
    store.begin("turn-2");
    expect(seen).toEqual(["turn-1"]);
  });

  test("setWord activates an idle store but cannot take ownership from another target", () => {
    const store = new SpokenHighlightStore();
    const seen: string[] = [];
    store.subscribe(() => seen.push(`${store.snapshot().targetId}:${store.snapshot().word}`));

    store.setWord("voice", 1);
    expect(store.snapshot()).toEqual({ targetId: "voice", word: 1 });

    store.begin("read-aloud");
    expect(store.snapshot()).toEqual({ targetId: "read-aloud", word: 0 });
    store.setWord("read-aloud", 3);
    expect(store.snapshot()).toEqual({ targetId: "read-aloud", word: 3 });

    // Voice keeps ticking while read aloud owns the highlight; none of its
    // updates may steal ownership or notify subscribers.
    store.setWord("voice", 2);
    store.setWord("voice", 4);
    expect(store.snapshot()).toEqual({ targetId: "read-aloud", word: 3 });

    store.end("read-aloud");
    expect(store.snapshot()).toEqual({ targetId: null, word: 0 });

    store.setWord("voice", 5);
    expect(store.snapshot()).toEqual({ targetId: "voice", word: 5 });
    expect(seen).toEqual(["voice:1", "read-aloud:0", "read-aloud:3", "null:0", "voice:5"]);
  });

  test("end clears only when that target is active", () => {
    const store = new SpokenHighlightStore();
    store.setWord("voice", 4);

    store.end("read-aloud");
    expect(store.snapshot()).toEqual({ targetId: "voice", word: 4 });

    store.end("voice");
    expect(store.snapshot()).toEqual({ targetId: null, word: 0 });

    store.end("voice");
    expect(store.snapshot()).toEqual({ targetId: null, word: 0 });
  });

  test("singleton exports a store", () => {
    spokenHighlight.begin("singleton");
    expect(spokenHighlight.snapshot().targetId).toBe("singleton");
    spokenHighlight.end("singleton");
    expect(spokenHighlight.snapshot().targetId).toBeNull();
  });
});

describe("spoken word helpers", () => {
  test("wordStarts finds unicode words, apostrophes and hyphenated words", () => {
    const text = "Hello, can't re-enter 2nd — café! l’été";
    const starts = wordStarts(text);
    const words = starts.map(
      (start) => text.slice(start).match(/^[\p{L}\p{N}][\p{L}\p{N}'’_-]*/u)?.[0]
    );
    expect(words).toEqual(["Hello", "can't", "re-enter", "2nd", "café", "l’été"]);
    expect(countSpokenWords(text)).toBe(6);
  });

  test("wordAtChar maps a character index to the latest word starting at or before it", () => {
    const text = "Hello, can't re-enter";
    expect(wordAtChar(text, 0)).toBe(0);
    expect(wordAtChar(text, 5)).toBe(0);
    expect(wordAtChar(text, 7)).toBe(1);
    expect(wordAtChar(text, 13)).toBe(2);
    expect(wordAtChar(text, 999)).toBe(2);
    expect(wordAtChar("", 0)).toBe(0);
    expect(wordAtChar("— ,", 1)).toBe(0);
  });

  test("wordsBeforeSegment sums the words in earlier segments", () => {
    const segments = ["One two", "three", "four five six"];
    expect(wordsBeforeSegment(segments, 0)).toBe(0);
    expect(wordsBeforeSegment(segments, 1)).toBe(2);
    expect(wordsBeforeSegment(segments, 2)).toBe(3);
    expect(wordsBeforeSegment(segments, 3)).toBe(6);
    expect(wordsBeforeSegment(segments, -2)).toBe(0);
    expect(wordsBeforeSegment(segments, 99)).toBe(6);
  });
});

function fakeClock() {
  let time = 0;
  const timers = new Map<number, { due: number; run: () => void }>();
  let next = 0;
  return {
    now: () => time,
    setTimer(ms: number, run: () => void): () => void {
      next += 1;
      const id = next;
      timers.set(id, { due: time + ms, run });
      return () => {
        timers.delete(id);
      };
    },
    advance(ms: number): void {
      time += ms;
      for (const [id, entry] of [...timers]) {
        if (entry.due <= time) {
          timers.delete(id);
          entry.run();
        }
      }
    },
    timers: () => timers.size
  };
}

describe("createWordClock", () => {
  test("estimates word starts across segments by word weight", () => {
    const clock = fakeClock();
    const words: number[] = [];
    const wordClock = createWordClock({
      now: clock.now,
      setTimer: clock.setTimer,
      onWord: (word) => words.push(word),
      charsPerSecond: 10,
      intervalMs: 80
    });

    wordClock.start(["One two", "three"], 5);
    expect(words).toEqual([5]);
    expect(clock.timers()).toBe(1);

    // Weights: One=4, two=4, three=6. Starts at 0ms, 400ms, 800ms.
    clock.advance(80);
    expect(words).toEqual([5]);
    clock.advance(320);
    expect(words).toEqual([5, 6]);
    clock.advance(400);
    expect(words).toEqual([5, 6, 7]);
    clock.advance(2000);
    expect(words).toEqual([5, 6, 7]);
    expect(clock.timers()).toBe(0);
  });

  test("start resets active segments and emits the first word", () => {
    const clock = fakeClock();
    const words: number[] = [];
    const wordClock = createWordClock({
      now: clock.now,
      setTimer: clock.setTimer,
      onWord: (word) => words.push(word),
      charsPerSecond: 10,
      intervalMs: 80
    });

    wordClock.start(["First segment"], 2);
    wordClock.start(["New words"], 9);
    expect(words).toEqual([2, 9]);
    clock.advance(80);
    expect(words).toEqual([2, 9]);
    clock.advance(600);
    expect(words[words.length - 1]).toBe(10);
  });

  test("exact maps a character index in the first active segment to a word", () => {
    const clock = fakeClock();
    const words: number[] = [];
    const wordClock = createWordClock({
      now: clock.now,
      setTimer: clock.setTimer,
      onWord: (word) => words.push(word),
      charsPerSecond: 10,
      intervalMs: 80
    });

    wordClock.start(["Hello, wide world", "ignored"], 10);
    wordClock.exact(7);
    expect(words[words.length - 1]).toBe(11);
    wordClock.exact(13);
    expect(words[words.length - 1]).toBe(12);
    wordClock.exact(999);
    expect(words[words.length - 1]).toBe(12);
  });

  test("stop cancels the timer and ignores later exact updates", () => {
    const clock = fakeClock();
    const words: number[] = [];
    const wordClock = createWordClock({
      now: clock.now,
      setTimer: clock.setTimer,
      onWord: (word) => words.push(word),
      charsPerSecond: 10,
      intervalMs: 80
    });

    wordClock.start(["One two three four"], 0);
    wordClock.stop();
    expect(clock.timers()).toBe(0);
    clock.advance(5000);
    wordClock.exact(4);
    expect(words).toEqual([0]);
  });
});
