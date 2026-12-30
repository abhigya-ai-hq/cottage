import { afterEach, expect, test } from "bun:test";
import {
  clampFilesPanelWidth,
  FILES_PANEL_DEFAULT,
  FILES_PANEL_MAX,
  FILES_PANEL_MIN,
  readFilesPanelWidth,
  writeFilesPanelWidth
} from "./filesPanelWidth";

const original = globalThis.window;

function withStorage(value: string | null, fail = false): void {
  const store = new Map<string, string>();
  if (value !== null) store.set("cottage.m1.files.panel-width.v1", value);
  globalThis.window = {
    localStorage: {
      getItem: (key: string) => {
        if (fail) throw new Error("denied");
        return store.get(key) ?? null;
      },
      setItem: (key: string, next: string) => {
        if (fail) throw new Error("denied");
        store.set(key, next);
      }
    }
  } as unknown as Window & typeof globalThis;
}

afterEach(() => {
  globalThis.window = original;
});

test("the panel width defaults and clamps to its usable range", () => {
  expect(clampFilesPanelWidth(Number.NaN)).toBe(FILES_PANEL_DEFAULT);
  expect(clampFilesPanelWidth(200)).toBe(FILES_PANEL_MIN);
  expect(clampFilesPanelWidth(900)).toBe(FILES_PANEL_MAX);
  expect(clampFilesPanelWidth(512.4)).toBe(512);
});

test("a stored width is restored, clamped, and refused when storage fails", () => {
  withStorage("640");
  expect(readFilesPanelWidth()).toBe(640);
  withStorage("100");
  expect(readFilesPanelWidth()).toBe(FILES_PANEL_MIN);
  withStorage("nonsense");
  expect(readFilesPanelWidth()).toBe(FILES_PANEL_DEFAULT);
  withStorage(null, true);
  expect(readFilesPanelWidth()).toBe(FILES_PANEL_DEFAULT);
});

test("a write stores the clamped width", () => {
  withStorage(null);
  writeFilesPanelWidth(900);
  expect(readFilesPanelWidth()).toBe(FILES_PANEL_MAX);
});
