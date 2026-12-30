import { expect, test } from "bun:test";
import {
  MEMORY_RETRIEVAL_MAX_CODE_POINTS,
  MEMORY_RETRIEVAL_MAX_COUNT,
  selectMemories,
  tokenizeMemoryText
} from "./retrieval";
import type { MemoryRecord } from "./types";

function memory(overrides: Partial<MemoryRecord> & { readonly id: string }): MemoryRecord {
  return {
    text: "Prefers tea",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: null,
    lastUsedAt: null,
    sourceConversationId: null,
    sourceMessageId: null,
    ...overrides
  };
}

test("tokenizer normalises unicode, lowercases, and keeps inner punctuation", () => {
  expect(tokenizeMemoryText("  Café, DON'T\tstop—running_2! 你好 １２３ ")).toEqual([
    "café",
    "don't",
    "stop",
    "running_2",
    "你好",
    "123"
  ]);
  expect(tokenizeMemoryText("l’été et l'école")).toEqual(["l’été", "et", "l'école"]);
  expect(tokenizeMemoryText("ﬁle 😀 hi")).toEqual(["file", "hi"]);
  expect(tokenizeMemoryText("   ---   ")).toEqual([]);
});

test("scores by distinct query term overlap and keeps zero-match memories", () => {
  const memories = [
    memory({ id: "one", text: "Drinks tea", createdAt: "2026-12-03T10:00:00.000Z" }),
    memory({
      id: "two",
      text: "Prefers dark mode and tea",
      createdAt: "2026-12-02T10:00:00.000Z"
    }),
    memory({ id: "none", text: "Lives in Lisbon", createdAt: "2026-12-01T10:00:00.000Z" })
  ];

  expect(selectMemories("dark mode tea", memories).map((item) => item.id)).toEqual([
    "two",
    "one",
    "none"
  ]);
  expect(selectMemories("dark dark dark", memories).map((item) => item.id)).toEqual([
    "two",
    "one",
    "none"
  ]);
  expect(selectMemories("completely unrelated", memories).map((item) => item.id)).toEqual([
    "one",
    "two",
    "none"
  ]);
  expect(selectMemories("", memories).map((item) => item.id)).toEqual(["one", "two", "none"]);
  expect(selectMemories("?", memories).map((item) => item.id)).toEqual(["one", "two", "none"]);
});

test("always includes every live memory when the query has no overlap", () => {
  const memories = [
    memory({ id: "tea", text: "Drinks tea after lunch", createdAt: "2026-12-01T10:00:00.000Z" }),
    memory({ id: "city", text: "Lives in Lisbon", createdAt: "2026-12-02T10:00:00.000Z" })
  ];

  expect(selectMemories("what do you know about me", memories).map((item) => item.id)).toEqual([
    "city",
    "tea"
  ]);
  expect(selectMemories("Explain quantum tunnelling", memories).map((item) => item.id)).toEqual([
    "city",
    "tea"
  ]);
  expect(selectMemories("", memories).map((item) => item.id)).toEqual(["city", "tea"]);
  expect(selectMemories("hi", memories).map((item) => item.id)).toEqual(["city", "tea"]);
  expect(
    selectMemories("what do you remember about the meeting?", memories).map((item) => item.id)
  ).toEqual(["city", "tea"]);
});

test("orders ties by last used, then creation time, then id", () => {
  const memories = [
    memory({
      id: "null-older",
      text: "tea",
      createdAt: "2026-12-01T10:00:00.000Z",
      lastUsedAt: null
    }),
    memory({
      id: "b",
      text: "tea",
      createdAt: "2026-12-02T10:00:00.000Z",
      lastUsedAt: null
    }),
    memory({
      id: "a",
      text: "tea",
      createdAt: "2026-12-02T10:00:00.000Z",
      lastUsedAt: null
    }),
    memory({
      id: "used-older",
      text: "tea",
      createdAt: "2026-12-05T10:00:00.000Z",
      lastUsedAt: "2026-12-03T10:00:00.000Z"
    }),
    memory({
      id: "used-newest",
      text: "tea",
      createdAt: "2026-11-01T10:00:00.000Z",
      lastUsedAt: "2026-12-04T10:00:00.000Z"
    })
  ];

  expect(selectMemories("tea", memories).map((item) => item.id)).toEqual([
    "used-newest",
    "used-older",
    "a",
    "b",
    "null-older"
  ]);
});

