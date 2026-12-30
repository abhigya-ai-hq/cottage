import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { PointerEvent as ReactPointerEvent } from "react";
import { setSidebarEdgeArmed } from "../sidebar/sidebarSwipe";
import { useQuoteDrag } from "./useQuoteDrag";

afterEach(() => {
  setSidebarEdgeArmed(false);
});

const QUOTED_TEXT = "The message under the pull";

/**
 * How long the tests let a press rest before pushing. The hook arms a hold at
 * 300 ms; the margin keeps the timer order out of the assertion.
 */
const HOLD_WAIT_MS = 340;

/**
 * The press starts on this stand-in for the turn: its `closest` finds the
 * carrier that holds the text to quote, exactly as the real turn root does.
 */
function target({ onControl = false }: { onControl?: boolean } = {}) {
  return {
    closest: (selector: string) => {
      if (selector === "[data-quote-text]") {
        return { getAttribute: () => QUOTED_TEXT };
      }
      return onControl && selector.includes("button") ? {} : null;
    }
  };
}

function pointer(
  x: number,
  y: number,
  overrides: { target?: unknown; pointerType?: string; pointerId?: number } = {}
): ReactPointerEvent<HTMLElement> {
  return {
    pointerId: overrides.pointerId ?? 1,
    pointerType: overrides.pointerType ?? "touch",
    button: 0,
    clientX: x,
    clientY: y,
    cancelable: true,
    target: overrides.target ?? target(),
    currentTarget: {
      setPointerCapture: () => {},
      releasePointerCapture: () => {},
      hasPointerCapture: () => true
    },
    preventDefault: () => {}
  } as unknown as ReactPointerEvent<HTMLElement>;
}

function Harness({ onQuote }: { onQuote: (text: string) => void }) {
  const drag = useQuoteDrag<HTMLDivElement>(onQuote);
  return (
    <div
      data-testid="surface"
      data-quote-text={QUOTED_TEXT}
      data-drag-x={drag.dragX}
      data-active={drag.active}
      {...drag.bind}
    />
  );
}

function render(onQuote: (text: string) => void): ReactTestRenderer {
  return create(<Harness onQuote={onQuote} />);
}

function surface(renderer: ReactTestRenderer) {
  return renderer.root.findByProps({ "data-testid": "surface" });
}

function pull(
  renderer: ReactTestRenderer,
  points: ReadonlyArray<readonly [number, number]>,
  overrides: { target?: unknown } = {}
): void {
  const surface = renderer.root.findByProps({ "data-testid": "surface" });
  const first = points[0]!;
  act(() =>
    surface.props.onPointerDown(pointer(first[0], first[1], { ...overrides, pointerType: "touch" }))
  );
  for (const [x, y] of points.slice(1)) {
    act(() => surface.props.onPointerMove(pointer(x, y, { ...overrides, pointerType: "touch" })));
  }
  const last = points[points.length - 1]!;
  act(() =>
    surface.props.onPointerUp(pointer(last[0], last[1], { ...overrides, pointerType: "touch" }))
  );
}

test("a short pull does not quote", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  pull(renderer, [
    [0, 0],
    [30, 0]
  ]);

  expect(quoted).toEqual([]);
});

test("a long pull quotes the message under it", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  pull(renderer, [
    [0, 0],
    [80, 0]
  ]);

  expect(quoted).toEqual([QUOTED_TEXT]);
});

test("a mostly vertical pull is left to the scroll", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  pull(renderer, [
    [0, 0],
    [30, 80]
  ]);

  expect(quoted).toEqual([]);
});

test("a press that starts on a control is not a quote", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  pull(
    renderer,
    [
      [0, 0],
      [80, 0]
    ],
    { target: target({ onControl: true }) }
  );

  expect(quoted).toEqual([]);
});

