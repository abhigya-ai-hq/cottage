import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type {
  BillingOverview,
  BillingReferralSummary,
  BillingRewardSummary,
  BillingRotateReferralResult
} from "@/ports/billing";
import type { ReferralClaimOutcome } from "@/m1/referral/attribution";
import {
  M1PlanReferralPanel,
  type M1PlanReferralPanelProps,
  type ReferralSharePayload
} from "./M1PlanReferralPanel";

const CODE = "COTTAGE-FRIEND-8K2M";
const SHARE_PATH = `/refer/${CODE}`;
const ACTIVE_END = "2027-01-16T09:30:00.000Z";

function overview(overrides: Partial<BillingOverview> = {}): BillingOverview {
  const referral: BillingReferralSummary = {
    enabled: true,
    canClaim: false,
    code: CODE,
    sharePath: SHARE_PATH,
    rewards: [],
    rewardDays: { pro: 15, max: 30, ultra: 60 }
  };
  return {
    plan: "free",
    subscription: null,
    usage: { state: "normal", resetsAt: null },
    plans: [],
    canPurchase: true,
    manageProvider: null,
    manageUrl: null,
    capabilities: {
      trial: { web: true, desktop: true, phone: false },
      referralAcquisition: true
    },
    referral,
    ...overrides
  };
}

function reward(overrides: Partial<BillingRewardSummary>): BillingRewardSummary {
  return {
    id: "reward_1",
    days: 15,
    originalDays: 15,
    status: "active",
    ...overrides
  };
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

function allText(root: ReactTestRenderer): string {
  return text(root.root);
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => text(node).trim() === label);
}

async function click(node: ReactTestInstance | undefined): Promise<void> {
  expect(node).toBeDefined();
  await act(async () => {
    node?.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(
  overrides: Partial<BillingOverview> = {},
  props: Partial<M1PlanReferralPanelProps> = {}
): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <M1PlanReferralPanel
        overview={overview(overrides)}
        locale="en-US"
        timeZone="UTC"
        shareBaseUrl="https://cottage.example"
        copiedDurationMs={10}
        {...props}
      />
    );
  });
  return root;
}

function liveStatus(root: ReactTestRenderer): ReactTestInstance {
  return root.root.findByProps({ "data-testid": "m1-plan-referral-status" });
}

test("renders heading, body, reward ladder, footnote, code, and quiet copy/share actions", async () => {
  const root = await mount();
  const copy = allText(root);

  expect(copy).toContain("Give Pro days, get Pro days.");
  expect(copy).toContain("When a friend makes a first payment, you both get Pro days.");
  expect(copy).toContain("Friend chooses Pro — 15 Pro days each");
  expect(copy).toContain("Friend chooses Max — 30 Pro days each");
  expect(copy).toContain("Friend chooses Ultra — 60 Pro days each");
  expect(copy).toContain("1 month = 30 days. Teams are not eligible.");
  expect(copy).toContain(CODE);

  const code = root.root.findByProps({ "data-testid": "m1-plan-referral-code" });
  expect(text(code)).toBe(CODE);
  expect(code.props.className).toContain("m1-mono");
  expect(code.props.className).toContain("select-all");
  expect(code.props.className).toContain("break-all");
  expect(code.props.className).not.toContain("truncate");
  expect(code.props.className).not.toContain("overflow-hidden");

  const panel = root.root.findByProps({ "data-testid": "m1-plan-referral" });
  expect(panel.props.className).toContain("p-5");
  expect(panel.props.className).toContain("border-m1-line");
  expect(panel.props.className).toContain("rounded-m1-lg");
  expect(allText(root)).not.toContain(CODE + " " + CODE);

  expect(button(root, "Copy code")).toBeDefined();
  expect(button(root, "Share")).toBeDefined();
  // No live announcement until a control is clicked.
  expect(liveStatus(root).props["aria-live"]).toBe("polite");
  expect(text(liveStatus(root))).toBe("");
});

test("copy button copies the code, announces politely on click, and briefly shows Copied", async () => {
  const copied: string[] = [];
  const root = await mount(
    {},
    {
      copiedDurationMs: 25,
      copyText: async (value) => {
        copied.push(value);
        return true;
      }
    }
  );

  expect(text(liveStatus(root))).toBe("");
  await click(button(root, "Copy code"));

  expect(copied).toEqual([CODE]);
  expect(liveStatus(root).props["aria-live"]).toBe("polite");
  expect(text(liveStatus(root))).toBe("Referral code copied");
  expect(button(root, "Copied")).toBeDefined();
  expect(button(root, "Copy code")).toBeUndefined();

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
  expect(button(root, "Copy code")).toBeDefined();
});

