import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  SIDEBAR_CLICK_SUPPRESS_RELEASE_MS,
  SIDEBAR_CLOSE_MS,
  SIDEBAR_OPEN_ZONE_END_PX,
  SIDEBAR_OPEN_ZONE_START_PX,
  SIDEBAR_SWIPE_COMMIT_PX,
  SIDEBAR_SWIPE_SLOP_PX,
  isInSidebarOpenZone,
  isSidebarEdgeArmed,
  isSidebarEdgePointerType,
  prefersReducedMotion,
  setSidebarEdgeArmed,
  sidebarEdgeOwnsPress,
  swipeAxis,
  swipeCommits
} from "./sidebarSwipe";

const originalWindow = Reflect.get(globalThis, "window");

afterEach(() => {
  setSidebarEdgeArmed(false);
  if (originalWindow === undefined) Reflect.deleteProperty(globalThis, "window");
  else Reflect.set(globalThis, "window", originalWindow);
});

test("the open zone starts inside the left side, clear of the system edge", () => {
  expect(SIDEBAR_OPEN_ZONE_START_PX).toBe(24);
  expect(SIDEBAR_OPEN_ZONE_END_PX).toBe(56);
  expect(isInSidebarOpenZone(0)).toBe(false);
  expect(isInSidebarOpenZone(23)).toBe(false);
  expect(isInSidebarOpenZone(24)).toBe(true);
  expect(isInSidebarOpenZone(40)).toBe(true);
  expect(isInSidebarOpenZone(56)).toBe(true);
  expect(isInSidebarOpenZone(57)).toBe(false);
  expect(isInSidebarOpenZone(Number.NaN)).toBe(false);
});

test("the thresholds are short, one-directional commits", () => {
  expect(SIDEBAR_SWIPE_SLOP_PX).toBe(8);
  expect(SIDEBAR_SWIPE_COMMIT_PX).toBe(24);
  expect(SIDEBAR_CLOSE_MS).toBe(180);
  expect(SIDEBAR_CLICK_SUPPRESS_RELEASE_MS).toBe(80);
});

test("open-zone arbitration is armed for touch and pen only", () => {
  expect(isSidebarEdgeArmed()).toBe(false);
  expect(sidebarEdgeOwnsPress(40, "touch")).toBe(false);

  setSidebarEdgeArmed(true);
  expect(isSidebarEdgeArmed()).toBe(true);
  expect(sidebarEdgeOwnsPress(24, "touch")).toBe(true);
  expect(sidebarEdgeOwnsPress(56, "pen")).toBe(true);
  expect(sidebarEdgeOwnsPress(23, "touch")).toBe(false);
  expect(sidebarEdgeOwnsPress(57, "touch")).toBe(false);
  expect(sidebarEdgeOwnsPress(40, "mouse")).toBe(false);
  expect(sidebarEdgeOwnsPress(40, undefined)).toBe(false);
  expect(isSidebarEdgePointerType("touch")).toBe(true);
  expect(isSidebarEdgePointerType("pen")).toBe(true);
  expect(isSidebarEdgePointerType("mouse")).toBe(false);

  setSidebarEdgeArmed(false);
  expect(sidebarEdgeOwnsPress(40, "touch")).toBe(false);
});

test("a gesture stays pending in the slop, abandons vertical motion, and only opens rightward", () => {
  expect(swipeAxis(0, 0, "open")).toBe("pending");
  expect(swipeAxis(8, 8, "open")).toBe("pending");
  expect(swipeAxis(-8, 8, "open")).toBe("pending");

  expect(swipeAxis(3, 30, "open")).toBe("abandon");
  expect(swipeAxis(10, 10, "open")).toBe("abandon");
  expect(swipeAxis(-30, 0, "open")).toBe("abandon");
  expect(swipeAxis(30, 0, "open")).toBe("claim");
  expect(swipeAxis(30, 4, "open")).toBe("claim");
});

test("closing claims only a leftward, mostly horizontal drag", () => {
  expect(swipeAxis(-30, 0, "close")).toBe("claim");
  expect(swipeAxis(-30, 12, "close")).toBe("claim");
  expect(swipeAxis(30, 0, "close")).toBe("abandon");
  expect(swipeAxis(4, -30, "close")).toBe("abandon");
  expect(swipeAxis(12, -12, "close")).toBe("abandon");
  expect(swipeAxis(-8, 0, "close")).toBe("pending");
  expect(swipeAxis(-8, 8, "close")).toBe("pending");
});

test("a release commits only after the horizontal threshold in the intent direction", () => {
  expect(swipeCommits(23, 0, "open")).toBe(false);
  expect(swipeCommits(24, 0, "open")).toBe(true);
  expect(swipeCommits(24, 24, "open")).toBe(false);
  expect(swipeCommits(-30, 0, "open")).toBe(false);
  expect(swipeCommits(30, 0, "open")).toBe(true);

  expect(swipeCommits(-23, 0, "close")).toBe(false);
  expect(swipeCommits(-24, 0, "close")).toBe(true);
  expect(swipeCommits(-24, 24, "close")).toBe(false);
  expect(swipeCommits(30, 0, "close")).toBe(false);
  expect(swipeCommits(-30, 0, "close")).toBe(true);
});

test("the swipe touch-action reaches nested scroll containers", () => {
  // A root-only rule loses to a nested scroll port's `auto`: the browser sees
  // its own horizontal pan and cancels the pointer mid-swipe. The stylesheet
  // must cover descendants of both the closed chat column and the open drawer.
  const css = readFileSync(new URL("../m1.css", import.meta.url), "utf8");
  expect(css).toContain(
    ":where([data-m1-edge-swipe], [data-m1-edge-swipe] *, .m1-compact-drawer, .m1-compact-drawer *)"
  );
});

test("a markdown table keeps horizontal touch panning inside the compact shell", () => {
  // The compact shell's pan-y rule also reaches the table's cells. A wide
  // table needs its scroller and every cell to allow pan-x, or the swipe is
  // swallowed before the table can scroll toward the right.
  const css = readFileSync(new URL("../m1.css", import.meta.url), "utf8");
  expect(css).toContain(
    ":where([data-m1-edge-swipe], [data-m1-edge-swipe] *) .markdown-table-scroller,"
  );
  expect(css).toContain(".markdown-table-scroller * {");
  expect(css).toMatch(/\.markdown-table-scroller \* \{\s*touch-action: pan-x pan-y pinch-zoom;/);
});

test("reduced motion is read from matchMedia and falls back to false", () => {
  expect(prefersReducedMotion()).toBe(false);
  Reflect.set(globalThis, "window", {
    matchMedia: () => ({ matches: true })
  });
  expect(prefersReducedMotion()).toBe(true);
  Reflect.set(globalThis, "window", {
    matchMedia: () => ({ matches: false })
  });
  expect(prefersReducedMotion()).toBe(false);
  Reflect.set(globalThis, "window", {
    matchMedia: () => {
      throw new Error("blocked");
    }
  });
  expect(prefersReducedMotion()).toBe(false);
});
