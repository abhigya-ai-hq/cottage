import { describe, expect, test } from "bun:test";

import { READ_ALOUD_SEGMENT_MAX } from "./voice";
import { createSpeechFlusher } from "./voiceStream";

/** Every segment a flusher produced, in order. */
function drain(
  flusher: ReturnType<typeof createSpeechFlusher>,
  deltas: readonly string[]
): string[] {
  const segments: string[] = [];
  for (const delta of deltas) segments.push(...flusher.push(delta));
  return segments;
}

describe("createSpeechFlusher", () => {
  test("holds a fragment until it holds a whole sentence", () => {
    const flusher = createSpeechFlusher();

    expect(flusher.push("Hello")).toEqual([]);
    expect(flusher.push(" there")).toEqual([]);
    expect(flusher.push(", friend")).toEqual([]);
  });

  test("cuts the first segment at a clause so audio starts early", () => {
    const flusher = createSpeechFlusher();

    expect(flusher.push("I think that is the plan, and ")).toEqual(["I think that is the plan,"]);
  });

  test("does not cut a clause before it holds enough words to be worth hearing", () => {
    const flusher = createSpeechFlusher();

    expect(flusher.push("One, two, three, ")).toEqual([]);
  });

  test("later segments cut only at sentence ends, never at a clause", () => {
    const flusher = createSpeechFlusher();

    expect(flusher.push("First sentence. ")).toEqual(["First sentence."]);
    expect(flusher.push("A trailing clause, with more words")).toEqual([]);
    expect(flusher.push(" and an end. ")).toEqual([
      "A trailing clause, with more words and an end."
    ]);
  });

  test("emits every sentence that arrives in one delta", () => {
    const flusher = createSpeechFlusher();

    expect(flusher.push("One. Two. Three. ")).toEqual(["One.", "Two.", "Three."]);
  });

  test("flush speaks the tail and then has nothing left", () => {
    const flusher = createSpeechFlusher();
    flusher.push("A last thought without a stop");

    expect(flusher.flush()).toEqual(["A last thought without a stop"]);
    expect(flusher.flush()).toEqual([]);
  });

  test("returns nothing for whitespace-only input", () => {
    const flusher = createSpeechFlusher();

    expect(flusher.push("   ")).toEqual([]);
    expect(flusher.push("\n\n\t")).toEqual([]);
    expect(flusher.flush()).toEqual([]);
  });

  test("never returns a segment over the read-aloud limit", () => {
    const flusher = createSpeechFlusher();
    const long = `${"word ".repeat(60).trim()}.`;

    const segments = drain(flusher, [long]);
    segments.push(...flusher.flush());

    expect(segments.length).toBeGreaterThan(1);
    for (const segment of segments)
      expect(segment.length).toBeLessThanOrEqual(READ_ALOUD_SEGMENT_MAX);
    expect(segments.join(" ")).toBe(long);
  });

  test("never speaks a code fence, even while it is still arriving", () => {
    const flusher = createSpeechFlusher();

    expect(flusher.push("Here is the code:\n\n```ts\nconst x = 1;\n")).toEqual([
      "Here is the code:"
    ]);
    expect(flusher.push("const y = 2;\n")).toEqual([]);
    expect(flusher.push("```\nThat is all. ")).toEqual(["That is all."]);
    expect(flusher.flush()).toEqual([]);
  });

  test("drops a fence that never closes rather than reading it", () => {
    const flusher = createSpeechFlusher();

    expect(flusher.push("Before.\n\n```\nsecret_code(")).toEqual(["Before."]);
    expect(flusher.flush()).toEqual([]);
  });

  test("a short fence line does not close a longer fence", () => {
    const flusher = createSpeechFlusher();

    expect(flusher.push("Sample:\n\n````md\n```js\nconst x = 1;\n")).toEqual(["Sample:"]);
    expect(flusher.push("```\nstill the sample\n")).toEqual([]);
    expect(flusher.push("````\nAfter the sample. ")).toEqual(["After the sample."]);
  });

  test("reads a link's text and never its target", () => {
    const flusher = createSpeechFlusher();

    expect(flusher.push("Read [the guide](https://example.com/x). ")).toEqual(["Read the guide."]);
  });

  test("splits a long sentence to the configured limit", () => {
    const flusher = createSpeechFlusher({ max: 40 });
    const segments = [...drain(flusher, ["alpha ".repeat(12)]), ...flusher.flush()];

    expect(segments.length).toBeGreaterThan(1);
    for (const segment of segments) expect(segment.length).toBeLessThanOrEqual(40);
  });
});
