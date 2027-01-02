import { describe, expect, test } from "bun:test";
import type { BillingPurchaseResult } from "@/ports/billing";
import { createNativeBillingClient, type NativeBillingInvoke } from "./billing";

type Call = { readonly command: string; readonly args: unknown };
type Handler = (command: string, args: unknown, index: number) => unknown;
type Failure = { readonly __failure: string | { readonly code?: string } };

function failure(error: string | { readonly code?: string }): Failure {
  return { __failure: error };
}

function isFailure(value: unknown): value is Failure {
  return value !== null && typeof value === "object" && "__failure" in value;
}

function harness(platform: "ios" | "android", handler: Handler) {
  const calls: Call[] = [];
  const invoke = (async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ command, args });
    const outcome = handler(command, args, calls.length - 1);
    if (isFailure(outcome)) throw outcome.__failure;
    return (await outcome) as T;
  }) as NativeBillingInvoke;
  return { client: createNativeBillingClient({ platform, invoke }), calls };
}

function priceSet(monthly: number, yearly: number) {
  return {
    USD: { monthlyMinor: monthly, yearlyMinor: yearly, taxIncluded: false },
    INR: {
      monthlyMinor: 353900,
      yearlyMinor: 3539900,
      baseMonthlyMinor: 299900,
      taxMonthlyMinor: 54000,
      baseYearlyMinor: 2999900,
      taxYearlyMinor: 540000,
      taxIncluded: true
    }
  };
}

function overviewBody() {
  return {
    plan: "free",
    subscription: null,
    usage: { state: "normal", resetsAt: null },
    plans: [
      { id: "free", name: "Free", tagline: "Try Cottage", models: ["GPT-OSS"], prices: null },
      {
        id: "pro",
        name: "Pro",
        tagline: "For everyday work",
        models: ["GPT-OSS", "DeepSeek V4.1 Flash"],
        prices: priceSet(2900, 29900)
      },
      {
        id: "max",
        name: "Max",
        tagline: "For heavier work",
        models: ["GPT-OSS", "DeepSeek V4.1 Flash"],
        prices: priceSet(9900, 99900)
      },
      {
        id: "ultra",
        name: "Ultra",
        tagline: "For the largest workloads",
        models: ["GPT-OSS", "DeepSeek V4.1 Flash"],
        prices: priceSet(19900, 199900)
      }
    ],
    canPurchase: true,
    manageProvider: null,
    manageUrl: null
  };
}

function overviewReply(extra: Record<string, unknown> = {}) {
  return {
    status: 200,
    body: JSON.stringify({
      ...overviewBody(),
      internalBudgetMicros: 999999,
      cogsUsd: 1.5,
      ...extra
    })
  };
}

const JWS = "eyJhbGciOiJFUzI1NiJ9.signed-transaction-payload.signature";
const TOKEN = "play-purchase-token-secret";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe("createNativeBillingClient model policy overview", () => {
  test("retains the public model policy through the shared native parser", async () => {
    const modelPolicy = [
      { id: "gpt-oss-120b", name: "GPT-OSS 120B", minPlan: "free" as const },
      { id: "kimi-k3-1-pro", name: "Kimi K3.1 Pro", minPlan: "max" as const }
    ];
    const { client } = harness("android", (command) => {
      if (command === "plugin:android-iap|query_purchases") return { purchases: [] };
      if (command === "m1_billing_overview") {
        return overviewReply({ modelPolicy });
      }
      throw new Error(`unexpected ${command}`);
    });
    const result = await client.getOverview();
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.overview.modelPolicy).toEqual(modelPolicy);
  });
});

