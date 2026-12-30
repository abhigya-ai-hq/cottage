import { afterEach, describe, expect, test } from "bun:test";
import { parsePortEnv } from "../../scripts/ui-capture";

const NAME = "COTTAGE_UI_TEST_PORT";

afterEach(() => {
  delete process.env[NAME];
});

describe("parsePortEnv", () => {
  test("uses the fallback when the variable is unset", () => {
    expect(parsePortEnv(NAME, 6106)).toBe(6106);
  });

  test("accepts an integer in range", () => {
    process.env[NAME] = "6123";
    expect(parsePortEnv(NAME, 6106)).toBe(6123);
  });

  for (const value of ["", "0", "-1", "abc", "70000", "6106.5"]) {
    test(`refuses ${JSON.stringify(value)}`, () => {
      process.env[NAME] = value;
      expect(() => parsePortEnv(NAME, 6106)).toThrow(
        `${NAME} must be an integer between 1 and 65535`
      );
    });
  }
});
