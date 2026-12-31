import { afterAll, describe, expect, test } from "bun:test";
import { resolveNativeAppOrigin } from "./adoptNativeOrigin";
import { APP_ORIGIN, adoptAppOrigin } from "./domains";

// Test files share one module registry, so the adopted origin must be restored
// or later suites read this file's value.
const originalAppOrigin = APP_ORIGIN;
afterAll(() => {
  adoptAppOrigin(originalAppOrigin, { dev: true });
});

const invokeOrigin = (origin: string) => async (command: "m1_web_origin") => {
  expect(command).toBe("m1_web_origin");
  return origin;
};

describe("resolveNativeAppOrigin", () => {
  test("adopts the origin Rust reports", async () => {
    expect(await resolveNativeAppOrigin(invokeOrigin("https://app.cottage.abhigya.ai/"))).toBe(
      true
    );
    expect(APP_ORIGIN).toBe("https://app.cottage.abhigya.ai");
  });

  test("fails closed on a malformed origin without changing the binding", async () => {
    expect(await resolveNativeAppOrigin(invokeOrigin("https://app.cottage.abhigya.ai/path"))).toBe(
      false
    );
    expect(APP_ORIGIN).toBe("https://app.cottage.abhigya.ai");
  });

  test("fails closed when the command rejects", async () => {
    expect(
      await resolveNativeAppOrigin(async () => {
        throw new Error("command unavailable");
      })
    ).toBe(false);
    expect(APP_ORIGIN).toBe("https://app.cottage.abhigya.ai");
  });
});
