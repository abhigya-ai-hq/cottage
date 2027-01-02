import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type {
  BillingCancelResult,
  BillingOverview,
  BillingPort,
  BillingRewardSummary,
  BillingSubscription,
  BillingTrialSummary
} from "@/ports/billing";
import { M1PlanPage } from "../M1PlanPage";
import * as planStories from "../M1PlanPage.stories";
import { M1PlanCancelSheet } from "./M1PlanCancelSheet";

const END = "2027-01-08T10:30:00.000Z";
const NEXT = "2027-01-15T10:30:00.000Z";
const RENEW = "2027-02-08T10:30:00.000Z";
const INDIA_END = "2027-01-08T05:00:00.000Z";

const PLANS: BillingOverview["plans"] = [
  {
    id: "free",
    name: "Free",
    tagline: "Try Cottage",
    models: ["GPT-OSS"],
    usageMultiplier: 1,
    prices: null
  },
  {
    id: "pro",
    name: "Pro",
    tagline: "For everyday work",
    models: ["GPT-OSS", "DeepSeek V4.1 Flash"],
    usageMultiplier: 20,
    prices: {
      USD: { monthlyMinor: 2900, yearlyMinor: 29900, taxIncluded: false },
      INR: {
        monthlyMinor: 353900,
        yearlyMinor: 3539900,
        baseMonthlyMinor: 299900,
        taxMonthlyMinor: 54000,
        baseYearlyMinor: 2999900,
        taxYearlyMinor: 540000,
        taxIncluded: true
      }
    }
  },
  {
    id: "max",
    name: "Max",
    tagline: "For power users",
    models: ["GPT-OSS", "DeepSeek V4.1 Flash", "Kimi K3.1 Pro"],
    usageMultiplier: 80,
    prices: {
      USD: { monthlyMinor: 9900, yearlyMinor: 99900, taxIncluded: false },
      INR: {
        monthlyMinor: 1207800,
        yearlyMinor: 12078000,
        baseMonthlyMinor: 1023600,
        taxMonthlyMinor: 184200,
        baseYearlyMinor: 10236000,
        taxYearlyMinor: 1842000,
        taxIncluded: true
      }
    }
  },
  {
    id: "ultra",
    name: "Ultra",
    tagline: "For maximum throughput",
    models: ["GPT-OSS", "DeepSeek V4.1 Flash", "Kimi K3.1 Pro"],
    usageMultiplier: 240,
    prices: {
      USD: { monthlyMinor: 19900, yearlyMinor: 199900, taxIncluded: false },
      INR: {
        monthlyMinor: 2406800,
        yearlyMinor: 24068000,
        baseMonthlyMinor: 2046800,
        taxMonthlyMinor: 368400,
        baseYearlyMinor: 20468000,
        taxYearlyMinor: 3684000,
        taxIncluded: true
      }
    }
  }
];

function overview(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return {
    plan: "free",
    subscription: null,
    usage: { state: "normal", resetsAt: null },
    plans: PLANS,
    canPurchase: true,
    manageProvider: null,
    manageUrl: null,
    ...overrides
  };
}

function subscription(overrides: Partial<BillingSubscription> = {}): BillingSubscription {
  return {
    plan: "pro",
    status: "active",
    billingCycle: "monthly",
    currency: "USD",
    amountMinor: 2900,
    baseMinor: 2900,
    taxMinor: 0,
    taxIncluded: false,
    currentPeriodEnd: RENEW,
    cancelAtPeriodEnd: false,
    channel: "razorpay",
    trialEndsAt: null,
    ...overrides
  };
}

function trial(overrides: Partial<BillingTrialSummary> = {}): BillingTrialSummary {
  return {
    status: "available",
    eligible: true,
    days: 7,
    plan: "pro",
    consentVersion: "trial-2026-01",
    endsAt: END,
    firstChargeAt: NEXT,
    ...overrides
  };
}

