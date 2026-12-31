import { afterAll, describe, expect, test } from "bun:test";
import { nativeAuthOrigin } from "./appVariant";
import { resolveServiceUrls } from "../m1/nativeUrls";
import { APP_ORIGIN, adoptAppOrigin, appUrl, normalizeAppOrigin } from "./domains";

// Test files share one module registry, so the adopted origin must be restored
// or later suites read this file's value.
const originalAppOrigin = APP_ORIGIN;
afterAll(() => {
  adoptAppOrigin(originalAppOrigin, { dev: true });
});

describe("normalizeAppOrigin", () => {
  test("accepts an https origin and strips its trailing slash", () => {
    expect(normalizeAppOrigin("https://app.cottage.abhigya.ai")).toBe(
      "https://app.cottage.abhigya.ai"
    );
    expect(normalizeAppOrigin("  https://app.cottage.abhigya.ai/  ")).toBe(
      "https://app.cottage.abhigya.ai"
    );
  });

  test("accepts a loopback http origin only in a dev build", () => {
    expect(normalizeAppOrigin("http://localhost:5173/", { dev: true })).toBe(
      "http://localhost:5173"
    );
    expect(normalizeAppOrigin("http://127.0.0.1:5173", { dev: true })).toBe(
      "http://127.0.0.1:5173"
    );
    expect(normalizeAppOrigin("http://[::1]:5173", { dev: true })).toBe("http://[::1]:5173");
    expect(normalizeAppOrigin("http://localhost:5173", { dev: false })).toBeNull();
    expect(normalizeAppOrigin("http://[::1]:5173", { dev: false })).toBeNull();
  });

  test("rejects anything that is not a bare https origin", () => {
    for (const value of [
      undefined,
      null,
      42,
      {},
      "",
      "   ",
      "not a url",
      "https://app.cottage.abhigya.ai/path",
      "https://app.cottage.abhigya.ai?query=1",
      "https://app.cottage.abhigya.ai#fragment",
      "https://app.cottage.abhigya.ai:99999",
      "tauri://localhost",
      "wss://app.cottage.abhigya.ai",
      "http://app.cottage.abhigya.ai"
    ]) {
      expect(normalizeAppOrigin(value, { dev: true })).toBeNull();
      expect(normalizeAppOrigin(value, { dev: false })).toBeNull();
    }
  });
});

describe("adoptAppOrigin", () => {
  test("rejects unusable input without touching the current origin", () => {
    const before = APP_ORIGIN;
    for (const value of [undefined, null, "", "https://x/y", "tauri://localhost"]) {
      expect(adoptAppOrigin(value, { dev: false })).toBe(false);
      expect(APP_ORIGIN).toBe(before);
    }
  });

  test("replaces the origin for every later reader", () => {
    expect(adoptAppOrigin("https://app.cottage.abhigya.ai/", { dev: false })).toBe(true);
    expect(APP_ORIGIN).toBe("https://app.cottage.abhigya.ai");
    expect(appUrl("/terms")).toBe("https://app.cottage.abhigya.ai/terms");
    expect(appUrl()).toBe("https://app.cottage.abhigya.ai/");
    // Cross-module readers resolve the live binding at call time.
    expect(nativeAuthOrigin()).toBe("https://app.cottage.abhigya.ai");
    expect(resolveServiceUrls(["/envelope", "/relay"], APP_ORIGIN, true)).toEqual([
      "https://app.cottage.abhigya.ai/envelope",
      "https://app.cottage.abhigya.ai/relay"
    ]);
  });

  test("a rejected adoption after a good one keeps the adopted origin", () => {
    expect(adoptAppOrigin("https://app.cottage.abhigya.ai", { dev: false })).toBe(true);
    expect(adoptAppOrigin("//app.cottage.abhigya.ai", { dev: false })).toBe(false);
    expect(APP_ORIGIN).toBe("https://app.cottage.abhigya.ai");
  });
});
