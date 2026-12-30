// Mostly borrowed from https://github.com/ChatGPTNextWeb/ChatGPT-Next-Web/blob/b6bb1673d469a05ddda97a27730e51ae7a231187/app/components/markdown.tsx#L281
import ReactMarkdown, { type Components } from "react-markdown";
import { completeStreamingMarkdown, splitStreamingMarkdown } from "./streamingMarkdownBlocks";
import "katex/dist/katex.min.css";
import RemarkMath from "remark-math";
import RemarkBreaks from "remark-breaks";
import RehypeKatex from "rehype-katex";
import RemarkGfm from "remark-gfm";
import RehypeHighlight from "rehype-highlight";
import RehypeSanitize, { defaultSchema } from "rehype-sanitize";
import {
  useCallback,
  useRef,
  useState,
  RefObject,
  useEffect,
  useMemo,
  type MouseEvent as ReactMouseEvent
} from "react";
import React from "react";
import { Button } from "./ui/button";
import { Check, Copy, ChevronDown, ChevronRight, Brain, FileText } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog";
import { isInternalHref, useExternalLinkHandler } from "@/utils/externalLink";
import { cn } from "@/utils/utils";

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    console.error("Failed to copy text: ", error);
    return false;
  }
}

function ThinkingShimmer() {
  return (
    <span className="thinking-shimmer">
      Thinking
      <span className="thinking-shimmer-highlight" aria-hidden="true">
        Thinking
      </span>
    </span>
  );
}

export interface ThinkingBlockProps {
  content: string;
  isThinking: boolean;
  duration?: number;
}

export function ThinkingBlock({ content, isThinking, duration }: ThinkingBlockProps) {
  const [isExpanded, setIsExpanded] = useState(false);

  // Use the reported duration when available, otherwise estimate completed thoughts by word count.
  const displayDuration = useMemo(() => {
    if (duration) return duration;

    // Fallback: estimate based on word count
    const wordCount = content.trim().split(/\s+/).length;
    // Slower estimation to better match observed times (26 actual vs 23 estimated)
    const estimatedSeconds = Math.max(1, Math.round(wordCount / 26)); // ~26 words per second
    return estimatedSeconds;
  }, [content, duration]);

  const durationText = `${displayDuration}`;

  return (
    <div className="my-3">
      <button
        type="button"
        onClick={() => setIsExpanded(!isExpanded)}
        className="flex w-full items-center gap-2 rounded-md py-2 text-left"
        aria-expanded={isExpanded}
      >
        <Brain className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span className="min-w-0 text-m1-sm font-medium text-m1-ink-2">
            {isThinking ? <ThinkingShimmer /> : `Thought for ${durationText} seconds`}
          </span>
          <span className="shrink-0 text-muted-foreground" aria-hidden>
            {isExpanded ? (
              <ChevronDown className="h-4 w-4" />
            ) : (
              <ChevronRight className="h-4 w-4" />
            )}
          </span>
        </span>
      </button>
      {isExpanded && (
        <div className="pb-1 pt-2">
          <div className="whitespace-pre-wrap text-m1-sm text-m1-ink-2">{content}</div>
        </div>
      )}
    </div>
  );
}

interface ParsedContent {
  type: "thinking" | "content";
  content: string;
  duration?: string; // Store duration as string like "23"
  id?: string; // Unique ID to track thinking blocks across renders
}

function parseThinkingTags(content: string, isComplete: boolean = false): ParsedContent[] {
  const parts: ParsedContent[] = [];

  // Check for the edge case: <think> followed by only whitespace and no closing tag
  if (isComplete && /^<think>\s*$/m.test(content) && !content.includes("</think>")) {
    // Strip out the incomplete <think> tag and treat everything after as content
    const strippedContent = content.replace(/^<think>\s*/m, "");
    if (strippedContent.trim()) {
      parts.push({ type: "content", content: strippedContent });
    }
    return parts;
  }

  // Pattern to match <think> tags (complete or incomplete)
  // During streaming (!isComplete), we want to catch <think> as soon as it appears
  const thinkPattern = isComplete
    ? /<think>([\s\S]*?)<\/think>|<think>([\s\S]*?)$/g
    : /<think>([\s\S]*?)(?:<\/think>|$)/g;

  let lastIndex = 0;
  let match;

  while ((match = thinkPattern.exec(content)) !== null) {
    // Add content before the think tag
    if (match.index > lastIndex) {
      const beforeContent = content.slice(lastIndex, match.index);
      if (beforeContent.trim()) {
        parts.push({ type: "content", content: beforeContent });
      }
    }

    // Extract content from the match
    const thinkContent = match[1] ?? match[2] ?? "";

    // During streaming, even empty think tags should be shown to indicate thinking is starting
    if (!isComplete && match[0].includes("<think>")) {
      parts.push({
        type: "thinking",
        content: thinkContent,
        duration: undefined,
        id: `think-${match.index}`
      });
    } else if (thinkContent.trim()) {
      // For complete content, only add if there's actual content
      parts.push({
        type: "thinking",
        content: thinkContent,
        duration: undefined,
        id: `think-${match.index}`
      });
    }

    lastIndex = match.index + match[0].length;
  }

  // Add any remaining content
  if (lastIndex < content.length) {
    const remainingContent = content.slice(lastIndex);
    if (remainingContent.trim()) {
      parts.push({ type: "content", content: remainingContent });
    }
  }

  return parts;
}

type CopyCodeState = "idle" | "copied" | "error";

