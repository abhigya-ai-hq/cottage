import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { BillingCheckoutResult, BillingRazorpayOpenOptions } from "@/ports/billing";
import {
  BILLING_CHECKOUT_RETURN_EVENT,
  createDesktopBillingClient,
  type DesktopBillingEvent,
  type DesktopBillingInvoke,
  type DesktopBillingListen
} from "./desktopBilling";

type Call = { readonly command: string; readonly args: unknown };
type Handler = (command: string, args: unknown, index: number) => unknown;
type Failure = {
  readonly __failure: string | { readonly code?: string; readonly message?: string };
};

function failure(error: string | { readonly code?: string; readonly message?: string }): Failure {
  return { __failure: error };
}

function isFailure(value: unknown): value is Failure {
  return value !== null && typeof value === "object" && "__failure" in value;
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

function harness(handler: Handler) {
  const calls: Call[] = [];
  const invoke = (async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ command, args });
    const outcome = handler(command, args, calls.length - 1);
    if (isFailure(outcome)) throw outcome.__failure;
    return (await outcome) as T;
  }) as DesktopBillingInvoke;
  return { client: createDesktopBillingClient({ invoke }), calls };
}

function errorSpy(): { calls: () => number; restore: () => void } {
  const spies = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {})
  ];
  return {
    calls: () => spies.reduce((total, spy) => total + spy.mock.calls.length, 0),
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    }
  };
}

afterEach(() => {
  // Spies are restored inside each test; nothing global is mutated.
});

describe("desktop billing getOverview", () => {
  test("invokes the bridge and keeps only the allowlisted overview fields", async () => {
    const { client, calls } = harness(() => ({
      status: 200,
      body: JSON.stringify({
        ...overviewBody(),
        internalBudgetMicros: 999999,
        cogsUsd: 1.5,
        plans: overviewBody().plans.map((plan) => ({
          ...plan,
          internalBudgetMicros: 999999,
          cogsUsd: 1.5
        }))
      })
    }));

    expect(client.externalCheckout).toBe(true);
    const result = await client.getOverview();
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.overview.plan).toBe("free");
    expect(result.overview.plans.map((plan) => plan.id)).toEqual(["free", "pro", "max", "ultra"]);
    expect(result.overview.plans[1]?.prices?.INR.taxYearlyMinor).toBe(540000);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("internalBudgetMicros");
    expect(serialized).not.toContain("cogsUsd");
    expect(calls).toEqual([{ command: "m1_billing_overview", args: undefined }]);
  });

  test("maps bridge errors and malformed replies to fixed kinds", async () => {
    for (const [error, kind] of [
      ["signed-out", "unauthenticated"],
      [{ code: "unauthorized" }, "unauthenticated"],
      ["network", "network"],
      ["invalid", "unknown"],
      ["unavailable", "unknown"],
      ["something with secret backend text", "unknown"],
      [{ code: "server-said-secret" }, "unknown"]
    ] as const) {
      const { client } = harness(() => failure(error));
      expect(await client.getOverview()).toEqual({ kind });
    }

    expect(await harness(() => ({ status: 401, body: "{}" })).client.getOverview()).toEqual({
      kind: "unauthenticated"
    });
    expect(await harness(() => ({ status: 503, body: "{}" })).client.getOverview()).toEqual({
      kind: "unknown"
    });
    expect(await harness(() => ({ status: 200, body: "{not json" })).client.getOverview()).toEqual({
      kind: "unknown"
    });
    expect(await harness(() => ({ status: 200, body: "{}" })).client.getOverview()).toEqual({
      kind: "unknown"
    });
    expect(await harness(() => ({ status: 700, body: "{}" })).client.getOverview()).toEqual({
      kind: "unknown"
    });
    expect(await harness(() => "nope").client.getOverview()).toEqual({ kind: "unknown" });
  });
});

