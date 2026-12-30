import { cn } from "@/utils/utils";

/** The three moments of a first run: create, save the key, enter the desk. */
export const M1_ONBOARDING_STEPS = ["Start", "Recovery key", "Done"] as const;

export interface M1StepIndicatorProps {
  /** Labels in order; defaults to the onboarding steps. */
  steps?: readonly string[];
  /** Zero-based index of the current step. */
  current: number;
  className?: string;
}

/**
 * A quiet three-segment progress mark for onboarding.
 *
 * It is only shown on the welcome and recovery-key screens: fatal gates have no
 * step to announce, and a progress mark above them would imply the user can
 * continue. The list carries the announcement ("Step 2 of 3") while
 * `aria-current="step"` marks the active label for assistive technology.
 */
export function M1StepIndicator({
  steps = M1_ONBOARDING_STEPS,
  current,
  className
}: M1StepIndicatorProps) {
  const active = Math.min(Math.max(current, 0), Math.max(steps.length - 1, 0));

  return (
    <ol
      aria-label={`Step ${active + 1} of ${steps.length}`}
      className={cn("flex w-full gap-2", className)}
    >
      {steps.map((step, index) => {
        const isCurrent = index === active;
        const isComplete = index < active;

        return (
          <li key={step} aria-current={isCurrent ? "step" : undefined} className="min-w-0 flex-1">
            <span
              aria-hidden="true"
              className={cn(
                "block h-0.5 w-full rounded-full transition-colors duration-120 ease-m1-out",
                isCurrent || isComplete ? "bg-m1-ink" : "bg-m1-line"
              )}
            />
            <span
              className={cn(
                "mt-2 block truncate text-m1-2xs leading-4",
                isCurrent ? "font-semibold text-m1-ink" : "font-medium text-m1-ink-3"
              )}
            >
              {step}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