const copyCodeLabel: Record<CopyCodeState, string> = {
  idle: "Copy Code",
  copied: "Copied",
  error: "Couldn't copy"
};

/**
 * The M1 skin for the shared copy control. The legacy `Button` classes stay in
 * place; these overrides resolve only beneath the M1 token scope and outrank
 * the base utilities by one ancestor selector, so the legacy surface is
 * untouched.
 *
 * This deliberately duplicates `M1Button`'s `sm` height/padding/type/radius,
 * its ghost colours and its `hitAreaClasses` pseudo-element. `M1Button` keeps
 * those private and lives in `src/m1`, which the legacy renderer must not
 * import; if that primitive changes, this skin has to follow. The disabled
 * block mirrors `m1.css`'s `.m1-button:disabled` rule, including the parts the
 * legacy Button never sets.
 *
 * The resting colour uses `enabled:` so `tailwind-merge` keeps it alongside
 * the font-size step; both are `text-*` utilities and would otherwise merge.
 */
// eslint-disable-next-line react-refresh/only-export-components
export const m1CopyCodeSkin = [
  "[:is([data-m1-app],[data-m1-portal])_&]:h-7",
  "[:is([data-m1-app],[data-m1-portal])_&]:rounded-m1-sm",
  "[:is([data-m1-app],[data-m1-portal])_&]:px-2.5",
  "[:is([data-m1-app],[data-m1-portal])_&]:text-m1-xs",
  "[:is([data-m1-app],[data-m1-portal])_&]:enabled:text-m1-ink-3",
  "[:is([data-m1-app],[data-m1-portal])_&]:transition-[background-color,color,transform]",
  "[:is([data-m1-app],[data-m1-portal])_&]:duration-120",
  "[:is([data-m1-app],[data-m1-portal])_&]:ease-m1-out",
  "[:is([data-m1-app],[data-m1-portal])_&]:active:scale-[0.98]",
  "[:is([data-m1-app],[data-m1-portal])_&]:enabled:hover:bg-m1-surface-2",
  "[:is([data-m1-app],[data-m1-portal])_&]:enabled:hover:text-m1-ink",
  "[:is([data-m1-app],[data-m1-portal])_&]:disabled:border-transparent",
  "[:is([data-m1-app],[data-m1-portal])_&]:disabled:bg-m1-disabled",
  "[:is([data-m1-app],[data-m1-portal])_&]:disabled:text-m1-disabled-ink",
  "[:is([data-m1-app],[data-m1-portal])_&]:disabled:opacity-100",
  "[:is([data-m1-app],[data-m1-portal])_&]:disabled:shadow-none",
  "[:is([data-m1-app],[data-m1-portal])_&]:disabled:cursor-default",
  "[:is([data-m1-app],[data-m1-portal])_&]:disabled:transform-none",
  "[:is([data-m1-app],[data-m1-portal])_&]:relative",
  "[:is([data-m1-app],[data-m1-portal])_&]:after:absolute",
  "[:is([data-m1-app],[data-m1-portal])_&]:after:left-1/2",
  "[:is([data-m1-app],[data-m1-portal])_&]:after:top-1/2",
  "[:is([data-m1-app],[data-m1-portal])_&]:after:h-full",
  "[:is([data-m1-app],[data-m1-portal])_&]:after:w-full",
  "[:is([data-m1-app],[data-m1-portal])_&]:after:min-h-11",
  "[:is([data-m1-app],[data-m1-portal])_&]:after:min-w-11",
  "[:is([data-m1-app],[data-m1-portal])_&]:after:-translate-x-1/2",
  "[:is([data-m1-app],[data-m1-portal])_&]:after:-translate-y-1/2",
  "[:is([data-m1-app],[data-m1-portal])_&]:after:content-['']"
].join(" ");

interface CopyCodeButtonProps {
  /** Reads the rendered code on demand so the copy always matches the block. */
  readCode: () => string | undefined;
}

/**
 * One copy control for both surfaces. The accessible name is stable; the
 * visible label and a polite live region carry the transient result, so a
 * clipboard failure says so instead of claiming the copy succeeded.
 */
function CopyCodeButton({ readCode }: CopyCodeButtonProps) {
  const [state, setState] = useState<CopyCodeState>("idle");
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (resetTimer.current !== null) {
        clearTimeout(resetTimer.current);
      }
    };
  }, []);

  const onCopy = async () => {
    const code = readCode();
    if (code === undefined) return;

    if (resetTimer.current !== null) {
      clearTimeout(resetTimer.current);
    }

    const copied = await copyToClipboard(code);
    if (!mounted.current) return;

    setState(copied ? "copied" : "error");
    resetTimer.current = setTimeout(() => {
      resetTimer.current = null;
      if (mounted.current) setState("idle");
    }, 2000);
  };

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className={cn("gap-2", m1CopyCodeSkin)}
        onClick={onCopy}
        aria-label="Copy to clipboard"
      >
        {state === "copied" ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
        {/* Resting state is icon-only: a text label on every block adds noise to
            the page. The answer states stay visible, and the button keeps its
            accessible name. */}
        <span className={state === "idle" ? "sr-only" : "font-sans"}>{copyCodeLabel[state]}</span>
      </Button>
      <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {state === "idle" ? "" : copyCodeLabel[state]}
      </span>
    </>
  );
}

