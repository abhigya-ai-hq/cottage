import { expect, test } from "bun:test";
import { useState, type ReactElement, type RefObject } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { M1Sheet } from "./M1Sheet";

type FocusNode = {
  focus: () => void;
  getAttribute: (name: string) => string | null;
  querySelectorAll: (selector: string) => readonly FocusNode[];
  contains: (node: unknown) => boolean;
};

function focusMock(focused: string[]) {
  return (element: ReactElement): FocusNode | null => {
    const props = element.props as Record<string, unknown>;
    if (props["data-testid"] !== "test-sheet") return null;

    const first: FocusNode = {
      focus: () => focused.push("first-control"),
      getAttribute: () => null,
      querySelectorAll: () => [],
      contains: () => false
    };

    return {
      focus: () => focused.push("panel"),
      getAttribute: () => null,
      querySelectorAll: () => [first],
      contains: () => false
    };
  };
}

function sheetElement(overrides: Partial<Parameters<typeof M1Sheet>[0]> = {}): ReactElement {
  return (
    <M1Sheet
      open
      onOpenChange={() => {}}
      title="Settings"
      description="Preferences for this device."
      testId="test-sheet"
      footer={<div>Footer content</div>}
      {...overrides}
    >
      <p>Body content</p>
    </M1Sheet>
  );
}

function renderSheet(
  overrides: Partial<Parameters<typeof M1Sheet>[0]> = {},
  focused: string[] = []
): ReactTestRenderer {
  let root!: ReactTestRenderer;
  act(() => {
    root = create(sheetElement(overrides), { createNodeMock: focusMock(focused) });
  });
  return root;
}

/** Let a real exit timer elapse. The surface holds for 180 ms. */
async function settleExit(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
  });
}

test("renders inline with dialog semantics, title, description, and a named close control", () => {
  const root = renderSheet();

  const dialog = root.root.findByProps({ role: "dialog" });
  const heading = root.root.findByType("h2");
  const description = root.root.findByProps({
    children: "Preferences for this device."
  });

  expect(dialog.props["aria-modal"]).toBe("true");
  expect(dialog.props["aria-labelledby"]).toBe(heading.props.id);
  expect(dialog.props["aria-describedby"]).toBe(description.props.id);
  expect(dialog.props["data-m1-portal"]).toBe(true);
  expect(dialog.props["data-side"]).toBe("right");
  expect(dialog.props["data-testid"]).toBe("test-sheet");

  const overlay = root.root.findByProps({ "data-testid": "test-sheet-overlay" });
  expect(overlay.props["data-m1-portal"]).toBe(true);
  expect(overlay.props.style.backgroundColor).toBe("hsl(24 10% 10% / 0.55)");

  const close = root.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === "Close");
  expect(close).toBeDefined();
  expect(root.root.findByProps({ children: "Footer content" })).toBeDefined();
  expect(root.root.findByProps({ children: "Body content" })).toBeDefined();

  // No portal is created in the no-document fallback.
  expect(root.root.findAllByProps({ "data-m1-portal": true }).length).toBe(2);
});

test("focuses the first control when it opens", () => {
  const focused: string[] = [];
  const root = renderSheet({}, focused);
  expect(focused).toContain("first-control");
  root.unmount();
});

test("closes from the close control", () => {
  const changes: boolean[] = [];
  const root = renderSheet({ onOpenChange: (open) => changes.push(open) });

  const close = root.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === "Close");
  act(() => close?.props.onClick());

  expect(changes).toEqual([false]);
  root.unmount();
});

test("closes on Escape without letting the key reach the app", () => {
  const changes: boolean[] = [];
  let prevented = 0;
  let stopped = 0;
  const root = renderSheet({ onOpenChange: (open) => changes.push(open) });
  const overlay = root.root.findByProps({ "data-testid": "test-sheet-overlay" });

  act(() =>
    overlay.props.onKeyDown({
      key: "Escape",
      preventDefault: () => {
        prevented += 1;
      },
      stopPropagation: () => {
        stopped += 1;
      }
    })
  );

  expect(changes).toEqual([false]);
  expect(prevented).toBe(1);
  expect(stopped).toBe(1);
  root.unmount();
});

test("closes on a scrim click but not on a click inside the panel", () => {
  const changes: boolean[] = [];
  const root = renderSheet({ onOpenChange: (open) => changes.push(open) });
  const overlay = root.root.findByProps({ "data-testid": "test-sheet-overlay" });
  const dialog = root.root.findByProps({ role: "dialog" });

  act(() => overlay.props.onClick({ target: dialog, currentTarget: overlay }));
  expect(changes).toEqual([]);

  act(() => overlay.props.onClick({ target: overlay, currentTarget: overlay }));
  expect(changes).toEqual([false]);
  root.unmount();
});

test("renders nothing while closed", () => {
  const root = renderSheet({ open: false });
  expect(root.toJSON()).toBeNull();
  root.unmount();
});

test("plays the exit before it unmounts, mirroring the entrance", async () => {
  const root = renderSheet();
  const open = root.root.findByProps({ role: "dialog" });
  expect(open.props["data-state"]).toBe("open");
  expect(open.props.className).toContain("animate-in");
  expect(open.props.className).toContain("slide-in-from-right-2");
  expect(open.props.className).toContain("duration-260");

  act(() => {
    root.update(sheetElement({ open: false }));
  });

  // Still mounted: the exit needs a surface to animate.
  const closing = root.root.findByProps({ role: "dialog" });
  expect(closing.props["data-state"]).toBe("closed");
  expect(closing.props.className).toContain("animate-out");
  expect(closing.props.className).toContain("slide-out-to-right-2");
  expect(closing.props.className).toContain("duration-180");

  await settleExit();

  expect(root.toJSON()).toBeNull();
  root.unmount();
});

