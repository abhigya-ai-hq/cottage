import { useId, useState } from "react";
import { Brain, ChevronDown } from "lucide-react";
import { cn } from "@/utils/utils";
import { thinkingSeconds, type ThinkingPart } from "../messageThinking";

/**
 * The reasoning behind one reply, folded the way the tool trace is.
 *
 * The answer is what the reader came for, so every stretch is one quiet line
 * until it is opened: `Thinking…` while it streams, `Thought for N seconds`
 * after. Opening it during the stream keeps it open, and the body grows in
 * place because its parts are updated rather than remounted. Each stretch is
 * its own block, so reasoning before a tool call and reasoning after it never
 * read as one thought.
 */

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

const ROW_CLASS =
  "group flex min-h-11 min-w-0 items-center gap-2 rounded-m1-sm text-left transition-colors duration-120 ease-m1-out md:min-h-9 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-canvas";

export interface M1ThinkingBlockProps {
  readonly part: ThinkingPart;
  /** The turn is still streaming, so an open stretch still shimmers. */
  readonly streaming: boolean;
}

export function M1ThinkingBlock({ part, streaming }: M1ThinkingBlockProps) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const active = streaming && part.endedAt === null;

  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid="m1-thinking">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        data-testid="m1-thinking-toggle"
        onClick={() => setOpen((current) => !current)}
        className={cn(ROW_CLASS, "w-fit max-w-full")}
      >
        <span className="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
          <Brain className="h-4 w-4 text-m1-ink-3" />
        </span>
        <span
          key={active ? "active" : "settled"}
          className={cn(
            "min-w-0 truncate text-m1-sm font-medium text-m1-ink-2",
            streaming && "m1-swap"
          )}
        >
          {active ? <ThinkingShimmer /> : `Thought for ${thinkingSeconds(part)} seconds`}
        </span>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "h-4 w-4 shrink-0 text-m1-ink-3 transition-transform duration-180 ease-m1-out group-hover:text-m1-ink",
            open && "rotate-180"
          )}
        />
      </button>
      <div id={bodyId} className={cn(!open && "hidden", open && "m1-enter")}>
        <div
          data-testid="m1-thinking-text"
          className="max-h-80 overflow-y-auto whitespace-pre-wrap break-words rounded-m1-md border border-m1-line bg-m1-surface-2 p-3 text-m1-sm leading-5 text-m1-ink-2"
        >
          {part.text}
        </div>
      </div>
    </div>
  );
}

/** Every stretch of a reply, oldest first. Nothing to draw renders nothing. */
export function M1Thinking({ thinking, streaming }: {
  readonly thinking: readonly ThinkingPart[];
  readonly streaming: boolean;
}) {
  if (thinking.length === 0) return null;

  return (
    <div className="flex min-w-0 flex-col">
      {thinking.map((part, index) => (
        <M1ThinkingBlock
          key={`${part.startedAt}-${index}`}
          part={part}
          streaming={streaming}
        />
      ))}
    </div>
  );
}