/**
 * The M1 document skin: the part of the rendering that belongs to reading
 * rather than to the transcript around it.
 *
 * `m1.css` styles one `.markdown-body` for both surfaces, so every rule below
 * names the M1 root *and* the markdown body as ancestors. That buys one class
 * of specificity, which outranks the shared stylesheet without `!important`;
 * the legacy transcript has neither ancestor, so it renders exactly as before.
 * The prefix is repeated literally instead of interpolated because Tailwind
 * only emits candidates it can see whole in the source.
 *
 * The rhythm lives here because a document has no per-block container to own
 * it: prose is a run of siblings, and the only way to bind a heading to the
 * text it introduces is to spend space above it and withhold it below.
 *
 * Space above is 32px for a section heading and 24px for a subsection, against
 * 8px below and the shared 14px between paragraphs — so a heading groups at
 * roughly 4x the ratio of a paragraph break.
 */
// eslint-disable-next-line react-refresh/only-export-components
export const m1DocSkin = {
  headingMajor: [
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:mt-8",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:mb-2"
  ].join(" "),
  headingMinor: [
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:mt-6",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:mb-2"
  ].join(" "),
  // The rule is the mark that says "someone else is speaking", so it has to
  // hold at any width and in both themes. `--m1-line` is the divider hairline
  // and measures 1.5:1 in dark, which is the disappearing line this replaces;
  // `--m1-line-strong` is the token whose job is a visible boundary. It is also
  // the right *kind* of mark: an ink token would be text pretending to be a
  // border, and `--m1-ink-3` turns near-white in dark and shouts over the quote
  // it is supposed to introduce.
  //
  // The 24px above and below make the quote a block rather than a paragraph
  // with a line beside it, and keep a quote nested inside a quote clear of the
  // list or paragraph it follows.
  blockquote: [
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:mt-6",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:mb-6",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:border-l-2",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:border-solid",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:border-m1-line-strong",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:pl-4"
  ].join(" "),
  rule: [
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:mt-8",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:mb-8",
    // `--m1-line` is the divider hairline, but a section break has to be seen
    // from across the column; the control-boundary line carries 3:1 in both
    // themes where the hairline carries about 1.3:1.
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:bg-m1-line-strong"
  ].join(" "),
  // One 28px step per level, wide enough for a two-digit ordered marker. The
  // marker box is placed outside the content box and the browser aligns it
  // against the text, so `9.` and `10.` both start the item at the same offset
  // without any extra work for the marker itself.
  list: "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:pl-7",
  // Legacy `chat.css` sets list items at 1.65 and 0.1px tracking, and gives a
  // loose item's paragraph 16px of top margin — which pushes the first line
  // away from its marker. Match the prose instead.
  listItem: [
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:leading-[inherit]",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:tracking-normal",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:[&>p]:mt-0",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:[&>p]:leading-[inherit]",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:[&>p]:tracking-normal"
  ].join(" "),
  // The checkbox is a task item's marker, so it belongs in the same gutter as
  // a bullet. The stylesheet's `.task-list-item-checkbox` rule never applies:
  // react-markdown emits a bare `<input>` with no class for remark-gfm's task
  // items, so the control stays in flow, 15px right of every other item and
  // flush against its label. This pulls it back into the marker gutter.
  checkbox: "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:-ml-4",
  // The frame owns the measure. It cancels the legacy bleed (a 632px box
  // around a 600px column) so the scroller, its edge fades and its scrollbar
  // all end where the prose does.
  tableFrame: [
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:mx-0",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:px-0"
  ].join(" "),
  tableFadeLeft: "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:left-0",
  tableFadeRight: "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:right-0",
  // The table's own 14px bottom margin would sit inside the scroller, leaving
  // a blank band below the last row and a gap the frame does not own.
  table: "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:mb-0",
  // Images are never loaded — see the `img` renderer — so the alt text is the
  // only form an image takes in the document, and it is set as its caption.
  caption: [
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:inline-block",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:max-w-full",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:break-words",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:text-m1-xs",
    "[:is([data-m1-app],[data-m1-portal])_.markdown-body_&]:text-m1-ink-3"
  ].join(" ")
};

/** Drop react-markdown's AST `node`; it is not a DOM attribute. */
function markupProps<T extends object>(props: T): Omit<T, "node"> {
  const rest = { ...props } as Record<string, unknown>;
  delete rest.node;
  return rest as Omit<T, "node">;
}

/**
 * The skin plus whatever class the source already carried — GFM marks a task
 * item and its list, and those classes must survive the override.
 */
function docProps<T extends { className?: string }>(props: T, skin: string) {
  const { className, ...rest } = props;
  return { ...markupProps(rest), className: cn(skin, className) };
}

