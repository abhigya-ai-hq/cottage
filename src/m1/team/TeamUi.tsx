import type { ReactNode } from "react";
import { Minus, Plus } from "lucide-react";
import { cn } from "@/utils/utils";
import { M1Button } from "@/m1/ui/M1Button";

export const TEAM_PANEL_CLASS = "rounded-m1-lg border border-m1-line bg-m1-surface p-5";
export const TEAM_EYEBROW_CLASS =
  "text-m1-2xs font-semibold uppercase tracking-[0.12em] text-m1-ink-3";

export type NoticeTone = "info" | "success" | "error";

export function TeamNotice({
  tone,
  children,
  testId
}: {
  tone: NoticeTone;
  children: ReactNode;
  testId?: string;
}) {
  if (children === null || children === undefined || children === "") return null;
  return (
    <p
      role={tone === "error" ? "alert" : "status"}
      aria-live={tone === "error" ? "assertive" : "polite"}
      data-testid={testId}
      className={cn(
        "text-m1-sm leading-5",
        tone === "error"
          ? "text-m1-danger"
          : tone === "success"
            ? "text-m1-signal-text"
            : "text-m1-ink-2"
      )}
    >
      {children}
    </p>
  );
}

export function SeatStepper({
  value,
  min,
  max,
  onChange,
  disabled = false,
  decreaseLabel = "Decrease seats",
  increaseLabel = "Increase seats",
  testId
}: {
  value: number;
  min: number;
  max: number;
  onChange: (next: number) => void;
  disabled?: boolean;
  decreaseLabel?: string;
  increaseLabel?: string;
  testId?: string;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid={testId}>
      <M1Button
        variant="secondary"
        size="lg"
        aria-label={decreaseLabel}
        data-testid={testId ? `${testId}-decrease` : undefined}
        disabled={disabled || value <= min}
        onClick={() => onChange(Math.max(min, value - 1))}
        className="w-11 px-0"
      >
        <Minus aria-hidden="true" className="size-4" />
      </M1Button>
      <span
        data-testid={testId ? `${testId}-value` : undefined}
        aria-live="polite"
        className="min-w-[5.5rem] text-center text-m1-body font-semibold tabular-nums text-m1-ink"
      >
        {value} seats
      </span>
      <M1Button
        variant="secondary"
        size="lg"
        aria-label={increaseLabel}
        data-testid={testId ? `${testId}-increase` : undefined}
        disabled={disabled || value >= max}
        onClick={() => onChange(Math.min(max, value + 1))}
        className="w-11 px-0"
      >
        <Plus aria-hidden="true" className="size-4" />
      </M1Button>
    </div>
  );
}

export function ChoiceGroup<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
  testId
}: {
  label: string;
  value: T;
  options: readonly { readonly value: T; readonly label: string; readonly testId?: string }[];
  onChange: (next: T) => void;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      data-testid={testId}
      className="inline-flex rounded-m1-sm border border-m1-line-strong bg-m1-surface p-0.5"
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            data-testid={option.testId}
            aria-pressed={selected}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            className={cn(
              "relative min-h-11 rounded-m1-xs px-3 text-m1-sm font-medium transition-colors duration-120 ease-m1-out after:absolute after:-inset-y-1 after:inset-x-0 after:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text disabled:pointer-events-none disabled:text-m1-disabled-ink md:min-h-8",
              selected
                ? "bg-m1-signal-soft text-m1-signal-text"
                : "text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink"
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function StatusPill({
  children,
  tone = "neutral",
  testId
}: {
  children: ReactNode;
  tone?: "neutral" | "positive" | "warning" | "danger";
  testId?: string;
}) {
  return (
    <span
      data-testid={testId}
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 text-m1-xs font-semibold leading-5",
        tone === "positive" && "bg-m1-signal-soft text-m1-signal-text",
        tone === "warning" && "bg-m1-surface-2 text-m1-ink-2",
        tone === "danger" && "bg-m1-danger-soft text-m1-danger",
        tone === "neutral" && "bg-m1-surface-2 text-m1-ink-2"
      )}
    >
      {children}
    </span>
  );
}

export function TeamSectionHeading({
  id,
  children,
  description
}: {
  id?: string;
  children: ReactNode;
  description?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <h2 id={id} className="text-m1-title font-semibold text-m1-ink">
        {children}
      </h2>
      {description ? <p className="text-m1-sm leading-5 text-m1-ink-2">{description}</p> : null}
    </div>
  );
}
