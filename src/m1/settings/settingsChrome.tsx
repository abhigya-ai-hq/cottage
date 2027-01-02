import { Children, useRef, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "@/utils/utils";

/**
 * The shapes every settings surface draws with. The page and the sections it
 * hosts share these so a row cannot be one size in Data and another in
 * Connections. Settings is the documented 22/15/13 scale exception: a section
 * heading is 22 px, a row label is 15 px, and a hint is 13 px. Hierarchy
 * comes from weight and spacing, never a fourth size.
 */

export const sectionHeading =
  // ui-focus: focused only by a deep link; a ring around a section title is noise.
  "scroll-mt-16 text-m1-heading font-semibold text-m1-ink focus:outline-none focus-visible:!outline-none";
export const rowLabel = "text-m1-body font-medium leading-6 text-m1-ink";
export const rowHint = "text-m1-xs leading-5 text-m1-ink-3";
/** Sentences, not labels: the small step, in secondary ink. */
export const sectionNote = "max-w-[65ch] text-m1-xs leading-5 text-m1-ink-2";

/**
 * One row action that reads as text. The focus ring and the outline reset have
 * to share a line for `ui:check`, so each of these stays one string.
 */
export const textAction =
  "relative inline-flex min-h-7 shrink-0 items-center rounded-m1-xs px-1 text-m1-sm font-medium leading-4 text-m1-signal-text transition-colors duration-120 ease-m1-out after:absolute after:-inset-x-1 after:-inset-y-2 after:content-[''] hover:underline hover:underline-offset-[3px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text";

export const backAction =
  "relative inline-flex min-h-7 items-center gap-1 self-start rounded-m1-xs text-m1-sm font-medium text-m1-ink-3 transition-colors duration-120 ease-m1-out after:absolute after:-inset-x-1 after:-inset-y-2 after:content-[''] hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text";

/** A full-width row that opens something else: label, one line, trailing icon. */
export const rowAction =
  "relative flex min-h-11 w-full items-center gap-2 rounded-m1-xs text-left transition-colors duration-120 ease-m1-out hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:min-h-9";

export const dangerAction =
  "relative inline-flex min-h-7 items-center rounded-m1-xs px-1 text-m1-sm font-medium leading-4 text-m1-danger transition-colors duration-120 ease-m1-out after:absolute after:-inset-x-1 after:-inset-y-2 after:content-[''] hover:bg-m1-danger-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text";

/**
 * One row's inset inside a panel. The panel owns it: a row never adds padding
 * of its own, so two tabs cannot inset the same row differently.
 */
export const panelRow = "px-4 py-4";

/**
 * A grouped block of settings: one surface, one hairline frame, a hairline
 * between rows, and the same 16 px inset on every row. The panel owns the row
 * padding and the divider so a row cannot be one size on Data and another on
 * Account. `Children.toArray` drops a direct absent conditional, and a row
 * component that renders nothing is collapsed because its wrapper is empty.
 */
export function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "flex flex-col overflow-hidden rounded-m1-lg border border-m1-line bg-m1-surface",
        className
      )}
    >
      {Children.toArray(children).map((child, index) => (
        // The rows are a fixed, ordered list; the index is their identity.
        <div
          key={index}
          className={cn(panelRow, index > 0 && "border-t border-m1-line", "empty:hidden")}
        >
          {child}
        </div>
      ))}
    </div>
  );
}

/**
 * One plain row: a label on the left, an optional value on the right, and a
 * hint under the label. It carries no control, so it reads as a statement of
 * fact rather than a setting.
 */
export function PanelRow({
  label,
  labelId,
  value,
  hint
}: {
  label: ReactNode;
  labelId?: string;
  value?: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-4">
        <p id={labelId} className={rowLabel}>
          {label}
        </p>
        {value === undefined ? null : (
          <p className={cn(rowLabel, "shrink-0 tabular-nums")}>{value}</p>
        )}
      </div>
      {hint === undefined ? null : <p className={rowHint}>{hint}</p>}
    </div>
  );
}

/**
 * One settings tab: a title, an optional one-line description, and the rows it
 * owns. The tab owns the gap; rows never add their own margins. The description
 * carries an id so a control inside the tab can name it with `aria-describedby`.
 */
export function Section({
  id,
  title,
  description,
  children
}: {
  id: string;
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 id={id} tabIndex={-1} className={sectionHeading}>
          {title}
        </h2>
        {description === undefined ? null : (
          <p id={`${id}-description`} className={sectionNote}>
            {description}
          </p>
        )}
      </div>
      {children}
    </section>
  );
}

