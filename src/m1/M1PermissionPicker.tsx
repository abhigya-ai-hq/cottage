import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, Shield } from "lucide-react";
import { cn } from "@/utils/utils";
import { useM1Presence } from "./motion/useM1Presence";
import {
  PERMISSION_MODE_LABELS,
  PERMISSION_MODE_OPTIONS,
  type PermissionMode
} from "./permissionMode";

export interface M1PermissionPickerProps {
  /** The conversation's live approval mode. */
  readonly mode: PermissionMode;
  /** Saves a mode; rejects when it could not be saved. */
  readonly onSelect: (mode: PermissionMode) => Promise<void>;
  /** The device shell preference; absent hides the switch row. */
  readonly shellEnabled?: boolean;
  /** Persists the shell preference; rejects when it could not be saved. */
  readonly onToggleShell?: (enabled: boolean) => Promise<void>;
  /** Fixture seam: open the popover on first render. */
  readonly defaultOpen?: boolean;
  /** Tray sits below the composer; its menu opens upward from the console. */
  readonly variant?: "toolbar" | "tray";
}

const LIST_LABEL = "Approval mode";

/**
 * The approval-mode pill in the composer toolbar.
 *
 * One trigger opens a short popover with the three single-select modes and,
 * when this host can run sandboxed shell commands, the live shell switch.
 * Selecting a mode saves it and closes on success; a failed save keeps the
 * old mode selected, leaves the popover open, and says so in one line. The
 * switch updates in place and reverts with the same one-line failure.
 */