function reward(overrides: Partial<BillingRewardSummary> = {}): BillingRewardSummary {
  return {
    id: "reward_active",
    days: 15,
    originalDays: 15,
    status: "active",
    endsAt: "2027-01-16T09:30:00.000Z",
    ...overrides
  };
}

function trialAvailable(): BillingOverview {
  return overview({
    entitlementSource: "free",
    trial: trial(),
    components: [{ source: "free", plan: "free", state: "normal", resetsAt: RENEW }],
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: true
    }
  });
}

function trialActive(): BillingOverview {
  return overview({
    plan: "pro",
    entitlementSource: "trial",
    trial: trial({ status: "active" }),
    subscription: subscription({ status: "trialing", trialEndsAt: END, currentPeriodEnd: END }),
    components: [{ source: "trial", plan: "pro", state: "low", resetsAt: END }],
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: true
    },
    referral: {
      enabled: true,
      canClaim: false,
      rewards: [],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    }
  });
}

function freeReward(): BillingOverview {
  return overview({
    plan: "pro",
    entitlementSource: "reward",
    referral: {
      enabled: true,
      canClaim: false,
      code: "COTTAGE-FRIEND-8K2M",
      sharePath: "/refer/COTTAGE-FRIEND-8K2M",
      rewards: [reward()],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    },
    components: [
      {
        source: "reward",
        plan: "pro",
        state: "normal",
        resetsAt: "2027-01-16T09:30:00.000Z"
      }
    ],
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: true
    }
  });
}

function fakePort(
  value: BillingOverview,
  options: {
    readonly cancelSubscription?: () => Promise<BillingCancelResult>;
  } = {}
): BillingPort {
  return {
    async getOverview() {
      return { kind: "ok", overview: value };
    },
    async checkout() {
      return { kind: "ok", checkoutUrl: "https://checkout.example.test/session/1" };
    },
    ...(options.cancelSubscription === undefined
      ? {}
      : { cancelSubscription: options.cancelSubscription })
  };
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

function allText(root: ReactTestRenderer): string {
  return text(root.root);
}

async function flush(ms = 25): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function mountPage(
  port: BillingPort,
  props: Record<string, unknown> = {}
): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <M1PlanPage
        billing={port}
        initialCurrency="USD"
        navigate={() => {}}
        onBack={() => {}}
        {...props}
      />
    );
  });
  await flush();
  return root;
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => text(node).trim() === label);
}

function buttonByAriaLabel(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => node.props["aria-label"] === label);
}

function controlName(node: ReactTestInstance): string {
  if (typeof node.props["aria-label"] === "string") return node.props["aria-label"];
  if (node.type === "input") return `checkbox:${String(node.props.type)}`;
  return text(node).trim();
}

/** Interactive controls in rendered (DOM) order, minus disabled ones browsers skip. */
function tabStops(root: ReactTestRenderer): readonly string[] {
  return root.root
    .findAll(
      (node) =>
        typeof node.type === "string" &&
        ["button", "input", "select", "textarea", "a"].includes(node.type) &&
        node.props.disabled !== true &&
        node.props.tabIndex !== -1 &&
        (node.type !== "a" || typeof node.props.href === "string")
    )
    .map(controlName);
}

