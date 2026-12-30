import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  SIDEBAR_DEFAULT_REM,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_MAIN_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_WIDTH_KEY,
  clampSidebarWidth,
  clearSidebarWidth,
  defaultSidebarWidth,
  maxSidebarWidth,
  parseSidebarWidth,
  persistSidebarWidth,
  readRootFontSize,
  readSidebarWidth,
  type SidebarWidthStorage
} from "./sidebarWidth";

function storageWith(entries: Record<string, string> = {}) {
  const values = new Map(Object.entries(entries));
  const storage: SidebarWidthStorage & { values: Map<string, string> } = {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    }
  };
  return storage;
}

test("the default is rem-derived, so it follows the text size", () => {
  // The three shipped text-size steps resolve the root to these sizes.
  expect(defaultSidebarWidth(16)).toBe(280);
  expect(defaultSidebarWidth(17)).toBe(297.5);
  expect(defaultSidebarWidth(18)).toBe(315);
  // Outside a browser the hook falls back to a 16px root.
  expect(readRootFontSize()).toBe(16);
  expect(defaultSidebarWidth()).toBe(280);
  expect(SIDEBAR_DEFAULT_WIDTH).toBe(280);
});

test("the rem default and the CSS token are one value", () => {
  // `--m1-sidebar-w` is the authored source; this constant mirrors it so the
  // rail can report the default to the handle. Reading the stylesheet here is
  // what keeps the two from drifting silently.
  const css = readFileSync(new URL("../m1.css", import.meta.url), "utf8");
  const match = css.match(/--m1-sidebar-w:\s*([\d.]+)rem/);
  expect(match).not.toBeNull();
  expect(Number(match?.[1])).toBe(SIDEBAR_DEFAULT_REM);
});

test("the rail clamps to the static range without rounding the rem default", () => {
  expect(clampSidebarWidth(SIDEBAR_MIN_WIDTH - 100)).toBe(SIDEBAR_MIN_WIDTH);
  expect(clampSidebarWidth(SIDEBAR_MAX_WIDTH + 100)).toBe(SIDEBAR_MAX_WIDTH);
  expect(clampSidebarWidth(320)).toBe(320);
  expect(clampSidebarWidth(297.5)).toBe(297.5);
  // A corrupted preference is the default, not NaN layout.
  expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_DEFAULT_WIDTH);
});

test("the transcript keeps its measure, so the viewport lowers the maximum", () => {
  // Widening the rail at `md` would otherwise take the prose under DESIGN.md's
  // 50-character measure at the standard text size. 476px of main column is
  // that floor: the prose is then 417px, 51.1 characters.
  expect(SIDEBAR_MIN_MAIN_WIDTH).toBe(476);
  expect(maxSidebarWidth(null)).toBe(SIDEBAR_MAX_WIDTH);
  expect(maxSidebarWidth(768)).toBe(292);
  expect(maxSidebarWidth(834)).toBe(358);
  expect(maxSidebarWidth(888)).toBe(412);
  expect(maxSidebarWidth(896)).toBe(SIDEBAR_MAX_WIDTH);
  expect(maxSidebarWidth(1024)).toBe(SIDEBAR_MAX_WIDTH);

  expect(clampSidebarWidth(420, 768)).toBe(292);
  expect(clampSidebarWidth(250, 768)).toBe(250);
  expect(clampSidebarWidth(100, 768)).toBe(SIDEBAR_MIN_WIDTH);
});

test("an empty, missing, or unreadable preference is absent", () => {
  // `Number("")` is 0, which would clamp to 240 and erase the rem default.
  expect(parseSidebarWidth(null)).toBeNull();
  expect(parseSidebarWidth(undefined)).toBeNull();
  expect(parseSidebarWidth("")).toBeNull();
  expect(parseSidebarWidth("   ")).toBeNull();
  expect(parseSidebarWidth("nope")).toBeNull();
  expect(parseSidebarWidth("0")).toBeNull();
  expect(parseSidebarWidth("-10")).toBeNull();

  // A readable value is clamped to the stored range.
  expect(parseSidebarWidth("250")).toBe(250);
  expect(parseSidebarWidth("100")).toBe(SIDEBAR_MIN_WIDTH);
  expect(parseSidebarWidth("1000")).toBe(SIDEBAR_MAX_WIDTH);
});

test("a stored width reads as a preference, and reset clears it", () => {
  const storage = storageWith();

  expect(readSidebarWidth(storage)).toBeNull();
  storage.values.set(SIDEBAR_WIDTH_KEY, "");
  expect(readSidebarWidth(storage)).toBeNull();

  storage.values.set(SIDEBAR_WIDTH_KEY, "360");
  expect(readSidebarWidth(storage)).toBe(360);

  storage.values.set(SIDEBAR_WIDTH_KEY, "1000");
  expect(readSidebarWidth(storage)).toBe(SIDEBAR_MAX_WIDTH);

  clearSidebarWidth(storage);
  expect(storage.values.has(SIDEBAR_WIDTH_KEY)).toBe(false);
  expect(readSidebarWidth(storage)).toBeNull();
});

test("persist rounds a chosen width and never throws on a blocked store", () => {
  const storage = storageWith();
  persistSidebarWidth(360.4, storage);
  expect(storage.values.get(SIDEBAR_WIDTH_KEY)).toBe("360");

  const blocked: SidebarWidthStorage = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
    removeItem: () => {
      throw new Error("blocked");
    }
  };

  expect(readSidebarWidth(blocked)).toBeNull();
  expect(() => persistSidebarWidth(320, blocked)).not.toThrow();
  expect(() => clearSidebarWidth(blocked)).not.toThrow();
  expect(readSidebarWidth(null)).toBeNull();
});