describe("createNativeBillingClient getOverview", () => {
  test("iOS restores once, links known transactions, finishes on 200, then reads overview", async () => {
    const { client, calls } = harness("ios", (command) => {
      switch (command) {
        case "plugin:iap|get_signed_transactions":
          return {
            transactions: [
              {
                transactionId: "tx-1",
                originalTransactionId: "orig-1",
                productId: "ai.cottage.app.pro.monthly",
                jws: JWS
              }
            ],
            unfinishedTransactionIds: []
          };
        case "m1_billing_store_link":
          return { status: 200, body: "{}" };
        case "plugin:iap|finish_transaction":
          return {};
        case "m1_billing_overview":
          return overviewReply();
        default:
          throw new Error(`unexpected ${command}`);
      }
    });

    const first = await client.getOverview();
    expect(first.kind).toBe("ok");
    if (first.kind === "ok") {
      expect(first.overview.plan).toBe("free");
      expect(first.overview.plans.map((plan) => plan.id)).toEqual(["free", "pro", "max", "ultra"]);
      expect(JSON.stringify(first)).not.toContain("internalBudgetMicros");
      expect(JSON.stringify(first)).not.toContain("cogsUsd");
      expect(JSON.stringify(first)).not.toContain(JWS);
    }

    expect(calls).toEqual([
      { command: "plugin:iap|get_signed_transactions", args: undefined },
      {
        command: "m1_billing_store_link",
        args: {
          request: {
            channel: "app_store",
            productId: "ai.cottage.app.pro.monthly",
            credential: JWS
          }
        }
      },
      { command: "plugin:iap|finish_transaction", args: { transactionId: "tx-1" } },
      { command: "m1_billing_overview", args: undefined }
    ]);

    const second = await client.getOverview();
    expect(second.kind).toBe("ok");
    expect(
      calls.filter((call) => call.command === "plugin:iap|get_signed_transactions")
    ).toHaveLength(1);
    expect(calls.filter((call) => call.command === "m1_billing_overview")).toHaveLength(2);
    expect(calls.filter((call) => call.command === "m1_billing_store_link")).toHaveLength(1);
  });

  test("iOS restore skips unknown and malformed products, and only finishes when link returns 200", async () => {
    const { client, calls } = harness("ios", (command, args) => {
      if (command === "plugin:iap|get_signed_transactions") {
        return {
          transactions: [
            { transactionId: "u", productId: "ai.cottage.app.other.monthly", jws: JWS },
            { transactionId: "m", productId: "ai.cottage.app.pro.monthly", jws: "" },
            { transactionId: "p", productId: "ai.cottage.app.max.yearly", jws: JWS },
            { transactionId: "f", productId: "ai.cottage.app.ultra.yearly", jws: JWS }
          ]
        };
      }
      if (command === "m1_billing_store_link") {
        const request = (args as { request: { productId: string } }).request;
        return request.productId === "ai.cottage.app.max.yearly"
          ? { status: 503, body: "" }
          : { status: 200, body: "{}" };
      }
      if (command === "plugin:iap|finish_transaction") return {};
      if (command === "m1_billing_overview") return overviewReply();
      throw new Error(`unexpected ${command}`);
    });

    const result = await client.getOverview();
    expect(result.kind).toBe("ok");
    expect(calls.filter((call) => call.command === "m1_billing_store_link")).toHaveLength(2);
    expect(
      calls
        .filter((call) => call.command === "plugin:iap|finish_transaction")
        .map((call) => call.args)
    ).toEqual([{ transactionId: "f" }]);
  });

  test("iOS restore failure, finish failure, and malformed restore responses still load the overview", async () => {
    const thrown = harness("ios", (command) => {
      if (command === "plugin:iap|get_signed_transactions") return failure("network");
      if (command === "m1_billing_overview") return overviewReply();
      throw new Error(`unexpected ${command}`);
    });
    expect((await thrown.client.getOverview()).kind).toBe("ok");
    await thrown.client.getOverview();
    expect(
      thrown.calls.filter((call) => call.command === "plugin:iap|get_signed_transactions")
    ).toHaveLength(1);

    const finishThrows = harness("ios", (command) => {
      if (command === "plugin:iap|get_signed_transactions") {
        return {
          transactions: [
            {
              transactionId: "tx-2",
              originalTransactionId: "orig-2",
              productId: "ai.cottage.app.ultra.yearly",
              jws: JWS
            }
          ]
        };
      }
      if (command === "m1_billing_store_link") return { status: 200, body: "{}" };
      if (command === "plugin:iap|finish_transaction") return failure("finish-failed");
      if (command === "m1_billing_overview") return overviewReply();
      throw new Error(`unexpected ${command}`);
    });
    expect((await finishThrows.client.getOverview()).kind).toBe("ok");
    expect(
      finishThrows.calls.some((call) => call.command === "plugin:iap|finish_transaction")
    ).toBe(true);

    const malformed = harness("ios", (command) => {
      if (command === "plugin:iap|get_signed_transactions") return { transactions: "nope" };
      if (command === "m1_billing_overview") return overviewReply();
      throw new Error(`unexpected ${command}`);
    });
    expect((await malformed.client.getOverview()).kind).toBe("ok");
  });

  test("Android restores purchased known purchases without local acknowledgement, once", async () => {
    const { client, calls } = harness("android", (command, args) => {
      if (command === "plugin:android-iap|query_purchases") {
        expect(args).toEqual({});
        return {
          purchases: [
            { productId: "cottage_pro_monthly", purchaseToken: TOKEN, purchaseState: "purchased" },
            {
              productId: "cottage_max_yearly",
              purchaseToken: "pending-token",
              purchaseState: "pending"
            },
            {
              productId: "other.product",
              purchaseToken: "other-token",
              purchaseState: "purchased"
            },
            { productId: "cottage_ultra_yearly", purchaseToken: "", purchaseState: "purchased" },
            {
              productId: "cottage_ultra_monthly",
              purchaseToken: "ultra-token",
              purchaseState: "purchased"
            }
          ]
        };
      }
      if (command === "m1_billing_store_link") return { status: 200, body: "{}" };
      if (command === "m1_billing_overview") return overviewReply();
      throw new Error(`unexpected ${command}`);
    });

    expect((await client.getOverview()).kind).toBe("ok");
    expect(calls.map((call) => call.command)).toEqual([
      "plugin:android-iap|query_purchases",
      "m1_billing_store_link",
      "m1_billing_store_link",
      "m1_billing_overview"
    ]);
    expect(calls[1]?.args).toEqual({
      request: { channel: "google_play", productId: "cottage_pro_monthly", credential: TOKEN }
    });
    expect(calls[2]?.args).toEqual({
      request: {
        channel: "google_play",
        productId: "cottage_ultra_monthly",
        credential: "ultra-token"
      }
    });
    expect(calls.some((call) => call.command.includes("finish"))).toBe(false);

    await client.getOverview();
    expect(
      calls.filter((call) => call.command === "plugin:android-iap|query_purchases")
    ).toHaveLength(1);
    expect(calls.filter((call) => call.command === "m1_billing_overview")).toHaveLength(2);
  });

  test("Android restore rejection is ignored and not retried", async () => {
    const { client, calls } = harness("android", (command) => {
      if (command === "plugin:android-iap|query_purchases") return failure("network");
      if (command === "m1_billing_overview") return overviewReply();
      throw new Error(`unexpected ${command}`);
    });
    expect((await client.getOverview()).kind).toBe("ok");
    expect((await client.getOverview()).kind).toBe("ok");
    expect(
      calls.filter((call) => call.command === "plugin:android-iap|query_purchases")
    ).toHaveLength(1);
  });

  test("maps Rust overview bridge failures to fixed kinds", async () => {
    const cases: ReadonlyArray<readonly [unknown, "network" | "unauthenticated" | "unknown"]> = [
      ["network", "network"],
      ["signed-out", "unauthenticated"],
      ["unauthorized", "unauthenticated"],
      ["unavailable", "unknown"],
      ["invalid", "unknown"],
      ["invalid-response", "unknown"],
      ["something-else", "unknown"],
      [{ code: "network" }, "network"],
      [{ code: "signed-out" }, "unauthenticated"],
      [new Error("network"), "unknown"],
      [{ message: "network" }, "unknown"]
    ];
    for (const [thrown, expected] of cases) {
      const { client } = harness("android", (command) => {
        if (command === "plugin:android-iap|query_purchases") return { purchases: [] };
        if (command === "m1_billing_overview") return failure(thrown as string);
        throw new Error(`unexpected ${command}`);
      });
      expect(await client.getOverview()).toEqual({ kind: expected });
    }
  });

  test("maps overview reply status and shape defensively", async () => {
    const replies: ReadonlyArray<readonly [unknown, "unauthenticated" | "unknown"]> = [
      [{ status: 401, body: "" }, "unauthenticated"],
      [{ status: 500, body: "" }, "unknown"],
      [{ status: 403, body: "{}" }, "unknown"],
      [{ status: 200, body: "not json" }, "unknown"],
      [{ status: 200, body: JSON.stringify({ plan: "free" }) }, "unknown"],
      [{ status: "200", body: "{}" }, "unknown"],
      [{ status: 99, body: "{}" }, "unknown"],
      [{ status: 200, body: null }, "unknown"],
      [null, "unknown"]
    ];
    for (const [reply, expected] of replies) {
      const { client } = harness("android", (command) => {
        if (command === "plugin:android-iap|query_purchases") return { purchases: [] };
        if (command === "m1_billing_overview") return reply;
        throw new Error(`unexpected ${command}`);
      });
      expect(await client.getOverview()).toEqual({ kind: expected });
    }
  });

  test("checkout is always unavailable on native store clients", async () => {
    const { client, calls } = harness("ios", () => {
      throw new Error("no command expected");
    });
    expect(await client.checkout({ plan: "pro", cycle: "monthly", currency: "USD" })).toEqual({
      kind: "unavailable"
    });
    expect(calls).toEqual([]);
  });
});

