import { Check, X } from "lucide-react";
import type { BillingPlanFeature } from "@/ports/billing";
import { cn } from "@/utils/utils";

export interface PlanFeatureListProps {
  readonly features: readonly BillingPlanFeature[];
  readonly testId?: string;
}

/**
 * Ordered plan feature bullets. Included items show a check, excluded items
 * show a cross plus a text alternative so state never depends on the icon alone.
 */
export function PlanFeatureList({ features, testId }: PlanFeatureListProps) {
  return (
    <ul data-testid={testId} className="flex flex-1 flex-col gap-2">
      {features.map((feature, index) => (
        <li
          key={`${feature.label}-${index}`}
          className={cn(
            "flex items-start gap-2 text-m1-sm leading-5",
            feature.included ? "text-m1-ink-2" : "text-m1-ink-3"
          )}
        >
          {feature.included ? (
            <Check
              aria-hidden="true"
              strokeWidth={2}
              className="h-3.5 w-3.5 shrink-0 text-m1-signal-text"
            />
          ) : (
            <X aria-hidden="true" strokeWidth={2} className="h-3.5 w-3.5 shrink-0 text-m1-ink-3" />
          )}
          <span className="min-w-0 break-words">
            <span className="sr-only">{feature.included ? "Included: " : "Not included: "}</span>
            {feature.label}
          </span>
        </li>
      ))}
    </ul>
  );
}
