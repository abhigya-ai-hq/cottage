import { expect, test } from "bun:test";
import {
  mergedAppFocusSource,
  type VisibilityDocument,
  visibilityAppFocusSource
} from "./m1AppFocus";

/** A document whose visibility the test controls. */
function fakeDocument(initial: "visible" | "hidden") {
  const listeners = new Set<() => void>();
  const doc: VisibilityDocument & { visibilityState: string } = {
    visibilityState: initial,
    addEventListener: (_type, listener) => {
      listeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      listeners.delete(listener);
    }
  };
  return {
    doc,
    set(state: "visible" | "hidden"): void {
      doc.visibilityState = state;
      for (const listener of [...listeners]) listener();
    },
    watching: (): number => listeners.size
  };
}

test("only a hidden document reports a foreground edge", async () => {
  const visible = fakeDocument("visible");
  const visibleEdges: boolean[] = [];
  const stopVisible = await visibilityAppFocusSource(visible.doc).watch((focused) =>
    visibleEdges.push(focused)
  );
  visible.set("hidden");
  visible.set("visible");
  expect(visibleEdges).toEqual([false, true]);
  stopVisible();

  // The Custom Tab can beat the watcher: the WebView is already hidden, and
  // only the visible edge will follow. That is a real departure, not a
  // synthetic one.
  const hidden = fakeDocument("hidden");
  const hiddenEdges: boolean[] = [];
  const stopHidden = await visibilityAppFocusSource(hidden.doc).watch((focused) =>
    hiddenEdges.push(focused)
  );
  hidden.set("visible");
  expect(hiddenEdges).toEqual([false, true]);
  stopHidden();
});

test("stopping the watcher detaches its listener", async () => {
  const page = fakeDocument("visible");
  const edges: boolean[] = [];
  const stop = await visibilityAppFocusSource(page.doc).watch((focused) => edges.push(focused));
  expect(page.watching()).toBe(1);

  stop();
  expect(page.watching()).toBe(0);
  page.set("hidden");
  page.set("visible");
  expect(edges).toEqual([]);
});

test("a failing source does not silence the others, and every armed source stops", async () => {
  const page = fakeDocument("visible");
  const edges: boolean[] = [];
  let windowStops = 0;
  const stop = await mergedAppFocusSource(
    {
      watch: async () => {
        throw new Error("no window");
      }
    },
    {
      watch: async () => () => {
        windowStops += 1;
      }
    },
    visibilityAppFocusSource(page.doc)
  ).watch((focused) => edges.push(focused));
  expect(page.watching()).toBe(1);

  page.set("hidden");
  page.set("visible");
  expect(edges).toEqual([false, true]);

  stop();
  expect(windowStops).toBe(1);
  expect(page.watching()).toBe(0);
});

test("a hung source withholds neither the stopper nor a late source's stop", async () => {
  const page = fakeDocument("visible");
  // A window bridge that never resolves must still yield the stopper.
  const stop = await mergedAppFocusSource(
    { watch: () => new Promise<() => void>(() => {}) },
    visibilityAppFocusSource(page.doc)
  ).watch(() => {});
  expect(page.watching()).toBe(1);
  stop();
  expect(page.watching()).toBe(0);

  const pending: { resolve: (() => void) | null } = { resolve: null };
  let lateStops = 0;
  const lateStop = await mergedAppFocusSource({
    watch: () =>
      new Promise<() => void>((resolve) => {
        pending.resolve = () =>
          resolve(() => {
            lateStops += 1;
          });
      })
  }).watch(() => {});
  lateStop();
  pending.resolve?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(lateStops).toBe(1);
});
