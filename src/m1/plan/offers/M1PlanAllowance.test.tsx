import { expect, test } from "bun:test";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { BillingOverview, BillingUsageComponent } from "@/ports/billing";
import { M1PlanAllowance } from "./M1PlanAllowance";

const OPTIONS = { locale: "en-US", timeZone: "UTC" } as const;
const RESET_PAID = "2027-01-21T10:30:00.000Z";
const RESET_TRIAL = "2027-01-08T10:30:00.000Z";
const RESET_REWARD = "2027-01-15T10:30:00.000Z";
const PAID_TEXT = "January 21, 2027 at 10:30 AM Coordinated Universal Time";
const TRIAL_TEXT = "January 8, 2027 at 10:30 AM Coordinated Universal Time";
const REWARD_TEXT = "January 15, 2027 at 10:30 AM Coordinated Universal Time";

function component(overrides: Partial<BillingUsageComponent> = {}): BillingUsageComponent {
  return {
    source: "paid",
    plan: "pro",
    state: "normal",
    resetsAt: RESET_PAID,
    ...overrides
  };
}

function overview(components?: readonly BillingUsageComponent[]): BillingOverview {
  return {
    plan: "pro",
    subscription: null,
    usage: { state: "normal", resetsAt: null },
    plans: [],
    canPurchase: true,
    manageProvider: null,
    manageUrl: null,
    ...(components === undefined ? {} : { components })
  };
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

function render(value: BillingOverview): ReactTestRenderer {
  return create(<M1PlanAllowance overview={value} {...OPTIONS} />);
}

function rows(root: ReactTestRenderer): ReactTestInstance[] {
  return root.root.findAllByProps({ "data-testid": "m1-plan-allowance-row" });
}

test("renders one row per component with its own meter and reset line", () => {
  const root = render(
    overview([
      component(),
      component({ source: "trial", plan: "pro", resetsAt: RESET_TRIAL }),
      component({ source: "reward", plan: "pro", resetsAt: RESET_REWARD })
    ])
  );
  const list = rows(root);
  expect(list).toHaveLength(3);
  expect(list.map(text).join(" | ")).toContain(`Resets ${PAID_TEXT}`);
  expect(list.map(text).join(" | ")).toContain(`Ends ${TRIAL_TEXT}`);
  expect(list.map(text).join(" | ")).toContain(`Expires ${REWARD_TEXT}`);
  for (const row of list) {
    expect(row.findAllByProps({ role: "meter" })).toHaveLength(1);
  }
  expect(root.root.findAllByProps({ role: "meter" })).toHaveLength(3);
});

test("each row keeps its own reset date instead of one stacked total", () => {
  const root = render(
    overview([
      component({ source: "trial", resetsAt: RESET_TRIAL }),
      component({ source: "paid", plan: "max", resetsAt: RESET_PAID })
    ])
  );
  const list = rows(root);
  expect(text(list[0])).toContain(TRIAL_TEXT);
  expect(text(list[0])).not.toContain(PAID_TEXT);
  expect(text(list[1])).toContain(PAID_TEXT);
  expect(text(list[1])).not.toContain(TRIAL_TEXT);
});

test("low and exhausted labels include plan and source text", () => {
  const root = render(
    overview([
      component({ source: "reward", plan: "pro", state: "low", resetsAt: RESET_REWARD }),
      component({ source: "paid", plan: "max", state: "exhausted", resetsAt: RESET_PAID }),
      component({ source: "trial", plan: "pro", state: "exhausted", resetsAt: RESET_TRIAL }),
      component({ source: "team", plan: "pro", state: "low", resetsAt: RESET_PAID })
    ])
  );
  const copy = rows(root).map(text).join(" | ");
  expect(copy).toContain("Pro from referral allowance running low");
  expect(copy).toContain("Max allowance reached");
  expect(copy).toContain("Pro trial allowance reached");
  expect(copy).toContain("Teams plan allowance running low");
});

test("a reward component is named Pro from referral, not Free", () => {
  const root = render(
    overview([component({ source: "reward", plan: "pro", resetsAt: RESET_REWARD })])
  );
  const copy = text(rows(root)[0]);
  expect(copy).toContain("Pro from referral allowance");
  expect(copy).not.toContain("Free allowance");
});

test("meter state is exposed by value and text, never colour alone", () => {
  const root = render(
    overview([
      component({ source: "paid", plan: "pro", state: "normal" }),
      component({ source: "paid", plan: "pro", state: "low" }),
      component({ source: "paid", plan: "pro", state: "exhausted" })
    ])
  );
  const meters = root.root.findAllByProps({ role: "meter" });
  expect(meters.map((meter) => meter.props["aria-valuenow"])).toEqual([100, 35, 0]);
  expect(meters.map((meter) => meter.props["aria-valuetext"])).toEqual([
    "Pro allowance normal",
    "Pro allowance running low",
    "Pro allowance reached"
  ]);
});

test("omits the section when the server sends no components", () => {
  expect(
    render(overview()).root.findAllByProps({ "data-testid": "m1-plan-allowance" })
  ).toHaveLength(0);
  expect(
    render(overview([])).root.findAllByProps({ "data-testid": "m1-plan-allowance" })
  ).toHaveLength(0);
});