test("share uses native share when available and never copies on cancel", async () => {
  const shared: ReferralSharePayload[] = [];
  const copied: string[] = [];
  const root = await mount(
    {},
    {
      nativeShare: async (payload) => {
        shared.push(payload);
        return "shared";
      },
      copyText: async (value) => {
        copied.push(value);
        return true;
      }
    }
  );

  await click(button(root, "Share"));
  expect(shared).toHaveLength(1);
  expect(shared[0]?.title).toBe("Give Pro days, get Pro days.");
  expect(shared[0]?.url).toBe(`https://cottage.example${SHARE_PATH}`);
  expect(shared[0]?.text).toContain(`https://cottage.example${SHARE_PATH}`);
  expect(shared[0]?.text).toContain("both get Pro days");
  expect(shared[0]?.text).not.toBe(`https://cottage.example${SHARE_PATH}`);
  expect(copied).toEqual([]);

  const cancelled = await mount(
    {},
    {
      nativeShare: async () => "cancelled",
      copyText: async (value) => {
        copied.push(value);
        return true;
      }
    }
  );
  await click(button(cancelled, "Share"));
  expect(copied).toEqual([]);
});

test("share without native share copies a full message with URL and explanation, never a bare URL", async () => {
  const copied: string[] = [];
  const root = await mount(
    {},
    {
      nativeShare: async () => "unavailable",
      copyText: async (value) => {
        copied.push(value);
        return true;
      }
    }
  );

  await click(button(root, "Share"));
  expect(copied).toHaveLength(1);
  const message = copied[0]!;
  const url = `https://cottage.example${SHARE_PATH}`;
  expect(message).toContain(url);
  expect(message).toContain("both get Pro days");
  expect(message).not.toBe(url);
  expect(message.split("\n").join("").trim()).not.toBe(url);
  expect(text(liveStatus(root))).toBe("Referral message copied");
});

test("denied clipboard keeps the code selectable and never fails silently", async () => {
  const root = await mount(
    {},
    {
      copyText: async () => false
    }
  );

  await click(button(root, "Copy code"));
  expect(text(liveStatus(root))).toBe("Select and copy your code.");
  expect(button(root, "Copied")).toBeUndefined();
  const code = root.root.findByProps({ "data-testid": "m1-plan-referral-code" });
  expect(code.props.className).toContain("select-all");
  expect(text(code)).toBe(CODE);
});

test("reward rows show words plus dates for banked, active, reversed, and review states", async () => {
  let supportCalls = 0;
  const root = await mount(
    {
      plan: "max",
      billedPlan: "max",
      entitlementSource: "paid",
      referral: {
        enabled: true,
        canClaim: false,
        code: CODE,
        sharePath: SHARE_PATH,
        rewards: [
          reward({ id: "banked", days: 30, originalDays: 30, status: "banked" }),
          reward({
            id: "active",
            days: 15,
            originalDays: 15,
            status: "active",
            endsAt: ACTIVE_END
          }),
          reward({ id: "reversed", days: 15, originalDays: 15, status: "reversed" }),
          reward({ id: "review", days: 30, originalDays: 30, status: "review" })
        ],
        rewardDays: { pro: 15, max: 30, ultra: 60 }
      }
    },
    {
      onOpenSupport: () => {
        supportCalls += 1;
      }
    }
  );

  const copy = allText(root);
  expect(copy).toContain("30 Pro days saved — starts after your Max plan ends.");
  expect(copy).toContain(
    "15 Pro days active — ends January 16, 2027 at 9:30 AM Coordinated Universal Time"
  );
  expect(copy).toContain("Reward reversed");
  expect(copy).toContain("Reward pending review — we'll email you when it's checked.");
  expect(copy).not.toMatch(/fraud|abuse/i);

  const support = button(root, "Contact support");
  expect(support).toBeDefined();
  await click(support);
  expect(supportCalls).toBe(1);
});

test("no rewards shows the quiet empty state without shaming", async () => {
  const root = await mount();
  expect(allText(root)).toContain("No rewards yet. Share your code to get started.");
});

test("enabled referral without a code hides the share instruction and shows a neutral unavailable state", async () => {
  const root = await mount({
    referral: {
      enabled: true,
      canClaim: false,
      rewards: [],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    }
  });
  const copy = allText(root);
  expect(copy).toContain("Referral rewards aren't available right now.");
  expect(copy).not.toContain("Share your code");
  expect(copy).not.toContain("Copy code");
  expect(copy).not.toContain("Share");
  expect(button(root, "Replace code")).toBeUndefined();
});