test("dates read as full month and time zone for screen readers, without a live countdown", async () => {
  const baseReward = freeReward();
  const indiaReward: BillingOverview = {
    ...baseReward,
    referral: {
      ...baseReward.referral!,
      rewards: [reward({ endsAt: INDIA_END })]
    },
    components: [{ source: "reward", plan: "pro", state: "normal", resetsAt: INDIA_END }]
  };
  const root = await mountPage(fakePort(indiaReward), {
    locale: "en-US",
    timeZone: "Asia/Kolkata"
  });
  const copy = allText(root);
  expect(copy).toContain("Ends January 8, 2027 at 10:30 AM India Standard Time.");
  expect(copy).not.toContain("Jan 8, 2027");
  expect(copy).not.toContain("GMT+5:30");

  expect(root.root.findAllByProps({ role: "timer" })).toHaveLength(0);
  const accessPanel = root.root.findByProps({ "data-testid": "m1-plan-access-panel" });
  expect(accessPanel.findAll((node) => node.props["aria-live"] !== undefined)).toHaveLength(0);

  let sheet!: ReactTestRenderer;
  act(() => {
    sheet = create(
      <M1PlanCancelSheet
        open
        onOpenChange={() => {}}
        accessEndsAt={INDIA_END}
        firstChargeAt={INDIA_END}
        canceled={false}
        locale="en-US"
        timeZone="Asia/Kolkata"
        onCancel={async () => ({ kind: "ok", status: "pending" })}
      />
    );
  });
  const sheetText = allText(sheet);
  expect(sheetText).toContain(
    "You keep Pro until January 8, 2027 at 10:30 AM India Standard Time."
  );
  expect(sheetText).toContain(
    "You will not be charged on January 8, 2027 at 10:30 AM India Standard Time."
  );
  sheet.unmount();
  root.unmount();
});

test("tab order runs from access actions through trial consent to cards and referral controls", async () => {
  const value: BillingOverview = {
    ...trialAvailable(),
    referral: {
      enabled: true,
      canClaim: false,
      code: "COTTAGE-FRIEND-8K2M",
      sharePath: "/refer/COTTAGE-FRIEND-8K2M",
      rewards: [],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    }
  };
  const root = await mountPage(fakePort(value));

  const start = button(root, "Start 7-day Pro trial");
  expect(start).toBeDefined();
  await act(async () => {
    start?.props.onClick();
  });
  await flush();
  const consent = root.root.findByType("input");
  await act(async () => {
    consent.props.onChange({ target: { checked: true } });
  });
  await flush();

  const stops = tabStops(root);
  const index = (name: string): number => stops.indexOf(name);
  expect(index("Refer a friend")).toBeGreaterThanOrEqual(0);
  expect(index("checkbox:checkbox")).toBeGreaterThan(index("Refer a friend"));
  expect(index("Start 7-day Pro trial")).toBeGreaterThan(index("checkbox:checkbox"));
  expect(index("Choose Max")).toBeGreaterThan(index("Start 7-day Pro trial"));
  expect(index("Choose Ultra")).toBeGreaterThan(index("Choose Max"));
  expect(index("Copy code")).toBeGreaterThan(index("Choose Ultra"));
  expect(index("Share")).toBeGreaterThan(index("Copy code"));

  // Natural DOM order, with no positive tabindex overriding it.
  const positives = root.root.findAll(
    (node) => typeof node.props.tabIndex === "number" && node.props.tabIndex > 0
  );
  expect(positives).toHaveLength(0);
  expect(root.root.findAllByProps({ role: "dialog" })).toHaveLength(0);
  root.unmount();
});

type FocusNode = {
  readonly label: string;
  readonly focus: () => void;
  readonly contains: (candidate: unknown) => boolean;
  readonly getAttribute: (name: string) => string | null;
  readonly hasAttribute: (name: string) => boolean;
  readonly querySelectorAll: (selector: string) => readonly FocusNode[];
};

function childText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(childText).join("");
  if (node !== null && typeof node === "object" && "props" in node) {
    return childText(
      (node as { readonly props?: { readonly children?: unknown } }).props?.children
    );
  }
  return "";
}