describe("desktop billing checkout", () => {
  test("validates the request before invoking and sends the exact bridge shape", async () => {
    const invalid = [
      { plan: "free", cycle: "monthly", currency: "USD" },
      { plan: "pro", cycle: "weekly", currency: "USD" },
      { plan: "pro", cycle: "monthly", currency: "EUR" }
    ];
    for (const request of invalid) {
      const { client, calls } = harness(() => ({ status: 200, body: "{}" }));
      expect(await client.checkout(request as never)).toEqual({ kind: "invalid" });
      expect(calls).toEqual([]);
    }

    const { client, calls } = harness(() => ({
      status: 200,
      body: JSON.stringify({
        checkoutUrl: "https://checkout.example.test/session/abc",
        razorpay: {
          keyId: "rzp_test_checkout_123",
          subscriptionId: "sub_UF123abc",
          keySecret: "must-not-leak"
        },
        internalBudgetMicros: 42,
        cogsUsd: 0.2
      })
    }));
    const result = await client.checkout({ plan: "max", cycle: "yearly", currency: "INR" });
    expect(result).toEqual({
      kind: "ok",
      checkoutUrl: "https://checkout.example.test/session/abc",
      razorpay: { keyId: "rzp_test_checkout_123", subscriptionId: "sub_UF123abc" }
    });
    expect(JSON.stringify(result)).not.toContain("must-not-leak");
    expect(JSON.stringify(result)).not.toContain("internalBudget");
    expect(JSON.stringify(result)).not.toContain("cogsUsd");
    expect(calls).toEqual([
      {
        command: "m1_billing_checkout",
        args: { request: { plan: "max", cycle: "yearly", currency: "INR" } }
      }
    ]);
  });

  test("drops malformed Razorpay ids and non-http checkout URLs through the shared allowlist", async () => {
    for (const razorpay of [
      null,
      { keyId: "rzp_test_ok" },
      { keyId: "rzp_test_ok", subscriptionId: "sub bad" },
      { keyId: "key secret", subscriptionId: "sub_ok" },
      { keyId: "x".repeat(129), subscriptionId: "sub_ok" }
    ]) {
      const { client } = harness(() => ({
        status: 200,
        body: JSON.stringify({
          checkoutUrl: "https://checkout.example.test/session/fallback",
          razorpay
        })
      }));
      expect(await client.checkout({ plan: "pro", cycle: "monthly", currency: "USD" })).toEqual({
        kind: "ok",
        checkoutUrl: "https://checkout.example.test/session/fallback"
      });
    }

    for (const checkoutUrl of ["javascript:alert(1)", "data:text/html,hi", "", null]) {
      const { client } = harness(() => ({
        status: 200,
        body: JSON.stringify({ checkoutUrl })
      }));
      expect(await client.checkout({ plan: "pro", cycle: "monthly", currency: "USD" })).toEqual({
        kind: "unknown"
      });
    }
  });

  test("maps HTTP and Rust error codes to fixed kinds without backend text", async () => {
    const cases: Array<[number, string, BillingCheckoutResult]> = [
      [
        409,
        JSON.stringify({ error: "already_subscribed", detail: "secret" }),
        { kind: "already-subscribed" }
      ],
      [409, "{not json", { kind: "already-subscribed" }],
      [401, JSON.stringify({ error: "unauthorized" }), { kind: "unauthenticated" }],
      [400, JSON.stringify({ error: "invalid_request" }), { kind: "invalid" }],
      [400, "", { kind: "invalid" }],
      [503, JSON.stringify({ error: "billing_unavailable" }), { kind: "unavailable" }],
      [503, "not json", { kind: "unavailable" }],
      [500, JSON.stringify({ error: "secret backend failure" }), { kind: "unknown" }]
    ];
    for (const [status, body, expected] of cases) {
      const { client } = harness(() => ({ status, body }));
      const result = await client.checkout({ plan: "pro", cycle: "monthly", currency: "USD" });
      expect(result).toEqual(expected);
      expect(JSON.stringify(result)).not.toContain("secret");
    }

    for (const [error, kind] of [
      ["signed-out", "unauthenticated"],
      [{ code: "unauthorized" }, "unauthenticated"],
      ["network", "network"],
      ["unavailable", "unavailable"],
      ["invalid", "invalid"],
      ["secret-backend-message", "unknown"],
      [{ code: "secret-code", message: "secret" }, "unknown"]
    ] as const) {
      const { client } = harness(() => failure(error));
      expect(await client.checkout({ plan: "pro", cycle: "monthly", currency: "USD" })).toEqual({
        kind
      });
    }

    expect(
      await harness(() => ({ status: 99, body: "{}" })).client.checkout({
        plan: "pro",
        cycle: "monthly",
        currency: "USD"
      })
    ).toEqual({ kind: "unknown" });
  });

  test("never logs checkout details or backend errors", async () => {
    const spy = errorSpy();
    try {
      const { client } = harness((command) => {
        if (command === "m1_billing_overview") {
          return failure("network");
        }
        return {
          status: 409,
          body: JSON.stringify({
            error: "already_subscribed",
            internalBudgetMicros: 123,
            detail: "private backend text"
          })
        };
      });
      await client.getOverview();
      await client.checkout({ plan: "pro", cycle: "monthly", currency: "USD" });
      expect(spy.calls()).toBe(0);
    } finally {
      spy.restore();
    }
  });
});

