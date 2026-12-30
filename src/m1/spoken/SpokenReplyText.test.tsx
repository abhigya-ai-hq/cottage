import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import type { ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { MarkdownContent, m1DocSkin } from "@/components/markdown";
import { SpokenReplyText } from "./SpokenReplyText";
import { spokenHighlight } from "./highlight";

afterEach(() => {
  spokenHighlight.end("turn-1");
  spokenHighlight.end("voice");
  spokenHighlight.end("other");
});

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

function wordSpans(renderer: ReactTestRenderer): ReactTestInstance[] {
  return renderer.root.findAll(
    (node) => typeof node.type === "string" && node.props["data-spoken-word"] !== undefined
  );
}

function affixSpans(renderer: ReactTestRenderer): ReactTestInstance[] {
  return renderer.root.findAll(
    (node) => typeof node.type === "string" && node.props["data-spoken-affix"] !== undefined
  );
}

function textOutsideRevealSpans(node: ReactTestInstance): string {
  const out: string[] = [];
  const walk = (current: ReactTestInstance | string) => {
    if (typeof current === "string") {
      out.push(current);
      return;
    }
    if (
      typeof current.type === "string" &&
      (current.props["data-spoken-word"] !== undefined ||
        current.props["data-spoken-affix"] !== undefined)
    ) {
      return;
    }
    for (const child of current.children) walk(child);
  };
  for (const child of node.children) walk(child);
  return out.join("");
}

describe("MarkdownContent spoken wrapping", () => {
  const content = [
    "# Title word",
    "",
    "Use `inline code` in a [link text](https://example.com).",
    "",
    "- First item",
    "- Second item",
    "",
    "| Col A | Col B |",
    "| --- | --- |",
    "| cell one | cell two |",
    "",
    "![caption words](image.png)",
    "",
    "```js",
    "const hidden = 1;",
    "```"
  ].join("\n");

  test("wraps spoken words in document order and skips fenced code", () => {
    const renderer = create(<MarkdownContent content={content} spoken />);
    const spans = wordSpans(renderer);

    expect(spans.map((span) => span.props["data-spoken-word"])).toEqual(
      spans.map((_, index) => String(index))
    );
    expect(spans.map((span) => textOf(span))).toEqual([
      "Title",
      "word",
      "Use",
      "inline",
      "code",
      "in",
      "a",
      "link",
      "text",
      "First",
      "item",
      "Second",
      "item",
      "Col",
      "A",
      "Col",
      "B",
      "cell",
      "one",
      "cell",
      "two",
      "caption",
      "words"
    ]);
    expect(spans.every((span) => span.props.className === "m1-spoken-word")).toBe(true);

    const code = renderer.root.findByType("pre");
    expect(textOf(code)).toContain("const hidden = 1;");
    expect(
      code.findAll(
        (node) => typeof node.type === "string" && node.props["data-spoken-word"] !== undefined
      )
    ).toHaveLength(0);
  });

  test("renders image alt as a caption whose words are wrapped", () => {
    const renderer = create(<MarkdownContent content={content} spoken />);
    const caption = renderer.root.find(
      (node) =>
        typeof node.type === "string" &&
        typeof node.props.className === "string" &&
        node.props.className.includes(m1DocSkin.caption)
    );
    expect(textOf(caption)).toBe("caption words");
    const captionSpans = caption.findAll(
      (node) => typeof node.type === "string" && node.props["data-spoken-word"] !== undefined
    );
    expect(captionSpans.map((span) => textOf(span))).toEqual(["caption", "words"]);
  });

  test("adds no wrappers when spoken is absent", () => {
    const renderer = create(<MarkdownContent content={content} />);
    expect(wordSpans(renderer)).toHaveLength(0);
    expect(textOf(renderer.root)).toContain("const hidden = 1;");
    expect(textOf(renderer.root)).toContain("caption words");
  });

  test("attaches punctuation to its spoken word and hides it while pending", () => {
    const renderer = create(
      <MarkdownContent content={'Hello, "world!" (ok). Done — now.'} spoken spokenPending />
    );
    const spans = wordSpans(renderer);
    expect(spans.map((span) => textOf(span))).toEqual([
      "Hello,",
      '"world!"',
      "(ok).",
      "Done",
      "now."
    ]);
    expect(spans.map((span) => span.props["data-spoken-word"])).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4"
    ]);
    expect(
      spans.every((span) => String(span.props.className).includes("m1-spoken-word-pending"))
    ).toBe(true);
    expect(affixSpans(renderer).map((span) => [span.props["data-spoken-affix"], textOf(span)])).toEqual(
      [["3", "—"]]
    );
    const paragraph = renderer.root.findByType("p");
    expect(textOutsideRevealSpans(paragraph).trim()).toBe("");
  });

  test("keeps word splits and attached punctuation around markdown boundaries", () => {
    const renderer = create(
      <MarkdownContent content={"word—next foo/bar"} spoken spokenPending />
    );
    expect(wordSpans(renderer).map((span) => textOf(span))).toEqual([
      "word—",
      "next",
      "foo/",
      "bar"
    ]);
  });

  test("wraps punctuation split across markdown nodes as an affix of its owning word", () => {
    const renderer = create(
      <MarkdownContent
        content="Use **bold**. Then [link text](https://example.com)."
        spoken
        spokenPending
      />
    );
    expect(wordSpans(renderer).map((span) => textOf(span))).toEqual([
      "Use",
      "bold",
      "Then",
      "link",
      "text"
    ]);
    expect(wordSpans(renderer).map((span) => span.props["data-spoken-word"])).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4"
    ]);
    expect(textOf(renderer.root.findByType("strong"))).toBe("bold");
    expect(textOf(renderer.root.findByType("a"))).toBe("link text");
    const affixes = affixSpans(renderer);
    expect(affixes.map((span) => [span.props["data-spoken-affix"], textOf(span)])).toEqual([
      ["1", "."],
      ["4", "."]
    ]);
    expect(
      affixes.every((span) => {
        const classes = String(span.props.className).split(" ");
        return (
          classes.includes("m1-spoken-word") &&
          classes.includes("m1-spoken-affix") &&
          classes.includes("m1-spoken-word-pending")
        );
      })
    ).toBe(true);
    const paragraph = renderer.root.findByType("p");
    expect(textOutsideRevealSpans(paragraph).trim()).toBe("");
  });

  test("owns leading punctuation after an inline element to the previous word", () => {
    const renderer = create(
      <MarkdownContent content={"**bold**: rest"} spoken spokenPending />
    );
    expect(wordSpans(renderer).map((span) => textOf(span))).toEqual(["bold", "rest"]);
    expect(wordSpans(renderer).map((span) => span.props["data-spoken-word"])).toEqual(["0", "1"]);
    expect(affixSpans(renderer).map((span) => [span.props["data-spoken-affix"], textOf(span)])).toEqual(
      [["0", ":"]]
    );
  });

  test("owns punctuation after whitespace to the next word and start punctuation to ordinal zero", () => {
    const after = create(
      <MarkdownContent content={"**bold** . next"} spoken spokenPending />
    );
    expect(affixSpans(after).map((span) => [span.props["data-spoken-affix"], textOf(span)])).toEqual(
      [["1", "."]]
    );
    expect(wordSpans(after).map((span) => textOf(span))).toEqual(["bold", "next"]);

    const start = create(<MarkdownContent content={". **bold**"} spoken spokenPending />);
    expect(affixSpans(start).map((span) => [span.props["data-spoken-affix"], textOf(span)])).toEqual(
      [["0", "."]]
    );
    expect(wordSpans(start).map((span) => textOf(span))).toEqual(["bold"]);
  });
});

