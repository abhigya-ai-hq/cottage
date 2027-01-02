import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { TRIAL_COPY, trialConsentCopy, trialDisclosureCopy } from "./offerCopy";
import { M1PlanTrialTerms, type M1PlanTrialTermsProps } from "./M1PlanTrialTerms";

const END = "2027-01-08T10:30:00.000Z";
const CHARGE = "2027-01-15T10:30:00.000Z";

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

function props(overrides: Partial<M1PlanTrialTermsProps> = {}): M1PlanTrialTermsProps {
  return {
    days: 7,
    endsAt: END,
    firstChargeAt: CHARGE,
    price: "$29",
    taxLine: "Plus applicable tax",
    consentVersion: "trial-2026-01",
    locale: "en-US",
    timeZone: "UTC",
    onConfirm: () => {},
    ...overrides
  };
}

function render(overrides: Partial<M1PlanTrialTermsProps> = {}): {
  root: ReactTestRenderer;
  confirmed: number;
  closed: number;
} {
  const state = { confirmed: 0, closed: 0 };
  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <M1PlanTrialTerms
        {...props({
          ...overrides,
          onConfirm: () => {
            state.confirmed += 1;
          },
          onClose: () => {
            state.closed += 1;
          }
        })}
      />
    );
  });
  return {
    root,
    get confirmed() {
      return state.confirmed;
    },
    get closed() {
      return state.closed;
    }
  };
}

function checkbox(root: ReactTestRenderer): ReactTestInstance {
  return root.root.findByType("input");
}

function confirmButton(root: ReactTestRenderer): ReactTestInstance {
  return root.root.findAllByType("button").find((node) => text(node) === TRIAL_COPY.cta)!;
}

test("shows the exact disclosure, monthly price with tax, and unchecked consent", () => {
  const rendered = render();
  expect(text(rendered.root.root.findByProps({ "data-testid": "m1-plan-trial-disclosure" }))).toBe(
    trialDisclosureCopy(
      { endsAt: END, firstChargeAt: CHARGE, price: "$29" },
      { locale: "en-US", timeZone: "UTC" }
    )
  );
  const price = text(rendered.root.root.findByProps({ "data-testid": "m1-plan-trial-price" }));
  expect(price).toContain("$29/month");
  expect(price).toContain("Plus applicable tax");
  expect(text(rendered.root.root.findByType("label"))).toContain(trialConsentCopy("$29"));
  expect(text(rendered.root.root.findByType("label"))).toContain(
    "I understand Pro continues at $29/month after the trial unless I cancel."
  );
  expect(checkbox(rendered.root).props.checked).toBe(false);
  const describedBy = String(checkbox(rendered.root).props["aria-describedby"]);
  const disclosureId = rendered.root.root.findByProps({
    "data-testid": "m1-plan-trial-disclosure"
  }).props.id;
  expect(describedBy).toContain(disclosureId);
});

test("keeps the CTA disabled until consent is checked, then confirms once", () => {
  const rendered = render();
  expect(confirmButton(rendered.root).props.disabled).toBe(true);
  act(() => confirmButton(rendered.root).props.onClick());
  expect(rendered.confirmed).toBe(0);

  act(() => checkbox(rendered.root).props.onChange({ target: { checked: true } }));
  expect(confirmButton(rendered.root).props.disabled).toBe(false);
  act(() => confirmButton(rendered.root).props.onClick());
  expect(rendered.confirmed).toBe(1);
});

test("missing consent version keeps the CTA disabled and shows reload copy", () => {
  const rendered = render({ consentVersion: "   " });
  expect(rendered.root.root.findByProps({ "data-testid": "m1-plan-trial-reload" })).toBeDefined();
  expect(text(rendered.root.root.findByProps({ "data-testid": "m1-plan-trial-reload" }))).toBe(
    "Reload the page to start your trial."
  );
  act(() => checkbox(rendered.root).props.onChange({ target: { checked: true } }));
  expect(confirmButton(rendered.root).props.disabled).toBe(true);
  act(() => confirmButton(rendered.root).props.onClick());
  expect(rendered.confirmed).toBe(0);
});

test("pending disables the confirm CTA and close can hide details", () => {
  const rendered = render({ pending: true });
  act(() => checkbox(rendered.root).props.onChange({ target: { checked: true } }));
  expect(confirmButton(rendered.root).props.disabled).toBe(true);
  expect(confirmButton(rendered.root).props["aria-busy"]).toBe(true);
  const hide = rendered.root.root
    .findAllByType("button")
    .find((node) => text(node) === "Hide trial details")!;
  act(() => hide.props.onClick());
  expect(rendered.closed).toBe(1);
});

test("missing charge dates never show a countdown disclosure and disable the CTA", () => {
  for (const overrides of [
    { firstChargeAt: undefined },
    { endsAt: undefined },
    { firstChargeAt: "" },
    { endsAt: "not-a-date" }
  ] as Partial<M1PlanTrialTermsProps>[]) {
    const rendered = render(overrides);
    const disclosure = text(
      rendered.root.root.findByProps({ "data-testid": "m1-plan-trial-disclosure" })
    );
    expect(disclosure).not.toContain("Cancel any time before this charge.");
    expect(disclosure).not.toMatch(/\b7-day trial ends,/);
    expect(disclosure).toContain("Reload the page");
    expect(text(rendered.root.root.findByProps({ "data-testid": "m1-plan-trial-reload" }))).toBe(
      "Reload the page to start your trial."
    );
    act(() => checkbox(rendered.root).props.onChange({ target: { checked: true } }));
    expect(confirmButton(rendered.root).props.disabled).toBe(true);
    act(() => confirmButton(rendered.root).props.onClick());
    expect(rendered.confirmed).toBe(0);
  }
});