test("the turn follows the pull, capped, and says when it is active", () => {
  const surface = (renderer: ReactTestRenderer) =>
    renderer.root.findByProps({ "data-testid": "surface" });
  const renderer = render(() => {});
  const node = surface(renderer);

  act(() => node.props.onPointerDown(pointer(0, 0)));
  act(() => node.props.onPointerMove(pointer(20, 0)));
  // Under the activation point: moved, but not yet a quote in progress.
  expect(surface(renderer).props["data-drag-x"]).toBe(11);
  expect(surface(renderer).props["data-active"]).toBe(false);

  act(() => node.props.onPointerMove(pointer(80, 0)));
  expect(surface(renderer).props["data-drag-x"]).toBe(44);
  expect(surface(renderer).props["data-active"]).toBe(true);

  act(() => node.props.onPointerMove(pointer(300, 0)));
  const capped = 72;
  expect(surface(renderer).props["data-drag-x"]).toBe(capped);

  act(() => node.props.onPointerUp(pointer(300, 0)));
  // Released: the offset springs back, whatever the pull reached.
  expect(surface(renderer).props["data-drag-x"]).toBe(0);
  expect(surface(renderer).props["data-active"]).toBe(false);
});

test("a leftward pull does not quote", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  pull(renderer, [
    [100, 0],
    [20, 0]
  ]);

  expect(quoted).toEqual([]);
});

test("a drag whose cancel never reaches it does not block the next press", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);

  act(() => node.props.onPointerDown(pointer(0, 0, { pointerId: 1 })));
  act(() => node.props.onPointerMove(pointer(80, 0, { pointerId: 1 })));
  expect(surface(renderer).props["data-active"]).toBe(true);

  // The browser cancels a pointer the hook is not tracking, so the press that
  // is still in flight never hears a cancel or an up of its own.
  act(() => node.props.onPointerCancel(pointer(80, 0, { pointerId: 2 })));

  act(() => node.props.onPointerDown(pointer(0, 0, { pointerId: 3 })));
  act(() => node.props.onPointerMove(pointer(80, 0, { pointerId: 3 })));
  act(() => node.props.onPointerUp(pointer(80, 0, { pointerId: 3 })));

  expect(quoted).toEqual([QUOTED_TEXT]);
});

test("unmounting mid-drag leaves no gesture for the next mount", () => {
  const quoted: string[] = [];
  const first = render((text) => quoted.push(text));
  const firstNode = surface(first);

  act(() => firstNode.props.onPointerDown(pointer(0, 0)));
  act(() => firstNode.props.onPointerMove(pointer(80, 0)));
  expect(surface(first).props["data-drag-x"]).toBe(44);

  act(() => first.unmount());

  const second = render((text) => quoted.push(text));
  expect(surface(second).props["data-drag-x"]).toBe(0);
  expect(surface(second).props["data-active"]).toBe(false);

  pull(second, [
    [0, 0],
    [80, 0]
  ]);

  expect(quoted).toEqual([QUOTED_TEXT]);
});

test("a second pointer mid-drag drops the claimed pull and the next press works", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);

  act(() => node.props.onPointerDown(pointer(0, 0, { pointerId: 1 })));
  act(() => node.props.onPointerMove(pointer(80, 0, { pointerId: 1 })));
  expect(surface(renderer).props["data-active"]).toBe(true);

  // Second finger: the claimed pull is dropped rather than left half-applied.
  act(() => node.props.onPointerDown(pointer(10, 10, { pointerId: 2 })));
  expect(surface(renderer).props["data-drag-x"]).toBe(0);
  expect(surface(renderer).props["data-active"]).toBe(false);

  // The first pointer's release must not quote the dropped pull.
  act(() => node.props.onPointerUp(pointer(80, 0, { pointerId: 1 })));
  expect(quoted).toEqual([]);

  // The second gesture owns the drag and quotes on its own release.
  act(() => node.props.onPointerMove(pointer(90, 10, { pointerId: 2 })));
  act(() => node.props.onPointerUp(pointer(90, 10, { pointerId: 2 })));

  expect(quoted).toEqual([QUOTED_TEXT]);
});

/** Let the hold arm, plus a margin, inside act so effects settle. */
async function holdPastArm(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, HOLD_WAIT_MS));
  });
}

test("a hold arms the pull, so the push after it commits early", async () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);

  act(() => node.props.onPointerDown(pointer(0, 0)));
  await holdPastArm();
  // 14 px: past the armed commit distance, far under the plain 56 px commit.
  act(() => node.props.onPointerMove(pointer(14, 0)));
  act(() => node.props.onPointerUp(pointer(14, 0)));

  expect(quoted).toEqual([QUOTED_TEXT]);
});

