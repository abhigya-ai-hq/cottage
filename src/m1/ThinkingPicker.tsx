import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Brain, Check, ChevronDown } from "lucide-react";
import { cn } from "@/utils/utils";
import { useM1Presence } from "./motion/useM1Presence";
import type { M1ModelReasoning } from "./models";
import {
  normalizeThinkingChoice,
  thinkingLabel,
  thinkingOptions,
  type M1ThinkingChoice
} from "./thinking";

export interface M1ThinkingPickerProps {
  /** The selected model's reasoning contract; `null` hides the control. */
  readonly reasoning: M1ModelReasoning | null;
  /** The stored choice. A level this model does not accept reads as Auto. */
  readonly choice: M1ThinkingChoice;
  readonly disabled?: boolean;
  /** Why the trigger is disabled, shown as its title. */
  readonly disabledReason?: string;
  readonly onSelect: (choice: M1ThinkingChoice) => void;
  /** Fixture seam: open the list on first render, for stories and tests. */
  readonly defaultOpen?: boolean;
  /**
   * Drop the level's name below `md`. The composer asks for this while the
   * toolbar carries a stop-recording control, where a name capped at
   * `max-w-20` truncates to `A…` instead of naming the level. The mark, the
   * chevron and the accessible name stay, and the name returns at `md`.
   */
  readonly markOnly?: boolean;
}

const THINKING_LIST_LABEL = "Thinking";

/**
 * The thinking control in the composer toolbar.
 *
 * It is a sibling of the model control, and deliberately quieter: one mark and
 * the level's name. Auto sends no effort at all, Off sends `none`, and a named
 * level sends that effort. The list only contains choices the selected model
 * published; a model with no reasoning metadata draws no control.
 *
 * The list opens upward from the composer, takes arrow keys, Home and End, and
 * closes on Escape or Tab. Choosing a row is immediate because the preference
 * is local; the request reads it when the next turn is dispatched.
 */
