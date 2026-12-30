import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../../../public/billing-checkout.html", import.meta.url), "utf8");
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
if (scriptMatch === null) throw new Error("checkout page script missing");
const script = scriptMatch[1] ?? "";

interface FakeElement {
  hidden: boolean;
  textContent: string;
  onclick: (() => void) | null;
  src?: string;
  onload?: (() => void) | null;
  onerror?: (() => void) | null;
}

interface RazorpayConfig {
  key: string;
  subscription_id: string;
  name: string;
  description: string;
  handler: () => void;
  modal: { ondismiss: () => void };
}

function fakeElement(): FakeElement {
  return { hidden: false, textContent: "", onclick: null };
}

function runPage(hash: string, Razorpay?: unknown) {
  const elements = new Map<string, FakeElement>();
  for (const id of [
    "checkout-status",
    "checkout-panel",
    "checkout-description",
    "checkout-error-panel",
    "checkout-error",
    "return-to-cottage"
  ]) {
    elements.set(id, fakeElement());
  }
  const errorPanel = elements.get("checkout-error-panel")!;
  const returnButton = elements.get("return-to-cottage")!;
  errorPanel.hidden = true;
  returnButton.hidden = true;

  const scripts: FakeElement[] = [];
  const assigned: string[] = [];
  const doc = {
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: () => fakeElement(),
    head: {
      appendChild: (child: FakeElement) => {
        scripts.push(child);
      }
    }
  };
  const win = {
    location: {
      hash,
      assign: (url: string) => {
        assigned.push(url);
      }
    },
    Razorpay
  };
  const execute = new Function(
    "window",
    "document",
    "URL",
    "URLSearchParams",
    script
  ) as (
    windowArg: typeof win,
    documentArg: typeof doc,
    urlArg: typeof URL,
    paramsArg: typeof URLSearchParams
  ) => void;
  execute(win, doc, URL, URLSearchParams);
  return { elements, scripts, assigned, errorPanel, returnButton };
}

const RETURN_URL = "http://127.0.0.1:43210/billing/return?nonce=nonce_abc-123";
const VALID_HASH = `#keyId=rzp_test_123&subscriptionId=sub_UF123&description=${encodeURIComponent(
  "Pro plan <img src=x onerror=alert(1)> & more"
)}&returnUrl=${encodeURIComponent(RETURN_URL)}`;
const DISMISSED_URL = `${RETURN_URL}&status=dismissed`;
const SUCCESS_URL = `${RETURN_URL}&status=success`;

function expectVisibleDismissError(
  result: ReturnType<typeof runPage>,
  messagePart: string
): void {
  expect(result.errorPanel.hidden).toBe(false);
  expect(result.elements.get("checkout-error")?.textContent).toContain(messagePart);
  expect(result.returnButton.hidden).toBe(false);
  expect(result.assigned).toEqual([DISMISSED_URL]);
  result.returnButton.onclick?.();
  expect(result.assigned).toEqual([DISMISSED_URL]);
}

describe("billing checkout page", () => {
  test("opens Razorpay with the decoded description and returns on success or dismiss once", () => {
    let config: RazorpayConfig | undefined;
    class FakeRazorpay {
      constructor(options: RazorpayConfig) {
        config = options;
      }
      open(): void {}
    }
    const result = runPage(VALID_HASH, FakeRazorpay);
    expect(result.scripts).toHaveLength(1);
    expect(result.scripts[0]?.src).toBe("https://checkout.razorpay.com/v1/checkout.js");
    result.scripts[0]?.onload?.();
    expect(config).toBeDefined();
    expect(config?.key).toBe("rzp_test_123");
    expect(config?.subscription_id).toBe("sub_UF123");
    expect(config?.name).toBe("Cottage");
    expect(config?.description).toBe("Pro plan <img src=x onerror=alert(1)> & more");
    expect(result.elements.get("checkout-description")?.textContent).toBe(config?.description);
    expect(result.assigned).toEqual([]);

    config?.handler();
    config?.modal.ondismiss();
    expect(result.assigned).toEqual([SUCCESS_URL]);

    const dismissed = runPage(VALID_HASH, FakeRazorpay);
    dismissed.scripts[0]?.onload?.();
    config?.modal.ondismiss();
    expect(dismissed.assigned).toEqual([DISMISSED_URL]);
  });

  test("automatically returns dismissed when the Razorpay script fails to load", () => {
    const result = runPage(VALID_HASH);
    expect(result.scripts).toHaveLength(1);
    result.scripts[0]?.onerror?.();
    expectVisibleDismissError(result, "load secure checkout");
    expect(result.scripts).toHaveLength(1);
  });

  test("automatically returns dismissed when the Razorpay constructor is missing", () => {
    const result = runPage(VALID_HASH);
    result.scripts[0]?.onload?.();
    expectVisibleDismissError(result, "start secure checkout");
  });

  test("automatically returns dismissed when construction or open throws", () => {
    class ThrowingConstructor {
      constructor() {
        throw new Error("secret constructor detail");
      }
    }
    const constructed = runPage(VALID_HASH, ThrowingConstructor);
    constructed.scripts[0]?.onload?.();
    expectVisibleDismissError(constructed, "open secure checkout");
    expect(constructed.elements.get("checkout-error")?.textContent).not.toContain("secret");

    class ThrowingOpen {
      open(): void {
        throw new Error("secret open detail");
      }
    }
    const opened = runPage(VALID_HASH, ThrowingOpen);
    opened.scripts[0]?.onload?.();
    expectVisibleDismissError(opened, "open secure checkout");
    expect(opened.elements.get("checkout-error")?.textContent).not.toContain("secret");
  });

  test("does not redirect on failure when the return address is invalid", () => {
    const badHash = `#keyId=rzp_test_123&subscriptionId=sub_UF123&description=Pro&returnUrl=${encodeURIComponent(
      "http://localhost:43210/billing/return?nonce=nonce_abc-123"
    )}`;
    const result = runPage(badHash);
    expect(result.errorPanel.hidden).toBe(false);
    expect(result.returnButton.hidden).toBe(true);
    expect(result.assigned).toEqual([]);
    expect(result.scripts).toEqual([]);
  });
});
