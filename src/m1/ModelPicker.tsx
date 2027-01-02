import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, Lock, Sparkles } from "lucide-react";
import { cn } from "@/utils/utils";
import { useM1Presence } from "./motion/useM1Presence";
import {
  formatContextWindow,
  modelFor,
  type M1Model,
  type M1ModelListState,
  type M1ModelReasoning
} from "./models";
import { normalizeThinkingChoice, thinkingOptions, type M1ThinkingChoice } from "./thinking";
import type { BillingModelPolicyEntry } from "@/ports/billing";
import { MODEL_TIER_RANK, type ModelTier } from "./plan/modelPolicy";

export interface M1ModelPickerProps {
  /** The models the catalog last offered, or the one-model fallback. */
  readonly models: readonly M1Model[];
  /** The model this conversation uses, or the one a new conversation will use. */
  readonly model: string;
  readonly state: M1ModelListState;
  readonly disabled?: boolean;
  /** Why the trigger is disabled, shown as its title. */
  readonly disabledReason?: string;
  /** Resolves once the choice is saved; rejects when it is not. */
  readonly onSelect: (modelId: string) => Promise<void>;
  /**
   * Asks the shell to fetch the catalog. Called when the list opens and by the
   * retry action. `force` refetches a list that is already loaded.
   */
  readonly onRequestModels?: (force?: boolean) => void;
  /** Fixture seam: open the list on first render, for stories and tests. */
  readonly defaultOpen?: boolean;
  /**
   * Narrow the name-to-chevron gap and the right padding below `md`. The
   * composer asks for this while a fifth action shares the phone row: the
   * longest short name a build knows (`DeepSeek`) needs two more pixels than
   * the default trigger allows at 390. Above `md` the trigger is unchanged.
   */
  readonly compact?: boolean;
  /**
   * The selected model's reasoning contract. Below 400px, where the phone row
   * has no room for a separate thinking trigger, the list carries the level
   * instead, so the second choice a send makes is never lost.
   */
  readonly reasoning?: M1ModelReasoning | null;
  /** The stored thinking level, to mark the row the next turn will use. */
  readonly thinking?: M1ThinkingChoice;
  /** Saves the level chosen in the list. Absent leaves the section out. */
  readonly onSelectThinking?: (choice: M1ThinkingChoice) => void;
  /** Opens the Plan page. Absent leaves the footer link out. */
  readonly onOpenPlans?: (trigger?: HTMLButtonElement | null) => void;
  /** Quiet inline note for Pro-only models; absent leaves the list unchanged. */
  readonly proModelHint?: string | null;
  /** Quiet inline note for Max-only models; derived when policy rows are locked. */
  readonly maxModelHint?: string | null;
  /**
   * Server-owned model policy. When supplied, rows absent from it are hidden
   * and rows above the account tier stay visible as inert upsell rows.
   */
  readonly modelPolicy?: readonly BillingModelPolicyEntry[] | null;
  /** Effective access tier used with `modelPolicy`. Defaults to free when a policy is given. */
  readonly modelTier?: ModelTier;
  /** Non-blocking notice while the plan/model policy is loading or unavailable. */
  readonly policyNotice?: string | null;
}

const MODEL_LIST_LABEL = "Model";

function stateNote(state: M1ModelListState, models: readonly M1Model[]): string | null {
  if (state === "loading") return "Loading models…";
  if (state === "fallback") {
    if (models.length > 1) {
      return "Couldn't refresh the model list. Showing the last list Cottage loaded.";
    }
    const name = models[0]?.name ?? "the default model";
    return `The model list couldn't be loaded. Cottage will use ${name}.`;
  }
  return null;
}

/**
 * The model control in the composer toolbar: a quiet trigger and a compact
 * list of the models the router currently serves.
 *
 * The trigger is a short name from 360px up, below which the row is too tight
 * for it and a single mark stands in. The list gives each model one
 * line — its name, context window and experimental mark — because the choice is
 * the only thing the control is for. Longer descriptions live with the product,
 * not in a toolbar popover. Below 400px, where the row has no room for a second
 * trigger, the list also carries the thinking level.
 *
 * The list opens upward from the composer, takes arrow keys, Home and End, and
 * closes on Escape or Tab. A selection is saved before the list closes. A
 * failed save keeps it open and says so, so the row under the pointer is never
 * mistaken for a choice the next send will use.
 */
