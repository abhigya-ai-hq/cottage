import { expect, test } from "bun:test";
import { openSessions } from "./openSessions";

test("opens /sessions in a new tab with noopener and noreferrer", () => {
  const calls: unknown[][] = [];
  const originalWindow = (globalThis as { window?: unknown }).window;

  (globalThis as { window?: unknown }).window = {
    open: (...args: unknown[]) => {
      calls.push(args);
      return null;
    }
  };

  try {
    openSessions();
    expect(calls).toEqual([["/sessions", "_blank", "noopener,noreferrer"]]);
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test("does nothing without a window", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  delete (globalThis as { window?: unknown }).window;

  try {
    expect(() => openSessions()).not.toThrow();
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});