test("a hold with no push does not quote", async () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);

  act(() => node.props.onPointerDown(pointer(0, 0)));
  await holdPastArm();
  act(() => node.props.onPointerUp(pointer(0, 0)));

  expect(quoted).toEqual([]);
});

test("a hold followed by a scroll is left to the scroll", async () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);

  act(() => node.props.onPointerDown(pointer(0, 0)));
  await holdPastArm();
  act(() => node.props.onPointerMove(pointer(4, 90)));
  act(() => node.props.onPointerUp(pointer(4, 90)));

  expect(quoted).toEqual([]);
});

test("a hold then a sideways-then-down drag does not quote", async () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);

  act(() => node.props.onPointerDown(pointer(0, 0)));
  await holdPastArm();
  // The first nudge is rightward, the drag that follows is a scroll.
  act(() => node.props.onPointerMove(pointer(12, 6)));
  act(() => node.props.onPointerMove(pointer(14, 90)));
  act(() => node.props.onPointerUp(pointer(14, 90)));

  expect(quoted).toEqual([]);
});

test("a cancel after the pull passed the commit distance still quotes", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);

  act(() => node.props.onPointerDown(pointer(0, 0)));
  act(() => node.props.onPointerMove(pointer(80, 0)));
  // Chrome handing the pointer to its own gesture after the reader already
  // pulled past the commit distance must not lose the quote.
  act(() => node.props.onPointerCancel(pointer(80, 0)));

  expect(quoted).toEqual([QUOTED_TEXT]);
});

test("a cancel on a pull that turned into a scroll does not quote", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);

  act(() => node.props.onPointerDown(pointer(0, 0)));
  act(() => node.props.onPointerMove(pointer(70, 0)));
  // The reader keeps pulling right, then the finger goes down the screen: that
  // is a scroll now, whatever the travel already recorded.
  act(() => node.props.onPointerMove(pointer(80, 200)));
  act(() => node.props.onPointerCancel(pointer(80, 200)));

  expect(quoted).toEqual([]);
});

test("a cancel before the commit distance drops the pull cleanly", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);

  act(() => node.props.onPointerDown(pointer(0, 0)));
  act(() => node.props.onPointerMove(pointer(30, 0)));
  act(() => node.props.onPointerCancel(pointer(30, 0)));

  expect(quoted).toEqual([]);
  expect(surface(renderer).props["data-drag-x"]).toBe(0);
  expect(surface(renderer).props["data-active"]).toBe(false);
});

test("a mouse hold does not arm the pull, so selection keeps its press", async () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);

  act(() => node.props.onPointerDown(pointer(0, 0, { pointerType: "mouse" })));
  await holdPastArm();
  act(() => node.props.onPointerMove(pointer(14, 0, { pointerType: "mouse" })));
  act(() => node.props.onPointerUp(pointer(14, 0, { pointerType: "mouse" })));

  expect(quoted).toEqual([]);
});

test("a 1 px downward jitter after a hold does not abandon the pull", async () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);

  act(() => node.props.onPointerDown(pointer(0, 0)));
  await holdPastArm();
  // A thumb is never still. A sample inside the slop is not a direction.
  act(() => node.props.onPointerMove(pointer(0, 1)));
  act(() => node.props.onPointerMove(pointer(35, 1)));
  act(() => node.props.onPointerUp(pointer(35, 1)));

  expect(quoted).toEqual([QUOTED_TEXT]);
});

test("a 1 px leftward jitter after a hold does not abandon the pull", async () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);

  act(() => node.props.onPointerDown(pointer(0, 0)));
  await holdPastArm();
  act(() => node.props.onPointerMove(pointer(-1, 0)));
  act(() => node.props.onPointerMove(pointer(35, 0)));
  act(() => node.props.onPointerUp(pointer(35, 0)));

  expect(quoted).toEqual([QUOTED_TEXT]);
});

test("a 1 px right and 2 px down sample after a hold does not abandon the pull", async () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);

  act(() => node.props.onPointerDown(pointer(0, 0)));
  await holdPastArm();
  act(() => node.props.onPointerMove(pointer(1, 2)));
  act(() => node.props.onPointerMove(pointer(35, 2)));
  act(() => node.props.onPointerUp(pointer(35, 2)));

  expect(quoted).toEqual([QUOTED_TEXT]);
});

