import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { m1CopyCodeSkin, m1DocSkin, MarkdownContent, ThinkingBlock } from "./markdown";
import { ExternalLinkContext, type ExternalLinkHandler } from "@/utils/externalLink";
import { setUrlConfirmationCallback } from "@/utils/openUrl";

const M1_SCOPE_PREFIX = "[:is([data-m1-app],[data-m1-portal])_&]:";
const M1_DOC_SCOPE_PREFIX = "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:";

function renderMarkdown(content: string): string {
  return renderToStaticMarkup(React.createElement(MarkdownContent, { content }));
}

/** Static markup escapes `&`, `<` and `>` in class names; the stylesheet does not. */
function decodeAttribute(value: string): string {
  return value.replace(/&amp;/g, "&").replace(/&gt;/g, ">").replace(/&lt;/g, "<");
}

/** The class list of the n-th occurrence of a tag in static markup. */
function elementClasses(html: string, tag: string, occurrence = 0): string[] {
  const pattern = new RegExp(`<${tag}(?:\\s+class="([^"]*)")?`, "g");
  const matches = [...html.matchAll(pattern)];
  return decodeAttribute(matches[occurrence]?.[1] ?? "")
    .split(/\s+/)
    .filter(Boolean);
}

const CODE_BLOCK = "```ts\nconst answer = 42;\n```";

type ClipboardStub = {
  root: ReactTestRenderer;
  writes: string[];
  restore: () => void;
};

function renderCopyButton(options: { reject?: boolean } = {}): ClipboardStub {
  const writes: string[] = [];
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        if (options.reject) throw new Error("clipboard denied");
        writes.push(text);
      }
    }
  });

  let root!: ReactTestRenderer;
  act(() => {
    root = create(React.createElement(MarkdownContent, { content: CODE_BLOCK }), {
      createNodeMock: (element) =>
        element.type === "pre"
          ? { innerText: "const answer = 42;", querySelectorAll: () => [] }
          : null
    });
  });

  return {
    root,
    writes,
    restore: () => {
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    }
  };
}

describe("Markdown code block copy control", () => {
  it("keeps the legacy classes and gates every M1 skin utility to the M1 scope", () => {
    const entries = m1CopyCodeSkin.split(" ");
    expect(entries.length).toBeGreaterThan(20);
    for (const entry of entries) {
      expect(entry.startsWith(M1_SCOPE_PREFIX)).toBe(true);
    }

    const rendered = renderMarkdown(CODE_BLOCK);
    expect(rendered).toContain('aria-label="Copy to clipboard"');
    // The resting label is icon-only for assistive tech; copied/error stay visible.
    expect(rendered).toContain("sr-only");
    expect(rendered).toContain("Copy Code");
    // The shared Button shell is still the base, on the body-adjacent step.
    expect(rendered).toContain("h-9");
    expect(rendered).toContain("rounded-md");
    expect(rendered).toContain("text-m1-sm");
    // The header gives the M1 hit area a full 8px below the control.
    expect(rendered).toContain("pt-2 mb-1");
    // The M1 card owns the spacing: the header row is flush at the bottom and
    // inset by one step, and the control row sits inside the block.
    expect(rendered).toContain("m1-code-block");
    expect(rendered).toContain("&amp;]:mb-0");
    expect(rendered).not.toMatch(/(^|[" ])h-7($|[" ])/);

    // The control comes before the code inside the same card, so it can never
    // sit outside the frame the code block draws.
    const button = rendered.indexOf('aria-label="Copy to clipboard"');
    const code = rendered.indexOf("<pre");
    expect(button).toBeGreaterThan(-1);
    expect(button).toBeLessThan(code);

    const { root, restore } = renderCopyButton();
    try {
      const button = root.root.findByType("button");
      const classes = new Set(String(button.props.className).split(" "));
      for (const entry of entries) {
        expect(classes.has(entry)).toBe(true);
      }
    } finally {
      act(() => root.unmount());
      restore();
    }
  });

  it("announces a copy and keeps the accessible name stable", async () => {
    const { root, writes, restore } = renderCopyButton();

    try {
      const button = root.root.findByType("button");
      expect(button.props["aria-label"]).toBe("Copy to clipboard");

      await act(async () => {
        await button.props.onClick();
      });

      expect(writes).toEqual(["const answer = 42;"]);
      expect(button.props["aria-label"]).toBe("Copy to clipboard");

      const status = root.root.findByProps({ role: "status" });
      expect(status.props["aria-live"]).toBe("polite");
      expect(status.props.children).toBe("Copied");
    } finally {
      act(() => root.unmount());
      restore();
    }
  });

  it("reports a clipboard failure instead of claiming success", async () => {
    const originalError = console.error;
    console.error = () => {};
    const { root, writes, restore } = renderCopyButton({ reject: true });

    try {
      const button = root.root.findByType("button");
      await act(async () => {
        await button.props.onClick();
      });

      expect(writes).toEqual([]);
      expect(button.props["aria-label"]).toBe("Copy to clipboard");

      const status = root.root.findByProps({ role: "status" });
      expect(status.props.children).toBe("Couldn't copy");
      expect(root.root.findAllByProps({ children: "Copied" })).toHaveLength(0);
    } finally {
      act(() => root.unmount());
      restore();
      console.error = originalError;
    }
  });
});