test("disabled referral with no rewards renders nothing", async () => {
  const root = await mount({
    referral: {
      enabled: false,
      canClaim: false,
      rewards: [],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    }
  });
  expect(root.toJSON()).toBeNull();
});

test("phone capability hides share, code, rotate, and ladder even with rewards", async () => {
  const root = await mount({
    plan: "max",
    billedPlan: "max",
    entitlementSource: "paid",
    capabilities: {
      trial: { web: false, desktop: false, phone: true },
      referralAcquisition: false
    },
    referral: {
      enabled: true,
      canClaim: true,
      code: CODE,
      sharePath: SHARE_PATH,
      rewards: [reward({ id: "banked", days: 30, originalDays: 30, status: "banked" })],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    }
  });
  const copy = allText(root);
  expect(copy).toContain("30 Pro days saved — starts after your Max plan ends.");
  expect(copy).not.toContain("Give Pro days, get Pro days.");
  expect(copy).not.toContain(CODE);
  expect(copy).not.toContain("Copy code");
  expect(copy).not.toContain("Share");
  expect(copy).not.toContain("Replace code");
  expect(copy).not.toContain("Friend chooses Pro");
  expect(copy).not.toContain("Have a code?");
  expect(root.root.findAllByType("a")).toHaveLength(0);
});

test("phone capability with no rewards hides the whole panel", async () => {
  const root = await mount({
    capabilities: {
      trial: { web: false, desktop: false, phone: true },
      referralAcquisition: false
    }
  });
  expect(root.toJSON()).toBeNull();
});

test("replace code is behind a quiet action and confirmation sheet and updates the code", async () => {
  let rotations = 0;
  const copied: string[] = [];
  const root = await mount(
    {},
    {
      onRotateCode: async (): Promise<BillingRotateReferralResult> => {
        rotations += 1;
        return { kind: "ok", code: "NEW-CODE-9Q4Z", sharePath: "/refer/NEW-CODE-9Q4Z" };
      },
      shareBaseUrl: "https://cottage.example",
      nativeShare: async () => "unavailable",
      copyText: async (value) => {
        copied.push(value);
        return true;
      }
    }
  );

  expect(rotations).toBe(0);
  await click(button(root, "Replace code"));
  expect(rotations).toBe(0);
  const sheet = root.root.findByProps({ "data-testid": "m1-plan-referral-replace-sheet" });
  expect(text(sheet)).toContain("Replace referral code?");
  expect(text(sheet)).toContain("stops working");

  await click(root.root.findByProps({ "data-testid": "m1-plan-referral-replace-confirm" }));
  expect(rotations).toBe(1);
  expect(
    root.root.findAllByProps({ "data-testid": "m1-plan-referral-replace-sheet" })
  ).toHaveLength(0);
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-referral-code" }))).toBe(
    "NEW-CODE-9Q4Z"
  );

  await click(button(root, "Share"));
  expect(copied[0]).toContain("https://cottage.example/refer/NEW-CODE-9Q4Z");
});

test("replace code cancel does not rotate and failure keeps the sheet open with fixed copy", async () => {
  let rotations = 0;
  const root = await mount(
    {},
    {
      onRotateCode: async (): Promise<BillingRotateReferralResult> => {
        rotations += 1;
        return { kind: "unavailable" };
      }
    }
  );

  await click(button(root, "Replace code"));
  await click(root.root.findByProps({ "data-testid": "m1-plan-referral-replace-cancel" }));
  expect(rotations).toBe(0);
  expect(
    root.root.findAllByProps({ "data-testid": "m1-plan-referral-replace-sheet" })
  ).toHaveLength(0);

  await click(button(root, "Replace code"));
  await click(root.root.findByProps({ "data-testid": "m1-plan-referral-replace-confirm" }));
  expect(rotations).toBe(1);
  const sheet = root.root.findByProps({ "data-testid": "m1-plan-referral-replace-sheet" });
  expect(text(sheet)).toContain("Couldn't replace your code. Try again.");
  expect(text(root.root.findByProps({ "data-testid": "m1-plan-referral-code" }))).toBe(CODE);
});

