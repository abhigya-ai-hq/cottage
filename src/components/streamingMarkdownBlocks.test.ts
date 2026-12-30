import { describe, expect, it } from "bun:test";
import { completeStreamingMarkdown, splitStreamingMarkdown } from "./streamingMarkdownBlocks";

describe("streaming Markdown block boundaries", () => {
  it("leaves a single unfinished paragraph as one active chunk", () => {
    expect(splitStreamingMarkdown("Just one paragraph\nstill going")).toEqual([
      "Just one paragraph\nstill going"
    ]);
    expect(splitStreamingMarkdown("")).toEqual([]);
  });

  it("keeps completed paragraphs and only the tail active", () => {
    const content = "First paragraph.\n\nSecond paragraph.\n\nStill typing";
    expect(splitStreamingMarkdown(content)).toEqual([
      "First paragraph.\n\n",
      "Second paragraph.\n\n",
      "Still typing"
    ]);
  });

  it("does not split inside a fenced code block that contains blank lines", () => {
    const content = "Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nAfter";
    expect(splitStreamingMarkdown(content)).toEqual([
      "Intro\n\n",
      "```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n",
      "After"
    ]);
  });

  it("keeps a list together across loose items and nested continuation", () => {
    const content = "- one\n\n- two\n\n  continued\n\nAfter";
    expect(splitStreamingMarkdown(content)).toEqual([
      "- one\n\n- two\n\n  continued\n\n",
      "After"
    ]);
    expect(splitStreamingMarkdown("1. one\n\n2. two\n\nafter")).toEqual([
      "1. one\n\n2. two\n\n",
      "after"
    ]);
  });

  it("treats a thematic break as a block, not a list marker", () => {
    const content = "Before\n\n---\n\nAfter";
    expect(splitStreamingMarkdown(content)).toEqual(["Before\n\n", "---\n\n", "After"]);
  });

  it("folds trailing blank lines into the preceding block", () => {
    expect(splitStreamingMarkdown("One\n\nTwo\n\n\n")).toEqual(["One\n\n", "Two\n\n\n"]);
  });

  it("keeps the whole document when a later block can change earlier parsing", () => {
    const withReference = "See [docs][ref].\n\nMore text.\n\n[ref]: https://example.test";
    expect(splitStreamingMarkdown(withReference)).toEqual([withReference]);

    const withHtml = "First.\n\n<div>\nraw\n\nblock\n</div>\n\nLast";
    expect(splitStreamingMarkdown(withHtml)).toEqual([withHtml]);

    const withMath = "First.\n\n$$\na + b\n\n= c\n$$\n\nLast";
    expect(splitStreamingMarkdown(withMath)).toEqual([withMath]);
  });

  it("never loses or reorders source text", () => {
    const content = [
      "# Heading",
      "",
      "Paragraph with **bold** and `code`.",
      "",
      "> Quote line",
      "",
      "- item one",
      "",
      "- item two",
      "",
      "```ts",
      "const x = 1;",
      "",
      "const y = 2;",
      "```",
      "",
      "| a | b |",
      "| - | - |",
      "| 1 | 2 |",
      "",
      "Tail"
    ].join("\n");
    expect(splitStreamingMarkdown(content).join("")).toBe(content);
  });
});

describe("completeStreamingMarkdown", () => {
  it("leaves balanced Markdown and fenced code unchanged", () => {
    const balanced = "**bold** and `code` and [link](https://example.test/a_b_)";
    expect(completeStreamingMarkdown(balanced)).toBe(balanced);
    const fenced = "```ts\nconst bold = '**open';\n```";
    expect(completeStreamingMarkdown(fenced)).toBe(fenced);
    const openFence = "Text\n```ts\nconst bold = '**open';";
    expect(completeStreamingMarkdown(openFence)).toBe(openFence);
  });

  it("ignores literal markers in URLs, snake_case, bullets and escapes", () => {
    expect(completeStreamingMarkdown("https://example.test/a_b_")).toBe(
      "https://example.test/a_b_"
    );
    expect(completeStreamingMarkdown("snake_case_name")).toBe("snake_case_name");
    expect(completeStreamingMarkdown("* bullet item")).toBe("* bullet item");
    expect(completeStreamingMarkdown("\\*not emphasis")).toBe("\\*not emphasis");
    expect(completeStreamingMarkdown("2*3 and 2**3")).toBe("2*3 and 2**3");
    expect(completeStreamingMarkdown("foo_bar_baz")).toBe("foo_bar_baz");
  });

  it("closes open emphasis so bold and italic render as they stream", () => {
    expect(completeStreamingMarkdown("Here is **bold words")).toBe("Here is **bold words**");
    expect(completeStreamingMarkdown("*italic")).toBe("*italic*");
    expect(completeStreamingMarkdown("~~gone")).toBe("~~gone~~");
    expect(completeStreamingMarkdown("**bold *italic")).toBe("**bold *italic***");
    expect(completeStreamingMarkdown("__strong")).toBe("__strong__");
  });

  it("closes an open code span and keeps trailing whitespace outside the closer", () => {
    expect(completeStreamingMarkdown("run `npm test")).toBe("run `npm test`");
    expect(completeStreamingMarkdown("**bold ")).toBe("**bold** ");
    expect(completeStreamingMarkdown("`code ")).toBe("`code` ");
  });

  it("closes partial link destinations without showing raw brackets or URLs", () => {
    expect(completeStreamingMarkdown("[the guide](https://example.test/gu")).toBe(
      "[the guide](https://example.test/gu)"
    );
    expect(completeStreamingMarkdown("[the guide](")).toBe("[the guide]()");
    expect(completeStreamingMarkdown("[the guide](https://example.test/a_(b")).toBe(
      "[the guide](https://example.test/a_(b))"
    );
    expect(completeStreamingMarkdown("[**bold link](https://example.test/x")).toBe(
      "[**bold link**](https://example.test/x)"
    );
    expect(completeStreamingMarkdown("[done](https://example.test/x) now")).toBe(
      "[done](https://example.test/x) now"
    );
  });
});
