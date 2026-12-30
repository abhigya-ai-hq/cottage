import { expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { SidebarResizeHandle, type SidebarResizeHandleProps } from "./SidebarResizeHandle";

type Change = [number, boolean];

function pointerEvent(
  options: {
    clientX?: number;
    pointerId?: number;
    startWidth?: number;
    captured?: boolean;
  } = {}
) {
  const captured = options.captured ?? false;
  const element = {
    focus: () => {},
    setPointerCapture: () => {},
    hasPointerCapture: () => captured,
    releasePointerCapture: () => {},
    parentElement:
      options.startWidth === undefined
        ? null
        : {
            getBoundingClientRect: () => ({ width: options.startWidth, height: 800 })
          }
  };

  return {
    button: 0,
    clientX: options.clientX ?? 0,
    pointerId: options.pointerId ?? 1,
    preventDefault: () => {},
    currentTarget: element
  };
}

function keyEvent(key: string, shiftKey = false) {
  return { key, shiftKey, preventDefault: () => {} };
}

function renderHandle(
  changes: Change[],
  overrides: Partial<SidebarResizeHandleProps> = {},
  resets: { count: number } = { count: 0 }
): ReactTestRenderer {
  const props: SidebarResizeHandleProps = {
    width: 280,
    minWidth: 240,
    maxWidth: 420,
    onChange: (width, commit) => changes.push([width, commit]),
    onReset: () => {
      resets.count += 1;
    },
    ...overrides
  };

  let root!: ReactTestRenderer;
  act(() => {
    root = create(<SidebarResizeHandle {...props} />);
  });
  return root;
}

test("the handle is a named window splitter with a value range", () => {
  const originalWindow = globalThis.window;
  globalThis.window = { innerWidth: 1400 } as unknown as Window & typeof globalThis;
  try {
    const root = renderHandle([]);
    const handle = root.root.findByProps({ "data-testid": "m1-sidebar-resizer" });

    expect(handle.props.role).toBe("separator");
    expect(handle.props["aria-orientation"]).toBe("vertical");
    expect(handle.props["aria-label"]).toBe("Resize sidebar");
    expect(handle.props["aria-controls"]).toBe("m1-sidebar");
    expect(handle.props["aria-valuemin"]).toBe(240);
    expect(handle.props["aria-valuemax"]).toBe(420);
    expect(handle.props["aria-valuenow"]).toBe(280);
    expect(handle.props["aria-valuetext"]).toBe("Sidebar width, about 20 percent");
    expect(handle.props.tabIndex).toBe(0);

    root.unmount();
  } finally {
    globalThis.window = originalWindow;
  }
});

test("the strip starts on the column edge and covers it on hover", () => {
  const root = renderHandle([]);
  const handle = root.root.findByProps({ "data-testid": "m1-sidebar-resizer" });

  // The drawn seam is the column's right hairline: the target starts at the
  // rail's right edge and runs into the chat. The hairline is the 1px that
  // covers that edge.
  expect(handle.props.className).toContain("left-full");
  expect(handle.props.className).toContain("inset-y-0");
  expect(handle.props.className).toContain("w-7");
  expect(handle.props.className).toContain("[@media(hover:none)]:w-6");
  expect(handle.props.className).toContain("[@media(pointer:coarse)]:after:w-11");
  expect(handle.props.className).toContain("[@media(pointer:coarse)]:after:inset-y-0");
  // Anchored on the rail edge, never centred on the 24px strip: a centred 44px
  // box reaches into the column and covers the rail's scrollbar.
  expect(handle.props.className).toContain("[@media(pointer:coarse)]:after:left-0");
  expect(handle.props.className).not.toContain("[@media(pointer:coarse)]:after:left-1/2");
  expect(handle.props.className).not.toContain("[@media(pointer:coarse)]:after:-translate-x-1/2");

  root.unmount();
});

test("a drag reports live widths and commits once on release", () => {
  const changes: Change[] = [];
  const root = renderHandle(changes);
  const handle = root.root.findByProps({ "data-testid": "m1-sidebar-resizer" });

  act(() => {
    handle.props.onPointerDown(pointerEvent({ startWidth: 280 }));
  });
  // The rail is read at pointer-down, so a clamped 300px rail does not jump.
  expect(handle.props["data-dragging"]).toBe("true");

  act(() => {
    handle.props.onPointerMove(pointerEvent({ clientX: 42 }));
  });
  // 280 + 42 snaps to the 4px grid: 324.
  expect(changes).toEqual([[324, false]]);

  act(() => {
    handle.props.onPointerUp(pointerEvent({ clientX: 42 }));
  });
  expect(changes).toEqual([
    [324, false],
    [324, true]
  ]);
  expect(handle.props["data-dragging"]).toBeUndefined();

  root.unmount();
});

test("a drag clamps to the viewport's maximum", () => {
  const changes: Change[] = [];
  const root = renderHandle(changes, { maxWidth: 292 });
  const handle = root.root.findByProps({ "data-testid": "m1-sidebar-resizer" });

  act(() => {
    handle.props.onPointerDown(pointerEvent({ startWidth: 280 }));
  });
  act(() => {
    handle.props.onPointerMove(pointerEvent({ clientX: 200 }));
  });
  act(() => {
    handle.props.onPointerUp(pointerEvent({ clientX: 200 }));
  });

  expect(changes).toEqual([
    [292, false],
    [292, true]
  ]);

  root.unmount();
});

test("a click without movement does not rewrite the preference", () => {
  const changes: Change[] = [];
  const root = renderHandle(changes);
  const handle = root.root.findByProps({ "data-testid": "m1-sidebar-resizer" });

  act(() => {
    handle.props.onPointerDown(pointerEvent({ startWidth: 280 }));
  });
  act(() => {
    handle.props.onPointerUp(pointerEvent());
  });

  // A clamped viewport may show 300px while the stored preference is 420. A
  // stray click must not overwrite it with the narrow width.
  expect(changes).toEqual([]);

  root.unmount();
});

test("a keypress at a viewport-clamped bound commits nothing", () => {
  const changes: Change[] = [];
  // The visible width is already the maximum; the stored preference is wider
  // than the viewport allows and must survive the keypress.
  const root = renderHandle(changes, { width: 292, maxWidth: 292 });
  const handle = root.root.findByProps({ "data-testid": "m1-sidebar-resizer" });

  act(() => {
    handle.props.onKeyDown(keyEvent("ArrowRight"));
  });
  act(() => {
    handle.props.onKeyDown(keyEvent("End"));
  });

  expect(changes).toEqual([]);

  act(() => {
    handle.props.onKeyDown(keyEvent("ArrowLeft"));
  });
  // A real move still commits, so the bound above is not a dead control.
  expect(changes).toEqual([[284, true]]);

  root.unmount();
});

test("Home at the minimum commits nothing", () => {
  const changes: Change[] = [];
  const root = renderHandle(changes, { width: 240 });
  const handle = root.root.findByProps({ "data-testid": "m1-sidebar-resizer" });

  act(() => {
    handle.props.onKeyDown(keyEvent("Home"));
  });
  act(() => {
    handle.props.onKeyDown(keyEvent("ArrowLeft"));
  });

  expect(changes).toEqual([]);

  root.unmount();
});

test("the keyboard resizes, jumps to the bounds, and resets through the owner", () => {
  const changes: Change[] = [];
  const resets = { count: 0 };
  const root = renderHandle(changes, {}, resets);
  const handle = root.root.findByProps({ "data-testid": "m1-sidebar-resizer" });

  act(() => {
    handle.props.onKeyDown(keyEvent("ArrowLeft"));
  });
  expect(changes.at(-1)).toEqual([272, true]);

  act(() => {
    handle.props.onKeyDown(keyEvent("ArrowRight", true));
  });
  expect(changes.at(-1)).toEqual([312, true]);

  act(() => {
    handle.props.onKeyDown(keyEvent("End"));
  });
  expect(changes.at(-1)).toEqual([420, true]);

  act(() => {
    handle.props.onKeyDown(keyEvent("Home"));
  });
  expect(changes.at(-1)).toEqual([240, true]);

  const beforeReset = changes.length;
  act(() => {
    handle.props.onKeyDown(keyEvent("Enter"));
  });
  expect(resets.count).toBe(1);
  expect(changes.length).toBe(beforeReset);

  act(() => {
    handle.props.onDoubleClick();
  });
  expect(resets.count).toBe(2);

  // Anything else is left to the page.
  const before = changes.length;
  act(() => {
    handle.props.onKeyDown(keyEvent("Tab"));
  });
  expect(changes.length).toBe(before);

  root.unmount();
});