function cancelSheetHarness(labels: readonly string[]) {
  const focused: string[] = [];
  const active: { current: FocusNode | null } = { current: null };
  const nodes = new Map<string, FocusNode>();

  function nodeFor(label: string): FocusNode {
    const existing = nodes.get(label);
    if (existing !== undefined) return existing;
    const node: FocusNode = {
      label,
      focus: () => {
        active.current = node;
        focused.push(label);
      },
      contains: (candidate) => candidate === node,
      getAttribute: () => null,
      hasAttribute: () => false,
      querySelectorAll: () => []
    };
    nodes.set(label, node);
    return node;
  }

  const panel = nodeFor("panel");
  const panelNode: FocusNode = {
    ...panel,
    contains: (candidate) =>
      candidate === panel || labels.some((label) => candidate === nodeFor(label)),
    querySelectorAll: (selector) =>
      selector.includes("button") ? labels.map((label) => nodeFor(label)) : []
  };

  function createNodeMock(element: ReactElement): FocusNode | null {
    const props = element.props as Record<string, unknown>;
    if (props["data-testid"] === "m1-plan-cancel-sheet") return panelNode;
    if (element.type === "button") {
      const label =
        typeof props["aria-label"] === "string"
          ? props["aria-label"]
          : childText(props.children).trim();
      if (labels.includes(label)) return nodeFor(label);
    }
    return null;
  }

  return { focused, active, nodeFor, createNodeMock };
}

function withActiveDocument<T>(active: { current: FocusNode | null }, run: () => T): T {
  const globals = globalThis as { document?: unknown };
  const previous = globals.document;
  globals.document = {
    get activeElement() {
      return active.current;
    }
  };
  try {
    return run();
  } finally {
    if (previous === undefined) delete globals.document;
    else globals.document = previous;
  }
}

function cancelSheet(
  root: { current: ReactTestRenderer | null },
  harness: ReturnType<typeof cancelSheetHarness>,
  props: Partial<Parameters<typeof M1PlanCancelSheet>[0]> = {}
): ReactTestRenderer {
  const element = (open: boolean) => (
    <M1PlanCancelSheet
      open={open}
      onOpenChange={() => {}}
      accessEndsAt={END}
      firstChargeAt={NEXT}
      canceled={false}
      locale="en-US"
      timeZone="UTC"
      onCancel={async () => ({ kind: "ok", status: "pending" })}
      onOpenSupport={() => {}}
      {...props}
    />
  );
  act(() => {
    root.current = create(element(true), { createNodeMock: harness.createNodeMock });
  });
  return root.current as ReactTestRenderer;
}

function keyEvent(key: string, shiftKey = false) {
  return {
    key,
    shiftKey,
    preventDefault: () => {},
    stopPropagation: () => {},
    prevented: 0,
    stopped: 0
  };
}

