import { expect, test } from "bun:test";
import {
  PLAN_PATH,
  ensurePlanEntry,
  leavePlanEntry,
  parsePlanEntry,
  pushPlanEntry,
  replacePlanEntry,
  type PlanHistory
} from "./planRoute";

type FakeHistory = PlanHistory & { readonly calls: string[] };

function fakeHistory(options: { state?: unknown; length?: number } = {}): FakeHistory {
  const calls: string[] = [];
  return {
    state: options.state ?? null,
    length: options.length ?? 1,
    calls,
    pushState: (_data, _unused, url) => {
      calls.push(`push:${url}`);
    },
    replaceState: (_data, _unused, url) => {
      calls.push(`replace:${url}`);
    },
    back: () => {
      calls.push("back");
    }
  };
}

test("reads /plan and its trailing slash", () => {
  expect(parsePlanEntry({ pathname: "/plan" })).toEqual({ open: true });
  expect(parsePlanEntry({ pathname: "/plan/" })).toEqual({ open: true });
});

test("every other path is the chat, including a plan subpath", () => {
  for (const pathname of ["/", "/device", "/sessions", "/plan/export", "/plan-old", "/settings"]) {
    expect(parsePlanEntry({ pathname })).toEqual({ open: false });
  }
});

test("opening from the chat pushes one plan entry", () => {
  const history = fakeHistory({ state: { m1: "chat" }, length: 2 });
  pushPlanEntry(history);
  expect(history.calls).toEqual(["push:/plan"]);
});

test("opening while plan already owns the entry replaces instead of stacking", () => {
  const history = fakeHistory({ state: { m1: "plan" }, length: 3 });
  pushPlanEntry(history);
  expect(history.calls).toEqual(["replace:/plan"]);
});

test("a cold load seeds a chat entry beneath the page", () => {
  const history = fakeHistory({ state: null, length: 1 });
  ensurePlanEntry({ pathname: "/plan" }, history);
  expect(history.calls).toEqual(["replace:/", "push:/plan"]);
});

test("seeding is a no-op when plan already owns the entry", () => {
  const history = fakeHistory({ state: { m1: "plan" }, length: 2 });
  ensurePlanEntry({ pathname: "/plan" }, history);
  expect(history.calls).toEqual([]);
});

test("seeding is a no-op outside the plan route", () => {
  const history = fakeHistory();
  ensurePlanEntry({ pathname: "/" }, history);
  expect(history.calls).toEqual([]);
});

test("leaving goes back so Forward still reopens the page", () => {
  const history = fakeHistory({ state: { m1: "plan" }, length: 2 });
  expect(leavePlanEntry(history, false)).toBe("back");
  expect(history.calls).toEqual(["back"]);
});

test("leaving replaces the address when there is no chat entry beneath", () => {
  const history = fakeHistory({ state: { m1: "plan" }, length: 1 });
  expect(leavePlanEntry(history, false)).toBe("replace");
  expect(history.calls).toEqual(["replace:/"]);
});

test("leaving from the chat is a no-op on the stack", () => {
  const history = fakeHistory({ state: { m1: "chat" }, length: 2 });
  expect(leavePlanEntry(history, false)).toBe("replace");
  expect(history.calls).toEqual(["replace:/"]);
});

test("on Android leaving mirrors the chat address without traversing", () => {
  const history = fakeHistory({ state: { m1: "plan" }, length: 2 });
  expect(leavePlanEntry(history, true)).toBe("replace");
  expect(history.calls).toEqual(["replace:/"]);
  expect(history.calls).not.toContain("back");
});

test("PLAN_PATH is /plan", () => {
  expect(PLAN_PATH).toBe("/plan");
});

test("replacing from Settings swaps the current entry without stacking", () => {
  const history = fakeHistory({ state: { m1: "settings" }, length: 2 });
  replacePlanEntry(history);
  expect(history.calls).toEqual(["replace:/plan"]);
});
