import { afterEach, expect, test } from "bun:test";
import { revealBranchNotice, revealBranchPoint } from "./branchReveal";

const globals = globalThis as unknown as {
  document?: unknown;
  window?: unknown;
  requestAnimationFrame?: (callback: () => void) => number;
};

const originalDocument = globals.document;
const originalWindow = globals.window;
const originalFrame = globals.requestAnimationFrame;

function fakeRow() {
  const calls: string[] = [];
  return {
    calls,
    row: {
      isConnected: true,
      focus: (options?: { preventScroll?: boolean }) =>
        calls.push(options?.preventScroll === true ? "focus:preventScroll" : "focus"),
      scrollIntoView: (options: { block: string; behavior: string }) =>
        calls.push(`scroll:${options.block}:${options.behavior}`)
    }
  };
}

function withDocument(
  query: (selector: string) => unknown,
  options: { reduceMotion?: boolean } = {}
): void {
  globals.document = { querySelector: query };
  globals.window = {
    matchMedia: () => ({ matches: options.reduceMotion ?? false })
  };
  // Run the frame now; the helper only needs the DOM after the state change.
  globals.requestAnimationFrame = (callback: () => void) => {
    callback();
    return 1;
  };
}

afterEach(() => {
  globals.document = originalDocument;
  globals.window = originalWindow;
  globals.requestAnimationFrame = originalFrame;
});

test("a version switch reveals and focuses the row at its branch point", () => {
  const { calls, row } = fakeRow();
  withDocument((selector) => (selector.includes("data-branch-parent-key") ? row : null));

  expect(revealBranchPoint("message-1")).toBe(true);
  expect(calls).toEqual(["scroll:center:smooth", "focus:preventScroll"]);
});

test("a missing row puts focus in the transcript instead of nowhere", () => {
  const transcript = fakeRow();
  withDocument((selector) => (selector.includes("m1-message-log") ? transcript.row : null));

  expect(revealBranchPoint("message-404")).toBe(false);
  expect(transcript.calls).toEqual(["focus"]);
});

test("reduced motion scrolls the revealed row without animating", () => {
  const { calls, row } = fakeRow();
  withDocument((selector) => (selector.includes("data-branch-parent-key") ? row : null), {
    reduceMotion: true
  });

  revealBranchPoint("message-1");
  expect(calls).toEqual(["scroll:center:auto", "focus:preventScroll"]);
});

test("a refusal note is scrolled into view at the press", () => {
  const notice = fakeRow();
  withDocument((selector) => (selector.includes("m1-turn-error") ? notice.row : null));

  revealBranchNotice();
  expect(notice.calls).toEqual(["scroll:nearest:smooth"]);
});