describe("MarkdownContent images", () => {
  it("renders image alt text without loading remote or local URL schemes", () => {
    const rendered = renderMarkdown(
      [
        "![remote](https://example.com/tracker.png)",
        "![relative](/local-image.png)",
        "![data](data:image/png;base64,abc)",
        "![blob](blob:https://app.cottage.abhigya.ai/image-id)"
      ].join("\n\n")
    );

    expect(rendered).not.toContain("<img");
    expect(rendered).not.toContain("tracker.png");
    expect(rendered).not.toContain("local-image.png");
    expect(rendered).not.toContain("data:image");
    expect(rendered).not.toContain("blob:");
    expect(rendered).toContain("remote");
    expect(rendered).toContain("relative");
    expect(rendered).toContain("data");
    expect(rendered).toContain("blob");
  });

  it("continues to render ordinary links", () => {
    const rendered = renderMarkdown("[Cottage](https://app.cottage.abhigya.ai)");

    expect(rendered).toContain('href="https://app.cottage.abhigya.ai"');
    expect(rendered).toContain(">Cottage</a>");
  });

  it("omits images without alt text", () => {
    const rendered = renderMarkdown("![](https://example.com/hidden.png)");

    expect(rendered).not.toContain("<img");
    expect(rendered).not.toContain("hidden.png");
    expect(rendered).not.toContain("<span");
  });
});

