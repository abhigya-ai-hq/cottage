import { afterEach, expect, spyOn, test } from "bun:test";
import type { BillingPort } from "@/ports/billing";
import {
  applyPendingReferral,
  captureReferralCodeFromUrl,
  claimReferralFromInput,
  parseReferralCode,
  pendingReferralCode
} from "./attribution";

const originalWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  pendingReferralCode.clear();
  (globalThis as { window?: unknown }).window = originalWindow;
});

function stubWindow(hash: string, replaced: unknown[][]) {
  const storageWrites: string[] = [];
  (globalThis as { window?: unknown }).window = {
    location: { search: "", pathname: "/", hash, href: `http://localhost/${hash}` },
    history: {
      state: { from: "test" },
      replaceState: (...args: unknown[]) => {
        replaced.push(args);
      }
    },
    localStorage: {
      getItem: () => null,
      setItem: (key: string) => storageWrites.push(key),
      removeItem: () => {}
    }
  };
  return storageWrites;
}

function port(
  claimReferral: NonNullable<BillingPort["claimReferral"]>
): Pick<BillingPort, "claimReferral"> {
  return { claimReferral };
}

test("parseReferralCode trims, is case-sensitive, and bounds URL-safe codes", () => {
  expect(parseReferralCode("  AbC_123-xyz  ")).toBe("AbC_123-xyz");
  expect(parseReferralCode("a".repeat(64))).toBe("a".repeat(64));
  expect(parseReferralCode("a".repeat(65))).toBeNull();
  expect(parseReferralCode("code with space")).toBeNull();
  expect(parseReferralCode("code/with?bad")).toBeNull();
  expect(parseReferralCode("CODE\n")).toBeNull();
  expect(parseReferralCode("CO\u0000DE")).toBeNull();
  expect(parseReferralCode("")).toBeNull();
  expect(parseReferralCode(null)).toBeNull();
  expect(parseReferralCode(123)).toBeNull();
});

test("capture clears ?ref and stores the code in memory without storage or logs", () => {
  const replaced: unknown[][] = [];
  const storage = stubWindow("", replaced);
  const logs = (["log", "info", "warn", "error"] as const).map((name) =>
    spyOn(console, name).mockImplementation(() => {})
  );
  try {
    const captured = captureReferralCodeFromUrl("?utm=x&ref=CODE_1", "/app");
    expect(captured).toBe("CODE_1");
    expect(pendingReferralCode.peek()).toBe("CODE_1");
    expect(pendingReferralCode.consume()).toBe("CODE_1");
    expect(pendingReferralCode.peek()).toBeNull();
    expect(replaced).toEqual([[{ from: "test" }, "", "/app?utm=x"]]);
    expect(storage).toEqual([]);
    expect(logs.every((spy) => spy.mock.calls.length === 0)).toBe(true);
  } finally {
    logs.forEach((spy) => spy.mockRestore());
  }
});

test("capture reads #ref and cleans the fragment in place", () => {
  const replaced: unknown[][] = [];
  stubWindow("#ref=HASH_9", replaced);
  const captured = captureReferralCodeFromUrl("", "/welcome");
  expect(captured).toBe("HASH_9");
  expect(replaced).toEqual([[{ from: "test" }, "", "/welcome"]]);
});

test("capture keeps an unrelated fragment when cleaning ?ref", () => {
  const replaced: unknown[][] = [];
  stubWindow("#section", replaced);
  const captured = captureReferralCodeFromUrl("?ref=KEEP_2&utm=x", "/app");
  expect(captured).toBe("KEEP_2");
  expect(replaced).toEqual([[{ from: "test" }, "", "/app?utm=x#section"]]);
});

test("capture ignores invalid or oversized refs and leaves pending empty", () => {
  const replaced: unknown[][] = [];
  stubWindow("", replaced);
  expect(captureReferralCodeFromUrl("?ref=bad%20code", "/")).toBeNull();
  expect(captureReferralCodeFromUrl(`?ref=${"a".repeat(65)}`, "/")).toBeNull();
  expect(pendingReferralCode.peek()).toBeNull();
});

test("pending store rejects invalid input and consume clears once", () => {
  expect(pendingReferralCode.store("bad code")).toBeNull();
  expect(pendingReferralCode.peek()).toBeNull();
  expect(pendingReferralCode.store(" OK_1 ")).toBe("OK_1");
  expect(pendingReferralCode.peek()).toBe("OK_1");
  expect(pendingReferralCode.consume()).toBe("OK_1");
  expect(pendingReferralCode.consume()).toBeNull();
});

test("applyPendingReferral claims once, clears only terminal results, and retries network", async () => {
  const calls: string[] = [];
  pendingReferralCode.store("FRIEND_1");
  expect(await applyPendingReferral(port(async () => ({ kind: "unavailable" })))).toEqual({
    kind: "unavailable"
  });
  expect(pendingReferralCode.peek()).toBe("FRIEND_1");
  expect(calls).toEqual([]);

  expect(
    await applyPendingReferral(
      port(async (code) => {
        calls.push(code);
        return { kind: "not_applied" };
      })
    )
  ).toEqual({ kind: "not_applied" });
  expect(pendingReferralCode.peek()).toBeNull();
  expect(calls).toEqual(["FRIEND_1"]);
  expect(await applyPendingReferral(port(async () => ({ kind: "applied" })))).toEqual({
    kind: "none"
  });

  pendingReferralCode.store("FRIEND_2");
  let attempts = 0;
  const applied = port(async () => {
    attempts += 1;
    return attempts === 1 ? { kind: "unavailable" } : { kind: "applied" };
  });
  expect(await applyPendingReferral(applied)).toEqual({ kind: "unavailable" });
  expect(pendingReferralCode.peek()).toBe("FRIEND_2");
  expect(await applyPendingReferral(applied)).toEqual({ kind: "applied" });
  expect(pendingReferralCode.peek()).toBeNull();
  expect(attempts).toBe(2);
});

test("applyPendingReferral treats a thrown transport failure as retryable and keeps the code", async () => {
  pendingReferralCode.store("FRIEND_3");
  const result = await applyPendingReferral(
    port(async () => {
      throw new Error("offline");
    })
  );
  expect(result).toEqual({ kind: "unavailable" });
  expect(pendingReferralCode.peek()).toBe("FRIEND_3");
});

test("applyPendingReferral reports unauthenticated separately and keeps the code", async () => {
  pendingReferralCode.store("FRIEND_4");
  const result = await applyPendingReferral(port(async () => ({ kind: "unauthenticated" })));
  expect(result).toEqual({ kind: "unauthenticated" });
  expect(pendingReferralCode.peek()).toBe("FRIEND_4");
});

test("claimReferralFromInput parses pasted input and never calls the port for bad codes", async () => {
  let calls = 0;
  const billing = port(async (code) => {
    calls += 1;
    return code === "GOOD_1" ? { kind: "applied" } : { kind: "not_applied" };
  });
  expect(await claimReferralFromInput(billing, " bad code ")).toEqual({ kind: "invalid" });
  expect(await claimReferralFromInput(billing, "x".repeat(65))).toEqual({ kind: "invalid" });
  expect(calls).toBe(0);
  expect(await claimReferralFromInput(billing, "  GOOD_1 ")).toEqual({ kind: "applied" });
  expect(calls).toBe(1);
  expect(await claimReferralFromInput(billing, "OTHER")).toEqual({ kind: "not_applied" });
  expect(calls).toBe(2);
  expect(await claimReferralFromInput(null, "GOOD_1")).toEqual({ kind: "unavailable" });
});