describe("createNativeBillingClient purchase", () => {
  test("iOS maps every plan and cycle to the Apple product id and sends a v4 UUID token", async () => {
    const expected: ReadonlyArray<
      readonly ["pro" | "max" | "ultra", "monthly" | "yearly", string]
    > = [
      ["pro", "monthly", "ai.cottage.app.pro.monthly"],
      ["pro", "yearly", "ai.cottage.app.pro.yearly"],
      ["max", "monthly", "ai.cottage.app.max.monthly"],
      ["max", "yearly", "ai.cottage.app.max.yearly"],
      ["ultra", "monthly", "ai.cottage.app.ultra.monthly"],
      ["ultra", "yearly", "ai.cottage.app.ultra.yearly"]
    ];
    for (const [plan, cycle, productId] of expected) {
      const { client, calls } = harness("ios", (command) => {
        if (command === "plugin:iap|purchase") {
          return {
            status: "success",
            transaction: {
              transactionId: "tx",
              originalTransactionId: "orig",
              productId,
              jws: JWS
            }
          };
        }
        if (command === "m1_billing_store_link") return { status: 200, body: "{}" };
        if (command === "plugin:iap|finish_transaction") return {};
        throw new Error(`unexpected ${command}`);
      });
      expect(await client.purchase?.({ plan, cycle })).toEqual({ kind: "ok" });
      const purchaseArgs = calls[0]?.args as { productId: string; appAccountToken: string };
      expect(calls[0]?.command).toBe("plugin:iap|purchase");
      expect(purchaseArgs.productId).toBe(productId);
      expect(purchaseArgs.appAccountToken).toMatch(UUID_V4);
      expect(calls[1]).toEqual({
        command: "m1_billing_store_link",
        args: { request: { channel: "app_store", productId, credential: JWS } }
      });
      expect(calls[2]).toEqual({
        command: "plugin:iap|finish_transaction",
        args: { transactionId: "tx" }
      });
    }
  });

  test("iOS purchase links the transaction product id and falls back to the requested one", async () => {
    const { client, calls } = harness("ios", (command) => {
      if (command === "plugin:iap|purchase") {
        return {
          status: "success",
          transaction: {
            transactionId: "tx-9",
            originalTransactionId: "orig-9",
            productId: "ai.cottage.app.max.yearly",
            jws: JWS
          }
        };
      }
      if (command === "m1_billing_store_link") return { status: 200, body: "{}" };
      if (command === "plugin:iap|finish_transaction") return {};
      throw new Error(`unexpected ${command}`);
    });
    await client.purchase?.({ plan: "pro", cycle: "monthly" });
    expect(calls[1]?.args).toEqual({
      request: { channel: "app_store", productId: "ai.cottage.app.max.yearly", credential: JWS }
    });

    const fallback = harness("ios", (command) => {
      if (command === "plugin:iap|purchase") {
        return {
          status: "success",
          transaction: { transactionId: "tx-10", originalTransactionId: "orig-10", jws: JWS }
        };
      }
      if (command === "m1_billing_store_link") return { status: 200, body: "{}" };
      if (command === "plugin:iap|finish_transaction") return {};
      throw new Error(`unexpected ${command}`);
    });
    expect(await fallback.client.purchase?.({ plan: "pro", cycle: "yearly" })).toEqual({
      kind: "ok"
    });
    expect(fallback.calls[1]?.args).toEqual({
      request: {
        channel: "app_store",
        productId: "ai.cottage.app.pro.yearly",
        credential: JWS
      }
    });
  });

  test("iOS purchase finish failure still reports ok", async () => {
    const { client } = harness("ios", (command) => {
      if (command === "plugin:iap|purchase") {
        return {
          status: "success",
          transaction: {
            transactionId: "tx",
            originalTransactionId: "orig",
            productId: "ai.cottage.app.pro.monthly",
            jws: JWS
          }
        };
      }
      if (command === "m1_billing_store_link") return { status: 200, body: "{}" };
      if (command === "plugin:iap|finish_transaction") return failure("finish-failed");
      throw new Error(`unexpected ${command}`);
    });
    expect(await client.purchase?.({ plan: "pro", cycle: "monthly" })).toEqual({ kind: "ok" });
  });

  test("iOS store link statuses and bridge rejections map to fixed kinds and never finish on failure", async () => {
    const statuses: ReadonlyArray<readonly [number, BillingPurchaseResult["kind"]]> = [
      [409, "already-subscribed"],
      [401, "unauthenticated"],
      [400, "invalid"],
      [503, "unavailable"],
      [500, "unavailable"],
      [502, "unavailable"],
      [404, "unknown"]
    ];
    for (const [status, expected] of statuses) {
      const { client, calls } = harness("ios", (command) => {
        if (command === "plugin:iap|purchase") {
          return {
            status: "success",
            transaction: {
              transactionId: "tx",
              originalTransactionId: "orig",
              productId: "ai.cottage.app.pro.monthly",
              jws: JWS
            }
          };
        }
        if (command === "m1_billing_store_link") return { status, body: "" };
        throw new Error(`unexpected ${command}`);
      });
      expect(await client.purchase?.({ plan: "pro", cycle: "monthly" })).toEqual({
        kind: expected
      });
      expect(calls.some((call) => call.command === "plugin:iap|finish_transaction")).toBe(false);
    }

    const rejections: ReadonlyArray<readonly [unknown, BillingPurchaseResult["kind"]]> = [
      ["network", "network"],
      ["signed-out", "unauthenticated"],
      ["unauthorized", "unauthenticated"],
      ["unavailable", "unavailable"],
      ["invalid", "invalid"],
      ["invalid-response", "unknown"],
      [{ code: "invalid" }, "invalid"],
      [new Error("invalid"), "unknown"],
      [{ message: "network" }, "unknown"],
      [{ code: "signed-out" }, "unauthenticated"]
    ];
    for (const [thrown, expected] of rejections) {
      const { client, calls } = harness("ios", (command) => {
        if (command === "plugin:iap|purchase") {
          return {
            status: "success",
            transaction: {
              transactionId: "tx",
              originalTransactionId: "orig",
              productId: "ai.cottage.app.pro.monthly",
              jws: JWS
            }
          };
        }
        if (command === "m1_billing_store_link") return failure(thrown as string);
        throw new Error(`unexpected ${command}`);
      });
      expect(await client.purchase?.({ plan: "pro", cycle: "monthly" })).toEqual({
        kind: expected
      });
      expect(calls.some((call) => call.command === "plugin:iap|finish_transaction")).toBe(false);
    }

    const malformed = harness("ios", (command) => {
      if (command === "plugin:iap|purchase") {
        return {
          status: "success",
          transaction: {
            transactionId: "tx",
            originalTransactionId: "orig",
            productId: "ai.cottage.app.pro.monthly",
            jws: JWS
          }
        };
      }
      if (command === "m1_billing_store_link") return { status: "ok", body: "{}" };
      throw new Error(`unexpected ${command}`);
    });
    expect(await malformed.client.purchase?.({ plan: "pro", cycle: "monthly" })).toEqual({
      kind: "unknown"
    });
  });

  test("iOS purchase handles pending, cancelled, malformed replies, and plugin errors", async () => {
    const replies: ReadonlyArray<readonly [unknown, BillingPurchaseResult["kind"]]> = [
      [{ status: "pending" }, "pending"],
      [{ status: "cancelled" }, "cancelled"],
      [{ status: "success" }, "unknown"],
      [{ status: "success", transaction: null }, "unknown"],
      [{ status: "success", transaction: { transactionId: "tx", jws: "" } }, "unknown"],
      [{ status: "success", transaction: { transactionId: "", jws: JWS } }, "unknown"],
      [{ status: "success", transaction: { transactionId: "tx", jws: JWS } }, "ok"],
      [{ status: "weird" }, "unknown"],
      [null, "unknown"]
    ];
    for (const [reply, expected] of replies) {
      const { client, calls } = harness("ios", (command) => {
        if (command === "plugin:iap|purchase") return reply;
        if (command === "m1_billing_store_link") return { status: 200, body: "{}" };
        if (command === "plugin:iap|finish_transaction") return {};
        throw new Error(`unexpected ${command}`);
      });
      expect(await client.purchase?.({ plan: "pro", cycle: "monthly" })).toEqual({
        kind: expected
      });
      const linked = calls.some((call) => call.command === "m1_billing_store_link");
      const valid = expected === "ok";
      expect(linked).toBe(valid);
      expect(calls.some((call) => call.command === "plugin:iap|finish_transaction")).toBe(valid);
    }

    const errors: ReadonlyArray<readonly [unknown, BillingPurchaseResult["kind"]]> = [
      ["network", "network"],
      [{ code: "network" }, "network"],
      ["signed-out", "unauthenticated"],
      ["unauthorized", "unauthenticated"],
      ["product-unavailable", "unavailable"],
      ["unavailable", "unavailable"],
      ["purchase-failed", "unavailable"],
      ["purchase-in-progress", "unavailable"],
      ["invalid", "invalid"],
      ["invalid_request", "invalid"],
      ["invalid-request", "invalid"],
      ["something-new", "unknown"],
      ["USER_CANCELLED", "unknown"],
      [new Error("network"), "unknown"],
      [{ message: "network" }, "unknown"],
      [{ code: "purchase-failed" }, "unavailable"],
      [42, "unknown"]
    ];
    for (const [thrown, expected] of errors) {
      const { client, calls } = harness("ios", (command) => {
        if (command === "plugin:iap|purchase") return failure(thrown as string);
        throw new Error(`unexpected ${command}`);
      });
      expect(await client.purchase?.({ plan: "pro", cycle: "monthly" })).toEqual({
        kind: expected
      });
      expect(calls).toHaveLength(1);
    }
  });

  test("iOS app account token falls back to getRandomValues and rejects without crypto", async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    try {
      const tokens: string[] = [];
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        value: {
          getRandomValues(bytes: Uint8Array) {
            for (let index = 0; index < bytes.length; index += 1) bytes[index] = index;
            return bytes;
          }
        }
      });
      const fallback = harness("ios", (command, args) => {
        if (command === "plugin:iap|purchase") {
          tokens.push((args as { appAccountToken: string }).appAccountToken);
          return { status: "cancelled" };
        }
        throw new Error(`unexpected ${command}`);
      });
      expect(await fallback.client.purchase?.({ plan: "pro", cycle: "monthly" })).toEqual({
        kind: "cancelled"
      });
      expect(tokens).toEqual(["00010203-0405-4607-8809-0a0b0c0d0e0f"]);

      Object.defineProperty(globalThis, "crypto", { configurable: true, value: undefined });
      const missing = harness("ios", () => {
        throw new Error("no command expected");
      });
      expect(await missing.client.purchase?.({ plan: "pro", cycle: "monthly" })).toEqual({
        kind: "invalid"
      });
      expect(missing.calls).toEqual([]);
    } finally {
      if (original !== undefined) Object.defineProperty(globalThis, "crypto", original);
    }
  });

  test("Android maps every plan and cycle to the Google product id and links the purchase token", async () => {
    const expected: ReadonlyArray<
      readonly ["pro" | "max" | "ultra", "monthly" | "yearly", string]
    > = [
      ["pro", "monthly", "cottage_pro_monthly"],
      ["pro", "yearly", "cottage_pro_yearly"],
      ["max", "monthly", "cottage_max_monthly"],
      ["max", "yearly", "cottage_max_yearly"],
      ["ultra", "monthly", "cottage_ultra_monthly"],
      ["ultra", "yearly", "cottage_ultra_yearly"]
    ];
    for (const [plan, cycle, productId] of expected) {
      const { client, calls } = harness("android", (command) => {
        if (command === "plugin:android-iap|purchase") {
          return { status: "success", productId, purchaseToken: TOKEN };
        }
        if (command === "m1_billing_store_link") return { status: 200, body: "{}" };
        throw new Error(`unexpected ${command}`);
      });
      expect(await client.purchase?.({ plan, cycle })).toEqual({ kind: "ok" });
      expect(calls).toEqual([
        { command: "plugin:android-iap|purchase", args: { productId } },
        {
          command: "m1_billing_store_link",
          args: { request: { channel: "google_play", productId, credential: TOKEN } }
        }
      ]);
    }
  });

  test("Android purchase uses the returned product id, performs no local ack, and maps failures", async () => {
    const returned = harness("android", (command) => {
      if (command === "plugin:android-iap|purchase") {
        return { status: "success", productId: "cottage_ultra_yearly", purchaseToken: TOKEN };
      }
      if (command === "m1_billing_store_link") return { status: 200, body: "{}" };
      throw new Error(`unexpected ${command}`);
    });
    expect(await returned.client.purchase?.({ plan: "pro", cycle: "monthly" })).toEqual({
      kind: "ok"
    });
    expect(returned.calls[1]?.args).toEqual({
      request: { channel: "google_play", productId: "cottage_ultra_yearly", credential: TOKEN }
    });
    expect(returned.calls.some((call) => call.command.includes("acknowledge"))).toBe(false);

    const fallback = harness("android", (command) => {
      if (command === "plugin:android-iap|purchase") {
        return { status: "success", purchaseToken: TOKEN };
      }
      if (command === "m1_billing_store_link") return { status: 409, body: "" };
      throw new Error(`unexpected ${command}`);
    });
    expect(await fallback.client.purchase?.({ plan: "pro", cycle: "yearly" })).toEqual({
      kind: "already-subscribed"
    });
    expect(fallback.calls[1]?.args).toEqual({
      request: { channel: "google_play", productId: "cottage_pro_yearly", credential: TOKEN }
    });

    const replies: ReadonlyArray<readonly [unknown, BillingPurchaseResult["kind"]]> = [
      [{ status: "pending" }, "pending"],
      [{ status: "cancelled" }, "cancelled"],
      [{ status: "success" }, "unknown"],
      [{ status: "success", purchaseToken: "" }, "unknown"],
      [{ status: "success", purchaseToken: TOKEN }, "ok"],
      [{ status: "other" }, "unknown"],
      ["success", "unknown"]
    ];
    for (const [reply, expected] of replies) {
      const { client, calls } = harness("android", (command) => {
        if (command === "plugin:android-iap|purchase") return reply;
        if (command === "m1_billing_store_link") return { status: 200, body: "{}" };
        throw new Error(`unexpected ${command}`);
      });
      expect(await client.purchase?.({ plan: "max", cycle: "monthly" })).toEqual({
        kind: expected
      });
      expect(calls.some((call) => call.command === "m1_billing_store_link")).toBe(
        expected === "ok"
      );
    }

    const linkStatuses: ReadonlyArray<readonly [number, BillingPurchaseResult["kind"]]> = [
      [409, "already-subscribed"],
      [401, "unauthenticated"],
      [400, "invalid"],
      [503, "unavailable"],
      [500, "unavailable"],
      [418, "unknown"]
    ];
    for (const [status, expected] of linkStatuses) {
      const { client } = harness("android", (command) => {
        if (command === "plugin:android-iap|purchase") {
          return { status: "success", purchaseToken: TOKEN };
        }
        if (command === "m1_billing_store_link") return { status, body: "" };
        throw new Error(`unexpected ${command}`);
      });
      expect(await client.purchase?.({ plan: "max", cycle: "monthly" })).toEqual({
        kind: expected
      });
    }

    const errors: ReadonlyArray<readonly [unknown, BillingPurchaseResult["kind"]]> = [
      ["network", "network"],
      [{ code: "network" }, "network"],
      ["signed-out", "unauthenticated"],
      ["product-unavailable", "unavailable"],
      ["unavailable", "unavailable"],
      ["purchase-failed", "unavailable"],
      ["purchase-in-progress", "unavailable"],
      ["invalid_request", "invalid"],
      ["invalid-request", "invalid"],
      ["invalid", "invalid"],
      ["unknown-code", "unknown"],
      [new Error("unavailable"), "unknown"]
    ];
    for (const [thrown, expected] of errors) {
      const { client, calls } = harness("android", (command) => {
        if (command === "plugin:android-iap|purchase") return failure(thrown as string);
        throw new Error(`unexpected ${command}`);
      });
      expect(await client.purchase?.({ plan: "ultra", cycle: "yearly" })).toEqual({
        kind: expected
      });
      expect(calls).toHaveLength(1);
    }
  });

  test("rejects invalid purchase input before invoking any command", async () => {
    for (const platform of ["ios", "android"] as const) {
      const { client, calls } = harness(platform, () => {
        throw new Error("no command expected");
      });
      const invalid: unknown[] = [
        { plan: "free", cycle: "monthly" },
        { plan: "pro", cycle: "weekly" },
        { plan: "team", cycle: "monthly" },
        { cycle: "monthly" },
        null,
        undefined
      ];
      for (const request of invalid) {
        expect(await client.purchase?.(request as never)).toEqual({ kind: "invalid" });
      }
      expect(calls).toEqual([]);
    }
  });

  test("never logs, persists, fetches, or echoes credentials and bodies", async () => {
    const consoleMethods = ["log", "info", "warn", "error", "debug"] as const;
    const originals = consoleMethods.map((method) => console[method]);
    const logCalls: unknown[][] = [];
    for (const method of consoleMethods) {
      console[method] = (...args: unknown[]) => {
        logCalls.push(args);
      };
    }
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("web fetch must not run");
    }) as unknown as typeof fetch;
    try {
      const { client } = harness("ios", (command) => {
        if (command === "plugin:iap|purchase") {
          return {
            status: "success",
            transaction: {
              transactionId: "tx-secret-id",
              originalTransactionId: "orig-secret-id",
              productId: "ai.cottage.app.pro.monthly",
              jws: JWS
            }
          };
        }
        if (command === "m1_billing_store_link") {
          return failure(`upstream rejected ${JWS}`);
        }
        throw new Error(`unexpected ${command}`);
      });
      const failed = await client.purchase?.({ plan: "pro", cycle: "monthly" });
      expect(failed).toEqual({ kind: "unknown" });
      expect(JSON.stringify(failed)).not.toContain(JWS);
      expect(JSON.stringify(failed)).not.toContain("tx-secret-id");

      const overviewHarness = harness("android", (command) => {
        if (command === "plugin:android-iap|query_purchases") {
          return {
            purchases: [
              { productId: "cottage_pro_monthly", purchaseToken: TOKEN, purchaseState: "purchased" }
            ]
          };
        }
        if (command === "m1_billing_store_link") return { status: 200, body: "{}" };
        if (command === "m1_billing_overview") return overviewReply();
        throw new Error(`unexpected ${command}`);
      });
      const overview = await overviewHarness.client.getOverview();
      expect(JSON.stringify(overview)).not.toContain(TOKEN);
      expect(JSON.stringify(overview)).not.toContain("internalBudgetMicros");
      expect(logCalls).toEqual([]);
      expect(fetchCalls).toBe(0);
    } finally {
      consoleMethods.forEach((method, index) => {
        const original = originals[index];
        if (original !== undefined) console[method] = original;
      });
      globalThis.fetch = originalFetch;
    }
  });
});

