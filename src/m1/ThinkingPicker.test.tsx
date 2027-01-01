import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { M1ThinkingPicker } from "./ThinkingPicker";
import type { M1ModelReasoning } from "./models";

const REASONING: M1ModelReasoning = {
  mandatory: false,
  defaultEnabled: false,
  supportedEfforts: ["high", "medium", "low"],
  defaultEffort: "medium"
};

function textOf(instance: ReactTestInstance): string {
  return instance.children
    .map((child) => (typeof child === "string" ? child : textOf(child)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function render(
  overrides: Partial<Parameters<typeof M1ThinkingPicker>[0]> = {}
): ReactTestRenderer {
  return create(
    <M1ThinkingPicker reasoning={REASONING} choice="default" onSelect={() => {}} {...overrides} />
  );
}

function trigger(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.findByProps({ "data-testid": "m1-thinking-picker-trigger" });
}

function options(renderer: ReactTestRenderer): ReactTestInstance[] {
  return renderer.root.findAllByProps({ "data-testid": "m1-thinking-option" });
}

function list(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.findByProps({ "data-testid": "m1-thinking-list" });
}

function keyEvent(key: string) {
  return {
    key,
    preventDefault: () => {},
    stopPropagation: () => {}
  };
}

async function settleExit(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
}

test("a model with no reasoning metadata draws no control", () => {
  expect(render({ reasoning: null }).toJSON()).toBe(null);
});

test("a model with a single state draws no control", () => {
  const mandatoryOnly: M1ModelReasoning = {
    mandatory: true,
    defaultEnabled: true,
    supportedEfforts: null,
    defaultEffort: null
  };
  expect(render({ reasoning: mandatoryOnly }).toJSON()).toBe(null);
});

test("the trigger names the level and opens the published choices", async () => {
  const renderer = render({ choice: "medium" });

  const button = trigger(renderer);
  expect(button.props["aria-label"]).toBe("Thinking: Medium. Change thinking level.");
  expect(textOf(button)).toContain("Medium");
  expect(button.props["aria-haspopup"]).toBe("listbox");
  expect(button.props["aria-expanded"]).toBe(false);

  await act(async () => {
    button.props.onClick();
  });

  expect(trigger(renderer).props["aria-expanded"]).toBe(true);
  expect(renderer.root.findAllByProps({ "data-testid": "m1-thinking-list" })).toHaveLength(1);
  expect(options(renderer).map((row) => textOf(row))).toEqual([
    "Auto",
    "Off",
    "High",
    "Medium",
    "Low"
  ]);
  expect(options(renderer).map((row) => row.props["aria-selected"])).toEqual([
    false,
    false,
    false,
    true,
    false
  ]);
  expect(renderer.root.findByProps({ role: "listbox" }).props["aria-label"]).toBe("Thinking");
});

test("choosing a level saves it and closes the list", async () => {
  const selected: string[] = [];
  const renderer = render({
    defaultOpen: true,
    onSelect: (choice) => selected.push(choice)
  });

  await act(async () => {
    options(renderer)[4]!.props.onClick();
  });

  expect(selected).toEqual(["low"]);
  expect(trigger(renderer).props["aria-expanded"]).toBe(false);
  await settleExit();
  expect(renderer.root.findAllByProps({ "data-testid": "m1-thinking-list" })).toHaveLength(0);
});

test("a level the current model does not accept reads as Auto", () => {
  const renderer = render({ choice: "max" });

  expect(trigger(renderer).props["aria-label"]).toBe("Thinking: Auto. Change thinking level.");
  expect(options(renderer)).toHaveLength(0);
});

test("a mandatory model offers no Off row", () => {
  const renderer = render({
    reasoning: { ...REASONING, mandatory: true },
    defaultOpen: true
  });

  expect(options(renderer).map((row) => textOf(row))).toEqual(["Auto", "High", "Medium", "Low"]);
});

test("Off is offered when the model allows it", () => {
  const renderer = render({ defaultOpen: true });
  expect(options(renderer).map((row) => textOf(row))).toContain("Off");
});

test("the arrow keys move the active row and Escape closes the list", async () => {
  const renderer = render({ defaultOpen: true });

  expect(options(renderer).map((row) => row.props.tabIndex)).toEqual([0, -1, -1, -1, -1]);

  await act(async () => {
    list(renderer).props.onKeyDown(keyEvent("ArrowDown"));
  });
  expect(options(renderer).map((row) => row.props.tabIndex)).toEqual([-1, 0, -1, -1, -1]);

  await act(async () => {
    list(renderer).props.onKeyDown(keyEvent("End"));
  });
  expect(options(renderer).map((row) => row.props.tabIndex)).toEqual([-1, -1, -1, -1, 0]);

  await act(async () => {
    list(renderer).props.onKeyDown(keyEvent("Escape"));
  });
  expect(trigger(renderer).props["aria-expanded"]).toBe(false);
  await settleExit();
  expect(renderer.root.findAllByProps({ "data-testid": "m1-thinking-list" })).toHaveLength(0);
});

test("a disabled control says why it is waiting", () => {
  const renderer = render({
    disabled: true,
    disabledReason: "Thinking level is available after this reply finishes."
  });

  const button = trigger(renderer);
  expect(button.props.disabled).toBe(true);
  expect(button.props.title).toBe("Thinking level is available after this reply finishes.");
});

test("markOnly drops the level's name below md and keeps it above", () => {
  const marked = render({ markOnly: true });
  const plain = render();

  // The control still says which level it is, for a screen reader and a title.
  expect(trigger(marked).props["aria-label"]).toContain("Thinking:");
  expect(trigger(marked).props.title).toContain("Thinking:");

  const hiddenName = marked.root.findByProps({ "data-testid": "m1-thinking-name" }).props
    .className as string;
  expect(hiddenName).toContain("hidden");
  // A desktop keeps the name; only the phone row loses it.
  expect(hiddenName).toContain("md:block");

  const plainName = plain.root.findByProps({ "data-testid": "m1-thinking-name" }).props
    .className as string;
  expect(plainName).not.toContain("hidden");
});

test("option rows keep a 44px touch height and stay 32px under a hover pointer", () => {
  const renderer = render({ defaultOpen: true });
  const row = options(renderer)[0]!;
  const className = row.props.className as string;

  expect(className).toContain("min-h-11");
  expect(className).toContain("[@media(hover:hover)]:min-h-8");
  expect(className).toContain("px-2 py-1.5");
  expect(row.props.role).toBe("option");
});

test("a closing list plays its exit before unmounting", async () => {
  const renderer = render({ defaultOpen: true });

  await act(async () => {
    trigger(renderer).props.onClick();
  });

  const closing = list(renderer);
  expect(closing.props.className).toContain("animate-out");
  expect(closing.props.className).toContain("pointer-events-none");
  expect(options(renderer).every((option) => option.props.tabIndex === -1)).toBe(true);

  await settleExit();
  expect(renderer.root.findAllByProps({ "data-testid": "m1-thinking-list" })).toHaveLength(0);
});