function PreCode(props: JSX.IntrinsicElements["pre"]) {
  const ref = useRef<HTMLPreElement>(null);

  //Wrap the paragraph for plain-text
  useEffect(() => {
    if (ref.current) {
      const codeElements = ref.current.querySelectorAll("code") as NodeListOf<HTMLElement>;
      const wrapLanguages = ["", "md", "markdown", "text", "txt", "plaintext", "tex", "latex"];
      codeElements.forEach((codeElement) => {
        const languageClass = codeElement.className.match(/language-(\w+)/);
        const name = languageClass ? languageClass[1] : "";
        if (wrapLanguages.includes(name)) {
          codeElement.style.whiteSpace = "pre-wrap";
        }
      });
    }
  }, []);

  return (
    <div className="w-full">
      {/* The card owns the frame so the copy control can sit inside the block,
          above the code rather than floating over it. Legacy has no card rule,
          so its header keeps the gap it always had. */}
      <div className="m1-code-block w-full">
        <div
          className={cn(
            "flex justify-end pt-2 mb-1",
            // M1: the card supplies the spacing, and the 8px inset keeps the
            // 44px hit area inside the block instead of hanging over the code.
            "[:is([data-m1-app],[data-m1-portal])_&]:mb-0",
            "[:is([data-m1-app],[data-m1-portal])_&]:px-2",
            "[:is([data-m1-app],[data-m1-portal])_&]:pt-2",
            "[:is([data-m1-app],[data-m1-portal])_&]:pb-0"
          )}
        >
          <CopyCodeButton readCode={() => ref.current?.innerText} />
        </div>
        <pre ref={ref} className="w-full overflow-x-auto">
          {props.children}
        </pre>
      </div>
    </div>
  );
}

function CustomCode(props: JSX.IntrinsicElements["code"]) {
  return <code>{props.children}</code>;
}

function ResponsiveTable({ children, className, ...rest }: JSX.IntrinsicElements["table"]) {
  const tableProps = markupProps(rest);
  const tableStyle = {
    ...(tableProps.style ?? {}),
    minWidth: "max-content"
  };

  const scrollRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const checkScroll = () => {
      const { scrollLeft, scrollWidth, clientWidth } = el;
      setCanScrollLeft(scrollLeft > 0);
      setCanScrollRight(scrollLeft + clientWidth < scrollWidth - 1);
    };

    const frameId = window.requestAnimationFrame(checkScroll);

    el.addEventListener("scroll", checkScroll, { passive: true });
    window.addEventListener("resize", checkScroll);

    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(checkScroll);
      resizeObserver.observe(el);
      const tableEl = el.querySelector("table");
      if (tableEl) {
        resizeObserver.observe(tableEl);
      }
    }

    return () => {
      window.cancelAnimationFrame(frameId);
      el.removeEventListener("scroll", checkScroll);
      window.removeEventListener("resize", checkScroll);
      resizeObserver?.disconnect();
    };
    // The listeners belong to this scroll container for its lifetime. `children`
    // is a new array on every Markdown parse, and depending on it tore the
    // observer down and re-registered the rAF on every streaming repaint.
  }, []);

  return (
    <div className={cn("relative my-4 -mx-4 px-4", m1DocSkin.tableFrame)}>
      {canScrollLeft && (
        <div
          className={cn(
            "pointer-events-none absolute bottom-0 left-[15px] top-0 z-10 w-8 bg-gradient-to-r from-background via-background/85 to-transparent",
            m1DocSkin.tableFadeLeft
          )}
        />
      )}
      {canScrollRight && (
        <div
          className={cn(
            "pointer-events-none absolute bottom-0 right-[15px] top-0 z-10 w-8 bg-gradient-to-l from-background via-background/85 to-transparent",
            m1DocSkin.tableFadeRight
          )}
        />
      )}
      <div
        ref={scrollRef}
        className={cn(
          "markdown-table-scroller cottage-thin-scrollbar overflow-x-auto overflow-y-visible overscroll-x-contain",
          "[-webkit-overflow-scrolling:touch]"
        )}
      >
        <table
          {...tableProps}
          className={cn("markdown-table-cottage", className || "", m1DocSkin.table)}
          style={tableStyle}
        >
          {children}
        </table>
      </div>
    </div>
  );
}

function escapeDollarNumber(text: string) {
  let escapedText = "";

  for (let i = 0; i < text.length; i += 1) {
    let char = text[i];
    const nextChar = text[i + 1] || " ";

    if (char === "$" && nextChar >= "0" && nextChar <= "9") {
      char = "\\$";
    }

    escapedText += char;
  }

  return escapedText;
}

function escapeBrackets(text: string): string {
  // First, handle code blocks to protect them from processing
  const codeBlockPattern = /```[\s\S]*?```|`.*?`/g;
  const codeBlocks: string[] = [];
  const textWithoutCode = text.replace(codeBlockPattern, function (match: string) {
    codeBlocks.push(match);
    return `__CODE_BLOCK_${codeBlocks.length - 1}__`;
  });

  // Process escaped square brackets - LaTeX display mode
  const squareBracketPattern = /\\\[([\s\S]*?[^\\])\\\]/g;
  let result = textWithoutCode.replace(
    squareBracketPattern,
    function (_match: string, content: string) {
      return `$$${content}$$`;
    }
  );

  // Process escaped parentheses - LaTeX inline mode
  const roundBracketPattern = /\\\((.*?)\\\)/g;
  result = result.replace(roundBracketPattern, function (_match: string, content: string) {
    return `$${content}$`;
  });

  // Restore code blocks
  codeBlocks.forEach(function (block: string, i: number) {
    result = result.replace(`__CODE_BLOCK_${i}__`, block);
  });

  return result;
}

// Disable Markdown's "4-space indent = code block" rule. Model output frequently
// indents wrapped lines or list continuations by 4 spaces, which CommonMark/GFM
// turn into an indented code block — so plain text renders inside a <pre><code>.
// Fenced ``` / ~~~ blocks are unaffected; only the accidental-indentation path is
// removed.
function remarkNoIndentedCode(this: { data: (key?: string) => Record<string, unknown> }) {
  const data = this.data() as { micromarkExtensions?: unknown[] };
  const micromarkExtensions = (data.micromarkExtensions ||
    (data.micromarkExtensions = [])) as unknown[];
  micromarkExtensions.push({ disable: { null: ["codeIndented"] } });
}