describe("Markdown document skin", () => {
  it("gates every document rule to the M1 scope and the markdown body", () => {
    const roles = Object.entries(m1DocSkin);
    expect(roles.length).toBeGreaterThan(8);

    for (const [, classes] of roles) {
      expect(classes.length).toBeGreaterThan(0);
      for (const entry of classes.split(" ")) {
        expect(entry.startsWith(M1_DOC_SCOPE_PREFIX)).toBe(true);
      }
    }
  });

  it("gives a quote a rule and an indent instead of emphasis alone", () => {
    const quote = elementClasses(
      renderMarkdown("> The host is contacted, not attested."),
      "blockquote"
    );

    for (const entry of m1DocSkin.blockquote.split(" ")) expect(quote).toContain(entry);
    // A structural boundary token, not an ink token: `--m1-ink-3` is near-white
    // in dark and would shout over the quote it introduces.
    expect(m1DocSkin.blockquote).toContain("]:border-m1-line-strong");
    expect(m1DocSkin.blockquote).toContain("]:border-l-2");
    // 24px makes the quote a block; 16px is the rule-to-text indent.
    expect(m1DocSkin.blockquote).toContain("]:mt-6");
    expect(m1DocSkin.blockquote).toContain("]:pl-4");
  });

  it("spends more space above a heading than below it", () => {
    const rendered = renderMarkdown("Intro\n\n## Section\n\nText\n\n### Subsection");

    for (const entry of m1DocSkin.headingMajor.split(" ")) {
      expect(elementClasses(rendered, "h2")).toContain(entry);
    }
    for (const entry of m1DocSkin.headingMinor.split(" ")) {
      expect(elementClasses(rendered, "h3")).toContain(entry);
    }

    // 32 above and 8 below a section heading; 24 above and 8 below a
    // subsection. Paragraphs sit 14 apart, so a heading groups at ~4x the
    // ratio of a paragraph break.
    expect(m1DocSkin.headingMajor).toContain("]:mt-8");
    expect(m1DocSkin.headingMajor).toContain("]:mb-2");
    expect(m1DocSkin.headingMinor).toContain("]:mt-6");
    expect(m1DocSkin.headingMinor).toContain("]:mb-2");
  });

  it("sets list items on the prose line at one indent per level", () => {
    const rendered = renderMarkdown("- one\n  - nested");

    for (const entry of m1DocSkin.list.split(" ")) {
      expect(elementClasses(rendered, "ul")).toContain(entry);
    }
    for (const entry of m1DocSkin.listItem.split(" ")) {
      expect(elementClasses(rendered, "li")).toContain(entry);
    }
    // One 28px step per level, and the item sits on the prose line so the
    // marker shares the first line's baseline.
    expect(m1DocSkin.list).toContain("]:pl-7");
    expect(m1DocSkin.listItem).toContain("]:leading-[inherit]");
    // The marker hangs outside the content box and the browser aligns it
    // against the text, so `9.` and `10.` start the item at the same offset
    // without a tabular-figure utility.
    expect(m1DocSkin.list).not.toContain("marker:");
  });

  it("reads a horizontal rule as a section break", () => {
    const rule = elementClasses(renderMarkdown("Above\n\n---\n\nBelow"), "hr");

    for (const entry of m1DocSkin.rule.split(" ")) expect(rule).toContain(entry);
    expect(m1DocSkin.rule).toContain("]:mt-8");
    expect(m1DocSkin.rule).toContain("]:mb-8");
  });

  it("constrains a table to the measure and keeps the legacy bleed as the base", () => {
    const rendered = renderMarkdown("| a | b |\n| --- | --- |\n| 1 | 2 |");
    const frame = /<div class="([^"]*relative my-4 -mx-4 px-4[^"]*)"/.exec(rendered)?.[1] ?? "";

    expect(frame.length).toBeGreaterThan(0);
    for (const entry of m1DocSkin.tableFrame.split(" ")) {
      expect(decodeAttribute(frame).split(" ")).toContain(entry);
    }

    const table = elementClasses(rendered, "table");
    expect(table).toContain("markdown-table-cottage");
    for (const entry of m1DocSkin.table.split(" ")) expect(table).toContain(entry);
    expect(rendered).toContain("markdown-table-scroller");
    // The scroller still sizes to its content rather than squeezing columns.
    expect(rendered).toContain("min-width:max-content");
  });

  it("sets an image's alt text as a caption that cannot outgrow the measure", () => {
    const rendered = renderMarkdown(
      "![A screenshot of the trust dialog with four rows](https://example.test/trust.png)"
    );
    const caption = elementClasses(rendered, "span");

    for (const entry of m1DocSkin.caption.split(" ")) expect(caption).toContain(entry);
    expect(rendered).not.toContain("<img");
    expect(rendered).not.toContain("example.test");
  });

  it("keeps a GFM task item's own class through the override", () => {
    const rendered = renderMarkdown("- [ ] A task that is not done");

    expect(elementClasses(rendered, "ul")).toContain("contains-task-list");
    const item = elementClasses(rendered, "li");
    expect(item).toContain("task-list-item");
    for (const entry of m1DocSkin.listItem.split(" ")) expect(item).toContain(entry);
  });

  it("puts a task checkbox in the same gutter as the list marker", () => {
    const rendered = renderMarkdown("- [ ] A task that is not done\n- [x] A task that is done");
    const boxes = [...rendered.matchAll(/<input[^>]*>/g)].map(
      (match) => /class="([^"]*)"/.exec(match[0])?.[1] ?? ""
    );

    expect(boxes).toHaveLength(2);
    for (const box of boxes) {
      for (const entry of m1DocSkin.checkbox.split(" ")) {
        expect(decodeAttribute(box).split(" ")).toContain(entry);
      }
    }
  });

  it("keeps react-markdown's AST node off the DOM", () => {
    const rendered = renderMarkdown("Text\n\n> quote\n\n- item");

    expect(rendered).toContain('<p dir="auto">Text</p>');
    expect(rendered).not.toContain("node=");
  });
});