test("claim disclosure appears only when enabled and canClaim, and returns neutral results", async () => {
  const claimed: string[] = [];
  const makeClaim =
    (outcome: ReferralClaimOutcome) =>
    async (raw: string): Promise<ReferralClaimOutcome> => {
      claimed.push(raw);
      return outcome;
    };

  const hidden = await mount({
    referral: {
      enabled: true,
      canClaim: false,
      code: CODE,
      sharePath: SHARE_PATH,
      rewards: [],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    }
  });
  expect(allText(hidden)).not.toContain("Have a code?");
  const missing = await mount({
    referral: {
      enabled: true,
      code: CODE,
      sharePath: SHARE_PATH,
      rewards: [],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    } as unknown as BillingReferralSummary
  });
  expect(allText(missing)).not.toContain("Have a code?");

  const root = await mount(
    {
      referral: {
        enabled: true,
        canClaim: true,
        rewards: [],
        rewardDays: { pro: 15, max: 30, ultra: 60 }
      }
    },
    { onClaimCode: makeClaim({ kind: "applied" }) }
  );
  const disclosure = button(root, "Have a code?");
  expect(disclosure).toBeDefined();
  expect(disclosure?.props["aria-expanded"]).toBe(false);
  await click(disclosure);
  expect(button(root, "Have a code?")?.props["aria-expanded"]).toBe(true);

  const input = root.root.findByType("input");
  await act(async () => {
    input.props.onChange({ target: { value: "FRIEND-CODE-1234" } });
  });
  await act(async () => {
    root.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(claimed).toEqual(["FRIEND-CODE-1234"]);
  expect(allText(root)).toContain("Referral code applied.");

  const rejected = await mount(
    {
      referral: {
        enabled: true,
        canClaim: true,
        rewards: [],
        rewardDays: { pro: 15, max: 30, ultra: 60 }
      }
    },
    { onClaimCode: makeClaim({ kind: "not_applied" }) }
  );
  await click(button(rejected, "Have a code?"));
  const rejectedInput = rejected.root.findByType("input");
  await act(async () => {
    rejectedInput.props.onChange({ target: { value: "BAD-CODE" } });
  });
  await act(async () => {
    rejected.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(allText(rejected)).toContain("We couldn't apply that code. You can still continue.");
  expect(allText(rejected)).not.toMatch(/fraud|invalid code|expired code/i);
});

test("claim result stays visible after a refresh clears canClaim", async () => {
  const claimable: BillingReferralSummary = {
    enabled: true,
    canClaim: true,
    rewards: [],
    rewardDays: { pro: 15, max: 30, ultra: 60 }
  };
  const root = await mount(
    { referral: claimable },
    { onClaimCode: async () => ({ kind: "applied" }) }
  );
  await click(button(root, "Have a code?"));
  const input = root.root.findByType("input");
  await act(async () => {
    input.props.onChange({ target: { value: "FRIEND-CODE-1234" } });
  });
  await act(async () => {
    root.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(allText(root)).toContain("Referral code applied.");

  await act(async () => {
    root.update(
      <M1PlanReferralPanel
        overview={overview({
          referral: { ...claimable, canClaim: false }
        })}
        locale="en-US"
        timeZone="UTC"
        shareBaseUrl="https://cottage.example"
        copiedDurationMs={10}
        onClaimCode={async () => ({ kind: "applied" })}
      />
    );
  });
  expect(allText(root)).toContain("Referral code applied.");
  expect(allText(root)).not.toContain("Have a code?");
});

test("claim disclosure is hidden on phone capability even when canClaim is true", async () => {
  const root = await mount({
    capabilities: {
      trial: { web: false, desktop: false, phone: true },
      referralAcquisition: false
    },
    referral: {
      enabled: true,
      canClaim: true,
      code: CODE,
      sharePath: SHARE_PATH,
      rewards: [reward({ id: "banked", days: 15, originalDays: 15, status: "banked" })],
      rewardDays: { pro: 15, max: 30, ultra: 60 }
    }
  });
  expect(allText(root)).not.toContain("Have a code?");
});

test("referral code never reaches console output on copy, share, rotate, or claim", async () => {
  const calls: string[] = [];
  const original = {
    log: console.log,
    warn: console.warn,
    error: console.error,
    info: console.info
  };
  for (const key of ["log", "warn", "error", "info"] as const) {
    console[key] = (...args: unknown[]) => {
      calls.push(args.map(String).join(" "));
    };
  }
  try {
    const root = await mount(
      {
        referral: {
          enabled: true,
          canClaim: true,
          code: CODE,
          sharePath: SHARE_PATH,
          rewards: [],
          rewardDays: { pro: 15, max: 30, ultra: 60 }
        }
      },
      {
        copyText: async () => true,
        nativeShare: async () => "unavailable",
        onClaimCode: async () => ({ kind: "applied" }),
        onRotateCode: async () => ({
          kind: "ok",
          code: "ROTATED-CODE-2",
          sharePath: "/refer/ROTATED-CODE-2"
        })
      }
    );
    await click(button(root, "Copy code"));
    await click(button(root, "Share"));
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
    console.info = original.info;
  }
  expect(calls.join("\n")).not.toContain(CODE);
});
