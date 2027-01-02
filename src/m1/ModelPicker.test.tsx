import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { M1ModelPicker } from "./ModelPicker";
import type { M1Model } from "./models";

const MODELS: readonly M1Model[] = [
  {
    id: "gpt-oss-120b",
    name: "GPT-OSS 120B",
    shortName: "GPT-OSS",
    description: "Open-weight model designed for reasoning and agentic tasks.",
    contextWindow: 131_072,
    experimental: false,
    reasoning: null
  },
  {
    id: "deepseek-v4-1-flash",
    name: "DeepSeek V4.1 Flash",
    shortName: "DeepSeek",
    description: "An efficient model with a 1M-token context window.",
    contextWindow: 1_048_576,
    experimental: false,
    reasoning: null
  },
  {
    id: "inkling-2-small",
    name: "Inkling 2 Small",
    shortName: "Inkling",
    description: null,
    contextWindow: 524_288,
    experimental: true,
    reasoning: null
  }
];

const REASONING = {
  mandatory: false,
  defaultEnabled: false,
  supportedEfforts: ["high", "medium", "low"],
  defaultEffort: "medium"
} as const;

function textOf(instance: ReactTestInstance): string {
  return instance.children
    .map((child) => (typeof child === "string" ? child : textOf(child)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function render(overrides: Partial<Parameters<typeof M1ModelPicker>[0]> = {}): ReactTestRenderer {
  return create(
    <M1ModelPicker
      models={MODELS}
      model="gpt-oss-120b"
      state="ready"
      onSelect={async () => {}}
      {...overrides}
    />
  );
}

function trigger(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.findByProps({ "data-testid": "m1-model-picker-trigger" });
}

function options(renderer: ReactTestRenderer): ReactTestInstance[] {
  return renderer.root.findAllByProps({ "data-testid": "m1-model-option" });
}

function list(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.findByProps({ "data-testid": "m1-model-list" });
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

test("the trigger names the active model and opens the list on demand", async () => {
  const requested: Array<boolean | undefined> = [];
  const renderer = render({ onRequestModels: (force) => requested.push(force) });

  const button = trigger(renderer);
  expect(button.props["aria-label"]).toBe("Model: GPT-OSS 120B. Change model.");
  expect(button.props["aria-haspopup"]).toBe("listbox");
  expect(button.props["aria-expanded"]).toBe(false);
  expect(renderer.root.findAllByProps({ "data-testid": "m1-model-list" })).toHaveLength(0);

  await act(async () => {
    button.props.onClick();
  });

  expect(trigger(renderer).props["aria-expanded"]).toBe(true);
  expect(trigger(renderer).props["aria-controls"]).toBeDefined();
  expect(renderer.root.findAllByProps({ "data-testid": "m1-model-list" })).toHaveLength(1);
  expect(requested).toEqual([undefined]);
  expect(options(renderer)).toHaveLength(MODELS.length);
});

test("every model is one row: its name, window and selected state", () => {
  const renderer = render({ defaultOpen: true });

  const rows = options(renderer);
  expect(rows.map((row) => textOf(row))).toEqual([
    "GPT-OSS 120B Handles long documents",
    "DeepSeek V4.1 Flash Handles long documents",
    "Inkling 2 Small Experimental Handles long documents"
  ]);
  expect(rows.map((row) => row.props["aria-selected"])).toEqual([true, false, false]);
  expect(rows.every((row) => row.props.role === "option")).toBe(true);
  const listbox = renderer.root.findByProps({ role: "listbox" });
  expect(listbox.props["aria-label"]).toBe("Model");
});

test("the list fits each model name whole and shrinks only the context note", () => {
  const renderer = render({ defaultOpen: true });
  const panel = renderer.root.find(
    (node) => node.type === "div" && String(node.props.className).includes("w-max")
  );

  expect(panel.props.className).toContain("min-w-[18rem]");
  expect(panel.props.className).toContain("max-w-full");

  const row = options(renderer)[0]!;
  const name = row.find((node) => node.type === "span" && textOf(node) === "GPT-OSS 120B");
  const note = row.find(
    (node) => node.type === "span" && textOf(node) === "Handles long documents"
  );

  expect(name.props.className).not.toContain("truncate");
  expect(note.props.className).toContain("min-w-0");
  expect(note.props.className).toContain("truncate");
});

test("the list is the choice only: no router prose or trust footnote", () => {
  const renderer = render({ defaultOpen: true });
  const rendered = textOf(renderer.root);

  for (const model of MODELS) {
    if (model.description !== null) expect(rendered).not.toContain(model.description);
  }
  expect(rendered).not.toContain("Cottage verifies the router");
  expect(rendered).not.toContain("New chats on this device start with your last choice.");
});

test("choosing a model saves it and closes the list", async () => {
  const selected: string[] = [];
  const renderer = render({
    defaultOpen: true,
    onSelect: async (modelId) => {
      selected.push(modelId);
    }
  });

  await act(async () => {
    options(renderer)[1]!.props.onClick();
  });

  expect(selected).toEqual(["deepseek-v4-1-flash"]);
  // The trigger reports the new state immediately; the list plays its exit.
  expect(trigger(renderer).props["aria-expanded"]).toBe(false);
  await settleExit();
  expect(renderer.root.findAllByProps({ "data-testid": "m1-model-list" })).toHaveLength(0);
});

test("a refused save keeps the list open and says the old model still answers", async () => {
  const renderer = render({
    defaultOpen: true,
    onSelect: async () => {
      throw new Error("read only");
    }
  });

  await act(async () => {
    options(renderer)[1]!.props.onClick();
    await Promise.resolve();
  });

  expect(renderer.root.findAllByProps({ "data-testid": "m1-model-list" })).toHaveLength(1);
  expect(textOf(renderer.root)).toContain(
    "Couldn't switch models. The conversation still uses the previous one."
  );
});

test("a fallback list says what will answer and offers a retry", async () => {
  const requested: Array<boolean | undefined> = [];
  const renderer = render({
    models: [MODELS[0]!],
    state: "fallback",
    defaultOpen: true,
    onRequestModels: (force) => requested.push(force)
  });

  expect(textOf(renderer.root)).toContain(
    "The model list couldn't be loaded. Cottage will use GPT-OSS 120B."
  );
  const retry = renderer.root.find(
    (node) => node.type === "button" && textOf(node) === "Try again"
  );
  await act(async () => {
    retry.props.onClick();
  });
  expect(requested).toEqual([true]);
});

test("a loading list says so without hiding the model that still works", () => {
  const renderer = render({ state: "loading", defaultOpen: true });

  expect(textOf(renderer.root)).toContain("Loading models…");
  expect(options(renderer)).toHaveLength(MODELS.length);
  expect(trigger(renderer).props["aria-busy"]).toBe(true);
});

test("a conversation on a model the router no longer lists is called out", () => {
  const renderer = render({ model: "gpt-oss-40b", defaultOpen: true });

  expect(trigger(renderer).props["aria-label"]).toBe("Model: gpt-oss-40b. Change model.");
  expect(textOf(renderer.root)).toContain("This chat uses a model that isn't available right now.");
});

test("a stored model is not called retired before the catalog loads", () => {
  const renderer = render({ model: "glm-5-3", state: "loading", defaultOpen: true });

  expect(textOf(renderer.root)).not.toContain("isn't available right now");
});

test("the arrow keys move the active row and Escape closes the list", async () => {
  const renderer = render({ defaultOpen: true });

  expect(trigger(renderer).props["aria-expanded"]).toBe(true);
  expect(options(renderer).map((row) => row.props.tabIndex)).toEqual([0, -1, -1]);

  await act(async () => {
    list(renderer).props.onKeyDown(keyEvent("ArrowDown"));
  });
  expect(options(renderer).map((row) => row.props.tabIndex)).toEqual([-1, 0, -1]);

  await act(async () => {
    list(renderer).props.onKeyDown(keyEvent("End"));
  });
  expect(options(renderer).map((row) => row.props.tabIndex)).toEqual([-1, -1, 0]);

  await act(async () => {
    list(renderer).props.onKeyDown(keyEvent("Escape"));
  });
  expect(trigger(renderer).props["aria-expanded"]).toBe(false);
  await settleExit();
  expect(renderer.root.findAllByProps({ "data-testid": "m1-model-list" })).toHaveLength(0);
});

test("the short name is what a phone sees, with the mark stepping aside at 360px", () => {
  const renderer = render();
  const name = renderer.root.findByProps({ "data-testid": "m1-model-short-name" });
  const mark = renderer.root.findByProps({ "data-testid": "m1-model-mark" });

  // The name is the control's identity on a phone; only the `max-w-20` cap and
  // the row's flex squeeze can ever cost it, never a flag.
  expect(name.props.className).toBe("m1-model-short min-w-0 max-w-20 truncate md:hidden");
  expect(name.props.className).toContain("max-w-20");
  expect(mark.props.className).toContain("[@media(min-width:360px)_and_(max-width:767px)]:hidden");
});

test("the full name stays in the toolbar above md", () => {
  const renderer = render();

  // The `md`+ name span sits beside the mark and is not affected by anything
  // the phone row does, so a desktop keeps the model's full name.
  const fullName = renderer.root.findAll(
    (node) => node.type === "span" && node.props.className === "hidden min-w-0 truncate md:inline"
  );

  expect(fullName).toHaveLength(1);
});

test("a thinking level is not offered when the caller cannot save one", () => {
  const renderer = render({ reasoning: REASONING, defaultOpen: true });

  expect(renderer.root.findAllByProps({ "data-testid": "m1-model-thinking" })).toHaveLength(0);
});

test("a model with no reasoning tiers gets no thinking rows", () => {
  const renderer = render({
    reasoning: null,
    onSelectThinking: () => {},
    defaultOpen: true
  });

  expect(renderer.root.findAllByProps({ "data-testid": "m1-model-thinking" })).toHaveLength(0);
});

test("the thinking level folds into the list below 400px", () => {
  const renderer = render({
    reasoning: REASONING,
    thinking: "medium",
    onSelectThinking: () => {},
    defaultOpen: true
  });

  const section = renderer.root.findByProps({ "data-testid": "m1-model-thinking" });
  // It draws only in the band where the row has no room for a second trigger,
  // and the separate trigger keeps the choice above that width.
  expect(section.props.className).toContain("[@media(max-width:399px)]:flex");
  expect(section.props.className).toContain("hidden");

  const rows = renderer.root.findAllByProps({ "data-testid": "m1-model-thinking-option" });
  expect(rows.map((row) => textOf(row))).toEqual(["Auto", "Off", "High", "Medium", "Low"]);
  expect(rows.map((row) => row.props["aria-pressed"])).toEqual([false, false, false, true, false]);
  const group = renderer.root.findByProps({ role: "group" });
  expect(group.props["aria-labelledby"]).toBeDefined();
  expect(textOf(renderer.root)).toContain("Thinking");
});

test("model and folded thinking rows keep a 44px touch target and 32px desktop rows", () => {
  const renderer = render({
    reasoning: REASONING,
    thinking: "medium",
    onSelectThinking: () => {},
    defaultOpen: true
  });

  const rows = [
    ...options(renderer),
    ...renderer.root.findAllByProps({ "data-testid": "m1-model-thinking-option" })
  ];
  for (const row of rows) {
    expect(row.props.className).toContain("min-h-11");
    expect(row.props.className).toContain("[@media(hover:hover)]:min-h-8");
  }
});

test("choosing a folded thinking level saves it and closes the list", async () => {
  const selected: string[] = [];
  const renderer = render({
    reasoning: REASONING,
    onSelectThinking: (choice) => selected.push(choice),
    defaultOpen: true
  });

  const rows = renderer.root.findAllByProps({ "data-testid": "m1-model-thinking-option" });
  await act(async () => {
    rows[4]!.props.onClick();
  });

  expect(selected).toEqual(["low"]);
  expect(trigger(renderer).props["aria-expanded"]).toBe(false);
  await settleExit();
  expect(renderer.root.findAllByProps({ "data-testid": "m1-model-list" })).toHaveLength(0);
});

test("compact narrows the name gap below md only", () => {
  const compact = render({ compact: true });
  const plain = render();

  // Two pixels of trigger spacing are what the longest short name needs beside
  // the phone's fifth action; the desktop trigger keeps its own rhythm.
  expect(trigger(compact).props.className).toContain("[@media(max-width:767px)]:gap-0.5");
  expect(trigger(compact).props.className).toContain("[@media(max-width:767px)]:pr-0.5");
  expect(trigger(plain).props.className).not.toContain("max-width:767px)]:gap-0.5");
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
  expect(renderer.root.findAllByProps({ "data-testid": "m1-model-list" })).toHaveLength(0);
});

test("the model list links to plans when the shell offers it", async () => {
  let opened = 0;
  const renderer = render({
    defaultOpen: true,
    onOpenPlans: () => {
      opened += 1;
    }
  });
  const link = renderer.root.findByProps({ "data-testid": "m1-model-plans" });
  expect(textOf(link)).toContain("Compare plans");
  act(() => link.props.onClick());
  expect(opened).toBe(1);
  await settleExit();
  expect(renderer.root.findAllByProps({ "data-testid": "m1-model-list" })).toHaveLength(0);

  const without = render({ defaultOpen: true });
  expect(without.root.findAllByProps({ "data-testid": "m1-model-plans" })).toHaveLength(0);
});

const POLICY = [
  { id: "gpt-oss-120b", name: "GPT-OSS 120B", minPlan: "free" as const },
  { id: "deepseek-v4-1-flash", name: "DeepSeek V4.1 Flash", minPlan: "pro" as const },
  { id: "inkling-2-small", name: "Inkling 2", minPlan: "max" as const }
];

const POLICY_MODELS: readonly M1Model[] = [
  ...MODELS.slice(0, 2),
  { ...MODELS[2]!, name: "Inkling 2 Small" },
  {
    id: "llama3-3-70b",
    name: "Llama 3.3 70B",
    shortName: "Llama",
    description: null,
    contextWindow: 131_072,
    experimental: false,
    reasoning: null
  }
];

test("the policy hides unknown models and leaves higher tiers visible but locked", async () => {
  const selected: string[] = [];
  const renderer = render({
    models: POLICY_MODELS,
    modelPolicy: POLICY,
    modelTier: "free",
    defaultOpen: true,
    onSelect: async (modelId) => {
      selected.push(modelId);
    }
  });

  const rows = options(renderer);
  expect(rows.map((row) => textOf(row))).toEqual([
    "GPT-OSS 120B Handles long documents",
    "DeepSeek V4.1 Flash Handles long documents Pro",
    "Inkling 2 Experimental Handles long documents Max"
  ]);
  expect(rows[0]!.props["aria-disabled"]).toBe(false);
  expect(rows[1]!.props["aria-disabled"]).toBe(true);
  expect(rows[2]!.props["aria-disabled"]).toBe(true);
  expect(rows[1]!.props.title).toBe("Pro models come with Pro");
  expect(rows[2]!.props.title).toBe("Max models come with Max");
  expect(renderer.root.findByProps({ "data-testid": "m1-model-hint" }).props.children).toBe(
    "Pro models come with Pro"
  );
  expect(renderer.root.findByProps({ "data-testid": "m1-model-max-hint" }).props.children).toBe(
    "Max models come with Max"
  );

  await act(async () => {
    rows[1]!.props.onClick();
    rows[2]!.props.onKeyDown({
      key: "Enter",
      preventDefault: () => {},
      stopPropagation: () => {}
    });
    rows[2]!.props.onKeyDown({
      key: " ",
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });
  expect(selected).toEqual([]);
  expect(trigger(renderer).props["aria-expanded"]).toBe(true);

  await act(async () => {
    rows[0]!.props.onClick();
  });
  expect(selected).toEqual([]);
  renderer.unmount();
});

test("a Max account can choose Max models and Max hint disappears", async () => {
  const selected: string[] = [];
  const renderer = render({
    models: POLICY_MODELS,
    modelPolicy: POLICY,
    modelTier: "max",
    defaultOpen: true,
    onSelect: async (modelId) => {
      selected.push(modelId);
    }
  });
  const rows = options(renderer);
  expect(rows.every((row) => row.props["aria-disabled"] === false)).toBe(true);
  expect(renderer.root.findAllByProps({ "data-testid": "m1-model-max-hint" })).toHaveLength(0);
  await act(async () => {
    rows[2]!.props.onClick();
  });
  expect(selected).toEqual(["inkling-2-small"]);
  renderer.unmount();
});