interface FakeWordNode {
  readonly classList: {
    add(name: string): void;
    remove(name: string): void;
    contains(name: string): boolean;
  };
  getAttribute(name: string): string | null;
}

const PENDING_WORD_CLASS = "m1-spoken-word-pending";
const ACTIVE_WORD_CLASS = "m1-spoken-word-active";

function fakeContainer(wordCount?: number, affixOwners: number[] = []) {
  const nodes = new Map<string, FakeWordNode>();
  let count = wordCount;
  const nodeFor = (key: string, attributes: Record<string, string>): FakeWordNode => {
    let node = nodes.get(key);
    if (!node) {
      const classes = new Set<string>();
      node = {
        classList: {
          add: (name) => classes.add(name),
          remove: (name) => classes.delete(name),
          contains: (name) => classes.has(name)
        },
        getAttribute: (name) => attributes[name] ?? null
      };
      nodes.set(key, node);
    }
    return node;
  };
  const wordNode = (ordinal: number): FakeWordNode =>
    nodeFor(`word:${ordinal}`, { "data-spoken-word": String(ordinal) });
  const affixNode = (index: number): FakeWordNode =>
    nodeFor(`affix:${index}`, { "data-spoken-affix": String(affixOwners[index]) });
  const wordNodes = (): FakeWordNode[] => {
    const ordinals =
      count === undefined
        ? [...nodes.keys()]
            .filter((key) => key.startsWith("word:"))
            .map((key) => Number(key.slice(5)))
        : Array.from({ length: count }, (_, index) => index);
    return ordinals.map(wordNode);
  };
  const affixNodes = (): FakeWordNode[] => affixOwners.map((_, index) => affixNode(index));
  const container = {
    querySelector(selector: string): FakeWordNode | null {
      const match = /^\[data-spoken-word="(\d+)"\]$/.exec(selector);
      if (!match) return null;
      return wordNode(Number(match[1]));
    },
    querySelectorAll(selector: string): FakeWordNode[] {
      const result: FakeWordNode[] = [];
      if (selector.includes("[data-spoken-word]")) result.push(...wordNodes());
      if (selector.includes("[data-spoken-affix]")) result.push(...affixNodes());
      return result;
    }
  };
  const hasClass = (ordinal: number, name: string): boolean =>
    nodes.get(`word:${ordinal}`)?.classList.contains(name) ?? false;
  const hasAffixClass = (index: number, name: string): boolean =>
    nodes.get(`affix:${index}`)?.classList.contains(name) ?? false;
  const wordEntries = (): Array<[string, FakeWordNode]> =>
    [...nodes.entries()].filter(([key]) => key.startsWith("word:"));
  const affixEntries = (): Array<[string, FakeWordNode]> =>
    [...nodes.entries()].filter(([key]) => key.startsWith("affix:"));
  return {
    container,
    setWordCount(next: number): void {
      count = next;
    },
    hasClass,
    activeClass(ordinal: number): boolean {
      return hasClass(ordinal, ACTIVE_WORD_CLASS);
    },
    activeOrdinals(): string[] {
      return wordEntries()
        .filter(([, node]) => node.classList.contains(ACTIVE_WORD_CLASS))
        .map(([key]) => key.slice(5));
    },
    pendingClass(ordinal: number): boolean {
      return hasClass(ordinal, PENDING_WORD_CLASS);
    },
    pendingOrdinals(): string[] {
      return wordEntries()
        .filter(([, node]) => node.classList.contains(PENDING_WORD_CLASS))
        .map(([key]) => key.slice(5));
    },
    affixPending(index: number): boolean {
      return hasAffixClass(index, PENDING_WORD_CLASS);
    },
    affixActive(index: number): boolean {
      return hasAffixClass(index, ACTIVE_WORD_CLASS);
    },
    pendingAffixes(): number[] {
      return affixEntries()
        .filter(([, node]) => node.classList.contains(PENDING_WORD_CLASS))
        .map(([key]) => Number(key.slice(6)));
    },
    activeAffixes(): number[] {
      return affixEntries()
        .filter(([, node]) => node.classList.contains(ACTIVE_WORD_CLASS))
        .map(([key]) => Number(key.slice(6)));
    },
    markPending(): void {
      const total = count ?? nodes.size;
      for (let index = 0; index < total; index += 1) {
        wordNode(index).classList.add(PENDING_WORD_CLASS);
      }
      for (let index = 0; index < affixOwners.length; index += 1) {
        affixNode(index).classList.add(PENDING_WORD_CLASS);
      }
    }
  };
}