test("cancel sheet traps focus, closes on Escape, and returns focus to its trigger", async () => {
  const labels = ["Close", "Cancel auto-renew", "Keep trial"] as const;
  const harness = cancelSheetHarness(labels);
  const trigger = harness.nodeFor("trigger");
  const root: { current: ReactTestRenderer | null } = { current: null };
  const changesRef = { changes: [] as boolean[] };

  // Escape closes the sheet, and the trigger receives focus back.
  const triggerRef = { current: trigger as unknown as HTMLElement };
  const view = cancelSheet(root, harness, {
    returnFocusRef: triggerRef,
    onOpenChange: (open) => changesRef.changes.push(open)
  });
  expect(harness.focused).toEqual(["Close"]);
  const overlay = view.root.findByProps({ "data-testid": "m1-plan-cancel-sheet-overlay" });
  const keyDown = overlay.props.onKeyDown as (event: {
    readonly key: string;
    readonly shiftKey?: boolean;
    readonly preventDefault: () => void;
    readonly stopPropagation: () => void;
  }) => void;

  const tabEvent = { ...keyEvent("Tab"), preventDefault: () => (tabEvent.prevented = 1) };
  // Last control wraps forward to the first.
  harness.active.current = harness.nodeFor("Keep trial");
  withActiveDocument(harness.active, () => {
    act(() => keyDown(tabEvent));
  });
  expect(tabEvent.prevented).toBe(1);
  expect(harness.active.current?.label).toBe("Close");

  // First control wraps backward (Shift+Tab) to the last.
  const backEvent = { ...keyEvent("Tab", true), preventDefault: () => (backEvent.prevented = 1) };
  harness.active.current = harness.nodeFor("Close");
  withActiveDocument(harness.active, () => {
    act(() => keyDown(backEvent));
  });
  expect(backEvent.prevented).toBe(1);
  expect(harness.active.current?.label).toBe("Keep trial");

  // A middle control keeps the browser's natural order.
  const middleEvent = { ...keyEvent("Tab"), preventDefault: () => (middleEvent.prevented = 1) };
  harness.active.current = harness.nodeFor("Cancel auto-renew");
  withActiveDocument(harness.active, () => {
    act(() => keyDown(middleEvent));
  });
  expect(middleEvent.prevented).toBe(0);

  let prevented = 0;
  let stopped = 0;
  act(() =>
    keyDown({
      key: "Escape",
      shiftKey: false,
      preventDefault: () => {
        prevented += 1;
      },
      stopPropagation: () => {
        stopped += 1;
      }
    })
  );
  expect(prevented).toBe(1);
  expect(stopped).toBe(1);
  expect(changesRef.changes).toEqual([false]);

  act(() => {
    root.current?.update(
      <M1PlanCancelSheet
        open={false}
        onOpenChange={() => {}}
        accessEndsAt={END}
        firstChargeAt={NEXT}
        canceled={false}
        locale="en-US"
        timeZone="UTC"
        onCancel={async () => ({ kind: "ok", status: "pending" })}
        onOpenSupport={() => {}}
        returnFocusRef={triggerRef}
      />
    );
  });
  expect(harness.focused[harness.focused.length - 1]).toBe("trigger");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 220));
  });
  root.current?.unmount();
});

test("page cancel sheet closes on Escape and focus returns to its activating trigger", async () => {
  for (const source of ["access", "card"] as const) {
    const port = fakePort(trialActive(), {
      cancelSubscription: async () => ({ kind: "ok", status: "pending" })
    });
    const root = await mountPage(port);
    const triggers = root.root
      .findAllByType("button")
      .filter((node) => text(node).trim() === "Cancel auto-renew");
    expect(triggers).toHaveLength(2);
    const trigger = source === "access" ? triggers[0] : triggers[1];
    const focused: string[] = [];
    const triggerNode = {
      focus: () => focused.push(source)
    } as unknown as HTMLElement;
    await act(async () => {
      trigger?.props.onClick({ currentTarget: triggerNode });
    });
    await flush();
    const overlay = root.root.findByProps({ "data-testid": "m1-plan-cancel-sheet-overlay" });
    expect(overlay).toBeDefined();
    expect(focused).toEqual([]);
    act(() =>
      overlay.props.onKeyDown({
        key: "Escape",
        preventDefault: () => {},
        stopPropagation: () => {}
      })
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 230));
    });
    expect(focused).toEqual([source]);
    expect(root.root.findAllByProps({ "data-testid": "m1-plan-cancel-sheet" })).toHaveLength(0);
    root.unmount();
  }
});

