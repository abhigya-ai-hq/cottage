import { expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { M1PermissionPicker } from "./M1PermissionPicker";
import type { PermissionMode } from "./permissionMode";

function textOf(instance: ReactTestInstance): string {
  return instance.children
    .map((child) => (typeof child === "string" ? child : textOf(child)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function render(
  overrides: Partial<Parameters<typeof M1PermissionPicker>[0]> = {}
): ReactTestRenderer {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<M1PermissionPicker mode="ask" onSelect={async () => {}} {...overrides} />);
  });
  return renderer;
}

function trigger(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.findByProps({ "data-testid": "m1-permission-picker-trigger" });
}

function panel(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.findByProps({ "data-testid": "m1-permission-panel" });
}

function options(renderer: ReactTestRenderer): ReactTestInstance[] {
  return renderer.root.findAllByProps({ role: "option" });
}

function keyEvent(key: string, shiftKey = false) {
  return {
    key,
    shiftKey,
    target: null as unknown,
    preventDefault: () => {},
    stopPropagation: () => {}
  };
}

async function settleExit(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
}

test("the trigger names the mode and opens the three single-select options", async () => {
  const renderer = render();

  const button = trigger(renderer);
  expect(button.props["aria-label"]).toBe("Approval mode: Ask. Change approval mode.");
  expect(button.props["aria-haspopup"]).toBe("listbox");
  expect(button.props["aria-expanded"]).toBe(false);

  await act(async () => {
    button.props.onClick();
  });

  expect(trigger(renderer).props["aria-expanded"]).toBe(true);
  expect(renderer.root.findByProps({ role: "listbox" }).props["aria-label"]).toBe("Approval mode");
  expect(options(renderer).map((row) => textOf(row))).toEqual([
    "Ask Ask before edits and commands",
    "Auto Run sandboxed actions; ask for the rest",
    "Full No prompts; sandbox and folder limits apply"
  ]);
  expect(options(renderer).map((row) => row.props["aria-selected"])).toEqual([true, false, false]);
  expect(options(renderer).map((row) => row.props["aria-checked"])).toEqual([true, false, false]);
});

test("choosing a mode calls the port and closes on success", async () => {
  const selected: PermissionMode[] = [];
  const renderer = render({
    defaultOpen: true,
    onSelect: async (mode) => {
      selected.push(mode);
    }
  });

  await act(async () => {
    await options(renderer)[1]!.props.onClick();
  });

  expect(selected).toEqual(["auto"]);
  expect(trigger(renderer).props["aria-expanded"]).toBe(false);
  await settleExit();
  expect(renderer.root.findAllByProps({ "data-testid": "m1-permission-panel" })).toHaveLength(0);
});

test("a failed mode save keeps the old mode selected, stays open, and says so", async () => {
  const renderer = render({
    defaultOpen: true,
    mode: "auto",
    onSelect: async () => {
      throw new Error("save refused");
    }
  });

  await act(async () => {
    await options(renderer)[2]!.props.onClick();
  });

  expect(trigger(renderer).props["aria-expanded"]).toBe(true);
  expect(trigger(renderer).props["aria-label"]).toContain("Auto");
  expect(options(renderer).map((row) => row.props["aria-selected"])).toEqual([false, true, false]);
  expect(renderer.root.findByProps({ "data-testid": "m1-permission-error" }).props.children).toBe(
    "Couldn't save approval mode."
  );
});

test("the shell switch is hidden when unavailable and toggles in place when present", async () => {
  const hidden = render({ defaultOpen: true });
  expect(hidden.root.findAllByProps({ "data-testid": "m1-permission-shell-switch" })).toHaveLength(
    0
  );

  const calls: boolean[] = [];
  const renderer = render({
    defaultOpen: true,
    shellEnabled: false,
    onToggleShell: async (enabled) => {
      calls.push(enabled);
    }
  });
  const toggle = renderer.root.findByProps({ role: "switch" });
  expect(toggle.props["aria-label"]).toBe("Shell commands");
  expect(toggle.props["aria-checked"]).toBe(false);

  await act(async () => {
    toggle.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(calls).toEqual([true]);
  expect(renderer.root.findByProps({ role: "switch" }).props["aria-checked"]).toBe(true);
  // The mode popover stays open while the shell switch is used.
  expect(trigger(renderer).props["aria-expanded"]).toBe(true);
});

test("the shell switch grows to a 44px touch row only without hover", () => {
  const renderer = render({
    defaultOpen: true,
    shellEnabled: false,
    onToggleShell: async () => {}
  });
  const toggle = renderer.root.findByProps({ role: "switch" });
  expect(toggle.props.className).toContain("[@media(hover:none)]:min-h-11");
  expect(toggle.props.className).toContain("px-2 py-1.5");
  expect(toggle.props["aria-label"]).toBe("Shell commands");
});

test("a refused shell save reverts the switch and shows one short error", async () => {
  const renderer = render({
    defaultOpen: true,
    shellEnabled: false,
    onToggleShell: async () => {
      throw new Error("save refused");
    }
  });

  await act(async () => {
    renderer.root.findByProps({ role: "switch" }).props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(renderer.root.findByProps({ role: "switch" }).props["aria-checked"]).toBe(false);
  expect(renderer.root.findByProps({ "data-testid": "m1-permission-error" }).props.children).toBe(
    "Couldn't save shell commands."
  );
  expect(trigger(renderer).props["aria-expanded"]).toBe(true);
});

test("the arrow keys, Home, End, Escape, and Tab follow the picker conventions", async () => {
  const renderer = render({
    defaultOpen: true,
    shellEnabled: false,
    onToggleShell: async () => {}
  });

  expect(options(renderer).map((row) => row.props.tabIndex)).toEqual([0, -1, -1]);

  await act(async () => {
    panel(renderer).props.onKeyDown(keyEvent("ArrowDown"));
  });
  expect(options(renderer).map((row) => row.props.tabIndex)).toEqual([-1, 0, -1]);

  await act(async () => {
    panel(renderer).props.onKeyDown(keyEvent("End"));
  });
  expect(options(renderer).map((row) => row.props.tabIndex)).toEqual([-1, -1, 0]);

  await act(async () => {
    panel(renderer).props.onKeyDown(keyEvent("Home"));
  });
  expect(options(renderer).map((row) => row.props.tabIndex)).toEqual([0, -1, -1]);

  await act(async () => {
    panel(renderer).props.onKeyDown(keyEvent("Escape"));
  });
  expect(trigger(renderer).props["aria-expanded"]).toBe(false);
  await settleExit();
  expect(renderer.root.findAllByProps({ "data-testid": "m1-permission-panel" })).toHaveLength(0);

  const second = render({ defaultOpen: true });
  await act(async () => {
    panel(second).props.onKeyDown(keyEvent("Tab"));
  });
  expect(trigger(second).props["aria-expanded"]).toBe(false);
});

test("a pointer outside closes the popover", async () => {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const previous = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    addEventListener(type: string, listener: (event: unknown) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      listeners.get(type)?.delete(listener);
    },
    activeElement: null
  };
  try {
    const renderer = render({ defaultOpen: true });
    await act(async () => {
      for (const listener of listeners.get("pointerdown") ?? []) listener({ target: {} });
    });
    expect(trigger(renderer).props["aria-expanded"]).toBe(false);
  } finally {
    if (previous === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = previous;
    }
  }
});

test("the tray popover clamps inside the viewport once it mounts", () => {
  const previousWindow = (globalThis as { window?: unknown }).window;
  const previousDocument = (globalThis as { document?: unknown }).document;
  const anchorNode = {
    getBoundingClientRect: () => ({
      left: 8,
      right: 382,
      top: 690,
      bottom: 752,
      width: 374,
      height: 62
    })
  };
  const triggerNode = {
    getBoundingClientRect: () => ({
      left: 290,
      right: 378,
      top: 748,
      bottom: 792,
      width: 88,
      height: 44
    }),
    closest: () => anchorNode,
    focus: () => {}
  };
  const panelNode = {
    getBoundingClientRect: () => ({
      left: 0,
      right: 336,
      top: 0,
      bottom: 200,
      width: 336,
      height: 200
    }),
    removeAttribute: () => {},
    setAttribute: () => {}
  };
  const genericNode = {
    getBoundingClientRect: () => ({
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
      width: 0,
      height: 0
    }),
    closest: () => null,
    contains: () => false,
    focus: () => {},
    blur: () => {},
    removeAttribute: () => {},
    setAttribute: () => {}
  };
  (globalThis as { window?: unknown }).window = {
    innerWidth: 390,
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  (globalThis as { document?: unknown }).document = {
    activeElement: null,
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  try {
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        <M1PermissionPicker mode="ask" onSelect={async () => {}} variant="tray" />,
        {
          createNodeMock: (element: ReactElement) => {
            const props = element.props as { "data-testid"?: string; className?: string };
            if (props["data-testid"] === "m1-permission-picker-trigger") return triggerNode;
            if (props.className?.includes("absolute bottom-full")) return panelNode;
            return genericNode;
          }
        }
      );
    });

    act(() => {
      trigger(renderer).props.onClick();
    });

    const wrapper = renderer.root.find(
      (node) => node.type === "div" && node.props.style?.left !== undefined
    );
    expect(wrapper.props.style.left).toBe(38);
  } finally {
    if (previousWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = previousWindow;
    }
    if (previousDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = previousDocument;
    }
  }
});