function createWithContainer(element: ReactElement, container: object): ReactTestRenderer {
  return create(element, {
    createNodeMock: (host: ReactElement) => (host.type === "div" ? container : null)
  });
}

describe("SpokenReplyText", () => {
  test("renders no word wrappers until its target becomes active", () => {
    const fake = fakeContainer();
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = createWithContainer(
        <SpokenReplyText text="One two three" target="turn-1" />,
        fake.container
      );
    });
    expect(wordSpans(renderer)).toHaveLength(0);

    act(() => spokenHighlight.begin("turn-1"));
    expect(wordSpans(renderer).map((span) => textOf(span))).toEqual(["One", "two", "three"]);
    expect(fake.activeOrdinals()).toEqual(["0"]);

    act(() => spokenHighlight.setWord("turn-1", 1));
    expect(fake.activeOrdinals()).toEqual(["1"]);
    expect(fake.activeClass(0)).toBe(false);
    expect(fake.activeClass(1)).toBe(true);

    act(() => spokenHighlight.end("turn-1"));
    expect(wordSpans(renderer)).toHaveLength(0);
    expect(fake.activeOrdinals()).toEqual([]);
  });

  test("matches any target in a list and clears the class on unmount", () => {
    const fake = fakeContainer(3);
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = createWithContainer(
        <SpokenReplyText text="One two three" target={["turn-1", "voice"]} />,
        fake.container
      );
    });

    act(() => spokenHighlight.begin("other"));
    act(() => spokenHighlight.setWord("other", 2));
    expect(wordSpans(renderer)).toHaveLength(0);

    act(() => spokenHighlight.end("other"));
    act(() => spokenHighlight.setWord("voice", 2));
    expect(wordSpans(renderer)).toHaveLength(3);
    expect(fake.activeOrdinals()).toEqual(["2"]);

    act(() => renderer.unmount());
    expect(fake.activeOrdinals()).toEqual([]);
  });

  test("applies a new word after text changes while active", () => {
    const fake = fakeContainer();
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = createWithContainer(
        <SpokenReplyText text="One two" target="turn-1" />,
        fake.container
      );
    });
    act(() => spokenHighlight.setWord("turn-1", 1));
    expect(fake.activeOrdinals()).toEqual(["1"]);

    act(() => {
      renderer.update(<SpokenReplyText text="One two three four" target="turn-1" />);
    });
    expect(wordSpans(renderer)).toHaveLength(4);
    expect(fake.activeOrdinals()).toEqual(["1"]);
  });

  test("voice target reveals words up to the spoken ordinal and advances the active word", () => {
    const fake = fakeContainer(4);
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = createWithContainer(
        <SpokenReplyText text="One two three four" target="voice" className="reply-body" />,
        fake.container
      );
    });
    expect(wordSpans(renderer)).toHaveLength(0);
    expect(textOf(renderer.root)).toContain("One two three four");

    act(() => spokenHighlight.begin("voice"));
    expect(wordSpans(renderer).map((span) => textOf(span))).toEqual([
      "One",
      "two",
      "three",
      "four"
    ]);
    expect(fake.activeOrdinals()).toEqual(["0"]);
    expect(fake.pendingOrdinals()).toEqual(["1", "2", "3"]);
    expect(fake.pendingClass(0)).toBe(false);
    expect(fake.activeClass(1)).toBe(false);
    expect(
      renderer.root.find((node) => node.type === "div" && node.props.className === "reply-body")
        .props["data-spoken-reveal"]
    ).toBe("voice");

    act(() => spokenHighlight.setWord("voice", 2));
    expect(fake.activeOrdinals()).toEqual(["2"]);
    expect(fake.pendingOrdinals()).toEqual(["3"]);
    expect(fake.activeClass(0)).toBe(false);
    expect(fake.activeClass(1)).toBe(false);
    expect(fake.pendingClass(0)).toBe(false);
    expect(fake.pendingClass(1)).toBe(false);
    expect(fake.pendingClass(2)).toBe(false);

    act(() => spokenHighlight.setWord("voice", 3));
    expect(fake.activeOrdinals()).toEqual(["3"]);
    expect(fake.activeClass(2)).toBe(false);
    expect(fake.pendingOrdinals()).toEqual([]);
  });

  test("streaming voice holds the reply until speech begins and keeps new words pending", () => {
    const fake = fakeContainer(2);
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = createWithContainer(
        <SpokenReplyText text="One two" target={["turn-1", "voice"]} streaming />,
        fake.container
      );
    });
    expect(wordSpans(renderer)).toHaveLength(0);
    expect(textOf(renderer.root)).toBe("");

    act(() => spokenHighlight.begin("voice"));
    expect(wordSpans(renderer).map((span) => textOf(span))).toEqual(["One", "two"]);
    expect(fake.activeOrdinals()).toEqual(["0"]);
    expect(fake.pendingOrdinals()).toEqual(["1"]);

    fake.setWordCount(3);
    act(() => {
      renderer.update(
        <SpokenReplyText text="One two three" target={["turn-1", "voice"]} streaming />
      );
    });
    expect(wordSpans(renderer).map((span) => textOf(span))).toEqual(["One", "two", "three"]);
    expect(wordSpans(renderer)[2].props.className).toContain("m1-spoken-word-pending");
    expect(fake.activeOrdinals()).toEqual(["0"]);
    expect(fake.pendingOrdinals()).toEqual(["1", "2"]);
    expect(fake.pendingClass(0)).toBe(false);
  });

  test("streaming voice shows full text when the voice target is removed from target", () => {
    const fake = fakeContainer(2);
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = createWithContainer(
        <SpokenReplyText text="One two" target={["turn-1", "voice"]} streaming />,
        fake.container
      );
    });
    act(() => spokenHighlight.begin("voice"));
    act(() => spokenHighlight.setWord("voice", 1));
    expect(fake.activeOrdinals()).toEqual(["1"]);

    act(() => {
      renderer.update(<SpokenReplyText text="One two" target="turn-1" streaming />);
    });
    expect(wordSpans(renderer)).toHaveLength(0);
    expect(textOf(renderer.root)).toContain("One");
    expect(textOf(renderer.root)).toContain("two");
    expect(fake.activeOrdinals()).toEqual([]);
    expect(fake.pendingOrdinals()).toEqual([]);
  });

  test("streaming voice shows full text when the voice highlight ends", () => {
    const fake = fakeContainer(3);
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = createWithContainer(
        <SpokenReplyText text="One two three" target={["turn-1", "voice"]} streaming />,
        fake.container
      );
    });
    act(() => spokenHighlight.begin("voice"));
    act(() => spokenHighlight.setWord("voice", 1));
    expect(fake.activeOrdinals()).toEqual(["1"]);
    expect(fake.pendingOrdinals()).toEqual(["2"]);

    act(() => spokenHighlight.end("voice"));
    expect(wordSpans(renderer)).toHaveLength(0);
    expect(textOf(renderer.root)).toContain("One");
    expect(textOf(renderer.root)).toContain("two");
    expect(textOf(renderer.root)).toContain("three");
    expect(fake.activeOrdinals()).toEqual([]);
    expect(fake.pendingOrdinals()).toEqual([]);
  });

  test("ending voice restores full text and removes pending and active classes", () => {
    const fake = fakeContainer(3);
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = createWithContainer(
        <SpokenReplyText text="One two three" target="voice" className="reply-body" />,
        fake.container
      );
    });
    act(() => spokenHighlight.begin("voice"));
    act(() => spokenHighlight.setWord("voice", 1));
    expect(fake.activeOrdinals()).toEqual(["1"]);
    expect(fake.pendingOrdinals()).toEqual(["2"]);

    act(() => spokenHighlight.end("voice"));
    expect(wordSpans(renderer)).toHaveLength(0);
    expect(textOf(renderer.root)).toContain("One");
    expect(textOf(renderer.root)).toContain("two");
    expect(textOf(renderer.root)).toContain("three");
    expect(fake.activeOrdinals()).toEqual([]);
    expect(fake.pendingOrdinals()).toEqual([]);
    expect(
      renderer.root.find((node) => node.type === "div" && node.props.className === "reply-body")
        .props["data-spoken-reveal"]
    ).toBeUndefined();
  });

  test("voice target removes pending and active classes on unmount", () => {
    const fake = fakeContainer(3);
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = createWithContainer(
        <SpokenReplyText text="One two three" target="voice" />,
        fake.container
      );
    });
    act(() => spokenHighlight.begin("voice"));
    act(() => spokenHighlight.setWord("voice", 1));
    expect(fake.activeOrdinals()).toEqual(["1"]);
    expect(fake.pendingOrdinals()).toEqual(["2"]);

    act(() => renderer.unmount());
    expect(fake.activeOrdinals()).toEqual([]);
    expect(fake.pendingOrdinals()).toEqual([]);
  });

  test("read-aloud target keeps full text and boxed active word without pending state", () => {
    const fake = fakeContainer();
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = createWithContainer(
        <SpokenReplyText text="One two three" target="turn-1" />,
        fake.container
      );
    });
    expect(textOf(renderer.root)).toContain("One two three");

    act(() => spokenHighlight.begin("turn-1"));
    act(() => spokenHighlight.setWord("turn-1", 1));
    expect(wordSpans(renderer)).toHaveLength(3);
    expect(wordSpans(renderer).every((span) => span.props.className === "m1-spoken-word")).toBe(
      true
    );
    expect(fake.activeOrdinals()).toEqual(["1"]);
    expect(fake.hasClass(1, "bg-m1-selection")).toBe(true);
    expect(fake.pendingOrdinals()).toEqual([]);
    expect(fake.pendingClass(0)).toBe(false);
    expect(fake.pendingClass(1)).toBe(false);
  });

  test("voice reveal preserves markdown structure and skips fenced code", () => {
    const content = [
      "# Title word",
      "",
      "Use **bold words** and `inline code` in a [link text](https://example.com).",
      "",
      "- First item",
      "- Second item",
      "",
      "```js",
      "const hidden = 1;",
      "```"
    ].join("\n");
    const fake = fakeContainer(16);
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = createWithContainer(
        <SpokenReplyText text={content} target="voice" />,
        fake.container
      );
    });
    act(() => spokenHighlight.begin("voice"));
    act(() => spokenHighlight.setWord("voice", 3));

    expect(textOf(renderer.root.findByType("h1"))).toBe("Title word");
    expect(textOf(renderer.root.findByType("strong"))).toBe("bold words");
    expect(textOf(renderer.root.findByType("a"))).toBe("link text");
    expect(renderer.root.findAll((node) => node.type === "li").map((node) => textOf(node))).toEqual(
      ["First item", "Second item"]
    );
    const code = renderer.root.findByType("pre");
    expect(textOf(code)).toContain("const hidden = 1;");
    expect(
      code.findAll(
        (node) => typeof node.type === "string" && node.props["data-spoken-word"] !== undefined
      )
    ).toHaveLength(0);
    expect(wordSpans(renderer)).toHaveLength(16);
    expect(fake.activeOrdinals()).toEqual(["3"]);
    expect(fake.pendingOrdinals()).toEqual(
      Array.from({ length: 12 }, (_, index) => String(index + 4))
    );
  });

  test("voice reveal hides affixes with their owner word and clears them on end and unmount", () => {
    const content = "Use **bold**. Then [link text](https://example.com).";
    const fake = fakeContainer(5, [1, 4]);
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = createWithContainer(
        <SpokenReplyText text={content} target="voice" />,
        fake.container
      );
    });
    act(() => spokenHighlight.begin("voice"));

    expect(wordSpans(renderer).map((span) => textOf(span))).toEqual([
      "Use",
      "bold",
      "Then",
      "link",
      "text"
    ]);
    expect(affixSpans(renderer).map((span) => [span.props["data-spoken-affix"], textOf(span)])).toEqual(
      [
        ["1", "."],
        ["4", "."]
      ]
    );
    expect(fake.activeOrdinals()).toEqual(["0"]);
    expect(fake.pendingOrdinals()).toEqual(["1", "2", "3", "4"]);
    expect(fake.pendingAffixes()).toEqual([0, 1]);
    expect(fake.activeAffixes()).toEqual([]);

    act(() => spokenHighlight.setWord("voice", 1));
    expect(fake.activeOrdinals()).toEqual(["1"]);
    expect(fake.pendingOrdinals()).toEqual(["2", "3", "4"]);
    expect(fake.pendingAffixes()).toEqual([1]);
    expect(fake.affixPending(0)).toBe(false);
    expect(fake.affixActive(0)).toBe(false);

    act(() => spokenHighlight.setWord("voice", 4));
    expect(fake.activeOrdinals()).toEqual(["4"]);
    expect(fake.pendingOrdinals()).toEqual([]);
    expect(fake.pendingAffixes()).toEqual([]);
    expect(fake.activeAffixes()).toEqual([]);

    act(() => spokenHighlight.end("voice"));
    expect(wordSpans(renderer)).toHaveLength(0);
    expect(fake.activeOrdinals()).toEqual([]);
    expect(fake.pendingOrdinals()).toEqual([]);
    expect(fake.pendingAffixes()).toEqual([]);
    expect(fake.activeAffixes()).toEqual([]);
    expect(textOf(renderer.root)).toContain("Use bold. Then link text.");
  });

  test("voice reveal removes affix pending state on unmount", () => {
    const fake = fakeContainer(2, [1]);
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = createWithContainer(
        <SpokenReplyText text="Use **bold**." target="voice" />,
        fake.container
      );
    });
    act(() => spokenHighlight.begin("voice"));
    expect(fake.pendingAffixes()).toEqual([0]);

    act(() => renderer.unmount());
    expect(fake.activeOrdinals()).toEqual([]);
    expect(fake.pendingOrdinals()).toEqual([]);
    expect(fake.pendingAffixes()).toEqual([]);
    expect(fake.activeAffixes()).toEqual([]);
  });

  test("voice reveal CSS fades and bolds through a transitionable text shadow and honors reduced motion", () => {
    const css = readFileSync(new URL("../m1.css", import.meta.url), "utf8");
    const base =
      css.match(/\[data-spoken-reveal="voice"\] \.m1-spoken-word \{([^}]*)\}/)?.[1] ?? "";
    const pending =
      css.match(/\[data-spoken-reveal="voice"\] \.m1-spoken-word-pending \{([^}]*)\}/)?.[1] ?? "";
    const active =
      css.match(/\[data-spoken-reveal="voice"\] \.m1-spoken-word-active \{([^}]*)\}/)?.[1] ?? "";

    expect(base).toContain("opacity: 1;");
    expect(base).toContain("visibility: visible;");
    expect(base).toContain("text-shadow:");
    expect(base).not.toContain("-webkit-text-stroke");
    expect(base).toContain("opacity 160ms var(--m1-ease-out)");
    expect(base).toContain("text-shadow 160ms var(--m1-ease-out)");
    expect(base).not.toContain("font-weight");
    expect(pending).toContain("visibility: hidden;");
    expect(pending).toContain("opacity: 0;");
    expect(active).toContain("visibility: visible;");
    expect(active).toContain("currentColor");
    expect(active).not.toContain("-webkit-text-stroke");
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\[data-spoken-reveal="voice"\] \.m1-spoken-word \{\s*transition: none !important;\s*\}/
    );
  });

  test("voice reveal commits the pending style before activating the first word", () => {
    const globalScope = globalThis as {
      window?: { getComputedStyle(node: FakeWordNode): { opacity: string } };
    };
    const previousWindow = globalScope.window;
    const seen: Array<{ ordinal: string | null; pending: boolean; active: boolean }> = [];
    globalScope.window = {
      getComputedStyle(node: FakeWordNode) {
        const pending = node.classList.contains(PENDING_WORD_CLASS);
        seen.push({
          ordinal: node.getAttribute("data-spoken-word"),
          pending,
          active: node.classList.contains(ACTIVE_WORD_CLASS)
        });
        return { opacity: pending ? "0" : "1" };
      }
    };
    try {
      const fake = fakeContainer(3);
      let renderer!: ReactTestRenderer;
      act(() => {
        renderer = createWithContainer(
          <SpokenReplyText text="One two three" target="voice" />,
          fake.container
        );
      });
      fake.markPending();
      act(() => spokenHighlight.begin("voice"));

      expect(seen.length).toBeGreaterThan(0);
      expect(seen[0]).toEqual({ ordinal: "0", pending: true, active: false });
      expect(wordSpans(renderer)).toHaveLength(3);
      expect(fake.activeOrdinals()).toEqual(["0"]);
      expect(fake.pendingOrdinals()).toEqual(["1", "2"]);
    } finally {
      if (previousWindow === undefined) {
        delete globalScope.window;
      } else {
        globalScope.window = previousWindow;
      }
    }
  });

  test.skipIf(!existsSync(chromium.executablePath()))(
    "voice word transitions run in Chromium without changing widths and reduced motion removes them",
    async () => {
      const css = readFileSync(new URL("../m1.css", import.meta.url), "utf8");
      const html = [
        `<style>${css}</style>`,
        `<div data-m1-app><div data-spoken-reveal="voice" style="padding:16px">`,
        `<p class="markdown-body" style="margin:0">`,
        `<span data-spoken-word="0" class="m1-spoken-word m1-spoken-word-pending">One</span> `,
        `<span data-spoken-word="1" class="m1-spoken-word m1-spoken-word-pending">two</span>`,
        `</p></div></div>`
      ].join("");
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage();
        await page.setContent(html);
        const first = await page.evaluate(async () => {
          const span0 = document.querySelector<HTMLElement>('[data-spoken-word="0"]');
          const span1 = document.querySelector<HTMLElement>('[data-spoken-word="1"]');
          if (span0 === null || span1 === null) throw new Error("missing word spans");
          const transitions = (element: HTMLElement) =>
            element.getAnimations().map((animation) => ({
              property: (animation as CSSTransition).transitionProperty,
              duration: animation.effect?.getTiming().duration ?? null
            }));
          const pendingVisibility = getComputedStyle(span0).visibility;
          const pendingOpacity = getComputedStyle(span0).opacity;
          const widthBefore = span0.getBoundingClientRect().width;
          span0.classList.remove("m1-spoken-word-pending");
          span0.classList.add("m1-spoken-word-active");
          const animations = transitions(span0);
          const widthAfter = span0.getBoundingClientRect().width;
          const startShadow = getComputedStyle(span0).textShadow;
          await new Promise((resolve) => setTimeout(resolve, 80));
          const midShadow = getComputedStyle(span0).textShadow;
          await new Promise((resolve) => setTimeout(resolve, 240));
          const endShadow = getComputedStyle(span0).textShadow;
          const pendingSecondOpacity = getComputedStyle(span1).opacity;
          span1.classList.remove("m1-spoken-word-pending");
          span1.classList.add("m1-spoken-word-active");
          span0.classList.remove("m1-spoken-word-active");
          const nextAnimations = transitions(span1);
          const pastAnimations = transitions(span0);
          const pastStartShadow = getComputedStyle(span0).textShadow;
          await new Promise((resolve) => setTimeout(resolve, 80));
          const pastMidShadow = getComputedStyle(span0).textShadow;
          await new Promise((resolve) => setTimeout(resolve, 240));
          const pastEndShadow = getComputedStyle(span0).textShadow;
          return {
            pendingVisibility,
            pendingOpacity,
            pendingSecondOpacity,
            widthBefore,
            widthAfter,
            animations,
            startShadow,
            midShadow,
            endShadow,
            nextAnimations,
            pastAnimations,
            pastStartShadow,
            pastMidShadow,
            pastEndShadow
          };
        });

        expect(first.pendingVisibility).toBe("hidden");
        expect(first.pendingOpacity).toBe("0");
        expect(first.pendingSecondOpacity).toBe("0");
        expect(first.widthAfter).toBe(first.widthBefore);
        expect(first.animations.map((entry) => entry.property).sort()).toEqual([
          "opacity",
          "text-shadow"
        ]);
        expect(first.animations.every((entry) => entry.duration === 160)).toBe(true);
        expect(shadowAlphas(first.startShadow).every((alpha) => alpha === 0)).toBe(true);
        expect(shadowAlphas(first.midShadow).some((alpha) => alpha > 0 && alpha < 1)).toBe(true);
        expect(shadowAlphas(first.endShadow).every((alpha) => alpha === 1)).toBe(true);
        expect(first.nextAnimations.map((entry) => entry.property).sort()).toEqual([
          "opacity",
          "text-shadow"
        ]);
        expect(first.pastAnimations.map((entry) => entry.property)).toEqual(["text-shadow"]);
        expect(first.pastAnimations[0]?.duration).toBe(160);
        expect(shadowAlphas(first.pastStartShadow).every((alpha) => alpha === 1)).toBe(true);
        expect(shadowAlphas(first.pastMidShadow).some((alpha) => alpha > 0 && alpha < 1)).toBe(
          true
        );
        expect(shadowAlphas(first.pastEndShadow).every((alpha) => alpha === 0)).toBe(true);

        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.setContent(html);
        const reduced = await page.evaluate(() => {
          const span0 = document.querySelector<HTMLElement>('[data-spoken-word="0"]');
          if (span0 === null) throw new Error("missing word span");
          const pendingVisibility = getComputedStyle(span0).visibility;
          const pendingOpacity = getComputedStyle(span0).opacity;
          span0.classList.remove("m1-spoken-word-pending");
          span0.classList.add("m1-spoken-word-active");
          const style = getComputedStyle(span0);
          return {
            pendingVisibility,
            pendingOpacity,
            animations: span0.getAnimations().length,
            transitionProperty: style.transitionProperty,
            transitionDuration: style.transitionDuration,
            opacity: style.opacity,
            visibility: style.visibility,
            shadow: style.textShadow
          };
        });

        expect(reduced.pendingVisibility).toBe("hidden");
        expect(reduced.pendingOpacity).toBe("0");
        expect(reduced.animations).toBe(0);
        expect(reduced.opacity).toBe("1");
        expect(reduced.visibility).toBe("visible");
        expect(shadowAlphas(reduced.shadow).every((alpha) => alpha === 1)).toBe(true);
        expect(reduced.transitionProperty).toBe("none");
        expect(reduced.transitionDuration.split(",").every((value) => value.trim() === "0s")).toBe(
          true
        );
      } finally {
        await browser.close();
      }
    }
  );
});

function shadowAlphas(shadow: string): number[] {
  return [...shadow.matchAll(/rgba?\(([^)]+)\)/g)].map((match) => {
    const parts = (match[1] ?? "")
      .split(/[,\s]+/)
      .filter(Boolean)
      .map(Number);
    return parts.length === 4 ? (parts[3] ?? 0) : 1;
  });
}