describe("createNativeBillingClient shared offer overview parser", () => {
  test("parses new offer fields through the shared parser and drops internal fields", async () => {
    const offerOverview = {
      ...overviewBody(),
      plan: "pro",
      billedPlan: "pro",
      entitlementSource: "trial",
      components: [
        {
          source: "trial",
          plan: "pro",
          state: "normal",
          resetsAt: "2027-01-08T10:30:00.000Z"
        }
      ],
      trial: {
        status: "active",
        eligible: true,
        days: 7,
        plan: "pro",
        consentVersion: "trial-2026-01",
        endsAt: "2027-01-08T10:30:00.000Z",
        firstChargeAt: "2027-01-15T10:30:00.000Z"
      },
      referral: {
        enabled: true,
        canClaim: false,
        code: "COTTAGE1234",
        sharePath: "/refer/COTTAGE1234",
        rewards: [],
        rewardDays: { pro: 15, max: 30, ultra: 60 }
      },
      capabilities: {
        trial: { web: true, desktop: true, phone: false },
        referralAcquisition: false
      },
      notices: [{ id: "notice_1", kind: "payment_failed", dueAt: "2027-01-08T10:30:00.000Z" }],
      supportUrl: null
    };
    const { client } = harness("android", (command) => {
      if (command === "plugin:android-iap|query_purchases") return { purchases: [] };
      if (command === "m1_billing_overview") {
        return {
          status: 200,
          body: JSON.stringify({
            ...offerOverview,
            fraudReason: "internal fraud reason",
            providerSecret: "must-not-leak",
            trial: { ...offerOverview.trial, paymentHash: "must-not-leak" }
          })
        };
      }
      throw new Error(`unexpected ${command}`);
    });

    const result = await client.getOverview();
    expect(result).toEqual({ kind: "ok", overview: offerOverview } as never);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("fraudReason");
    expect(serialized).not.toContain("providerSecret");
    expect(serialized).not.toContain("paymentHash");
    expect(serialized).not.toContain("must-not-leak");
  });

  test("malformed optional offer blocks are hidden without failing the native overview", async () => {
    const { client } = harness("android", (command) => {
      if (command === "plugin:android-iap|query_purchases") return { purchases: [] };
      if (command === "m1_billing_overview") {
        return {
          status: 200,
          body: JSON.stringify({
            ...overviewBody(),
            trial: { status: "active", endsAt: "not-a-date" },
            referral: { enabled: true },
            components: [{ source: "bad" }],
            capabilities: { trial: { web: true } },
            supportUrl: "javascript:alert(1)"
          })
        };
      }
      throw new Error(`unexpected ${command}`);
    });

    const result = await client.getOverview();
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.overview.plan).toBe("free");
    expect(result.overview.trial).toBeUndefined();
    expect(result.overview.referral).toBeUndefined();
    expect(result.overview.components).toBeUndefined();
    expect(result.overview.capabilities).toBeUndefined();
    expect(result.overview.supportUrl).toBeUndefined();
  });
});
