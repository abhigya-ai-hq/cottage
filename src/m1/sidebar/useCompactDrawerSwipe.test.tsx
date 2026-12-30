import { afterEach, expect, test } from "bun:test";
import { useState, type ReactElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { isSidebarEdgeArmed, setSidebarEdgeArmed } from "./sidebarSwipe";
import { useCompactDrawerSwipe } from "./useCompactDrawerSwipe";

type Listener = (event: unknown) => void;
type ListenerEntry = { type: string; listener: Listener; capture: boolean };

type FakeWindow = {
  matchMedia: (query: string) => { matches: boolean };
  addEventListener: (type: string, listener: Listener, capture?: boolean) => void;
  removeEventListener: (type: string, listener: Listener, capture?: boolean) => void;
};

type FakeWindowController = {
  window: FakeWindow;
  dispatch: (type: string, event?: unknown) => void;
  listeners: (type: string) => Listener[];
};

function installFakeWindow(options: { reducedMotion?: boolean } = {}): FakeWindowController {
  const entries: ListenerEntry[] = [];

  const window: FakeWindow = {
    matchMedia: (query: string) => ({
      matches: query.includes("prefers-reduced-motion") && options.reducedMotion === true
    }),
    addEventListener: (type, listener, capture = false) => {
      entries.push({ type, listener, capture });
    },
    removeEventListener: (type, listener, capture = false) => {
      const index = entries.findIndex(
        (entry) => entry.type === type && entry.listener === listener && entry.capture === capture
      );
      if (index >= 0) entries.splice(index, 1);
    }
  };

  return {
    window,
    dispatch: (type, event) => {
      for (const entry of [...entries]) {
        if (entry.type === type) entry.listener(event);
      }
    },
    listeners: (type) =>
      entries.filter((entry) => entry.type === type).map((entry) => entry.listener)
  };
}

type MockNode = {
  readonly id: string;
  readonly style: Record<string, string>;
  capturedPointerId: number | null;
  setPointerCapture: (pointerId: number) => void;
  releasePointerCapture: (pointerId: number) => void;
  hasPointerCapture: (pointerId: number) => boolean;
  setAttribute: () => void;
  removeAttribute: () => void;
  focus: () => void;
  contains: () => boolean;
  querySelector: () => null;
  querySelectorAll: () => [];
};

function createNodes() {
  const nodes = new Map<string, MockNode>();

  const nodeFor = (id: string): MockNode => {
    const existing = nodes.get(id);
    if (existing !== undefined) return existing;
    const node: MockNode = {
      id,
      style: {},
      capturedPointerId: null,
      setPointerCapture: (pointerId) => {
        node.capturedPointerId = pointerId;
      },
      releasePointerCapture: (pointerId) => {
        if (node.capturedPointerId === pointerId) node.capturedPointerId = null;
      },
      hasPointerCapture: (pointerId) => node.capturedPointerId === pointerId,
      setAttribute: () => {},
      removeAttribute: () => {},
      focus: () => {},
      contains: () => false,
      querySelector: () => null,
      querySelectorAll: () => []
    };
    nodes.set(id, node);
    return node;
  };

  const createNodeMock = (element: ReactElement): MockNode => {
    const props = element.props as Record<string, unknown>;
    const testId = props["data-testid"];
    if (typeof testId === "string") return nodeFor(testId);
    if (typeof element.type === "string") return nodeFor(element.type);
    return nodeFor("node");
  };

  return { nodeFor, createNodeMock };
}

type HostProps = {
  initialOpen: boolean;
  initialCompact: boolean;
  onOpen: () => void;
  onClose: () => void;
  controller: {
    setOpen?: (open: boolean) => void;
    setCompact?: (compact: boolean) => void;
  };
};

function Host({ initialOpen, initialCompact, onOpen, onClose, controller }: HostProps) {
  const [open, setOpen] = useState(initialOpen);
  const [compact, setCompact] = useState(initialCompact);
  controller.setOpen = setOpen;
  controller.setCompact = setCompact;
  const drawer = useCompactDrawerSwipe({
    compact,
    open,
    onOpen: () => {
      onOpen();
      setOpen(true);
    },
    onClose: () => {
      onClose();
      setOpen(false);
    }
  });

  return (
    <div ref={drawer.rootRef} data-testid="root" data-motion={drawer.motion} {...drawer.bind}>
      {drawer.present ? (
        <>
          <div data-testid="scrim" data-motion={drawer.motion} role="presentation" />
          <aside data-testid="panel" data-motion={drawer.motion} />
        </>
      ) : null}
    </div>
  );
}

let mounted: ReactTestRenderer[] = [];
const originalWindow = Reflect.get(globalThis, "window");

afterEach(() => {
  for (const renderer of mounted) {
    act(() => renderer.unmount());
  }
  mounted = [];
  if (originalWindow === undefined) Reflect.deleteProperty(globalThis, "window");
  else Reflect.set(globalThis, "window", originalWindow);
  setSidebarEdgeArmed(false);
});

function renderHost(
  options: {
    initialOpen?: boolean;
    compact?: boolean;
    reducedMotion?: boolean;
  } = {}
) {
  const fake = installFakeWindow({ reducedMotion: options.reducedMotion });
  Reflect.set(globalThis, "window", fake.window);
  const nodes = createNodes();
  const openCalls: number[] = [];
  const closeCalls: number[] = [];
  const controller: {
    setOpen?: (open: boolean) => void;
    setCompact?: (compact: boolean) => void;
  } = {};

  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(
      <Host
        initialOpen={options.initialOpen ?? false}
        initialCompact={options.compact ?? true}
        onOpen={() => openCalls.push(1)}
        onClose={() => closeCalls.push(1)}
        controller={controller}
      />,
      { createNodeMock: nodes.createNodeMock }
    );
  });
  mounted.push(renderer);

  const root = () => renderer.root.findByProps({ "data-testid": "root" });
  const panel = () => renderer.root.findAllByProps({ "data-testid": "panel" })[0] ?? null;
  const scrim = () => renderer.root.findAllByProps({ "data-testid": "scrim" })[0] ?? null;

  return {
    renderer,
    fake,
    nodes,
    openCalls,
    closeCalls,
    root,
    panel,
    scrim,
    setOpen(next: boolean) {
      act(() => controller.setOpen?.(next));
    },
    setCompact(next: boolean) {
      act(() => controller.setCompact?.(next));
    }
  };
}