const SPOKEN_WORD_PATTERN = /[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu;
const SPOKEN_WORD_SOURCE = SPOKEN_WORD_PATTERN.source;

type HastNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  className?: unknown;
  children?: HastNode[];
  value?: string;
};

function hastClasses(node: HastNode): string[] {
  const value = node.properties?.className ?? node.className;
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string") return value.split(/\s+/).filter(Boolean);
  return [];
}

function isKatexRoot(node: HastNode): boolean {
  return hastClasses(node).some((name) => name === "katex" || name === "katex-display");
}

type SpokenWalkState = { ordinal: number; pending: boolean };

function hasSpokenWord(value: string): boolean {
  return new RegExp(SPOKEN_WORD_SOURCE, "u").test(value);
}

function spokenWordMatches(value: string): Array<{ index: number; text: string }> {
  const pattern = new RegExp(SPOKEN_WORD_SOURCE, "gu");
  const matches: Array<{ index: number; text: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    matches.push({ index: match.index, text: match[0] });
    if (match[0].length === 0) pattern.lastIndex += 1;
  }
  return matches;
}

function spokenWordSpan(ordinal: number, value: string, pending: boolean): HastNode {
  return {
    type: "element",
    tagName: "span",
    properties: {
      "data-spoken-word": String(ordinal),
      className: pending
        ? ["m1-spoken-word", "m1-spoken-word-pending"]
        : ["m1-spoken-word"]
    },
    children: [{ type: "text", value }]
  };
}

function spokenAffixSpan(ordinal: number, value: string, pending: boolean): HastNode {
  return {
    type: "element",
    tagName: "span",
    properties: {
      "data-spoken-affix": String(ordinal),
      className: pending
        ? ["m1-spoken-word", "m1-spoken-affix", "m1-spoken-word-pending"]
        : ["m1-spoken-word", "m1-spoken-affix"]
    },
    children: [{ type: "text", value }]
  };
}

function appendSpokenText(span: HastNode, suffix: string): void {
  if (suffix.length === 0) return;
  const child = span.children?.[0];
  if (child !== undefined && child.type === "text" && typeof child.value === "string") {
    child.value += suffix;
  }
}

type SpokenTokenContext = {
  atNodeStartDirectAfterElement: boolean;
  hasWordEarlierInNode: boolean;
  hasWordLaterInNode: boolean;
};

function punctuationAffixOwner(state: SpokenWalkState, context: SpokenTokenContext): number {
  if (context.hasWordEarlierInNode) return Math.max(0, state.ordinal - 1);
  if (context.atNodeStartDirectAfterElement && state.ordinal > 0) return state.ordinal - 1;
  if (context.hasWordLaterInNode) return state.ordinal;
  if (state.ordinal > 0) return state.ordinal - 1;
  return 0;
}

function wrapSpokenTokenWords(token: string, state: SpokenWalkState): HastNode[] {
  const matches = spokenWordMatches(token);
  const out: HastNode[] = [];
  let previous: HastNode | null = null;
  let lastEnd = 0;
  for (const match of matches) {
    if (previous === null) {
      const leading = token.slice(0, match.index);
      previous = spokenWordSpan(state.ordinal, leading + match.text, state.pending);
      out.push(previous);
    } else {
      appendSpokenText(previous, token.slice(lastEnd, match.index));
      previous = spokenWordSpan(state.ordinal, match.text, state.pending);
      out.push(previous);
    }
    state.ordinal += 1;
    lastEnd = match.index + match.text.length;
  }
  if (previous !== null) appendSpokenText(previous, token.slice(lastEnd));
  return out;
}

function wrapSpokenToken(
  token: string,
  state: SpokenWalkState,
  context: SpokenTokenContext
): HastNode[] {
  const matches = spokenWordMatches(token);
  if (matches.length === 0) {
    return [spokenAffixSpan(punctuationAffixOwner(state, context), token, state.pending)];
  }
  const first = matches[0];
  if (context.atNodeStartDirectAfterElement && state.ordinal > 0 && first.index > 0) {
    const prefix = token.slice(0, first.index);
    return [
      spokenAffixSpan(state.ordinal - 1, prefix, state.pending),
      ...wrapSpokenTokenWords(token.slice(first.index), state)
    ];
  }
  return wrapSpokenTokenWords(token, state);
}

function wrapSpokenText(value: string, state: SpokenWalkState, afterElement = false): HastNode[] {
  if (!state.pending) {
    const pattern = new RegExp(SPOKEN_WORD_SOURCE, "gu");
    const out: HastNode[] = [];
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(value)) !== null) {
      if (match.index > last) out.push({ type: "text", value: value.slice(last, match.index) });
      const ordinal = state.ordinal;
      state.ordinal += 1;
      out.push(spokenWordSpan(ordinal, match[0], false));
      last = match.index + match[0].length;
    }
    if (last < value.length) out.push({ type: "text", value: value.slice(last) });
    return out.length > 0 ? out : [{ type: "text", value }];
  }
  const tokens = value.match(/\s+|\S+/g);
  if (tokens === null) return [{ type: "text", value }];
  const out: HastNode[] = [];
  const startsWithoutWhitespace = !/^\s/.test(value);
  const nodeStartOrdinal = state.ordinal;
  const hasWordAfter = new Array<boolean>(tokens.length).fill(false);
  let seenWordAfter = false;
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    hasWordAfter[index] = seenWordAfter;
    const token = tokens[index];
    if (!/^\s+$/.test(token) && hasSpokenWord(token)) seenWordAfter = true;
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (/^\s+$/.test(token)) {
      out.push({ type: "text", value: token });
      continue;
    }
    out.push(
      ...wrapSpokenToken(token, state, {
        atNodeStartDirectAfterElement:
          afterElement && startsWithoutWhitespace && index === 0,
        hasWordEarlierInNode: state.ordinal > nodeStartOrdinal,
        hasWordLaterInNode: hasWordAfter[index]
      })
    );
  }
  return out.length > 0 ? out : [{ type: "text", value }];
}

