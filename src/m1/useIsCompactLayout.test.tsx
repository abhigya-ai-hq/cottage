import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { useIsCompactLayout } from "./useIsCompactLayout";

/**
 * The hook is the only consumer of the viewport queries, so the test drives it
 * through a fake `window.matchMedia` rather than a browser: 844×390 with a
 * coarse pointer is the iPhone landscape band and must be compact, while the
 * same shape with a mouse is a short desktop window and must keep the rail.
 */
type Viewport = { width: number; height: number };
type Pointer = "coarse" | "fine";
type Listener = () => void;

const MAX_WIDTH = /\(max-width:\s*(\d+)px\)/;
const MAX_HEIGHT = /\(max-height:\s*(\d+)px\)/;

function evaluate(query: string, viewport: Viewport, pointer: Pointer): boolean {
  let matches = true;

  const maxWidth = MAX_WIDTH.exec(query);
  if (maxWidth !== null) matches &&= viewport.width <= Number(maxWidth[1]);

  const maxHeight = MAX_HEIGHT.exec(query);
  if (maxHeight !== null) matches &&= viewport.height <= Number(maxHeight[1]);

  if (query.includes("(pointer: coarse)")) matches &&= pointer === "coarse";
  if (query.includes("(orientation: landscape)")) matches &&= viewport.width > viewport.height;

  return matches;
}

function fakeViewport(initial: Viewport, pointer: Pointer = "coarse") {
  let viewport = initial;
  const registered = new Map<string, Set<Listener>>();

  const matchMedia = (query: string) => {
    const listeners = registered.get(query) ?? new Set<Listener>();
    registered.set(query, listeners);

    return {
      media: query,
      get matches() {
        return evaluate(query, viewport, pointer);
      },
      addEventListener: (_type: string, listener: Listener) => {
        listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: Listener) => {
        listeners.delete(listener);
      }
    };
  };

  return {
    window: { matchMedia },
    resize(next: Viewport) {
      viewport = next;
      act(() => {
        for (const listeners of registered.values()) for (const listener of listeners) listener();
      });
    }
  };
}

let mounted: ReactTestRenderer[] = [];
const originalWindow = Reflect.get(globalThis, "window");

function mountAt(viewport: Viewport, pointer: Pointer = "coarse") {
  const fake = fakeViewport(viewport, pointer);
  Reflect.set(globalThis, "window", fake.window);

  const seen: { compact: boolean | null } = { compact: null };
  function Probe() {
    seen.compact = useIsCompactLayout();
    return null;
  }

  let renderer: ReactTestRenderer | null = null;
  act(() => {
    renderer = create(<Probe />);
  });
  mounted.push(renderer!);

  return { compact: () => seen.compact, resize: fake.resize };
}

afterEach(() => {
  for (const renderer of mounted) act(() => renderer.unmount());
  mounted = [];
  Reflect.set(globalThis, "window", originalWindow);
});

test("a short landscape phone is compact even though it is wider than md", () => {
  const { compact } = mountAt({ width: 844, height: 390 });
  expect(compact()).toBe(true);
});

test("the same portrait phone is compact by width", () => {
  const { compact } = mountAt({ width: 390, height: 844 });
  expect(compact()).toBe(true);
});

test("844px wide at a desktop height keeps the rail", () => {
  const { compact } = mountAt({ width: 844, height: 800 });
  expect(compact()).toBe(false);
});

test("a short desktop window keeps the rail because its pointer is fine", () => {
  expect(mountAt({ width: 1280, height: 480 }, "fine").compact()).toBe(false);
  expect(mountAt({ width: 768, height: 430 }, "fine").compact()).toBe(false);
  // And the same shape on a touch screen is still a phone.
  expect(mountAt({ width: 844, height: 390 }, "coarse").compact()).toBe(true);
});

test("the short-landscape height boundary is exactly 500px", () => {
  expect(mountAt({ width: 844, height: 500 }).compact()).toBe(true);
  expect(mountAt({ width: 844, height: 501 }).compact()).toBe(false);
});

test("the width rule still ends exactly at md", () => {
  expect(mountAt({ width: 767, height: 800 }, "fine").compact()).toBe(true);
  expect(mountAt({ width: 768, height: 800 }, "fine").compact()).toBe(false);
  // A narrow window is compact whatever its pointer, because width is not a
  // phone-only constraint and the rail does not fit.
  expect(mountAt({ width: 600, height: 430 }, "fine").compact()).toBe(true);
});

test("rotating out of the short landscape band restores the rail", () => {
  const { compact, resize } = mountAt({ width: 844, height: 390 });
  expect(compact()).toBe(true);

  resize({ width: 844, height: 800 });
  expect(compact()).toBe(false);

  resize({ width: 390, height: 844 });
  expect(compact()).toBe(true);
});

test("a host with no matchMedia stays wide instead of throwing", () => {
  Reflect.set(globalThis, "window", {});
  const seen: { compact: boolean | null } = { compact: null };

  function Probe() {
    seen.compact = useIsCompactLayout();
    return null;
  }

  act(() => {
    mounted.push(create(<Probe />));
  });

  expect(seen.compact).toBe(false);
});
