import { expect, test } from "bun:test";
import { createBackStack } from "./backStack";

test("back closes the most recent surface first", () => {
  const stack = createBackStack();
  const closed: string[] = [];
  stack.push(() => closed.push("first"));
  stack.push(() => closed.push("second"));

  expect(stack.back()).toBe(true);
  expect(closed).toEqual(["second"]);
  expect(stack.back()).toBe(true);
  expect(closed).toEqual(["second", "first"]);
  expect(stack.size()).toBe(0);
});

test("back on an empty stack closes nothing", () => {
  const stack = createBackStack();
  let closed = 0;
  stack.push(() => {
    closed += 1;
  })();
  stack.back();

  expect(stack.back()).toBe(false);
  expect(stack.size()).toBe(0);
  expect(closed).toBe(0);
});

test("unregistering removes only that entry, wherever it sits", () => {
  const stack = createBackStack();
  const closed: string[] = [];
  const releaseFirst = stack.push(() => closed.push("first"));
  stack.push(() => closed.push("second"));
  stack.push(() => closed.push("third"));

  releaseFirst();
  expect(stack.size()).toBe(2);
  expect(stack.back()).toBe(true);
  expect(closed).toEqual(["third"]);
  expect(stack.back()).toBe(true);
  expect(closed).toEqual(["third", "second"]);
});

test("unregistering twice is safe", () => {
  const stack = createBackStack();
  const release = stack.push(() => {});
  release();
  expect(() => release()).not.toThrow();
  expect(stack.size()).toBe(0);
});