function walkSpoken(node: HastNode, state: SpokenWalkState): void {
  if (!node.children) return;
  const next: HastNode[] = [];
  let afterElement = false;
  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string") {
      next.push(...wrapSpokenText(child.value, state, afterElement));
      afterElement = false;
      continue;
    }
    if (child.type === "element") {
      if (child.tagName === "pre" || isKatexRoot(child)) {
        next.push(child);
        afterElement = true;
        continue;
      }
      if (child.tagName === "img") {
        const alt = child.properties?.alt;
        if (typeof alt === "string" && alt.length > 0) {
          next.push({
            type: "element",
            tagName: "span",
            properties: { className: m1DocSkin.caption.split(/\s+/) },
            children: wrapSpokenText(alt, state)
          });
          afterElement = true;
          continue;
        }
        next.push(child);
        afterElement = true;
        continue;
      }
      walkSpoken(child, state);
      next.push(child);
      afterElement = true;
      continue;
    }
    next.push(child);
    afterElement = false;
  }
  node.children = next;
}

function rehypeSpokenWords(options: { enabled: boolean; pending: boolean }) {
  return (tree: HastNode) => {
    if (!options.enabled) return;
    walkSpoken(tree, { ordinal: 0, pending: options.pending });
  };
}

/** Elements whose text is code or rendered math, not streamed prose. */
const STREAM_WORD_SKIP_TAGS = new Set(["pre", "svg", "math", "script", "style", "textarea"]);

function wrapStreamWords(value: string): HastNode[] {
  const out: HastNode[] = [];
  for (const part of value.split(/(\s+)/)) {
    if (part === "") continue;
    if (/^\s+$/.test(part)) {
      out.push({ type: "text", value: part });
      continue;
    }
    out.push({
      type: "element",
      tagName: "span",
      properties: { className: ["m1-stream-word"] },
      children: [{ type: "text", value: part }]
    });
  }
  return out;
}

/**
 * Wraps each word of a live streaming reply in its own span so it receives the
 * short entrance fade when first mounted. Completed Markdown blocks stay
 * mounted through React reconciliation, so their spans never replay.
 */
function walkStreamWords(node: HastNode): void {
  if (!node.children) return;
  if (node.type === "element") {
    if (node.tagName !== undefined && STREAM_WORD_SKIP_TAGS.has(node.tagName)) return;
    if (isKatexRoot(node)) return;
  }
  const next: HastNode[] = [];
  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string") {
      next.push(...wrapStreamWords(child.value));
      continue;
    }
    walkStreamWords(child);
    next.push(child);
  }
  node.children = next;
}

function rehypeStreamWords() {
  return (tree: HastNode) => {
    walkStreamWords(tree);
  };
}