test("keeps a surface that is asked back before its exit finishes", async () => {
  const root = renderSheet();

  act(() => {
    root.update(sheetElement({ open: false }));
  });
  act(() => {
    root.update(sheetElement({ open: true }));
  });

  await settleExit();

  const dialog = root.root.findByProps({ role: "dialog" });
  const overlay = root.root.findByProps({ "data-testid": "test-sheet-overlay" });
  expect(dialog.props["data-state"]).toBe("open");
  // The surface never left: replaying the entrance would dip it to opacity 0.
  expect(dialog.props.className).not.toContain("animate-in");
  expect(overlay.props.className).not.toContain("animate-in");
  expect(overlay.props.className).toContain("opacity-100");
  root.unmount();
});

test("gives each side an exit that mirrors its entrance", async () => {
  const sides = [
    {
      side: "center" as const,
      entrance: "zoom-in-95",
      exit: "zoom-out-95",
      duration: "duration-180",
      exitDuration: "duration-120"
    },
    {
      side: "bottom" as const,
      entrance: "slide-in-from-bottom-2",
      exit: "slide-out-to-bottom-2",
      duration: "duration-260",
      exitDuration: "duration-180"
    }
  ];

  for (const entry of sides) {
    const root = renderSheet({ side: entry.side });
    const open = root.root.findByProps({ role: "dialog" });
    expect(open.props.className).toContain(entry.entrance);
    expect(open.props.className).toContain(entry.duration);

    act(() => {
      root.update(sheetElement({ side: entry.side, open: false }));
    });

    const closing = root.root.findByProps({ role: "dialog" });
    expect(closing.props["data-state"]).toBe("closed");
    expect(closing.props.className).toContain("animate-out");
    expect(closing.props.className).toContain(entry.exit);
    expect(closing.props.className).toContain(entry.exitDuration);

    await settleExit();
    expect(root.toJSON()).toBeNull();
    root.unmount();
  }
});

function focusTarget(
  name: string,
  focused: string[],
  options: { readonly connected?: boolean } = {}
): { focus: () => void; isConnected: boolean } {
  return {
    isConnected: options.connected ?? true,
    focus: () => focused.push(name)
  };
}

test("restores focus to a connected trigger when closed with Escape", () => {
  const focused: string[] = [];
  const trigger = focusTarget("trigger", focused);
  const triggerRef = { current: trigger as unknown as HTMLElement };

  function EscapeSheet(): ReactElement {
    const [open, setOpen] = useState(true);
    return (
      <M1Sheet
        open={open}
        onOpenChange={setOpen}
        title="Settings"
        testId="test-sheet"
        returnFocusRef={triggerRef as RefObject<HTMLElement | null>}
      >
        <p>Body content</p>
      </M1Sheet>
    );
  }

  let root!: ReactTestRenderer;
  act(() => {
    root = create(<EscapeSheet />, { createNodeMock: focusMock(focused) });
  });
  focused.length = 0;
  const overlay = root.root.findByProps({ "data-testid": "test-sheet-overlay" });
  act(() =>
    overlay.props.onKeyDown({
      key: "Escape",
      preventDefault: () => {},
      stopPropagation: () => {}
    })
  );

  expect(focused).toEqual(["trigger"]);
  act(() => root.unmount());
});

test("successful cancellation moves focus to the stable fallback when the trigger unmounted", () => {
  const focused: string[] = [];
  const trigger = focusTarget("trigger", focused);
  const fallback = focusTarget("fallback-root", focused);
  const triggerRef = { current: trigger as unknown as HTMLElement };
  const fallbackRef = { current: fallback as unknown as HTMLElement };
  const root = renderSheet(
    {
      returnFocusRef: triggerRef as RefObject<HTMLElement | null>,
      fallbackFocusRef: fallbackRef as RefObject<HTMLElement | null>
    },
    focused
  );
  focused.length = 0;

  // The canceled overview removes the cancel trigger while the sheet closes.
  trigger.isConnected = false;
  act(() => {
    root.update(
      sheetElement({
        open: false,
        returnFocusRef: triggerRef as RefObject<HTMLElement | null>,
        fallbackFocusRef: fallbackRef as RefObject<HTMLElement | null>
      })
    );
  });

  expect(focused).toEqual(["fallback-root"]);
  expect(focused).not.toContain("trigger");
  act(() => root.unmount());
});

test("keeps returning focus to the trigger when it is still connected", () => {
  const focused: string[] = [];
  const trigger = focusTarget("trigger", focused);
  const fallback = focusTarget("fallback-root", focused);
  const triggerRef = { current: trigger as unknown as HTMLElement };
  const fallbackRef = { current: fallback as unknown as HTMLElement };
  const root = renderSheet(
    {
      returnFocusRef: triggerRef as RefObject<HTMLElement | null>,
      fallbackFocusRef: fallbackRef as RefObject<HTMLElement | null>
    },
    focused
  );
  focused.length = 0;

  act(() => {
    root.update(
      sheetElement({
        open: false,
        returnFocusRef: triggerRef as RefObject<HTMLElement | null>,
        fallbackFocusRef: fallbackRef as RefObject<HTMLElement | null>
      })
    );
  });

  expect(focused).toEqual(["trigger"]);
  expect(focused).not.toContain("fallback-root");
  act(() => root.unmount());
});