describe("desktop billing openRazorpayCheckout", () => {
  function openOptions(
    overrides: Partial<BillingRazorpayOpenOptions> = {}
  ): BillingRazorpayOpenOptions {
    return {
      keyId: "rzp_test_checkout_123",
      subscriptionId: "sub_UF123abc",
      description: "Pro plan, billed monthly",
      onSuccess: () => {},
      onDismiss: () => {},
      ...overrides
    };
  }

  test("registers the listener before invoking and delivers success exactly once", async () => {
    const sequence: string[] = [];
    const state: { handler: ((event: DesktopBillingEvent) => void) | null } = { handler: null };
    let unlistenCalls = 0;
    const calls: Call[] = [];
    let onSuccess = 0;
    let onDismiss = 0;

    const invoke: DesktopBillingInvoke = async <T>(
      command: string,
      args?: Record<string, unknown>
    ): Promise<T> => {
      sequence.push(`invoke:${command}`);
      calls.push({ command, args });
      return undefined as T;
    };
    const listen: DesktopBillingListen = async (event, callback) => {
      sequence.push(`listen:${event}`);
      state.handler = callback;
      return () => {
        unlistenCalls += 1;
      };
    };
    const client = createDesktopBillingClient({ invoke, listen });

    const opened = await client.openRazorpayCheckout!(
      openOptions({
        onSuccess: () => {
          onSuccess += 1;
        },
        onDismiss: () => {
          onDismiss += 1;
        }
      })
    );
    expect(opened).toBe(true);
    expect(sequence).toEqual([
      `listen:${BILLING_CHECKOUT_RETURN_EVENT}`,
      "invoke:m1_billing_open_checkout"
    ]);
    expect(calls).toEqual([
      {
        command: "m1_billing_open_checkout",
        args: {
          keyId: "rzp_test_checkout_123",
          subscriptionId: "sub_UF123abc",
          description: "Pro plan, billed monthly"
        }
      }
    ]);
    expect(state.handler).not.toBeNull();

    state.handler?.({ payload: { subscriptionId: "sub_other", outcome: "success" } });
    expect(onSuccess).toBe(0);
    expect(onDismiss).toBe(0);
    expect(unlistenCalls).toBe(0);

    state.handler?.({ payload: { subscriptionId: "sub_UF123abc", outcome: "success" } });
    state.handler?.({ payload: { subscriptionId: "sub_UF123abc", outcome: "dismissed" } });
    state.handler?.({ payload: { subscriptionId: "sub_UF123abc", outcome: "success" } });
    expect(onSuccess).toBe(1);
    expect(onDismiss).toBe(0);
    expect(unlistenCalls).toBe(1);
  });

  test("delivers dismiss once and cleans up the listener", async () => {
    const state: { handler: ((event: DesktopBillingEvent) => void) | null } = { handler: null };
    let unlistenCalls = 0;
    let onSuccess = 0;
    let onDismiss = 0;
    const client = createDesktopBillingClient({
      invoke: async <T>(): Promise<T> => undefined as T,
      listen: async (_event, callback) => {
        state.handler = callback;
        return () => {
          unlistenCalls += 1;
        };
      }
    });
    expect(
      await client.openRazorpayCheckout!(
        openOptions({
          onSuccess: () => {
            onSuccess += 1;
          },
          onDismiss: () => {
            onDismiss += 1;
          }
        })
      )
    ).toBe(true);
    state.handler?.({ payload: { subscriptionId: "sub_UF123abc", outcome: "dismissed" } });
    state.handler?.({ payload: { subscriptionId: "sub_UF123abc", outcome: "dismissed" } });
    expect(onSuccess).toBe(0);
    expect(onDismiss).toBe(1);
    expect(unlistenCalls).toBe(1);
  });

  test("returns false without callbacks when invoke or listen fails and cleans up", async () => {
    let unlistenCalls = 0;
    let onSuccess = 0;
    let onDismiss = 0;
    const callbacks = {
      onSuccess: () => {
        onSuccess += 1;
      },
      onDismiss: () => {
        onDismiss += 1;
      }
    };

    const failingListen = createDesktopBillingClient({
      invoke: async <T>(): Promise<T> => undefined as T,
      listen: async () => {
        throw new Error("listen failed");
      }
    });
    expect(await failingListen.openRazorpayCheckout!(openOptions(callbacks))).toBe(false);
    expect(onSuccess).toBe(0);
    expect(onDismiss).toBe(0);

    let invokeCalled = false;
    const failingInvoke = createDesktopBillingClient({
      invoke: async <T>(): Promise<T> => {
        invokeCalled = true;
        throw new Error("backend private text");
      },
      listen: async () => () => {
        unlistenCalls += 1;
      }
    });
    expect(await failingInvoke.openRazorpayCheckout!(openOptions(callbacks))).toBe(false);
    expect(invokeCalled).toBe(true);
    expect(unlistenCalls).toBe(1);
    expect(onSuccess).toBe(0);
    expect(onDismiss).toBe(0);
  });

  test("rejects invalid ids before listening or invoking", async () => {
    let sideEffects = 0;
    const client = createDesktopBillingClient({
      invoke: async <T>(): Promise<T> => {
        sideEffects += 1;
        return undefined as T;
      },
      listen: async () => {
        sideEffects += 1;
        return () => {
          sideEffects += 1;
        };
      }
    });
    for (const ids of [
      { keyId: "", subscriptionId: "sub_ok" },
      { keyId: "key bad", subscriptionId: "sub_ok" },
      { keyId: "rzp_ok", subscriptionId: "sub bad" },
      { keyId: "x".repeat(129), subscriptionId: "sub_ok" }
    ]) {
      expect(await client.openRazorpayCheckout!(openOptions(ids))).toBe(false);
    }
    expect(sideEffects).toBe(0);
  });

  test("handles an outcome that arrives before listen resolves, cleans up once, and skips opening the browser", async () => {
    let unlistenCalls = 0;
    let onSuccess = 0;
    let invokeCalls = 0;
    const state: { handler: ((event: DesktopBillingEvent) => void) | null } = { handler: null };
    let releaseListen!: () => void;
    const listenReady = new Promise<void>((resolve) => {
      releaseListen = resolve;
    });
    const client = createDesktopBillingClient({
      invoke: async <T>(): Promise<T> => {
        invokeCalls += 1;
        return undefined as T;
      },
      listen: async (_event, callback) => {
        state.handler = callback;
        await listenReady;
        return () => {
          unlistenCalls += 1;
        };
      }
    });
    const opening = client.openRazorpayCheckout!(
      openOptions({
        onSuccess: () => {
          onSuccess += 1;
        }
      })
    );
    await Promise.resolve();
    state.handler?.({ payload: { subscriptionId: "sub_UF123abc", outcome: "success" } });
    releaseListen();
    expect(await opening).toBe(true);
    expect(onSuccess).toBe(1);
    expect(unlistenCalls).toBe(1);
    expect(invokeCalls).toBe(0);
  });
});
