import { describe, expect, test } from "bun:test";
import type { MemoryRecord } from "./types";
import {
  formatMemoryParagraph,
  isSameMemoryParagraph,
  normaliseMemoryParagraph,
  validateMemoryParagraph
} from "./paragraph";
import { MEMORY_TEXT_MAX } from "./types";

function memory(id: string, text: string): MemoryRecord {
  return {
    id,
    text,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: null,
    lastUsedAt: null,
    sourceConversationId: null,
    sourceMessageId: null
  };
}

describe("formatMemoryParagraph", () => {
  test("returns a single profile row verbatim as plain prose", () => {
    const text = "You live in Lisbon and prefer concise, decision-first answers.";
    expect(formatMemoryParagraph([memory("profile", text)])).toBe(text);
  });

  test("preserves unpunctuted prose with no added periods or splitting", () => {
    const text = "You build a dinghy over winter and drink tea after lunch";
    expect(formatMemoryParagraph([memory("profile", text)])).toBe(text);
  });

  test("joins legacy rows with single spaces and no added punctuation or bullets", () => {
    const paragraph = formatMemoryParagraph([
      memory("a", "Drinks tea after lunch"),
      memory("b", "Works in Lisbon!")
    ]);
    expect(paragraph).toBe("Drinks tea after lunch Works in Lisbon!");
    expect(paragraph).not.toContain("\n");
    expect(paragraph).not.toContain("- ");
    expect(paragraph).not.toContain(". Works");
  });

  test("whitespace inside stored rows collapses when joined", () => {
    const paragraph = formatMemoryParagraph([
      memory("a", "  First   legacy\nfact  "),
      memory("b", "Second\tlegacy fact")
    ]);
    expect(paragraph).toBe("First legacy fact Second legacy fact");
  });

  test("empty list and blank rows format to an empty paragraph", () => {
    expect(formatMemoryParagraph([])).toBe("");
    expect(formatMemoryParagraph([memory("a", "   ")])).toBe("");
  });
});

describe("normaliseMemoryParagraph and validateMemoryParagraph", () => {
  test("collapses whitespace runs including newlines and preserves punctuation", () => {
    expect(
      normaliseMemoryParagraph("  You live   in Lisbon.\n\nYou prefer tea; strong tea!  ")
    ).toBe("You live in Lisbon. You prefer tea; strong tea!");
  });

  test("accepts a natural paragraph up to 1200 code points verbatim", () => {
    const exact = Array.from({ length: MEMORY_TEXT_MAX }, (_, index) =>
      index === MEMORY_TEXT_MAX - 1 ? "😀" : "a"
    ).join("");
    expect(Array.from(exact)).toHaveLength(MEMORY_TEXT_MAX);
    expect(validateMemoryParagraph(`  ${exact}  `)).toEqual({ ok: true, text: exact });
    expect(validateMemoryParagraph("You live in Lisbon. You build a dinghy.")).toEqual({
      ok: true,
      text: "You live in Lisbon. You build a dinghy."
    });
  });

  test("refuses blank and over-cap paragraphs", () => {
    expect(validateMemoryParagraph("   \n\t ")).toEqual({ ok: false, reason: "blank" });
    expect(validateMemoryParagraph("")).toEqual({ ok: false, reason: "blank" });
    const over = "😀".repeat(MEMORY_TEXT_MAX + 1);
    expect(validateMemoryParagraph(over)).toEqual({ ok: false, reason: "too-long" });
    expect(validateMemoryParagraph(`${"a".repeat(MEMORY_TEXT_MAX)}.`)).toEqual({
      ok: false,
      reason: "too-long"
    });
  });

  test("round-trips a 1200-code-point natural paragraph through format and validate", () => {
    const paragraph = `${"You keep notes. ".repeat(60).trim()}`.slice(0, MEMORY_TEXT_MAX);
    const exact = Array.from(paragraph).slice(0, MEMORY_TEXT_MAX).join("");
    const formatted = formatMemoryParagraph([memory("profile", exact)]);
    expect(formatted).toBe(normaliseMemoryParagraph(exact));
    const validated = validateMemoryParagraph(formatted);
    expect(validated).toEqual({ ok: true, text: formatted });
    if (validated.ok) {
      expect(formatMemoryParagraph([memory("profile", validated.text)])).toBe(formatted);
    }
  });
});

describe("isSameMemoryParagraph", () => {
  test("is true only for a single row with the same normalised text", () => {
    const memories = [memory("profile", "You live in Lisbon.")];
    expect(isSameMemoryParagraph(memories, "  You live\nin Lisbon. ")).toBe(true);
    expect(isSameMemoryParagraph(memories, "You live in Porto.")).toBe(false);
    expect(isSameMemoryParagraph([], "")).toBe(true);
    expect(isSameMemoryParagraph([], "You live in Lisbon.")).toBe(false);
  });

  test("is false for legacy multiple rows so an edit consolidates them", () => {
    const memories = [memory("a", "You live in Lisbon"), memory("b", "You build a dinghy")];
    expect(isSameMemoryParagraph(memories, "You live in Lisbon You build a dinghy")).toBe(false);
  });
});