test("copy confirmation is a polite live region only after the click, without leaking the code", async () => {
  const copied: string[] = [];
  const root = await mountPage(fakePort(freeReward()), {
    copyText: async (value: string) => {
      copied.push(value);
      return true;
    }
  });

  const status = () => root.root.findByProps({ "data-testid": "m1-plan-referral-status" });
  expect(status().props.role).toBe("status");
  expect(status().props["aria-live"]).toBe("polite");
  expect(text(status())).toBe("");
  expect(allText(root)).not.toContain("Referral code copied");
  expect(allText(root)).not.toContain("Copied");

  const copy = button(root, "Copy code");
  expect(copy).toBeDefined();
  await act(async () => {
    copy?.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(copied).toEqual(["COTTAGE-FRIEND-8K2M"]);
  expect(text(status())).toBe("Referral code copied");
  expect(button(root, "Copied")).toBeDefined();

  const liveRegions = root.root.findAll((node) => typeof node.props["aria-live"] === "string");
  expect(liveRegions.length).toBeGreaterThan(0);
  expect(liveRegions.every((node) => node.props["aria-live"] === "polite")).toBe(true);
  for (const region of liveRegions) {
    expect(text(region)).not.toContain("COTTAGE-FRIEND-8K2M");
  }
  root.unmount();
});

const storyModule = planStories as unknown as Record<string, unknown> & {
  readonly default: { readonly args?: Record<string, unknown> };
};

const STATE_MATRIX: readonly {
  readonly name: string;
  readonly present: readonly string[];
  readonly absent?: readonly string[];
}[] = [
  {
    name: "TrialAvailable",
    present: ["Your 7-day Pro trial is available.", "Start 7-day Pro trial", "7 days free"]
  },
  {
    name: "FreeIneligible",
    present: ["The Pro trial isn't available for this account."],
    absent: ["Start 7-day Pro trial", "7 days free"]
  },
  {
    name: "TrialPending",
    present: ["Confirming your trial", "Finish the secure checkout window."],
    absent: ["Start 7-day Pro trial"]
  },
  {
    name: "TrialActive",
    present: [
      "Pro trial",
      "Cancel auto-renew",
      "Your trial ends January 8, 2027 at 10:30 AM Coordinated Universal Time."
    ],
    absent: ["Start 7-day Pro trial"]
  },
  {
    name: "TrialCanceled",
    present: ["Pro trial", "You will not be charged. You keep Pro until then."],
    absent: ["Cancel auto-renew", "Start 7-day Pro trial"]
  },
  {
    name: "TrialConverted",
    present: ["Pro", "Your plan renews January 21, 2027 at 12:00 AM Coordinated Universal Time."],
    absent: ["Your 7-day Pro trial is active.", "Pro trial ends", "Start 7-day Pro trial"]
  },
  {
    name: "TrialExhausted",
    present: ["Pro trial", "You've used your trial allowance.", "Continue with Pro"]
  },
  {
    name: "FailedConversion",
    present: ["We couldn't renew Pro", "Update payment method", "didn't go through"]
  },
  {
    name: "FreeReward",
    present: ["Pro from referral", "15 Pro days active", "Return to Free"]
  },
  {
    name: "TrialNeverSimultaneous",
    present: ["Pro from referral", "15 Pro days active", "You have Pro from a referral."],
    absent: ["Start 7-day Pro trial", "7 days free", "Your trial ends"]
  },
  {
    name: "ProBankedReward",
    present: ["15 Pro days saved", "starts after your Pro plan ends", "Pro", "Current plan"]
  },
  {
    name: "MaxBankedReward",
    present: ["Max", "30 Pro days saved", "starts after your Max plan ends"]
  },
  {
    name: "RewardReversed",
    present: ["Reward reversed", "A payment was refunded or disputed.", "Contact support"]
  },
  {
    name: "RewardReview",
    present: ["Reward pending review — we'll email you when it's checked."]
  },
  {
    name: "TeamMember",
    present: ["Teams plan", "Acme Team", "1 of 3 seats in use", "Current plan"]
  },
  {
    name: "ReferralDisabled",
    present: ["Free"],
    absent: ["Give Pro days, get Pro days.", "Refer a friend"]
  },
  {
    name: "NativeIosStoreTrial",
    present: ["Free trial, then $29.99 per month.", "Free trial", "Choose a plan"],
    absent: ["Start 7-day Pro trial", "Refer a friend"]
  },
  {
    name: "NativeIosOfferUnavailable",
    present: ["Choose a plan", "Continue in App Store"],
    absent: ["Free trial, then", "Start 7-day Pro trial"]
  }
];

for (const entry of STATE_MATRIX) {
  test(`state matrix story ${entry.name} renders its deterministic state`, async () => {
    const story = storyModule[entry.name] as
      | { readonly args?: Record<string, unknown> }
      | undefined;
    expect(story).toBeDefined();
    const args = {
      ...(storyModule.default.args ?? {}),
      ...(story?.args ?? {})
    };
    const root = await mountPage(args.billing as BillingPort, args);
    const copy = allText(root);
    for (const expected of entry.present) expect(copy).toContain(expected);
    for (const forbidden of entry.absent ?? []) expect(copy).not.toContain(forbidden);
    root.unmount();
  });
}

function planSources(): readonly { readonly name: string; readonly source: string }[] {
  const files = [
    "../M1PlanPage.tsx",
    "./M1PlanAccessPanel.tsx",
    "./M1PlanAllowance.tsx",
    "./M1PlanCancelSheet.tsx",
    "./M1PlanReferralPanel.tsx",
    "./M1PlanTrialTerms.tsx"
  ];
  return files.map((file) => ({
    name: file,
    source: readFileSync(new URL(file, import.meta.url), "utf8")
  }));
}

test("motion audit: plan surfaces use existing tokens only, with no new keyframes or hover-only controls", () => {
  for (const { name, source } of planSources()) {
    expect(source, name).not.toContain("@keyframes");
    expect(source, name).not.toMatch(/\btransition-all\b/);
    expect(source, name).not.toMatch(/\btransition-(?:transform|opacity|scale)\b/);
    expect(source, name).not.toMatch(/\bactive:scale-/);
    expect(source, name).not.toMatch(/\b(?:hover|group-hover)[^\s"']*:scale-/);
    expect(source, name).not.toMatch(/\bopacity-0\b/);
    expect(source, name).not.toMatch(/\bgroup-hover:/);
    expect(source, name).not.toContain("setInterval");

    // Only the existing pulse skeleton may animate, and only behind motion-safe.
    for (const match of source.matchAll(/animate-[a-z0-9-]+/g)) {
      expect(match[0], name).toBe("animate-pulse");
    }
    for (const match of source.matchAll(/(.{24})animate-pulse/g)) {
      expect(match[1], `${name} pulse must be motion-safe`).toContain("motion-safe:");
    }

    // The only motion-capable transitions are the existing 120ms ease-out color token.
    for (const match of source.matchAll(/\btransition-[a-z-]+/g)) {
      expect(match[0], name).toBe("transition-colors");
    }
    for (const match of source.matchAll(/\bduration-(\d+)/g)) {
      expect(match[1], name).toBe("120");
    }
    for (const match of source.matchAll(/\bease-[a-z0-9-]+/g)) {
      expect(match[0], name).toBe("ease-m1-out");
    }
  }

  const timeline = planSources().find((file) => file.name === "./M1PlanAccessPanel.tsx")!;
  expect(timeline.source).toContain("rounded-full bg-m1-signal");
  expect(timeline.source).not.toMatch(/animate-[\w-]+/);

  const css = readFileSync(new URL("../../m1.css", import.meta.url), "utf8");
  expect(css).toContain("m1-press:active:not(:disabled)");
  expect(css).toMatch(/\.m1-press:active:not\(:disabled\)[^{]*\{[^}]*scale:\s*0\.98/);
  const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  expect(reduced).toContain(".m1-press:active");
  expect(reduced).toMatch(/\.m1-press:active[^{]*\{[^}]*scale:\s*1\s*!important/);
  expect(reduced).toMatch(/\.m1-sheet[\s\S]*?transform:\s*none\s*!important/);
});

test("offer date template keeps long month and time zone names", async () => {
  const root = await mountPage(fakePort(trialActive()), {
    locale: "en-US",
    timeZone: "Asia/Kolkata"
  });
  const copy = allText(root);
  expect(copy).toContain("Your trial ends January 8, 2027 at 4:00 PM India Standard Time.");
  expect(buttonByAriaLabel(root, "Back to thread")).toBeDefined();
  root.unmount();
});
