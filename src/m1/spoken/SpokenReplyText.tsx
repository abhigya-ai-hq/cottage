import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
  type RefObject
} from "react";
import { MarkdownContent, StreamingMarkdownContent } from "@/components/markdown";
import { spokenHighlight } from "./highlight";

export interface SpokenReplyTextProps {
  text: string;
  target?: string | readonly string[] | undefined;
  className?: string;
  containerRef?: Ref<HTMLDivElement>;
  /** Live replies cache finished Markdown blocks; stored turns parse once. */
  streaming?: boolean;
}

const ACTIVE_WORD_CLASSES = [
  "m1-spoken-word-active",
  "bg-m1-selection",
  "text-inherit",
  "rounded-[0.2em]",
  "[-webkit-box-decoration-break:clone]",
  "[box-decoration-break:clone]",
  "transition-[background-color,color]",
  "duration-120",
  "ease-[ease]",
  "motion-reduce:transition-none"
] as const;

function matchesTarget(target: SpokenReplyTextProps["target"], targetId: string): boolean {
  if (typeof target === "string") return target === targetId;
  if (Array.isArray(target)) return target.includes(targetId);
  return false;
}

const VOICE_TARGET = "voice";
const ACTIVE_WORD_CLASS = "m1-spoken-word-active";
const PENDING_WORD_CLASS = "m1-spoken-word-pending";

const REVEAL_SPAN_SELECTOR = "[data-spoken-word], [data-spoken-affix]";

function wordSpansIn(container: HTMLElement): HTMLElement[] {
  if (typeof container.querySelectorAll !== "function") return [];
  return Array.from(container.querySelectorAll<HTMLElement>(REVEAL_SPAN_SELECTOR));
}

function wordOrdinal(element: HTMLElement): number | null {
  const raw =
    element.getAttribute("data-spoken-word") ?? element.getAttribute("data-spoken-affix");
  if (raw === null) return null;
  const ordinal = Number.parseInt(raw, 10);
  return Number.isNaN(ordinal) ? null : ordinal;
}

function isAffixSpan(element: HTMLElement): boolean {
  return element.getAttribute("data-spoken-affix") !== null;
}

function revealWord(word: HTMLElement, container: HTMLElement): void {
  if (typeof window === "undefined") return;
  if (typeof word.getBoundingClientRect !== "function") return;
  const rect = word.getBoundingClientRect();
  let scroller: HTMLElement | null = container;
  let bounds: DOMRect | null = scroller.getBoundingClientRect?.() ?? null;
  while (scroller !== null && bounds !== null) {
    const overflowY = window.getComputedStyle?.(scroller).overflowY ?? "";
    if (overflowY === "auto" || overflowY === "scroll") break;
    scroller = scroller.parentElement;
    bounds = scroller?.getBoundingClientRect?.() ?? null;
  }
  const top = bounds ? bounds.top : 0;
  const bottom = bounds ? bounds.bottom : window.innerHeight;
  if (rect.top < top || rect.bottom > bottom) {
    word.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }
}

function WordHighlightBinding({
  containerRef,
  target,
  text
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  target: string;
  text: string;
}) {
  const word = useSyncExternalStore(
    spokenHighlight.subscribe,
    () => spokenHighlight.snapshot().word,
    () => 0
  );

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const element = container.querySelector<HTMLElement>(`[data-spoken-word="${word}"]`);
    if (element === null) return;
    for (const token of ACTIVE_WORD_CLASSES) element.classList.add(token);
    revealWord(element, container);
    return () => {
      for (const token of ACTIVE_WORD_CLASSES) element.classList.remove(token);
    };
  }, [containerRef, target, text, word]);

  return null;
}

function VoiceRevealBinding({
  containerRef,
  text
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  text: string;
}) {
  const word = useSyncExternalStore(
    spokenHighlight.subscribe,
    () => spokenHighlight.snapshot().word,
    () => 0
  );
  const pendingStyles = useRef(new WeakSet<HTMLElement>());

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    return () => {
      for (const span of wordSpansIn(container)) {
        span.classList.remove(PENDING_WORD_CLASS);
        span.classList.remove(ACTIVE_WORD_CLASS);
      }
    };
  }, [containerRef]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const spans = wordSpansIn(container);
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const unseen = spans.find(
        (span) => span.classList.contains(PENDING_WORD_CLASS) && !pendingStyles.current.has(span)
      );
      if (unseen !== undefined) {
        // Commit the hidden pending style before activating a newly inserted
        // word so the first reveal transitions from opacity zero instead of
        // appearing fully formed before the browser has a before-change style.
        void window.getComputedStyle(unseen).opacity;
        for (const span of spans) {
          if (span.classList.contains(PENDING_WORD_CLASS)) pendingStyles.current.add(span);
        }
      }
    }
    let active: HTMLElement | null = null;
    for (const span of spans) {
      const ordinal = wordOrdinal(span);
      if (ordinal === null) continue;
      const affix = isAffixSpan(span);
      if (ordinal > word) {
        span.classList.add(PENDING_WORD_CLASS);
        span.classList.remove(ACTIVE_WORD_CLASS);
        continue;
      }
      span.classList.remove(PENDING_WORD_CLASS);
      if (affix) {
        span.classList.remove(ACTIVE_WORD_CLASS);
        continue;
      }
      if (ordinal === word) {
        span.classList.add(ACTIVE_WORD_CLASS);
        active = span;
      } else {
        span.classList.remove(ACTIVE_WORD_CLASS);
      }
    }
    if (active !== null) revealWord(active, container);
  }, [containerRef, text, word]);

  return null;
}

export function SpokenReplyText({
  text,
  target,
  className,
  containerRef,
  streaming = false
}: SpokenReplyTextProps) {
  const innerRef = useRef<HTMLDivElement | null>(null);
  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      innerRef.current = node;
      if (typeof containerRef === "function") {
        containerRef(node);
      } else if (containerRef && typeof containerRef === "object") {
        (containerRef as { current: HTMLDivElement | null }).current = node;
      }
    },
    [containerRef]
  );

  const activeTarget = useSyncExternalStore(
    spokenHighlight.subscribe,
    () => {
      const current = spokenHighlight.snapshot().targetId;
      return current !== null && matchesTarget(target, current) ? current : null;
    },
    () => null
  );
  const voiceTargeted = matchesTarget(target, VOICE_TARGET);
  const activeVoice = activeTarget === VOICE_TARGET;
  const voiceStarted = useRef(false);
  useLayoutEffect(() => {
    if (activeVoice) {
      voiceStarted.current = true;
    } else if (!voiceTargeted) {
      voiceStarted.current = false;
    }
  }, [activeVoice, voiceTargeted]);

  const holdForSpeech = streaming && voiceTargeted && !activeVoice && !voiceStarted.current;
  let body: ReactNode;
  if (activeVoice) {
    body = <MarkdownContent content={text} spoken spokenPending />;
  } else if (activeTarget !== null) {
    body = <MarkdownContent content={text} spoken />;
  } else if (holdForSpeech) {
    body = null;
  } else if (streaming) {
    body = <StreamingMarkdownContent content={text} />;
  } else {
    body = <MarkdownContent content={text} />;
  }

  return (
    <div
      ref={setRef}
      className={className}
      data-spoken-reveal={activeVoice ? VOICE_TARGET : undefined}
    >
      {body}
      {activeVoice ? (
        <VoiceRevealBinding containerRef={innerRef} text={text} />
      ) : activeTarget !== null ? (
        <WordHighlightBinding containerRef={innerRef} target={activeTarget} text={text} />
      ) : null}
    </div>
  );
}