describe("Markdown external links", () => {
  const EXTERNAL = "https://example.test/guide?q=1";

  type Request = { url: string; trigger: HTMLElement | null };

  function renderWithHandler(
    content: string,
    handler: ExternalLinkHandler
  ): { root: ReactTestRenderer; requests: Request[] } {
    const requests: Request[] = [];
    let root!: ReactTestRenderer;
    act(() => {
      root = create(
        React.createElement(
          ExternalLinkContext.Provider,
          {
            value: (url, trigger) => {
              requests.push({ url, trigger });
              handler(url, trigger);
            }
          },
          React.createElement(MarkdownContent, { content })
        )
      );
    });
    return { root, requests };
  }

  function renderLink(content: string): ReactTestRenderer {
    let root!: ReactTestRenderer;
    act(() => {
      root = create(React.createElement(MarkdownContent, { content }));
    });
    return root;
  }

  it("hands a reply link to the mounted confirmation instead of opening it", () => {
    const { root, requests } = renderWithHandler(
      "[the guide](https://example.test/guide?q=1)",
      () => {}
    );
    const anchor = root.root.findByType("a");
    const trigger = { isConnected: true } as unknown as HTMLElement;
    let prevented = 0;

    expect(anchor.props.href).toBe(EXTERNAL);
    act(() =>
      anchor.props.onClick({
        preventDefault: () => {
          prevented += 1;
        },
        currentTarget: trigger
      })
    );

    // The click is spent on the question: nothing navigates, and the surface
    // that owns the confirmation is the one that decides what happens next.
    expect(prevented).toBe(1);
    expect(requests).toEqual([{ url: EXTERNAL, trigger }]);
    act(() => root.unmount());
  });

  it("catches a middle click, which never fires a click event", () => {
    const { root, requests } = renderWithHandler(
      "[the guide](https://example.test/guide?q=1)",
      () => {}
    );
    const anchor = root.root.findByType("a");
    let prevented = 0;

    act(() =>
      anchor.props.onAuxClick({
        button: 1,
        preventDefault: () => {
          prevented += 1;
        },
        currentTarget: null
      })
    );
    expect(prevented).toBe(1);
    expect(requests.map((request) => request.url)).toEqual([EXTERNAL]);

    // A right click belongs to the browser's own menu, not to this control.
    act(() =>
      anchor.props.onAuxClick({ button: 2, preventDefault: () => {}, currentTarget: null })
    );
    expect(requests).toHaveLength(1);
    act(() => root.unmount());
  });

  it("opens nothing when no confirmation is mounted above the renderer", () => {
    const confirmed: string[] = [];
    setUrlConfirmationCallback((url) => confirmed.push(url));
    const root = renderLink("[the guide](https://example.test/guide?q=1)");

    try {
      const anchor = root.root.findByType("a");
      let prevented = 0;
      act(() =>
        anchor.props.onClick({
          preventDefault: () => {
            prevented += 1;
          },
          currentTarget: null
        })
      );

      // The click is spent on a question that does not exist, so nothing may
      // open. The module-level callback is not a fallback: a renderer that
      // forgot its provider is inert, not unguarded.
      expect(prevented).toBe(1);
      expect(confirmed).toEqual([]);
    } finally {
      setUrlConfirmationCallback(null);
      act(() => root.unmount());
    }
  });

  it.each(["#section", "#user-content-fn-1", "/settings", "./guide", "../guide"])(
    "leaves %s in this app",
    (href) => {
      const { root, requests } = renderWithHandler(`[skip](${href})`, () => {});
      const anchor = root.root.findByType("a");

      expect(anchor.props.target).toBe("_self");
      expect(anchor.props.onClick).toBeUndefined();
      expect(requests).toHaveLength(0);
      act(() => root.unmount());
    }
  );

  it("still treats a protocol-relative authority as external", () => {
    const { root } = renderWithHandler("[go](//evil.test/guide)", () => {});
    const anchor = root.root.findByType("a");

    expect(anchor.props.target).toBe("_blank");
    expect(typeof anchor.props.onClick).toBe("function");
    act(() => root.unmount());
  });
});