export function M1PermissionPicker({
  mode,
  onSelect,
  shellEnabled,
  onToggleShell,
  defaultOpen = false,
  variant = "toolbar"
}: M1PermissionPickerProps) {
  const tray = variant === "tray";
  const selectedIndex = Math.max(
    0,
    PERMISSION_MODE_OPTIONS.findIndex((option) => option.value === mode)
  );
  const [open, setOpen] = useState(defaultOpen);
  const { mounted, exiting } = useM1Presence(open, 120);
  const [activeIndex, setActiveIndex] = useState(selectedIndex);
  const [panelLeft, setPanelLeft] = useState(0);
  const [pending, setPending] = useState(false);
  const [shellPending, setShellPending] = useState(false);
  const [shellValue, setShellValue] = useState(shellEnabled ?? false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const switchRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const hasShell = onToggleShell !== undefined;

  useEffect(() => {
    if (shellEnabled !== undefined) setShellValue(shellEnabled);
  }, [shellEnabled]);

  // A pointer outside closes the popover. The trigger sits inside `rootRef`,
  // so its own click reaches the toggle first.
  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    function closeOnOutsidePointer(event: PointerEvent): void {
      if (rootRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    }
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePointer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    optionRefs.current[activeIndex]?.focus();
  }, [activeIndex, open]);

  useLayoutEffect(() => {
    if (!open || typeof document === "undefined" || typeof window === "undefined") return;
    function placePanel(): void {
      const trigger = triggerRef.current;
      if (!trigger) return;
      if (tray) {
        const anchor = trigger.closest<HTMLElement>(
          '[data-testid="m1-start-console"], [data-testid="m1-thread-console"]'
        );
        if (!anchor) return;
        const anchorRect = anchor.getBoundingClientRect();
        const triggerRect = trigger.getBoundingClientRect();
        const panelWidth = panelRef.current?.getBoundingClientRect().width ?? 0;
        const maxLeft = window.innerWidth - panelWidth - 8 - anchorRect.left;
        const next = Math.max(0, Math.min(triggerRect.left - anchorRect.left, maxLeft));
        setPanelLeft(Math.round(next));
        return;
      }
      const form = trigger.closest("form");
      if (!form) return;
      const triggerRect = trigger.getBoundingClientRect();
      const formRect = form.getBoundingClientRect();
      const panelWidth = panelRef.current?.getBoundingClientRect().width ?? formRect.width;
      const offset = triggerRect.left - formRect.left;
      setPanelLeft(Math.max(0, Math.min(offset, formRect.width - panelWidth)));
    }
    placePanel();
    window.addEventListener("resize", placePanel);
    return () => window.removeEventListener("resize", placePanel);
  }, [mounted, open, tray]);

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
    setError(null);
    triggerRef.current?.focus();
  }

  function openChanged(next: boolean): void {
    if (!next) {
      setOpen(false);
      setError(null);
      return;
    }
    setError(null);
    setActiveIndex(selectedIndex);
    setOpen(true);
  }

  async function choose(next: PermissionMode): Promise<void> {
    if (!open || pending) return;
    if (next === mode) {
      close();
      return;
    }
    setPending(true);
    setError(null);
    try {
      await onSelect(next);
      setPending(false);
      close();
    } catch {
      setPending(false);
      setError("Couldn't save approval mode.");
    }
  }

  async function toggleShell(): Promise<void> {
    if (!open || shellPending || onToggleShell === undefined) return;
    const previous = shellValue;
    const next = !previous;
    setShellPending(true);
    setError(null);
    setShellValue(next);
    try {
      await onToggleShell(next);
      setShellPending(false);
    } catch {
      setShellPending(false);
      setShellValue(previous);
      setError("Couldn't save shell commands.");
    }
  }

  function onPanelKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (!open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "Tab") {
      const target = event.target as HTMLElement | null;
      const onSwitch = hasShell && switchRef.current !== null && target === switchRef.current;
      if (hasShell && !event.shiftKey && target !== switchRef.current) {
        event.preventDefault();
        switchRef.current?.focus();
        return;
      }
      if (hasShell && event.shiftKey && onSwitch) {
        event.preventDefault();
        optionRefs.current[activeIndex]?.focus();
        return;
      }
      setOpen(false);
      return;
    }
    if (
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (hasShell && switchRef.current !== null && target === switchRef.current) {
      // From the switch, arrows return to the mode options.
      event.preventDefault();
      setActiveIndex(event.key === "ArrowUp" || event.key === "End" ? 2 : 0);
      return;
    }
    event.preventDefault();
    setActiveIndex((index) => {
      if (event.key === "Home") return 0;
      if (event.key === "End") return 2;
      if (event.key === "ArrowDown") return (index + 1) % 3;
      return (index - 1 + 3) % 3;
    });
  }

  return (
    <div
      ref={rootRef}
      data-testid="m1-permission-picker"
      data-variant={variant}
      className={
        tray
          ? "flex shrink-0 items-center"
          : "inline-flex h-11 min-w-11 shrink-0 items-center [@media(pointer:fine)]:h-7 [@media(pointer:fine)]:[@media(max-width:767px)]:min-w-6"
      }
    >
      <button
        ref={triggerRef}
        type="button"
        data-testid="m1-permission-picker-trigger"
        aria-label={`Approval mode: ${PERMISSION_MODE_LABELS[mode]}. Change approval mode.`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        title={`Approval mode: ${PERMISSION_MODE_LABELS[mode]}`}
        onClick={() => openChanged(!open)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          if (!open) openChanged(true);
          setActiveIndex(event.key === "ArrowDown" ? 0 : 2);
        }}
        className={cn(
          tray
            ? "m1-press relative inline-flex h-11 min-w-0 items-center gap-2 rounded-m1-sm px-2.5 text-m1-xs font-semibold text-m1-ink-2 transition-colors duration-120 ease-m1-out hover:bg-m1-surface hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface-2 md:h-8"
            : "relative inline-flex h-full min-w-11 items-center gap-1 rounded-m1-sm bg-transparent px-1 text-m1-sm font-medium text-m1-ink-3 transition-[background-color,color,transform] duration-120 ease-m1-out hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface active:scale-[0.98] [@media(pointer:fine)]:min-w-6 [@media(pointer:fine)]:after:absolute [@media(pointer:fine)]:after:inset-x-0 [@media(pointer:fine)]:after:-inset-y-2 [@media(pointer:fine)]:after:content-['']",
          tray && open && "bg-m1-surface text-m1-ink"
        )}
      >
        <Shield
          className={cn("shrink-0", tray ? "h-4 w-4" : "h-3.5 w-3.5")}
          aria-hidden="true"
          strokeWidth={tray ? 1.5 : 1.75}
        />
        <span
          data-testid="m1-permission-label"
          className={cn(
            "min-w-0 truncate",
            tray ? "leading-4" : "[@media(max-width:399px)]:hidden"
          )}
        >
          {PERMISSION_MODE_LABELS[mode]}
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
          className={cn(
            "absolute bottom-full z-30 max-w-full pb-2",
            tray ? "w-[min(21rem,calc(100vw-2rem))]" : "w-[21rem]"
          )}
          style={{ left: panelLeft }}
        >
          <div
            data-testid="m1-permission-panel"
            className={cn(
              "m1-scroll flex max-h-[min(24rem,60dvh)] flex-col gap-1 overflow-y-auto overscroll-contain rounded-m1-md border border-m1-line-strong bg-m1-surface p-2 shadow-m1-pop dark:shadow-none origin-bottom-left",
              open &&
                "animate-in fade-in-0 zoom-in-95 duration-180 ease-m1-out motion-reduce:animate-none",
              exiting &&
                "animate-out fade-out-0 zoom-out-95 fill-mode-forwards duration-120 ease-m1-out motion-reduce:animate-none pointer-events-none"
            )}
            onKeyDown={onPanelKeyDown}
          >
            <div id={listId} role="listbox" aria-label={LIST_LABEL} className="flex flex-col gap-1">
              {PERMISSION_MODE_OPTIONS.map((option, index) => {
                const selected = option.value === mode;
                return (
                  <button
                    key={option.value}
                    ref={(node) => {
                      optionRefs.current[index] = node;
                    }}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    aria-checked={selected}
                    tabIndex={open && index === activeIndex ? 0 : -1}
                    data-testid={`m1-permission-option-${option.value}`}
                    disabled={pending}
                    onClick={() => void choose(option.value)}
                    onFocus={() => setActiveIndex(index)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-m1-xs px-2 py-1.5 text-left transition-colors duration-120 ease-m1-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-m1-signal-text disabled:cursor-wait",
                      selected ? "bg-m1-surface-2" : "hover:bg-m1-surface-2"
                    )}
                  >
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="text-m1-sm font-semibold leading-5 text-m1-ink">
                        {option.label}
                      </span>
                      <span className="text-m1-2xs leading-4 text-m1-ink-3">
                        {option.description}
                      </span>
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

            {hasShell ? (
              <>
                <div className="border-t border-m1-line" role="separator" />
                <button
                  ref={switchRef}
                  type="button"
                  role="switch"
                  aria-checked={shellValue}
                  aria-label="Shell commands"
                  aria-busy={shellPending || undefined}
                  data-testid="m1-permission-shell-switch"
                  disabled={shellPending}
                  onClick={() => void toggleShell()}
                  onKeyDown={(event) => {
                    if (event.key === " " || event.key === "Enter") {
                      event.preventDefault();
                      void toggleShell();
                    }
                  }}
                  className="flex w-full items-center justify-between gap-3 rounded-m1-xs px-2 py-1.5 text-left transition-colors duration-120 ease-m1-out hover:bg-m1-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-m1-signal-text disabled:cursor-wait [@media(hover:none)]:min-h-11"
                >
                  <span className="text-m1-sm font-medium leading-5 text-m1-ink">
                    Shell commands
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors duration-120 ease-m1-out",
                      shellValue ? "bg-m1-signal" : "border border-m1-line-strong bg-m1-surface-2"
                    )}
                  >
                    <span
                      className={cn(
                        "block h-4 w-4 rounded-full transition-transform duration-120 ease-m1-out",
                        shellValue ? "translate-x-4 bg-m1-on-signal" : "bg-m1-ink-3"
                      )}
                    />
                  </span>
                </button>
              </>
            ) : null}

            {error === null ? null : (
              <p
                role="alert"
                data-testid="m1-permission-error"
                className="px-2 pt-1 text-m1-sm leading-5 text-m1-danger"
              >
                {error}
              </p>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
