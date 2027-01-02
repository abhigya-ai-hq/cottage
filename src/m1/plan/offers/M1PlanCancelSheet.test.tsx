import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { BillingCancelResult } from "@/ports/billing";
import { M1PlanCancelSheet, type M1PlanCancelSheetProps } from "./M1PlanCancelSheet";

const END = "2027-01-08T10:30:00.000Z";
const CHARGE = "2027-01-15T10:30:00.000Z";

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance {
  const found = root.root.findAllByType("button").find((node) => text(node) === label);
  if (found === undefined) throw new Error(`No button ${label}`);
  return found;
}

function mount(overrides: Partial<M1PlanCancelSheetProps> = {}): ReactTestRenderer {
  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <M1PlanCancelSheet
        open
        onOpenChange={() => {}}
        accessEndsAt={END}
        firstChargeAt={CHARGE}
        canceled={false}
        locale="en-US"
        timeZone="UTC"
        onCancel={async () => ({ kind: "ok", status: "pending" })}
        onOpenSupport={() => {}}
        {...overrides}
      />
    );
  });
  return root;
}

async function click(node: ReactTestInstance): Promise<void> {
  await act(async () => {
    node.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test("renders the M1Sheet with exact keep-access and no-charge dates and neutral buttons", () => {
  const root = mount();
  expect(root.root.findByProps({ "data-testid": "m1-plan-cancel-sheet" })).toBeDefined();
  expect(root.root.findAllByType("h2").map(text)).toContain("Cancel Pro trial?");
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-cancel-keep" }))).toBe(
    "You keep Pro until January 8, 2027 at 10:30 AM Coordinated Universal Time."
  );
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-cancel-charge" }))).toBe(
    "You will not be charged on January 15, 2027 at 10:30 AM Coordinated Universal Time."
  );
  expect(button(root, "Cancel auto-renew")).toBeDefined();
  expect(button(root, "Keep trial")).toBeDefined();
  act(() => button(root, "Keep trial").props.onClick());
});

test("success shows pending confirmation and never claims auto-renew already stopped", async () => {
  let calls = 0;
  const root = mount({
    onCancel: async () => {
      calls += 1;
      return { kind: "ok", status: "pending" };
    }
  });
  await click(button(root, "Cancel auto-renew"));
  expect(calls).toBe(1);
  const status = root.root.findByProps({ "data-testid": "m1-plan-cancel-status" });
  expect(text(status)).toContain("Waiting for billing to confirm");
  expect(text(status)).toContain(
    "You keep Pro until January 8, 2027 at 10:30 AM Coordinated Universal Time."
  );
  expect(text(status)).not.toMatch(/auto-renew (is|has been) (off|canceled)/i);
  expect(root.root.findAllByType("button").some((node) => text(node) === "Cancel auto-renew")).toBe(
    false
  );
});

test("closes only after overview confirms the trial is canceled", async () => {
  const changes: boolean[] = [];
  const root = mount({
    onOpenChange: (open) => changes.push(open),
    canceled: false
  });
  await click(button(root, "Cancel auto-renew"));
  expect(changes).toEqual([]);
  act(() => {
    root.update(
      <M1PlanCancelSheet
        open
        onOpenChange={(open) => changes.push(open)}
        accessEndsAt={END}
        firstChargeAt={CHARGE}
        canceled
        locale="en-US"
        timeZone="UTC"
        onCancel={async () => ({ kind: "ok", status: "pending" })}
        onOpenSupport={() => {}}
      />
    );
  });
  expect(changes).toEqual([false]);
});

test("errors keep the sheet open with retry and support instead of provider text", async () => {
  let calls = 0;
  let supportCalls = 0;
  const root = mount({
    onCancel: async () => {
      calls += 1;
      const result: BillingCancelResult =
        calls === 1 ? { kind: "unavailable" } : { kind: "ok", status: "pending" };
      return result;
    },
    onOpenSupport: () => {
      supportCalls += 1;
    }
  });
  await click(button(root, "Cancel auto-renew"));
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-cancel-error" }))).toBe(
    "Cancellation isn't available right now. Try again later."
  );
  expect(root.root.findAllByProps({ "data-testid": "m1-plan-cancel-status" })).toHaveLength(0);
  await click(button(root, "Contact support"));
  expect(supportCalls).toBe(1);
  await click(button(root, "Try again"));
  expect(calls).toBe(2);
  expect(root.root.findByProps({ "data-testid": "m1-plan-cancel-status" })).toBeDefined();
});

test("network throw becomes a safe retryable state", async () => {
  const root = mount({
    onCancel: async () => {
      throw new Error("provider cvv invalid");
    }
  });
  await click(button(root, "Cancel auto-renew"));
  const error = text(root.root.findByProps({ "data-testid": "m1-plan-cancel-error" }));
  expect(error).toBe("Couldn't cancel auto-renew. Check your connection and try again.");
  expect(error).not.toContain("cvv");
});

test("absent cancelSubscription surfaces cancellation unavailable", () => {
  const root = mount({ onCancel: undefined });
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-cancel-unavailable" }))).toBe(
    "Auto-renew cancellation isn't available here yet."
  );
  expect(button(root, "Cancel auto-renew").props.disabled).toBe(true);
});

test("error disables support when neither handler nor support URL is available", async () => {
  const root = mount({
    supportUrl: undefined,
    onOpenSupport: undefined,
    onCancel: async () => ({ kind: "unavailable" })
  });
  await click(button(root, "Cancel auto-renew"));
  expect(button(root, "Contact support").props.disabled).toBe(true);
  expect(Boolean(button(root, "Try again").props.disabled)).toBe(false);
});