describe("ThinkingBlock", () => {
  it("renders an untimed shimmer while a main-chat thought is streaming", () => {
    const renderStreaming = (duration: number) =>
      renderToStaticMarkup(
        React.createElement(ThinkingBlock, {
          content: "Streaming reasoning tokens.",
          isThinking: true,
          duration
        })
      );
    const beforeSwitch = renderStreaming(20);
    const afterSwitch = renderStreaming(1);

    expect(afterSwitch).toBe(beforeSwitch);
    expect(afterSwitch).toContain(">Thinking<span");
    expect(afterSwitch).toContain("thinking-shimmer");
    expect(afterSwitch).toContain("thinking-shimmer-highlight");
    expect(afterSwitch).toContain('aria-hidden="true"');
    expect(afterSwitch).not.toContain("Thinking for");
    expect(afterSwitch).not.toContain("seconds");
  });

  it("keeps the completed main-chat thought duration", () => {
    const completed = renderToStaticMarkup(
      React.createElement(ThinkingBlock, {
        content: "Finished reasoning tokens.",
        isThinking: false,
        duration: 23
      })
    );

    expect(completed).toContain("Thought for 23 seconds");
    expect(completed).not.toContain("thinking-shimmer");
  });

  it("keeps estimating a completed main-chat thought when no duration is reported", () => {
    const completed = renderToStaticMarkup(
      React.createElement(ThinkingBlock, {
        content: Array.from({ length: 52 }, () => "word").join(" "),
        isThinking: false
      })
    );

    expect(completed).toContain("Thought for 2 seconds");
    expect(completed).not.toContain("thinking-shimmer");
  });
});

describe("MarkdownContent math", () => {
  it("renders inline and display math through the patched KaTeX renderer", () => {
    const rendered = renderMarkdown("Inline $x^2$\n\n$$\n\\frac{1}{2}\n$$");

    expect(rendered).toContain('class="katex"');
    expect(rendered).toContain('class="katex-display"');
    expect(rendered).toContain("<math");
  });

  it("does not inherit trusted rendering from a polluted Object prototype", () => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "trust");
    Object.defineProperty(Object.prototype, "trust", {
      value: true,
      configurable: true
    });
    try {
      const rendered = renderMarkdown("$\\href{https://example.com/untrusted}{unsafe}$");

      expect(rendered).not.toContain('href="https://example.com/untrusted"');
    } finally {
      if (previous) {
        Object.defineProperty(Object.prototype, "trust", previous);
      } else {
        Reflect.deleteProperty(Object.prototype, "trust");
      }
    }
  });
});

describe("StreamingMarkdownContent", () => {
  it("renders the same markup as a single parse across safe block splits", async () => {
    const { StreamingMarkdownContent } = await import("./markdown");
    const samples = [
      "Paragraph one.\n\nParagraph two with **bold**, `code`, and a [link](https://example.test).",
      "# Heading\n\n- one\n\n- two\n\n  continued\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n> Quote\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nAfter",
      "First.\n\n[ref]: https://example.test\n\nSee [x][ref]."
    ];
    for (const content of samples) {
      const normalize = (html: string) =>
        html.replace(/>\n</g, "><").replace(/<span class="m1-stream-word">([^<]*)<\/span>/g, "$1");
      const full = renderMarkdown(content);
      const streamed = renderToStaticMarkup(
        React.createElement(StreamingMarkdownContent, { content })
      );
      // ReactMarkdown emits whitespace text nodes between top-level blocks;
      // separate chunks do not. Element structure and text stay identical.
      expect(normalize(streamed)).toBe(normalize(full));
    }
  });

  it("renders open inline Markdown as formatting instead of raw markers while streaming", async () => {
    const { StreamingMarkdownContent } = await import("./markdown");
    const render = (content: string) =>
      renderToStaticMarkup(React.createElement(StreamingMarkdownContent, { content }));

    const text = (html: string) => html.replace(/<[^>]+>/g, "");
    const bold = render("A **bold answer");
    expect(bold).toContain("<strong>");
    expect(text(bold)).toContain("bold answer");
    expect(text(bold)).not.toContain("**");

    const code = render("Run `npm test");
    expect(code).toContain("<code>");
    expect(text(code)).toContain("npm test");
    expect(text(code)).not.toContain("`");

    const link = render("Read [the guide](https://example.test/gu");
    expect(link).toContain("<a ");
    expect(text(link)).toContain("the guide");
    expect(link).toContain("example.test/gu");
    expect(text(link)).not.toContain("[the guide]");
  });
});