test("query uses at most the first 64 distinct terms", () => {
  const terms = Array.from({ length: 64 }, (_, index) => `term${index}`);
  const query = [...terms, "matchterm"].join(" ");
  const memories = [
    memory({ id: "tail", text: "matchterm" }),
    memory({ id: "head", text: "term0" })
  ];

  expect(selectMemories(query, memories).map((item) => item.id)).toEqual(["head", "tail"]);
});

test("selection caps count at 24 memories", () => {
  const memories = Array.from({ length: 30 }, (_, index) =>
    memory({
      id: `m${index}`,
      text: `tea fact ${index}`,
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, index)).toISOString()
    })
  );

  const selected = selectMemories("tea", memories);
  expect(MEMORY_RETRIEVAL_MAX_COUNT).toBe(24);
  expect(selected).toHaveLength(24);
  expect(selected[0]?.id).toBe("m29");
  expect(selected[23]?.id).toBe("m6");
});

test("relevant memories come first when the list overflows the count cap", () => {
  const memories = [
    memory({
      id: "old-match",
      text: "Allergic to peanuts",
      createdAt: "2026-11-01T10:00:00.000Z"
    }),
    ...Array.from({ length: 30 }, (_, index) =>
      memory({
        id: `other${index}`,
        text: `Likes activity ${index}`,
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, index)).toISOString()
      })
    )
  ];

  const selected = selectMemories("peanuts", memories);
  expect(selected).toHaveLength(24);
  expect(selected[0]?.id).toBe("old-match");
  expect(selected[1]?.id).toBe("other29");
  expect(selected[23]?.id).toBe("other7");
});

test("selection stops before an entry that would exceed the code-point cap", () => {
  const longText = (id: string, createdAt: string) =>
    memory({
      id,
      text: `common ${"x".repeat(393)}`,
      createdAt
    });
  const memories = Array.from({ length: 11 }, (_, index) =>
    longText(`m${index + 1}`, new Date(Date.UTC(2026, 11, 4 - index, 10)).toISOString())
  );
  expect(Array.from(memories[0]!.text)).toHaveLength(400);
  expect(MEMORY_RETRIEVAL_MAX_CODE_POINTS).toBe(4000);

  expect(selectMemories("common", memories).map((item) => item.id)).toEqual([
    "m1",
    "m2",
    "m3",
    "m4",
    "m5",
    "m6",
    "m7",
    "m8",
    "m9",
    "m10"
  ]);
});

test("code-point cap counts surrogate pairs as one code point each", () => {
  const emojiText = `common ${"😀".repeat(393)}`;
  expect(Array.from(emojiText)).toHaveLength(400);
  expect(emojiText.length).toBeGreaterThan(400);

  const memories = Array.from({ length: 11 }, (_, index) =>
    memory({
      id: `m${index + 1}`,
      text: emojiText,
      createdAt: new Date(Date.UTC(2026, 11, 4 - index, 10)).toISOString()
    })
  );

  expect(selectMemories("common", memories).map((item) => item.id)).toEqual([
    "m1",
    "m2",
    "m3",
    "m4",
    "m5",
    "m6",
    "m7",
    "m8",
    "m9",
    "m10"
  ]);
});

test("an over-cap entry stops selection instead of being skipped", () => {
  const memories = [
    memory({
      id: "big",
      text: `alpha a ${"x".repeat(3991)}`,
      createdAt: "2026-12-01T10:00:00.000Z"
    }),
    memory({
      id: "medium",
      text: "alpha",
      createdAt: "2026-12-03T10:00:00.000Z",
      lastUsedAt: "2026-12-05T10:00:00.000Z"
    }),
    memory({
      id: "small",
      text: "a",
      createdAt: "2026-12-02T10:00:00.000Z"
    })
  ];
  expect(Array.from(memories[0]!.text)).toHaveLength(3999);

  expect(selectMemories("alpha a", memories).map((item) => item.id)).toEqual(["big"]);
});

test("empty memory list returns empty for any query", () => {
  expect(selectMemories("what do you know about me", [])).toEqual([]);
  expect(selectMemories("", [])).toEqual([]);
});

test("repeated calls with the same input are deterministic", () => {
  const memories = [
    memory({ id: "one", text: "tea and coffee" }),
    memory({ id: "two", text: "tea" })
  ];

  const first = selectMemories("tea coffee", memories);
  const second = selectMemories("tea coffee", memories);
  expect(first.map((item) => item.id)).toEqual(["one", "two"]);
  expect(first.map((item) => item.id)).toEqual(second.map((item) => item.id));
  expect(first).toEqual(second);
});