/**
 * One setting: what it changes on the left, the control on the right. The row
 * stacks below `sm`, where a 264 px control no longer shares a line with a
 * two-line hint. Above `sm` every control sits in the same 264 px column and
 * ends at the same edge, so a label and its control share one grid on every
 * row of every tab.
 */
export function SettingRow({
  label,
  labelId,
  hint,
  align = "center",
  controlWidth = "fixed",
  children
}: {
  label: string;
  labelId?: string;
  hint?: ReactNode;
  /**
   * `center` suits a row whose control is one line tall. A row whose control
   * carries a note of its own is taller than its label, so the label starts at
   * the top instead of floating beside the middle of it.
   */
  align?: "center" | "start";
  /**
   * `fixed` is the page's 264 px control column, so every control on every tab
   * ends on the same edge. `auto` sizes the control to itself where the surface
   * is narrower than the page — the export dialog — and the label keeps the
   * rest of the line.
   */
  controlWidth?: "fixed" | "auto";
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex flex-col gap-2 sm:flex-row sm:justify-between sm:gap-6",
        align === "center" ? "sm:items-center" : "sm:items-start"
      )}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <p id={labelId} className={rowLabel}>
          {label}
        </p>
        {hint === undefined ? null : <p className={rowHint}>{hint}</p>}
      </div>
      {/* Below `sm` every control fills the row, so the stacked column stays one
        grid. Above it, a field fills the 264 px column and a button hugs its
        label at the column's end. */}
      <div
        className={cn(
          "flex min-w-0 shrink-0 flex-col gap-2 sm:items-end",
          controlWidth === "fixed" ? "sm:w-[264px]" : "sm:w-auto"
        )}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * A two- or three-way choice, rendered as a real radiogroup: one tab stop,
 * arrows move both the selection and focus, and the checked state is the value
 * a screen reader announces. Every row with a small set of options — theme,
 * text size, verbosity, and memory — uses the same control, so they cannot
 * drift apart in markup or in keyboard behaviour.
 */
export function SegmentedChoice<T extends string>({
  labelId,
  descriptionId,
  options,
  value,
  onChange,
  disabled = false,
  testId,
  className
}: {
  labelId: string;
  descriptionId?: string;
  options: ReadonlyArray<{ readonly value: T; readonly label: string }>;
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  testId?: string;
  className?: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const delta =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : 0;

    if (delta === 0) return;
    event.preventDefault();

    const nextIndex = (index + delta + options.length) % options.length;
    const next = options[nextIndex];
    if (next === undefined) return;
    onChange(next.value);
    refs.current[nextIndex]?.focus();
  }

  return (
    <div
      role="radiogroup"
      aria-labelledby={labelId}
      aria-describedby={descriptionId}
      data-testid={testId}
      className={cn(
        // A 32 px track with a 2 px inset keeps the 28 px segment, the box the
        // geometry suite pins; the halo, not the box, carries the 44 px target.
        "grid h-8 gap-1 rounded-m1-md bg-m1-surface-2 p-0.5",
        options.length === 2 ? "grid-cols-2" : "grid-cols-3",
        className
      )}
    >
      {options.map((option, index) => {
        const active = value === option.value;
        return (
          <button
            key={option.value}
            ref={(node) => {
              refs.current[index] = node;
            }}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active ? 0 : -1}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={cn(
              // The segment stays 28px; the pseudo-element raises the target
              // to 44px without moving the visible box. Its width is the
              // segment's own, so two neighbours meet at the 4px gap instead of
              // fighting over the same pixel.
              "relative h-7 rounded-m1-xs text-m1-sm leading-4 transition-[background-color,color] duration-120 ease-m1-out after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-full after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-1 focus-visible:ring-offset-m1-surface-2 disabled:pointer-events-none",
              active
                ? disabled
                  ? // Disabled uses the disabled fill and ink; the signal fill
                    // with muted disabled text would lose contrast.
                    "bg-m1-disabled font-semibold text-m1-disabled-ink"
                  : "bg-m1-signal font-semibold text-m1-on-signal"
                : // A phone has no hover, so the press is the only cue this
                  // segment can give before the fill moves. The fill itself is
                  // the selected state, so the label darkens on press instead.
                  "font-medium text-m1-ink-3 active:text-m1-ink hover:text-m1-ink",
              disabled && "cursor-not-allowed text-m1-disabled-ink"
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