export function M1ThinkingPicker({
  reasoning,
  choice,
  disabled = false,
  disabledReason,
  onSelect,
  defaultOpen = false,
  markOnly = false
}: M1ThinkingPickerProps) {
  const options = thinkingOptions(reasoning);
  const current = normalizeThinkingChoice(choice, reasoning);
  const selectedIndex = options.findIndex((option) => option.value === current);
  const [open, setOpen] = useState(defaultOpen);
  const { mounted, exiting } = useM1Presence(open, 120);
  const [activeIndex, setActiveIndex] = useState(Math.max(0, selectedIndex));
  const [panelLeft, setPanelLeft] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listId = useId();
  const label = thinkingLabel(current, reasoning);

  // The list is not modal, so a pointer outside it closes it. Keeping the
  // trigger inside `rootRef` means its own click reaches the toggle first.
  useEffect(() => {
    if (!open || typeof document === "undefined") return;

    function closeOnOutsidePointer(event: PointerEvent): void {
      if (rootRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    }

    document.addEventListener("pointerdown", closeOnOutsidePointer);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePointer);
  }, [open]);

  // Move focus onto the current row when the list opens and as the arrow keys
  // move it. A pointer click lands on the row it already chose.
  useEffect(() => {
    if (!open) return;
    optionRefs.current[activeIndex]?.focus();
  }, [activeIndex, open]);

  // The form is the containing block, so the list floats above the whole
  // composer rather than covering the field. Align its left edge with the
  // trigger and clamp it so a narrow composer keeps the list on screen.
  useLayoutEffect(() => {
    if (!open || typeof document === "undefined") return;

    function placeList(): void {
      const trigger = triggerRef.current;
      const form = trigger?.closest("form");
      if (!trigger || !form) return;

      const triggerRect = trigger.getBoundingClientRect();
      const formRect = form.getBoundingClientRect();
      const listWidth = panelRef.current?.getBoundingClientRect().width ?? formRect.width;
      const offset = triggerRect.left - formRect.left;
      setPanelLeft(Math.max(0, Math.min(offset, formRect.width - listWidth)));
    }

    placeList();
    window.addEventListener("resize", placeList);
    return () => window.removeEventListener("resize", placeList);
  }, [open]);

  // An exiting list is a ghost: `inert` keeps Tab, Enter and the accessibility
  // tree out of a panel that is only still on screen to play its close frame.
  // React 18 does not type the attribute, so it is set on the node.
  useEffect(() => {
    const panel = panelRef.current;
    if (panel === null) return;
    if (open) {
      panel.removeAttribute("inert");
      return;
    }
    panel.setAttribute("inert", "");
    if (typeof document === "undefined") return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && panel.contains(active)) active.blur();
  }, [mounted, open]);

  function close(): void {
    setOpen(false);
    triggerRef.current?.focus();
  }

  function openChanged(next: boolean): void {
    if (!next) {
      setOpen(false);
      return;
    }
    setActiveIndex(Math.max(0, selectedIndex));
    setOpen(true);
  }

  function choose(next: M1ThinkingChoice): void {
    if (!open) return;
    if (next === current) {
      close();
      return;
    }
    onSelect(next);
    close();
  }

  function onListKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (!open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }

    if (event.key === "Tab") {
      setOpen(false);
      return;
    }

    if (options.length === 0) return;
    if (
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }

    event.preventDefault();
    setActiveIndex((index) => {
      if (event.key === "Home") return 0;
      if (event.key === "End") return options.length - 1;
      if (event.key === "ArrowDown") return (index + 1) % options.length;
      return (index - 1 + options.length) % options.length;
    });
  }

  // One option is not a choice. A model that always reasons and publishes no
  // tiers gets no control; the pending line still says that it is thinking.
  if (options.length <= 1) return null;

  return (
    <div
      ref={rootRef}
      data-testid="m1-thinking-picker"
      // Same geometry as the model control: a 44px target for a coarse pointer,
      // the 28px quiet control for a fine one, and a floor that lets the label
      // truncate before the toolbar wraps.
      className="inline-flex h-11 min-w-11 shrink items-center [@media(pointer:fine)]:h-7 [@media(pointer:fine)]:[@media(max-width:767px)]:min-w-6"
    >
      <button
        ref={triggerRef}
        type="button"
        data-testid="m1-thinking-picker-trigger"
        aria-label={`Thinking: ${label}. Change thinking level.`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        title={disabled && disabledReason !== undefined ? disabledReason : `Thinking: ${label}`}
        disabled={disabled}
        onClick={() => openChanged(!open)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          if (!open) openChanged(true);
          setActiveIndex(event.key === "ArrowDown" ? 0 : options.length - 1);
        }}
        className="relative inline-flex h-full min-w-11 items-center gap-1 rounded-m1-sm bg-transparent px-1 text-m1-sm font-medium text-m1-ink-3 transition-[background-color,color,transform] duration-120 ease-m1-out hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface disabled:cursor-not-allowed disabled:text-m1-disabled-ink [@media(pointer:fine)]:min-w-6 [@media(pointer:fine)]:after:absolute [@media(pointer:fine)]:after:inset-x-0 [@media(pointer:fine)]:after:-inset-y-2 [@media(pointer:fine)]:after:content-[''] active:scale-[0.98] md:pr-1.5"
      >
        <Brain className="h-3.5 w-3.5 shrink-0" aria-hidden="true" strokeWidth={1.75} />
        {/*
         * Keep the level's name next to the mark on every width. A brain on
         * its own reads as decoration, not a control the reader can change;
         * the phone toolbar has room for the short level and one chevron.
         * While the row is shared with a stop-recording control it has no room,
         * so the caller drops the name rather than let it truncate to `A…`.
         */}
        <span
          data-testid="m1-thinking-name"
          className={cn("min-w-0 max-w-20 truncate", markOnly && "hidden md:block")}
        >
          {label}
        </span>
        <ChevronDown
          className={cn(
            "h-3 w-3 shrink-0 transition-transform duration-120 ease-m1-out",
            open && "rotate-180"
          )}
          aria-hidden="true"
        />
      </button>

      {mounted ? (
        <div
          ref={panelRef}
          className="absolute bottom-full z-30 w-[12rem] max-w-full pb-2"
          style={{ left: panelLeft }}
        >
          <div
            data-testid="m1-thinking-list"
            className={cn(
              "m1-scroll max-h-[min(20rem,50dvh)] overflow-y-auto overscroll-contain rounded-m1-md border border-m1-line-strong bg-m1-surface p-2 origin-bottom-left",
              open &&
                "animate-in fade-in-0 zoom-in-95 duration-180 ease-m1-out motion-reduce:animate-none",
              exiting &&
                "animate-out fade-out-0 zoom-out-95 fill-mode-forwards duration-120 ease-m1-out motion-reduce:animate-none pointer-events-none"
            )}
            onKeyDown={onListKeyDown}
          >
            <div
              id={listId}
              role="listbox"
              aria-label={THINKING_LIST_LABEL}
              className="flex flex-col gap-1"
            >
              {options.map((option, index) => {
                const selected = option.value === current;
                return (
                  <button
                    key={option.value}
                    ref={(node) => {
                      optionRefs.current[index] = node;
                    }}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    tabIndex={open && index === activeIndex ? 0 : -1}
                    data-testid="m1-thinking-option"
                    onClick={() => choose(option.value)}
                    onFocus={() => setActiveIndex(index)}
                    className={cn(
                      "flex min-h-11 w-full items-center gap-2 rounded-m1-xs px-2 py-1.5 text-left transition-colors duration-120 ease-m1-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-m1-signal-text [@media(hover:hover)]:min-h-8",
                      selected ? "bg-m1-surface-2" : "hover:bg-m1-surface-2"
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate text-m1-sm font-medium leading-5 text-m1-ink">
                      {option.label}
                    </span>
                    <Check
                      aria-hidden="true"
                      className={cn(
                        "h-3.5 w-3.5 shrink-0 text-m1-signal-text",
                        selected ? "opacity-100" : "opacity-0"
                      )}
                    />
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