export function M1ModelPicker({
  models,
  model,
  state,
  disabled = false,
  disabledReason,
  onSelect,
  onRequestModels,
  defaultOpen = false,
  compact = false,
  reasoning = null,
  thinking = "default",
  onSelectThinking,
  onOpenPlans,
  proModelHint,
  maxModelHint,
  modelPolicy,
  modelTier = "free",
  policyNotice = null
}: M1ModelPickerProps) {
  const [open, setOpen] = useState(defaultOpen);
  const { mounted, exiting } = useM1Presence(open, 120);
  const [pending, setPending] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [panelLeft, setPanelLeft] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listId = useId();
  const thinkingHeadingId = useId();
  const policyById =
    modelPolicy === undefined || modelPolicy === null
      ? null
      : new Map(modelPolicy.map((entry) => [entry.id, entry]));
  const rows = models
    .filter((entry) => policyById === null || policyById.has(entry.id))
    .map((entry) => {
      const policyEntry = policyById?.get(entry.id);
      const name = policyEntry?.name ?? entry.name;
      const locked =
        policyEntry !== undefined &&
        MODEL_TIER_RANK[policyEntry.minPlan] > MODEL_TIER_RANK[modelTier];
      return {
        entry: {
          ...entry,
          name,
          shortName: name === entry.name ? entry.shortName : (name.split(/\s+/)[0] ?? name)
        },
        locked,
        minPlan: policyEntry?.minPlan ?? null
      };
    });
  const lockedTier = (plan: BillingModelPolicyEntry["minPlan"]): string =>
    plan === "max" ? "Max" : plan === "pro" ? "Pro" : "Free";
  const hasLockedPro = rows.some((row) => row.locked && row.minPlan === "pro");
  const hasLockedMax = rows.some((row) => row.locked && row.minPlan === "max");
  const resolvedProHint =
    proModelHint === undefined
      ? modelPolicy === undefined || modelPolicy === null
        ? null
        : hasLockedPro
          ? "Pro models come with Pro"
          : null
      : proModelHint;
  const resolvedMaxHint =
    maxModelHint === undefined
      ? modelPolicy === undefined || modelPolicy === null
        ? null
        : hasLockedMax
          ? "Max models come with Max"
          : null
      : maxModelHint;
  const currentEntry = rows.find((row) => row.entry.id === model)?.entry;
  const current = currentEntry ?? modelFor(models, model);
  const currentListed = rows.some((row) => row.entry.id === model);
  const selectedIndex = rows.findIndex((row) => row.entry.id === model);
  // Only a loaded catalog can say the router does not list this model. Before
  // that, the one-entry fallback is all this client knows, not a refusal.
  const modelMissing = state === "ready" && !currentListed;
  const note = stateNote(state, models);
  // Below 400px the phone row has no room for a separate thinking trigger, so
  // the level folds into this list. The section is only built where a level
  // exists to choose and the caller can save it; it draws below 400px, and the
  // separate trigger keeps the choice from 400px up.
  const thinkingChoices = onSelectThinking === undefined ? [] : thinkingOptions(reasoning);
  const currentThinking = normalizeThinkingChoice(thinking, reasoning);

  // The list is not modal, so a pointer outside it closes it. Keeping the
  // trigger inside `rootRef` means its own click reaches the toggle first.
  useEffect(() => {
    if (!open || typeof document === "undefined") return;

    function closeOnOutsidePointer(event: PointerEvent): void {
      if (rootRef.current?.contains(event.target as Node)) return;
      setNotice(null);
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

  function openChanged(next: boolean): void {
    if (!next) {
      setNotice(null);
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    setNotice(null);
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0);
    setOpen(true);
    onRequestModels?.();
  }

  async function choose(modelId: string): Promise<void> {
    if (!open || pending !== null) return;
    const row = rows.find((candidate) => candidate.entry.id === modelId);
    if (row === undefined || row.locked) return;
    if (modelId === model) {
      openChanged(false);
      return;
    }

    setPending(modelId);
    setNotice(null);
    try {
      await onSelect(modelId);
      setOpen(false);
      triggerRef.current?.focus();
    } catch {
      setNotice("Couldn't switch models. The conversation still uses the previous one.");
    } finally {
      setPending(null);
    }
  }

  function chooseThinking(choice: M1ThinkingChoice): void {
    if (!open) return;
    onSelectThinking?.(choice);
    openChanged(false);
  }

  function onListKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (!open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      openChanged(false);
      return;
    }

    if (event.key === "Tab") {
      // The panel now holds two groups, so Tab walks them instead of closing on
      // the first press. Only stepping out of the panel closes it.
      const buttons = Array.from(
        event.currentTarget.querySelectorAll<HTMLElement>("button:not([disabled])")
      );
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      const target = event.target as HTMLElement;
      if ((!event.shiftKey && target === last) || (event.shiftKey && target === first)) {
        setNotice(null);
        setOpen(false);
      }
      return;
    }

    if (rows.length === 0) return;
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
      if (event.key === "End") return rows.length - 1;
      if (event.key === "ArrowDown") return (index + 1) % rows.length;
      return (index - 1 + rows.length) % rows.length;
    });
  }

  return (
    <div
      ref={rootRef}
      data-testid="m1-model-picker"
      // The box keeps a 44px target where the pointer is coarse; a fine pointer
      // gets the 28px visual box the other quiet toolbar controls use. Its
      // floor mirrors the trigger exactly — 44px coarse, 24px fine below `md`,
      // and 5.5rem from `md` — so it can shrink to the mark but no further, and
      // its min-content contribution stays the floor rather than the visible
      // name. In the below-370 band, where the toolbar may wrap, that floor is
      // the picker's real cost. The name inside truncates first — the list
      // always carries it in full.
      className="inline-flex h-11 min-w-11 shrink items-center [@media(pointer:fine)]:h-7 [@media(pointer:fine)]:[@media(max-width:767px)]:min-w-6 md:min-w-[5.5rem]"
    >
      <button
        ref={triggerRef}
        type="button"
        data-testid="m1-model-picker-trigger"
        aria-label={`Model: ${current.name}. Change model.`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-busy={state === "loading"}
        title={disabled && disabledReason !== undefined ? disabledReason : `Model: ${current.name}`}
        disabled={disabled}
        onClick={() => openChanged(!open)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          if (!open) openChanged(true);
          setActiveIndex(event.key === "ArrowDown" ? 0 : rows.length - 1);
        }}
        className={cn(
          "relative inline-flex h-full min-w-11 items-center gap-1 rounded-m1-sm bg-transparent px-1 text-m1-sm font-medium text-m1-ink-3 transition-[background-color,color,transform] duration-120 ease-m1-out hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface disabled:cursor-not-allowed disabled:text-m1-disabled-ink [@media(pointer:fine)]:min-w-6 [@media(pointer:fine)]:after:absolute [@media(pointer:fine)]:after:inset-x-0 [@media(pointer:fine)]:after:-inset-y-2 [@media(pointer:fine)]:after:content-[''] active:scale-[0.98] md:pl-1 md:pr-1.5",
          compact && "[@media(max-width:767px)]:gap-0.5 [@media(max-width:767px)]:pr-0.5"
        )}
      >
        <Sparkles
          data-testid="m1-model-mark"
          className={cn(
            "h-3.5 w-3.5 shrink-0",
            // The mark stands in only below 360px, where the row is too tight
            // for the name; from there up the short name identifies the control.
            "[@media(min-width:360px)_and_(max-width:767px)]:hidden"
          )}
          aria-hidden="true"
        />
        <span
          data-testid="m1-model-short-name"
          className="m1-model-short min-w-0 max-w-20 truncate md:hidden"
        >
          {current.shortName}
        </span>
        <span className="hidden min-w-0 truncate md:inline">{current.name}</span>
        <ChevronDown
          className={cn(
            "m1-model-short h-3 w-3 shrink-0 transition-transform duration-120 ease-m1-out",
            open && "rotate-180"
          )}
          aria-hidden="true"
        />
      </button>

      {mounted ? (
        <div
          ref={panelRef}
          // Grow to fit the longest model name and its descriptor, up to the
          // composer's width. A fixed 18rem list forced every row's name into
          // an ellipsis while the repeated descriptor kept its full width.
          className="absolute bottom-full z-30 w-max min-w-[18rem] max-w-full pb-2"
          style={{ left: panelLeft }}
        >
          <div
            data-testid="m1-model-list"
            // The list scrolls on its own so a long catalog never runs past
            // half the viewport or lifts the composer off the bottom edge.
            className={cn(
              "m1-scroll max-h-[min(20rem,50dvh)] overflow-y-auto overscroll-contain rounded-m1-md border border-m1-line-strong bg-m1-surface p-2 origin-bottom-left",
              open &&
                "animate-in fade-in-0 zoom-in-95 duration-180 ease-m1-out motion-reduce:animate-none",
              exiting &&
                "animate-out fade-out-0 zoom-out-95 fill-mode-forwards duration-120 ease-m1-out motion-reduce:animate-none pointer-events-none"
            )}
            onKeyDown={onListKeyDown}
          >
            {note === null ? null : (
              <p
                role={state === "fallback" ? "alert" : "status"}
                className="max-w-[18rem] px-2 py-1 text-m1-sm font-normal leading-5 text-m1-ink-2"
              >
                {note}
                {state === "fallback" && onRequestModels !== undefined ? (
                  <>
                    {" "}
                    <button
                      type="button"
                      onClick={() => onRequestModels(true)}
                      className="relative inline-flex min-h-7 items-center rounded-m1-xs px-1 text-m1-sm font-medium leading-4 text-m1-signal-text transition-colors duration-120 ease-m1-out after:absolute after:-inset-x-1 after:-inset-y-2 after:content-[''] hover:underline hover:underline-offset-[3px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text"
                    >
                      Try again
                    </button>
                  </>
                ) : null}
              </p>
            )}

            {modelMissing ? (
              <p
                role="note"
                className="max-w-[18rem] px-2 py-1 text-m1-sm font-normal leading-5 text-m1-ink-2"
              >
                This chat uses a model that isn't available right now.
              </p>
            ) : null}

            {policyNotice === null || policyNotice === "" ? null : (
              <p
                role="status"
                data-testid="m1-model-policy-notice"
                className="max-w-[18rem] px-2 py-1 text-m1-sm font-normal leading-5 text-m1-ink-2"
              >
                {policyNotice}
              </p>
            )}

            {pending === null ? null : (
              <p
                role="status"
                className="max-w-[18rem] px-2 py-1 text-m1-sm font-normal leading-5 text-m1-ink-2"
              >
                Switching model…
              </p>
            )}

            {notice === null ? null : (
              <p
                role="alert"
                className="max-w-[18rem] px-2 py-1 text-m1-sm font-normal leading-5 text-m1-danger"
              >
                {notice}
              </p>
            )}

            <div
              id={listId}
              role="listbox"
              aria-label={MODEL_LIST_LABEL}
              aria-busy={state === "loading" || pending !== null}
              className="flex flex-col gap-1"
            >
              {rows.map(({ entry, locked, minPlan }, index) => {
                const selected = entry.id === model;
                const lockLabel = minPlan === null ? "" : lockedTier(minPlan);
                const lockHint = locked
                  ? minPlan === "max"
                    ? "Max models come with Max"
                    : "Pro models come with Pro"
                  : undefined;
                return (
                  <button
                    key={entry.id}
                    ref={(node) => {
                      optionRefs.current[index] = node;
                    }}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    aria-disabled={pending !== null || locked}
                    data-locked={locked ? "true" : undefined}
                    tabIndex={open && index === activeIndex ? 0 : -1}
                    title={lockHint ?? entry.name}
                    data-testid="m1-model-option"
                    onClick={() => {
                      if (locked) return;
                      void choose(entry.id);
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" && event.key !== " ") return;
                      event.preventDefault();
                      if (!locked) void choose(entry.id);
                    }}
                    onFocus={() => setActiveIndex(index)}
                    className={cn(
                      "flex min-h-11 w-full items-center gap-2 rounded-m1-xs px-2 py-1.5 text-left transition-colors duration-120 ease-m1-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-m1-signal-text [@media(hover:hover)]:min-h-8",
                      selected ? "bg-m1-surface-2" : "hover:bg-m1-surface-2",
                      (pending !== null || locked) && "cursor-default",
                      locked && "text-m1-ink-3 hover:bg-transparent"
                    )}
                  >
                    <span className="flex shrink-0 flex-col">
                      <span
                        className={cn(
                          "text-m1-sm font-medium leading-5",
                          locked ? "text-m1-ink-3" : "text-m1-ink"
                        )}
                      >
                        {entry.name === entry.id ? "Unavailable model" : entry.name}
                      </span>
                      {entry.experimental ? (
                        <span className="text-m1-2xs font-medium uppercase leading-4 text-m1-ink-3">
                          Experimental
                        </span>
                      ) : null}
                    </span>
                    <span className="m1-tabular min-w-0 truncate text-m1-2xs leading-4 text-m1-ink-3">
                      {formatContextWindow(entry.contextWindow)}
                    </span>
                    {locked ? (
                      <span
                        data-testid="m1-model-lock"
                        className="ml-auto flex shrink-0 items-center gap-1 text-m1-2xs font-medium leading-4 text-m1-ink-3"
                      >
                        <Lock aria-hidden="true" className="h-3 w-3" />
                        {lockLabel}
                      </span>
                    ) : null}
                    <Check
                      aria-hidden="true"
                      className={cn(
                        "h-3.5 w-3.5 shrink-0 text-m1-signal-text",
                        !locked && selected ? "opacity-100" : "opacity-0"
                      )}
                    />
                  </button>
                );
              })}
            </div>

            {resolvedProHint === null || resolvedProHint === "" ? null : (
              <p
                role="note"
                data-testid="m1-model-hint"
                className="max-w-[18rem] px-2 py-1 text-m1-sm font-normal leading-5 text-m1-ink-2"
              >
                {resolvedProHint}
              </p>
            )}
            {resolvedMaxHint === null || resolvedMaxHint === "" ? null : (
              <p
                role="note"
                data-testid="m1-model-max-hint"
                className="max-w-[18rem] px-2 py-1 text-m1-sm font-normal leading-5 text-m1-ink-2"
              >
                {resolvedMaxHint}
              </p>
            )}

            {onOpenPlans === undefined ? null : (
              <div className="border-t border-m1-line pt-2">
                <button
                  type="button"
                  data-testid="m1-model-plans"
                  onClick={() => {
                    openChanged(false);
                    onOpenPlans(triggerRef.current);
                  }}
                  className="flex min-h-11 w-full items-center justify-between gap-2 rounded-m1-xs px-2 py-1 text-left text-m1-sm font-medium text-m1-ink-2 transition-colors duration-120 ease-m1-out hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-m1-signal-text md:min-h-8"
                >
                  <span className="min-w-0 truncate">Compare plans</span>
                  <span className="shrink-0 text-m1-signal-text">View plans</span>
                </button>
              </div>
            )}

            {thinkingChoices.length <= 1 ? null : (
              // The folded thinking choice: the same rows the separate trigger
              // offers, in the same sheet, so a 360px phone keeps both choices
              // a send carries. It draws below 400px only.
              <div
                data-testid="m1-model-thinking"
                className="hidden flex-col gap-1 border-t border-m1-line pt-2 [@media(max-width:399px)]:flex"
              >
                <p
                  id={thinkingHeadingId}
                  className="px-2 py-1 text-m1-2xs font-medium uppercase leading-4 text-m1-ink-3"
                >
                  Thinking
                </p>
                <div
                  role="group"
                  aria-labelledby={thinkingHeadingId}
                  className="flex flex-col gap-1"
                >
                  {thinkingChoices.map((option) => {
                    const selected = option.value === currentThinking;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        aria-pressed={selected}
                        data-testid="m1-model-thinking-option"
                        onClick={() => chooseThinking(option.value)}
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
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