function MarkDownContentToMemo(props: {
  content: string;
  spoken?: boolean;
  spokenPending?: boolean;
  streaming?: boolean;
}) {
  const escapedContent = useMemo(() => {
    return escapeBrackets(escapeDollarNumber(props.content));
  }, [props.content]);

  // A tree that owns its own confirmation (M1) provides this. A renderer with
  // no provider opens nothing; see `requestExternal`.
  const externalLink = useExternalLinkHandler();

  /**
   * Nothing model-authored opens on one click. A middle click is the second
   * way to follow a link — it fires `auxclick`, not `click` — so both are
   * caught here instead of only the one a left click sends.
   *
   * No provider above the renderer means no confirmation, and no confirmation
   * means no opening. That is deliberate: a future root that forgets the
   * provider must be inert, not fall through to `window.open`.
   */
  const requestExternal = useCallback(
    (href: string, event: ReactMouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      if (externalLink !== null) externalLink(href, event.currentTarget);
    },
    [externalLink]
  );

  const components = useMemo<Components>(
    () => ({
        // Uploaded images use structured input_image parts outside Markdown. Preserve
        // useful alt text here without creating an image element or loading its URL.
        // The alt text is the image's caption, and the only form it takes here.
        img: ({ alt }) => (alt ? <span className={m1DocSkin.caption}>{alt}</span> : null),
        // Document roles: nothing here adds structure, only the M1 reading
        // rhythm. Each element keeps its tag so the HTML and the legacy
        // stylesheet see exactly what they saw before.
        h1: (props) => <h1 {...docProps(props, m1DocSkin.headingMajor)} />,
        h2: (props) => <h2 {...docProps(props, m1DocSkin.headingMajor)} />,
        h3: (props) => <h3 {...docProps(props, m1DocSkin.headingMinor)} />,
        h4: (props) => <h4 {...docProps(props, m1DocSkin.headingMinor)} />,
        h5: (props) => <h5 {...docProps(props, m1DocSkin.headingMinor)} />,
        h6: (props) => <h6 {...docProps(props, m1DocSkin.headingMinor)} />,
        blockquote: (props) => <blockquote {...docProps(props, m1DocSkin.blockquote)} />,
        ul: (props) => <ul {...docProps(props, m1DocSkin.list)} />,
        ol: (props) => <ol {...docProps(props, m1DocSkin.list)} />,
        li: (props) => <li {...docProps(props, m1DocSkin.listItem)} />,
        hr: (props) => <hr {...docProps(props, m1DocSkin.rule)} />,
        // remark-gfm writes a task checkbox as a bare `<input>`, so the gutter
        // placement has to come from the skin rather than from a class.
        input: (props) => <input {...docProps(props, m1DocSkin.checkbox)} />,
        pre: (props: JSX.IntrinsicElements["pre"]) => <PreCode {...props} />,
        code: (props: JSX.IntrinsicElements["code"]) => <CustomCode {...props} />,
        table: (props: JSX.IntrinsicElements["table"]) => <ResponsiveTable {...props} />,
        p: (props) => <p {...markupProps(props)} dir="auto" />,
        a: (aProps) => {
          const href = aProps.href || "";
          const isInternal = isInternalHref(href);
          const target = isInternal ? "_self" : (aProps.target ?? "_blank");

          if (isInternal || !href) {
            return <a {...aProps} target={target} />;
          }

          // For external links, show confirmation before opening
          return (
            <a
              {...aProps}
              href={href}
              target={target}
              onClick={(event) => requestExternal(href, event)}
              onAuxClick={(event) => {
                if (event.button === 1) requestExternal(href, event);
              }}
              style={{ cursor: "pointer" }}
            />
          );
        }
      }),
    [requestExternal]
  );

  return (
    <ReactMarkdown
      remarkPlugins={[RemarkMath, RemarkGfm, RemarkBreaks, remarkNoIndentedCode]}
      rehypePlugins={[
        [
          RehypeSanitize,
          {
            ...defaultSchema,
            attributes: {
              ...defaultSchema.attributes,
              code: [
                ...(defaultSchema.attributes?.code || []),
                ["className", /^language-./, "math-inline", "math-display"]
              ],
              span: [...(defaultSchema.attributes?.span || []), ["className", /^katex/]],
              div: [...(defaultSchema.attributes?.div || []), ["className", "katex-display"]]
            }
          }
        ],
        RehypeKatex,
        [
          RehypeHighlight,
          {
            detect: false,
            ignoreMissing: true
          }
        ],
        [
          rehypeSpokenWords,
          {
            enabled: props.spoken === true,
            pending: props.spokenPending === true
          }
        ],
        ...(props.streaming ? [rehypeStreamWords] : [])
      ]}
      components={components}
    >
      {escapedContent}
    </ReactMarkdown>
  );
}

export const MarkdownContent = React.memo(MarkDownContentToMemo);

function StreamingMarkdownContentToMemo(props: { content: string; spoken?: boolean }) {
  if (props.spoken) {
    return <MarkdownContent content={props.content} spoken />;
  }
  if (props.content === "") return null;
  const chunks = splitStreamingMarkdown(props.content);
  if (chunks.length === 0) return null;
  return (
    <>
      {chunks.map((chunk, index) => (
        <MarkdownContent
          key={index}
          content={index === chunks.length - 1 ? completeStreamingMarkdown(chunk) : chunk}
          streaming
        />
      ))}
    </>
  );
}

/**
 * Live-reply Markdown: completed top-level blocks stay mounted and memoized,
 * while only the growing tail is parsed on each paced frame. Finished blocks
 * remain direct children of `.markdown-body`, so the rhythm rules match the
 * committed render. When spoken highlighting is active the whole document is
 * parsed at once so word ordinals stay continuous.
 */
export const StreamingMarkdownContent = React.memo(StreamingMarkdownContentToMemo);

interface DocumentData {
  document: {
    filename: string;
    text_content: string | null;
  };
}

// Type guard to validate DocumentData structure
function isDocumentData(obj: unknown): obj is DocumentData {
  if (!obj || typeof obj !== "object") return false;

  const data = obj as Record<string, unknown>;

  // Check top-level properties
  if (!("document" in data)) {
    return false;
  }

  // Check document object structure
  const doc = data.document;
  if (!doc || typeof doc !== "object") return false;

  const docObj = doc as Record<string, unknown>;

  // Check required document properties
  if (!("filename" in docObj) || typeof docObj.filename !== "string") return false;

  // Require text_content (must be string)
  if (!("text_content" in docObj) || typeof docObj.text_content !== "string") return false;

  return true;
}

