/**
 * Razorpay Standard Checkout inside the web page. The hosted subscription
 * short URL cannot redirect back, so checkout opens as a modal and returns
 * through `handler`. That callback only reloads account state; the signed
 * webhook remains the source of entitlement.
 */

import type { BillingRazorpayOpenOptions } from "@/ports/billing";

export const RAZORPAY_CHECKOUT_SCRIPT_URL = "https://checkout.razorpay.com/v1/checkout.js";

interface RazorpayCheckoutConfiguration {
  key: string;
  subscription_id: string;
  name: string;
  description: string;
  handler: () => void;
  modal: { ondismiss: () => void };
}

interface RazorpayCheckoutInstance {
  open(): void;
}

export type RazorpayCheckoutConstructor = new (
  options: RazorpayCheckoutConfiguration
) => RazorpayCheckoutInstance;

type RazorpayWindow = Window & { Razorpay?: RazorpayCheckoutConstructor };

export type RazorpayCheckoutLoader = () => Promise<RazorpayCheckoutConstructor | null>;

const BOUNDED_ID = /^[A-Za-z0-9_-]{1,128}$/;
let scriptLoad: Promise<RazorpayCheckoutConstructor | null> | null = null;

function currentConstructor(): RazorpayCheckoutConstructor | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as RazorpayWindow).Razorpay;
  return typeof candidate === "function" ? candidate : null;
}

/** Loads checkout.js once; resolves null on a missing DOM or script failure. */
export function loadRazorpayCheckout(): Promise<RazorpayCheckoutConstructor | null> {
  const existing = currentConstructor();
  if (existing !== null) return Promise.resolve(existing);
  if (typeof document === "undefined") return Promise.resolve(null);
  if (scriptLoad !== null) return scriptLoad;

  scriptLoad = new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = RAZORPAY_CHECKOUT_SCRIPT_URL;
    script.async = true;
    script.onload = () => {
      const loaded = currentConstructor();
      if (loaded === null) scriptLoad = null;
      resolve(loaded);
    };
    script.onerror = () => {
      scriptLoad = null;
      script.remove();
      resolve(null);
    };
    const parent = document.head ?? document.body ?? document.documentElement;
    if (parent === null) {
      scriptLoad = null;
      resolve(null);
      return;
    }
    parent.appendChild(script);
  });
  return scriptLoad;
}

/**
 * Opens the Razorpay modal for an already-created subscription. Returns false
 * without throwing when the script, constructor, or modal is unavailable so
 * the caller can fall back to the hosted checkout URL.
 */
export async function openRazorpayCheckout(
  options: BillingRazorpayOpenOptions,
  loader: RazorpayCheckoutLoader = loadRazorpayCheckout
): Promise<boolean> {
  if (!BOUNDED_ID.test(options.keyId) || !BOUNDED_ID.test(options.subscriptionId)) {
    return false;
  }
  let Constructor: RazorpayCheckoutConstructor | null;
  try {
    Constructor = await loader();
  } catch {
    return false;
  }
  if (Constructor === null) return false;

  try {
    let completed = false;
    const checkout = new Constructor({
      key: options.keyId,
      subscription_id: options.subscriptionId,
      name: "Cottage",
      description: options.description,
      handler: () => {
        if (completed) return;
        completed = true;
        options.onSuccess();
      },
      modal: {
        ondismiss: () => {
          if (!completed) options.onDismiss();
        }
      }
    });
    checkout.open();
    return true;
  } catch {
    return false;
  }
}
