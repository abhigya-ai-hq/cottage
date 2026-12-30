import { describe, expect, test } from "bun:test";
import { advanceStreamReveal, streamRevealRate } from "./streamReveal";

describe("streamRevealRate", () => {
  test("starts at a natural stream speed and rises with a waiting backlog", () => {
    const base = streamRevealRate(0);
    expect(base).toBeGreaterThanOrEqual(0.2);
    expect(base).toBeLessThan(0.4);
    expect(streamRevealRate(200)).toBeGreaterThan(streamRevealRate(20));
    expect(streamRevealRate(1000)).toBeGreaterThan(streamRevealRate(200));
  });

  test("caps the boost so a burst stays a short cascade", () => {
    expect(streamRevealRate(100_000)).toBeLessThan(2.5);
  });
});

describe("advanceStreamReveal", () => {
  test("reduced motion shows the whole text at once", () => {
    expect(advanceStreamReveal("Hello world.", 0, 0, true)).toEqual({
      shown: 12,
      done: true,
      carry: 0
    });
  });

  test("empty text and caught-up text are already done", () => {
    expect(advanceStreamReveal("", 0, 100)).toEqual({ shown: 0, done: true, carry: 0 });
    expect(advanceStreamReveal("Hello", 5, 100)).toEqual({ shown: 5, done: true, carry: 0 });
  });

  test("waits for a word's boundary instead of showing a fragment", () => {
    // 10 ms buys about 3 characters: inside "hello", before the space that
    // completes the word. The unspent time carries into the next frame.
    const held = advanceStreamReveal("hello world again", 0, 10);
    expect(held.shown).toBe(0);
    expect(held.done).toBe(false);
    expect(held.carry).toBeGreaterThan(2);

    const next = advanceStreamReveal("hello world again", 0, 10, false, held.carry);
    expect(next.shown).toBe(6);
    expect(next.done).toBe(false);
  });

  test("shows whole words in order and never past the received length", () => {
    const first = advanceStreamReveal("hello world again", 0, 15);
    expect(first.shown).toBe(0);
    const step = advanceStreamReveal("hello world again", 0, 15, false, first.carry);
    expect(step.shown).toBe(6);
    expect(advanceStreamReveal("hello world again", 0, 10_000)).toEqual({
      shown: 17,
      done: true,
      carry: 0
    });
  });

  test("shows the buffer's final word even before whitespace arrives", () => {
    expect(advanceStreamReveal("Hello", 0, 10_000)).toEqual({
      shown: 5,
      done: true,
      carry: 0
    });
    // Mid-stream, a trailing token with no whitespace yet is the whole
    // received buffer, so it can paint immediately rather than stalling.
    expect(advanceStreamReveal("Hello wor", 6, 10_000)).toEqual({
      shown: 9,
      done: true,
      carry: 0
    });
  });

  test("carries leftover time so the next frame reveals at a steady rate", () => {
    const first = advanceStreamReveal("one two three", 0, 25);
    expect(first.shown).toBe(4);
    expect(first.carry).toBeGreaterThan(2);

    const second = advanceStreamReveal("one two three", first.shown, 16, false, first.carry);
    expect(second.shown).toBe(8);
    expect(second.done).toBe(false);
  });

  test("falls back to graphemes for a long unbroken token", () => {
    const url = "https://example.test/a".concat("b".repeat(40));
    const step = advanceStreamReveal(url, 0, 100);
    expect(step.shown).toBeGreaterThan(WORD_LENGTH_LIMIT);
    expect(step.shown).toBeLessThan(url.length);
    expect(step.done).toBe(false);

    const next = advanceStreamReveal(url, step.shown, 16, false, step.carry);
    expect(next.shown).toBeGreaterThan(step.shown);
  });

  test("a larger backlog advances faster for the same time", () => {
    const small = advanceStreamReveal("word ".repeat(20), 0, 100);
    const large = advanceStreamReveal("word ".repeat(120), 0, 100);
    expect(large.shown).toBeGreaterThan(small.shown);
  });

  test("shows the rest when the step covers it", () => {
    expect(advanceStreamReveal("hello world", 8, 1000)).toEqual({
      shown: 11,
      done: true,
      carry: 0
    });
  });

  test("never splits surrogate pairs, combining marks, joined emoji or flags", () => {
    const text = `${"a".repeat(23)}e\u0301${"a".repeat(28)}👨‍👩‍👩‍👦${"b".repeat(20)}🇮🇳${"c".repeat(20)}`;
    let shown = 0;
    let carry = 0;
    for (let frame = 0; frame < 60 && shown < text.length; frame += 1) {
      const step = advanceStreamReveal(text, shown, 16, false, carry);
      expect(step.shown).toBeGreaterThanOrEqual(shown);
      shown = step.shown;
      carry = step.carry;
      const prefix = text.slice(0, shown);
      expect(prefix).not.toMatch(/[\uD800-\uDBFF]$/);
      expect(prefix.endsWith("\u200d")).toBe(false);
      expect(prefix.endsWith("e")).toBe(false);
      const regional = prefix.match(/[\u{1F1E6}-\u{1F1FF}]+$/u)?.[0] ?? "";
      expect([...regional].length % 2).toBe(0);
    }
    expect(shown).toBe(text.length);
  });
});

const WORD_LENGTH_LIMIT = 24;
