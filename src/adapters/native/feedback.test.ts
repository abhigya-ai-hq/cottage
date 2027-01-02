import { describe, expect, test } from "bun:test";
import type { Invoke } from "@/platform/invoke";
import type { FeedbackInput, FeedbackSubmitResult } from "@/ports/feedback";
import { createNativeFeedbackClient, FEEDBACK_SUBMIT_COMMAND } from "./feedback";

const INPUT: FeedbackInput = {
  kind: "feature",
  title: "Calendar sync",
  details: "Add calendar sync please.",
  platform: "desktop",
  appVersion: "1.2.3"
};

interface Call {
  readonly command: string;
  readonly args: Record<string, unknown>;
}

function harness(outcome: (call: Call) => unknown) {
  const calls: Call[] = [];
  const invoke = (async (command: string, args: Record<string, unknown>) => {
    const call = { command, args };
    calls.push(call);
    return outcome(call);
  }) as Invoke;
  return { port: createNativeFeedbackClient(invoke), calls };
}

function throwingHarness(error: unknown) {
  return harness(() => Promise.reject(error));
}

describe("createNativeFeedbackClient", () => {
  test("invokes m1_feedback_submit with the request and maps returned statuses", async () => {
    const expected: readonly (readonly [number, FeedbackSubmitResult["kind"]])[] = [
      [201, "ok"],
      [400, "invalid"],
      [413, "invalid"],
      [401, "unauthenticated"],
      [403, "unavailable"],
      [503, "unavailable"],
      [429, "rate_limited"],
      [500, "unknown"],
      [204, "unknown"]
    ];
    for (const [status, kind] of expected) {
      const { port, calls } = harness(() => status);
      expect(await port.submit(INPUT)).toEqual({ kind });
      expect(calls).toEqual([{ command: "m1_feedback_submit", args: { request: INPUT } }]);
    }
    expect(FEEDBACK_SUBMIT_COMMAND).toBe("m1_feedback_submit");
  });

  test("maps rejected string codes", async () => {
    const expected: readonly (readonly [string, FeedbackSubmitResult["kind"]])[] = [
      ["signed-out", "unauthenticated"],
      ["unauthorized", "unauthenticated"],
      ["invalid", "invalid"],
      ["unavailable", "unavailable"],
      ["network", "network"],
      ["rate-limited", "unknown"],
      ["invalid-response", "unknown"],
      ["", "unknown"]
    ];
    for (const [code, kind] of expected) {
      const { port } = throwingHarness(code);
      expect(await port.submit(INPUT)).toEqual({ kind });
    }
  });

  test("maps object error codes and ignores messages", async () => {
    const expected: readonly (readonly [unknown, FeedbackSubmitResult["kind"]])[] = [
      [{ code: "network" }, "network"],
      [{ code: "signed-out" }, "unauthenticated"],
      [{ code: "unauthorized" }, "unauthenticated"],
      [{ code: "invalid" }, "invalid"],
      [{ code: "unavailable" }, "unavailable"],
      [{ code: "anything-else" }, "unknown"],
      [{ code: 42 }, "unknown"],
      [{ message: "secret" }, "unknown"],
      [{ code: "network", message: "secret" }, "network"],
      [new Error("secret"), "unknown"],
      [null, "unknown"],
      [undefined, "unknown"]
    ];
    for (const [error, kind] of expected) {
      const { port } = throwingHarness(error);
      const result = await port.submit(INPUT);
      expect(result).toEqual({ kind });
      expect(JSON.stringify(result)).not.toContain("secret");
    }
  });

  test("maps a non-number response to unknown without throwing", async () => {
    for (const reply of [undefined, null, "201", true, {}, { status: 201 }, [], NaN, Infinity]) {
      const { port } = harness(() => reply);
      expect(await port.submit(INPUT)).toEqual({ kind: "unknown" });
    }
  });
});
