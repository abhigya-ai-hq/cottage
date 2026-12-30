import { expect, test } from "bun:test";
import { quotePreview, serializeQuote } from "./quote";

test("the preview collapses whitespace and cuts with an ellipsis", () => {
  expect(quotePreview("  one\n two\tthree  ")).toBe("one two three");
  // The stored text is untouched; only the chip's line is short.
  const long = quotePreview("x".repeat(200));
  expect(long.length).toBe(140);
  expect(long.endsWith("…")).toBe(true);
  expect(quotePreview("abcdef", 4)).toBe("abc…");
});

test("the preview cuts at the last whole word that fits", () => {
  const long = "I can tell exactly how far I am looking at the horizon line";
  const cut = quotePreview(long, 30);
  expect(cut).toBe("I can tell exactly how far I…");
  expect(cut.length).toBeLessThanOrEqual(30);
  expect(cut.endsWith(" …")).toBe(false);
  // Short enough: no ellipsis, no trailing space.
  expect(quotePreview("a short quote", 40)).toBe("a short quote");
});

test("the preview strips inline emphasis and code markers", () => {
  expect(quotePreview("**I've got excellent depth perception**")).toBe(
    "I've got excellent depth perception"
  );
  expect(quotePreview("see `quotePreview` in the file")).toBe("see quotePreview in the file");
  expect(quotePreview("_emphasis_ and ~~gone~~ and __strong words__")).toBe(
    "emphasis and gone and strong words"
  );
  // No orphaned markers are left behind.
  expect(quotePreview("a **bold** word")).not.toContain("*");
});

test("the preview drops fenced code lines, language tag included", () => {
  expect(quotePreview("```ts\nconst x = 1;\n```")).toBe("const x = 1;");
  expect(quotePreview("~~~rust\nlet x = 1;\n~~~")).toBe("let x = 1;");
  expect(quotePreview("before\n```ts\nconst x = 1;\n```\nafter")).toBe("before const x = 1; after");
});

test("the preview keeps dunder identifiers whole", () => {
  expect(quotePreview("call __init__ then _private_var")).toBe("call __init__ then _private_var");
  expect(quotePreview("__init__ alone")).toBe("__init__ alone");
});

test("the preview keeps a spaced asterisk", () => {
  expect(quotePreview("2 * 3 * 4")).toBe("2 * 3 * 4");
  expect(quotePreview("the * value")).toBe("the * value");
});

test("the preview strips block markers per line", () => {
  expect(quotePreview("## Heading")).toBe("Heading");
  expect(quotePreview("- item one\n- item two")).toBe("item one item two");
  expect(quotePreview("1. first\n2) second")).toBe("first second");
  expect(quotePreview("> quoted line")).toBe("quoted line");
  expect(quotePreview("> - nested item")).toBe("nested item");
});

test("the preview leaves underscores inside a word alone", () => {
  expect(quotePreview("snake_case_identifier")).toBe("snake_case_identifier");
  expect(quotePreview("call snake_case_identifier now")).toBe("call snake_case_identifier now");
});

test("the preview paints nothing for empty or whitespace-only input", () => {
  expect(quotePreview("")).toBe("");
  expect(quotePreview("   \n\t  ")).toBe("");
});

test("the preview never exceeds max, ellipsis included", () => {
  for (const max of [1, 2, 5, 12, 40, 140]) {
    for (const text of [
      "x".repeat(200),
      "one two three four five six seven eight nine ten",
      "**bold** `code` - bullet\n> quote ".repeat(6)
    ]) {
      expect(quotePreview(text, max).length).toBeLessThanOrEqual(max);
    }
  }
});

test("a quoted message is a blockquote, a blank line, and the body", () => {
  expect(serializeQuote({ text: "line one\nline two", role: "assistant" }, "why?")).toBe(
    "> line one\n> line two\n\nwhy?"
  );
  // An empty line inside the quote stays a blockquote line, not a gap.
  expect(serializeQuote({ text: "one\n\ntwo", role: "user" }, "and?")).toBe(
    "> one\n>\n> two\n\nand?"
  );
});

test("an empty quote returns the body alone", () => {
  expect(serializeQuote(null, "why?")).toBe("why?");
  expect(serializeQuote({ text: "   ", role: "user" }, "why?")).toBe("why?");
  // No body: the block is the whole message, without a trailing blank line.
  expect(serializeQuote({ text: "one", role: "user" }, "")).toBe("> one");
});