function DocumentPreview({ documentData }: { documentData: DocumentData }) {
  const [isOpen, setIsOpen] = useState(false);

  // Extract content
  const content = documentData.document.text_content || "No content available";

  return (
    <>
      <div className="my-3">
        <Button
          variant="outline"
          size="default"
          className="h-20 w-20 p-2 flex flex-col items-center justify-center gap-1 overflow-hidden"
          onClick={() => setIsOpen(true)}
          title={documentData.document.filename}
          aria-label={`Preview document: ${documentData.document.filename}`}
        >
          <FileText className="h-6 w-6 flex-shrink-0" />
          <span className="text-m1-2xs truncate w-full text-center px-1">
            {documentData.document.filename}
          </span>
        </Button>
      </div>

      <Dialog open={isOpen} onOpenChange={setIsOpen}>
        <DialogContent className="max-w-4xl max-h-[80vh] overflow-hidden flex flex-col">
          <DialogHeader>
            <DialogTitle>{documentData.document.filename}</DialogTitle>
          </DialogHeader>
          <div className="overflow-y-auto flex-1 p-4">
            <pre className="whitespace-pre-wrap font-sans text-m1-body leading-relaxed">
              {content}
            </pre>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

function parseDocumentJson(text: string): { data: DocumentData; endIndex: number } | null {
  const start = text.indexOf('{"document":');
  if (start === -1) return null;

  // Try to find a complete JSON object using a more robust approach
  // We'll attempt to parse progressively larger substrings
  const jsonStart = text.substring(start);

  // First, try to parse the entire remaining string
  try {
    const parsed = JSON.parse(jsonStart);
    // Validate the structure using our type guard
    if (isDocumentData(parsed)) {
      return { data: parsed, endIndex: start + jsonStart.length };
    }
  } catch {
    // If full parse fails, we need to find the end of the JSON object
  }

  // Use a state machine approach to properly handle strings and escapes
  let inString = false;
  let escapeNext = false;
  let depth = 0;

  for (let i = 0; i < jsonStart.length; i++) {
    const ch = jsonStart[i];

    if (escapeNext) {
      escapeNext = false;
      continue;
    }

    if (ch === "\\") {
      escapeNext = true;
      continue;
    }

    if (ch === '"' && !escapeNext) {
      inString = !inString;
      continue;
    }

    if (!inString) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try {
            const candidate = jsonStart.substring(0, i + 1);
            const parsed = JSON.parse(candidate);
            // Validate the structure using our type guard
            if (isDocumentData(parsed)) {
              return { data: parsed, endIndex: start + i + 1 };
            }
          } catch (e) {
            // Continue searching if this wasn't valid JSON
            console.error("Document JSON parse error at position", i, e);
          }
        }
      }
    }
  }

  return null; // incomplete JSON – wait for more chunks
}

function parseContentWithDocuments(
  content: string
): Array<{ type: "text" | "document"; content: string | DocumentData }> {
  const parts: Array<{ type: "text" | "document"; content: string | DocumentData }> = [];

  // Check if content contains document JSON
  if (content.includes('{"document":')) {
    const jsonStartIndex = content.indexOf('{"document":');
    const beforeJson = content.substring(0, jsonStartIndex).trim();

    // Add any text before the JSON
    if (beforeJson) {
      parts.push({ type: "text", content: beforeJson });
    }

    // Try to parse the document JSON
    const parseResult = parseDocumentJson(content);
    if (parseResult) {
      parts.push({ type: "document", content: parseResult.data });

      // Find any text after the JSON using the endIndex from parsing
      const afterJson = content.substring(parseResult.endIndex).trim();
      if (afterJson) {
        parts.push({ type: "text", content: afterJson });
      }
    } else {
      // If parsing failed, just show as text
      parts.push({ type: "text", content: content });
    }
  } else {
    // No document detected, treat as regular text
    parts.push({ type: "text", content: content });
  }

  return parts;
}

function MarkdownWithThinking({
  content,
  loading = false,
  chatId
}: {
  content: string;
  loading?: boolean;
  chatId?: string;
}) {
  const parsedContent = useMemo(() => {
    // Pass isComplete (which is !loading) to handle the edge case
    return parseThinkingTags(content, !loading);
  }, [content, loading]);

  return (
    <>
      {parsedContent.map((part, index) => {
        if (part.type === "thinking") {
          // Check if this thinking block is still being streamed
          const isLastPart = index === parsedContent.length - 1;
          // During streaming, check if this thinking block doesn't have a closing tag
          const thisThinkingPosition = content.lastIndexOf("<think>");
          const closingPosition = content.lastIndexOf("</think>");

          // It's actively thinking if we're loading and this think tag hasn't been closed yet
          const isThinking = loading && isLastPart && closingPosition < thisThinkingPosition;

          return (
            <ThinkingBlock
              key={`${chatId}-${part.id || index}`} // Include chatId in key to reset state
              content={part.content}
              isThinking={isThinking}
              duration={undefined} // Let ThinkingBlock handle duration internally
            />
          );
        } else {
          // Parse content for documents
          const contentParts = parseContentWithDocuments(part.content);
          return (
            <React.Fragment key={index}>
              {contentParts.map((contentPart, partIndex) => {
                if (contentPart.type === "document") {
                  return (
                    <DocumentPreview
                      key={`doc-${index}-${partIndex}`}
                      documentData={contentPart.content as DocumentData}
                    />
                  );
                } else {
                  return (
                    <MarkdownContent
                      key={`text-${index}-${partIndex}`}
                      content={contentPart.content as string}
                    />
                  );
                }
              })}
            </React.Fragment>
          );
        }
      })}
    </>
  );
}

export function Markdown(
  props: {
    content: string;
    loading?: boolean;
    parentRef?: RefObject<HTMLDivElement>;
    defaultShow?: boolean;
    chatId?: string;
  } & React.DOMAttributes<HTMLDivElement>
) {
  const mdRef = useRef<HTMLDivElement>(null);

  return (
    <div
      className="markdown-body"
      style={{
        wordBreak: "break-word"
      }}
      ref={mdRef}
      onContextMenu={props.onContextMenu}
      onDoubleClickCapture={props.onDoubleClickCapture}
      dir="auto"
    >
      <MarkdownWithThinking content={props.content} loading={props.loading} chatId={props.chatId} />
    </div>
  );
}
