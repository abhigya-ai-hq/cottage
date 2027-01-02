import type { BillingOverview, BillingUsageComponent } from "@/ports/billing";
import { usageComponentName } from "../billingFormat";
import { formatOfferMoment } from "./offerCopy";
import { cn } from "@/utils/utils";

export interface M1PlanAllowanceProps {
  readonly overview: BillingOverview;
  readonly locale?: string;
  readonly timeZone?: string;
}

const PANEL_CLASS = "rounded-m1-lg border border-m1-line bg-m1-surface p-5";

function rowCopy(component: BillingUsageComponent): {
  readonly name: string;
  readonly label: string;
  readonly valueText: string;
  readonly valueNow: number;
  readonly fill: string;
} {
  const name = usageComponentName(component.plan, component.source);
  switch (component.state) {
    case "normal":
      return {
        name,
        label: `${name} allowance`,
        valueText: `${name} allowance normal`,
        valueNow: 100,
        fill: "w-full"
      };
    case "low":
      return {
        name,
        label: `${name} allowance running low`,
        valueText: `${name} allowance running low`,
        valueNow: 35,
        fill: "w-1/3"
      };
    case "exhausted":
      return {
        name,
        label: `${name} allowance reached`,
        valueText: `${name} allowance reached`,
        valueNow: 0,
        fill: "w-0"
      };
  }
}

export function M1PlanAllowance({ overview, locale = "en-US", timeZone }: M1PlanAllowanceProps) {
  const components = overview.components;
  if (components === undefined || components.length === 0) return null;

  return (
    <section
      aria-labelledby="m1-plan-allowance-title"
      data-testid="m1-plan-allowance"
      className={`${PANEL_CLASS} flex flex-col gap-4`}
    >
      <h2 id="m1-plan-allowance-title" className="text-m1-title font-semibold text-m1-ink">
        Usage
      </h2>
      <ul className="flex flex-col gap-4">
        {components.map((component, index) => {
          const copy = rowCopy(component);
          const verb =
            component.source === "reward"
              ? "Expires"
              : component.source === "trial"
                ? "Ends"
                : "Resets";
          const when = formatOfferMoment(component.resetsAt, locale, timeZone);
          return (
            <li
              key={`${component.source}-${component.plan}-${component.resetsAt}-${index}`}
              data-testid="m1-plan-allowance-row"
              data-state={component.state}
              className="flex min-w-0 flex-col gap-2"
            >
              <p className="break-words text-m1-body font-medium leading-6 text-m1-ink">
                {copy.label}
              </p>
              <div
                role="meter"
                aria-label={`${copy.name} allowance`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={copy.valueNow}
                aria-valuetext={copy.valueText}
                className="h-2 w-full overflow-hidden rounded-full bg-m1-surface-2"
              >
                <div className={cn("h-full rounded-full bg-m1-signal", copy.fill)} />
              </div>
              <p className="break-words text-m1-sm leading-5 text-m1-ink-3">
                {verb} {when}
              </p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