/**
 * A press inside a horizontal scroller that has already been pushed off its
 * left edge. The guard walks from the pressed target up the tree, so the stub
 * carries the scroll state it reads.
 */
function scrolledTarget() {
  const scroller = {
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    scrollWidth: 200,
    clientWidth: 100,
    scrollLeft: 40,
    parentElement: null
  };
  return {
    closest: (selector: string) =>
      selector === "[data-quote-text]" ? { getAttribute: () => QUOTED_TEXT } : null,
    parentElement: scroller
  };
}

test("an armed pull inside a scroller that can still scroll quotes nothing", async () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);
  // The guard reads computed style off the window, which a test environment
  // does not provide.
  const scope = globalThis as { window?: unknown };
  scope.window = { getComputedStyle: () => ({ overflowX: "auto" }), getSelection: () => null };
  try {
    act(() => node.props.onPointerDown(pointer(0, 0, { target: scrolledTarget() })));
    await holdPastArm();
    act(() => node.props.onPointerMove(pointer(80, 0)));
    act(() => node.props.onPointerUp(pointer(80, 0, { target: scrolledTarget() })));
  } finally {
    delete scope.window;
  }

  expect(quoted).toEqual([]);
});

test("a held press is dropped when a second pointer arrives", async () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);

  act(() => node.props.onPointerDown(pointer(0, 0, { pointerId: 1 })));
  await holdPastArm();
  // A second finger takes over the turn; the held pull must not survive it.
  act(() => node.props.onPointerDown(pointer(10, 10, { pointerId: 2 })));
  act(() => node.props.onPointerUp(pointer(10, 10, { pointerId: 1 })));
  act(() => node.props.onPointerUp(pointer(10, 10, { pointerId: 2 })));

  expect(quoted).toEqual([]);
  expect(surface(renderer).props["data-drag-x"]).toBe(0);
});

test("a held press is dropped on unmount", async () => {
  const quoted: string[] = [];
  const first = render((text) => quoted.push(text));
  const firstNode = surface(first);

  act(() => firstNode.props.onPointerDown(pointer(0, 0)));
  act(() => first.unmount());
  await holdPastArm();

  expect(quoted).toEqual([]);
});

test("an armed open-zone press belongs to the drawer, not to the quote pull", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  setSidebarEdgeArmed(true);

  pull(renderer, [
    [24, 0],
    [60, 0],
    [120, 0]
  ]);

  expect(quoted).toEqual([]);
  expect(surface(renderer).props["data-drag-x"]).toBe(0);
});

test("the far end of the armed open zone still belongs to the drawer", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  setSidebarEdgeArmed(true);

  pull(renderer, [
    [56, 0],
    [130, 0]
  ]);

  expect(quoted).toEqual([]);
});

test("once armed, a pull starting past the open zone still quotes", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  setSidebarEdgeArmed(true);

  pull(renderer, [
    [57, 0],
    [137, 0]
  ]);

  expect(quoted).toEqual([QUOTED_TEXT]);
});

test("the armed open zone leaves the extreme left edge to the quote pull", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  setSidebarEdgeArmed(true);

  pull(renderer, [
    [0, 0],
    [80, 0]
  ]);

  expect(quoted).toEqual([QUOTED_TEXT]);
});

test("the armed open zone never takes a mouse pull", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));
  const node = surface(renderer);
  setSidebarEdgeArmed(true);

  act(() => node.props.onPointerDown(pointer(24, 0, { pointerType: "mouse" })));
  act(() => node.props.onPointerMove(pointer(110, 0, { pointerType: "mouse" })));
  act(() => node.props.onPointerUp(pointer(110, 0, { pointerType: "mouse" })));

  expect(quoted).toEqual([QUOTED_TEXT]);
});

test("an open-zone press quotes again once the drawer is no longer armed", () => {
  const quoted: string[] = [];
  const renderer = render((text) => quoted.push(text));

  pull(renderer, [
    [24, 0],
    [120, 0]
  ]);

  expect(quoted).toEqual([QUOTED_TEXT]);
});
