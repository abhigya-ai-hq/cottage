import { expect, test } from "bun:test";
import {
  openRazorpayCheckout,
  type RazorpayCheckoutConstructor
} from "./razorpayCheckout";

test("opens Razorpay Checkout with the subscription and maps return callbacks", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const fired: string[] = [];
  class FakeRazorpay {
    private readonly options: Record<string, unknown>;
    constructor(options: Record<string, unknown>) {
      this.options = options;
    }
    open(): void {
      calls.push(this.options);
    }
  }
  const opened = await openRazorpayCheckout(
    {
      keyId: "rzp_test_checkout_123",
      subscriptionId: "sub_UF123abc",
      description: "Pro plan, billed monthly",
      onSuccess: () => fired.push("success"),
      onDismiss: () => fired.push("dismiss")
    },
    async () => FakeRazorpay as unknown as RazorpayCheckoutConstructor
  );

  expect(opened).toBe(true);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    key: "rzp_test_checkout_123",
    subscription_id: "sub_UF123abc",
    name: "Cottage",
    description: "Pro plan, billed monthly"
  });
  // The browser callback only returns to the plan page; it never grants access.
  const handler = calls[0]?.handler as () => void;
  const modal = calls[0]?.modal as { ondismiss: () => void };
  handler();
  handler();
  modal.ondismiss();
  expect(fired).toEqual(["success"]);
});

test("dismissing the modal signals dismissal once", async () => {
  const fired: string[] = [];
  let modalDismiss: (() => void) | undefined;
  class FakeRazorpay {
    constructor(options: { modal: { ondismiss: () => void } }) {
      modalDismiss = options.modal.ondismiss;
    }
    open(): void {}
  }
  const opened = await openRazorpayCheckout(
    {
      keyId: "rzp_test_checkout_123",
      subscriptionId: "sub_UF123abc",
      description: "Pro plan, billed yearly",
      onSuccess: () => fired.push("success"),
      onDismiss: () => fired.push("dismiss")
    },
    async () => FakeRazorpay as unknown as RazorpayCheckoutConstructor
  );
  expect(opened).toBe(true);
  modalDismiss?.();
  expect(fired).toEqual(["dismiss"]);
});

test("returns false when the script, constructor, or ids are unavailable", async () => {
  const options = {
    keyId: "rzp_test_checkout_123",
    subscriptionId: "sub_UF123abc",
    description: "Pro plan, billed monthly",
    onSuccess: () => {},
    onDismiss: () => {}
  };
  expect(await openRazorpayCheckout(options, async () => null)).toBe(false);
  expect(
    await openRazorpayCheckout(options, async () => {
      throw new Error("script blocked");
    })
  ).toBe(false);
  expect(
    await openRazorpayCheckout(
      { ...options, subscriptionId: "sub bad id" },
      async () => {
        throw new Error("must not load");
      }
    )
  ).toBe(false);
  expect(
    await openRazorpayCheckout(options, async () => {
      return class {
        constructor() {
          throw new Error("constructor failed");
        }
        open(): void {}
      } as unknown as RazorpayCheckoutConstructor;
    })
  ).toBe(false);
});