type PointerOverrides = {
  id?: number;
  type?: string;
  target?: unknown;
  isPrimary?: boolean;
  button?: number;
  defaultPrevented?: boolean;
};

function nativePointer(
  x: number,
  y: number,
  overrides: PointerOverrides = {}
): Record<string, unknown> {
  return {
    pointerId: overrides.id ?? 1,
    pointerType: overrides.type ?? "touch",
    clientX: x,
    clientY: y,
    button: overrides.button ?? 0,
    isPrimary: overrides.isPrimary ?? true,
    target: overrides.target ?? null,
    defaultPrevented: overrides.defaultPrevented ?? false
  };
}

function reactPointer(
  x: number,
  y: number,
  currentTarget: unknown,
  overrides: PointerOverrides = {},
  preventDefault: () => void = () => {}
): Record<string, unknown> {
  return {
    ...nativePointer(x, y, overrides),
    currentTarget,
    cancelable: true,
    preventDefault
  };
}

function wait(ms: number): Promise<void> {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function dispatchClick(host: ReturnType<typeof renderHost>) {
  const preventDefault = { calls: 0 };
  const stopImmediatePropagation = { calls: 0 };
  host.fake.dispatch("click", {
    preventDefault: () => {
      preventDefault.calls += 1;
    },
    stopImmediatePropagation: () => {
      stopImmediatePropagation.calls += 1;
    }
  });
  return { preventDefault, stopImmediatePropagation };
}

function openSwipe(host: ReturnType<typeof renderHost>, startX: number, endX: number) {
  act(() => {
    host.fake.dispatch("pointerdown", nativePointer(startX, 200));
    host.fake.dispatch("pointermove", nativePointer(endX, 200));
    host.fake.dispatch("pointerup", nativePointer(endX, 200));
  });
}

test("a closed compact drawer arms quote arbitration and listens for edge swipes", () => {
  const host = renderHost();
  expect(isSidebarEdgeArmed()).toBe(true);
  expect(host.fake.listeners("pointerdown")).toHaveLength(1);
  expect(host.fake.listeners("pointermove")).toHaveLength(1);
  expect(host.fake.listeners("pointerup")).toHaveLength(1);
  expect(host.fake.listeners("pointercancel")).toHaveLength(1);

  host.setOpen(true);
  expect(isSidebarEdgeArmed()).toBe(false);
  expect(host.fake.listeners("pointerdown")).toHaveLength(0);

  host.setCompact(false);
  expect(isSidebarEdgeArmed()).toBe(false);
  expect(host.fake.listeners("pointerdown")).toHaveLength(0);
});

test("a non-compact drawer neither arms nor listens", () => {
  const host = renderHost({ compact: false });
  expect(isSidebarEdgeArmed()).toBe(false);
  expect(host.fake.listeners("pointerdown")).toHaveLength(0);
});

test("an opening swipe waits for release and then enters with the drawer animation", () => {
  const host = renderHost();

  act(() => {
    host.fake.dispatch("pointerdown", nativePointer(40, 200));
    host.fake.dispatch("pointermove", nativePointer(70, 200));
  });

  // Nothing tracks the finger: the drawer is not mounted mid-drag.
  expect(host.panel()).toBeNull();
  expect(host.openCalls).toHaveLength(0);

  act(() => {
    host.fake.dispatch("pointerup", nativePointer(70, 200));
  });

  expect(host.openCalls).toHaveLength(1);
  const panel = host.panel();
  expect(panel).not.toBeNull();
  expect(panel!.props["data-motion"]).toBe("enter");
  expect(host.scrim()!.props["data-motion"]).toBe("enter");
  expect(host.nodes.nodeFor("panel").style.transform ?? "").toBe("");
});

test("the opening swipe commits at the threshold distance and ignores shorter pulls", () => {
  const host = renderHost();
  openSwipe(host, 40, 63);
  expect(host.openCalls).toEqual([]);
  expect(host.panel()).toBeNull();

  openSwipe(host, 56, 80);
  expect(host.openCalls).toHaveLength(1);
});

test("vertical, leftward, and diagonal opening drags are abandoned", () => {
  const host = renderHost();

  act(() => {
    host.fake.dispatch("pointerdown", nativePointer(40, 200));
    host.fake.dispatch("pointermove", nativePointer(55, 260));
    host.fake.dispatch("pointermove", nativePointer(120, 260));
    host.fake.dispatch("pointerup", nativePointer(120, 260));
  });

  act(() => {
    host.fake.dispatch("pointerdown", nativePointer(40, 200));
    host.fake.dispatch("pointermove", nativePointer(10, 200));
    host.fake.dispatch("pointermove", nativePointer(140, 200));
    host.fake.dispatch("pointerup", nativePointer(140, 200));
  });

  act(() => {
    host.fake.dispatch("pointerdown", nativePointer(40, 200));
    host.fake.dispatch("pointermove", nativePointer(80, 240));
    host.fake.dispatch("pointerup", nativePointer(80, 240));
  });

  expect(host.openCalls).toEqual([]);
  expect(host.panel()).toBeNull();
});

test("opening only starts inside the left zone, for touch or pen, without modifiers", () => {
  const host = renderHost();
  const overlayTarget = {
    closest: (selector: string) => (selector.includes("data-m1-portal") ? {} : null)
  };

  for (const startX of [0, 23, 24, 56, 57, 120]) {
    const overrides: PointerOverrides =
      startX === 24
        ? { type: "mouse" }
        : startX === 56
          ? { isPrimary: false }
          : startX === 57
            ? { button: 2 }
            : startX === 120
              ? { target: overlayTarget }
              : startX === 0
                ? { defaultPrevented: true }
                : {};
    act(() => {
      host.fake.dispatch("pointerdown", nativePointer(startX, 200, overrides));
      host.fake.dispatch("pointermove", nativePointer(startX + 80, 200, overrides));
      host.fake.dispatch("pointerup", nativePointer(startX + 80, 200, overrides));
    });
  }

  expect(host.openCalls).toEqual([]);

  openSwipe(host, 24, 80);
  expect(host.openCalls).toHaveLength(1);
});

test("a pen swipe inside the zone opens too", () => {
  const host = renderHost();
  act(() => {
    host.fake.dispatch("pointerdown", nativePointer(40, 200, { type: "pen" }));
    host.fake.dispatch("pointermove", nativePointer(70, 200, { type: "pen" }));
    host.fake.dispatch("pointerup", nativePointer(70, 200, { type: "pen" }));
  });
  expect(host.openCalls).toHaveLength(1);
});

test("a cancelled opening swipe does not open", () => {
  const host = renderHost();
  act(() => {
    host.fake.dispatch("pointerdown", nativePointer(40, 200));
    host.fake.dispatch("pointermove", nativePointer(80, 200));
    host.fake.dispatch("pointercancel", nativePointer(80, 200));
  });
  expect(host.openCalls).toEqual([]);
  expect(host.panel()).toBeNull();
});

test("a claimed opening drag suppresses its trailing click and releases suppression", async () => {
  const host = renderHost();
  act(() => {
    host.fake.dispatch("pointerdown", nativePointer(40, 200));
    host.fake.dispatch("pointermove", nativePointer(70, 200));
    host.fake.dispatch("pointerup", nativePointer(70, 200));
  });
  expect(host.fake.listeners("click")).toHaveLength(1);

  const click = dispatchClick(host);
  expect(click.preventDefault.calls).toBe(1);
  expect(click.stopImmediatePropagation.calls).toBe(1);
  expect(host.fake.listeners("click")).toHaveLength(0);

  // A short, claimed drag that does not commit still drops its click listener.
  const second = renderHost();
  act(() => {
    second.fake.dispatch("pointerdown", nativePointer(40, 200));
    second.fake.dispatch("pointermove", nativePointer(52, 200));
    second.fake.dispatch("pointerup", nativePointer(52, 200));
  });
  expect(second.openCalls).toEqual([]);
  expect(second.fake.listeners("click")).toHaveLength(1);
  await wait(110);
  expect(second.fake.listeners("click")).toHaveLength(0);
});

test("a leftward swipe on the open drawer surface closes it and plays the exit before unmount", async () => {
  const host = renderHost({ initialOpen: true });
  const root = host.root();
  const rootNode = host.nodes.nodeFor("root");
  expect(root.props.onPointerDown).toBeDefined();

  act(() => {
    root.props.onPointerDown(reactPointer(300, 200, rootNode));
    root.props.onPointerMove(reactPointer(270, 200, rootNode));
    root.props.onPointerUp(reactPointer(270, 200, rootNode));
  });

  expect(host.closeCalls).toHaveLength(1);
  expect(host.panel()!.props["data-motion"]).toBe("exit");
  expect(host.scrim()!.props["data-motion"]).toBe("exit");

  await wait(220);
  expect(host.panel()).toBeNull();
});

test("closing commits at the threshold and ignores shorter, vertical, or rightward drags", () => {
  const host = renderHost({ initialOpen: true });
  const root = host.root();
  const rootNode = host.nodes.nodeFor("root");

  const drag = (fromX: number, toX: number, toY = 200) => {
    act(() => {
      root.props.onPointerDown(reactPointer(fromX, 200, rootNode));
      root.props.onPointerMove(reactPointer(toX, toY, rootNode));
      root.props.onPointerUp(reactPointer(toX, toY, rootNode));
    });
  };

  drag(300, 277);
  drag(300, 330);
  drag(300, 250, 280);
  drag(300, 260, 250);
  expect(host.closeCalls).toEqual([]);
  expect(host.panel()).not.toBeNull();
});

test("a full 24 px leftward close commits", () => {
  const host = renderHost({ initialOpen: true });
  const root = host.root();
  const rootNode = host.nodes.nodeFor("root");
  act(() => {
    root.props.onPointerDown(reactPointer(300, 200, rootNode));
    root.props.onPointerMove(reactPointer(276, 200, rootNode));
    root.props.onPointerUp(reactPointer(276, 200, rootNode));
  });
  expect(host.closeCalls).toHaveLength(1);
});

test("a tap or non-swiping press on the open drawer leaves clicks alone", () => {
  const host = renderHost({ initialOpen: true });
  const root = host.root();
  const rootNode = host.nodes.nodeFor("root");
  act(() => {
    root.props.onPointerDown(reactPointer(120, 200, rootNode));
    root.props.onPointerUp(reactPointer(120, 200, rootNode));
  });
  expect(host.fake.listeners("click")).toHaveLength(0);
  expect(host.closeCalls).toEqual([]);
  expect(host.panel()).not.toBeNull();
});

test("a mouse press cannot close the drawer by swipe", () => {
  const host = renderHost({ initialOpen: true });
  const root = host.root();
  const rootNode = host.nodes.nodeFor("root");
  act(() => {
    root.props.onPointerDown(reactPointer(300, 200, rootNode, { type: "mouse" }));
    root.props.onPointerMove(reactPointer(200, 200, rootNode, { type: "mouse" }));
    root.props.onPointerUp(reactPointer(200, 200, rootNode, { type: "mouse" }));
  });
  expect(host.closeCalls).toEqual([]);
});

test("a claimed close suppresses its trailing click and releases it", async () => {
  const host = renderHost({ initialOpen: true });
  const root = host.root();
  const rootNode = host.nodes.nodeFor("root");
  act(() => {
    root.props.onPointerDown(reactPointer(300, 200, rootNode));
    root.props.onPointerMove(reactPointer(270, 200, rootNode));
  });
  expect(host.fake.listeners("click")).toHaveLength(1);
  const click = dispatchClick(host);
  expect(click.stopImmediatePropagation.calls).toBe(1);
  expect(host.fake.listeners("click")).toHaveLength(0);

  act(() => {
    root.props.onPointerUp(reactPointer(270, 200, rootNode));
  });
  expect(host.closeCalls).toHaveLength(1);
});

test("a cancelled close drag stays open and releases its click suppressor", async () => {
  const host = renderHost({ initialOpen: true });
  const root = host.root();
  const rootNode = host.nodes.nodeFor("root");
  act(() => {
    root.props.onPointerDown(reactPointer(300, 200, rootNode));
    root.props.onPointerMove(reactPointer(260, 200, rootNode));
    root.props.onPointerCancel(reactPointer(260, 200, rootNode));
  });
  expect(host.closeCalls).toEqual([]);
  expect(host.panel()).not.toBeNull();
  expect(host.fake.listeners("click")).toHaveLength(1);
  await wait(110);
  expect(host.fake.listeners("click")).toHaveLength(0);
});

test("reduced motion closes the drawer without holding an exit surface", () => {
  const host = renderHost({ initialOpen: true, reducedMotion: true });
  const root = host.root();
  const rootNode = host.nodes.nodeFor("root");
  act(() => {
    root.props.onPointerDown(reactPointer(300, 200, rootNode));
    root.props.onPointerMove(reactPointer(260, 200, rootNode));
    root.props.onPointerUp(reactPointer(260, 200, rootNode));
  });
  expect(host.closeCalls).toHaveLength(1);
  expect(host.panel()).toBeNull();
});

test("reopening mid-exit skips the entrance replay", async () => {
  const host = renderHost({ initialOpen: true });
  host.setOpen(false);
  expect(host.panel()!.props["data-motion"]).toBe("exit");
  host.setOpen(true);
  expect(host.panel()!.props["data-motion"]).toBe("static");
  await wait(220);
  expect(host.panel()).not.toBeNull();
});

test("a compact flip mid-drag drops the gesture and a later swipe still works", () => {
  const host = renderHost();
  act(() => {
    host.fake.dispatch("pointerdown", nativePointer(40, 200));
    host.fake.dispatch("pointermove", nativePointer(70, 200));
  });
  expect(host.fake.listeners("click")).toHaveLength(1);

  host.setCompact(false);
  expect(isSidebarEdgeArmed()).toBe(false);
  expect(host.fake.listeners("pointerdown")).toHaveLength(0);
  expect(host.fake.listeners("click")).toHaveLength(0);
  expect(host.panel()).toBeNull();

  host.setCompact(true);
  expect(isSidebarEdgeArmed()).toBe(true);
  openSwipe(host, 40, 80);
  expect(host.openCalls).toHaveLength(1);
});

test("an external state change supersedes an in-flight drag", () => {
  const host = renderHost({ initialOpen: true });
  const root = host.root();
  const rootNode = host.nodes.nodeFor("root");
  act(() => {
    root.props.onPointerDown(reactPointer(300, 200, rootNode));
    root.props.onPointerMove(reactPointer(260, 200, rootNode));
  });
  expect(host.fake.listeners("click")).toHaveLength(1);

  host.setOpen(false);
  expect(host.fake.listeners("click")).toHaveLength(0);
  expect(host.panel()!.props["data-motion"]).toBe("exit");

  act(() => {
    root.props.onPointerUp(reactPointer(260, 200, rootNode));
  });
  expect(host.closeCalls).toEqual([]);
});
