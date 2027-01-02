import { describe, expect, test } from "bun:test";
import type { BillingModelPolicyEntry, BillingOverview } from "@/ports/billing";
import type { M1Model } from "../models";
import {
  FREE_BASELINE_MODEL_ID,
  MODEL_POLICY_EMPTY_ERROR,
  MODEL_POLICY_NO_MODEL_ERROR,
  MODEL_POLICY_UNAVAILABLE_NOTICE,
  VOICE_PLAN_HINT,
  effectiveModelPolicy,
  modelTierForOverview,
  modelsForPolicy,
  resolveEffectiveModel
} from "./modelPolicy";

const POLICY: readonly BillingModelPolicyEntry[] = [
  { id: "gpt-oss-120b", name: "GPT-OSS 120B", minPlan: "free" },
  { id: "deepseek-v4-1-flash", name: "DeepSeek V4.1 Flash", minPlan: "pro" },
  { id: "gemma4-31b", name: "Gemma 4", minPlan: "pro" },
  { id: "inkling-2-small", name: "Inkling 2", minPlan: "pro" },
  { id: "kimi-k3-1-pro", name: "Kimi K3.1 Pro", minPlan: "max" },
  { id: "glm-5-3", name: "GLM 5.3", minPlan: "max" }
];

function model(id: string, name = id): M1Model {
  return {
    id,
    name,
    shortName: name.split(/\s+/)[0] ?? name,
    description: null,
    contextWindow: 131_072,
    experimental: false,
    reasoning: null
  };
}

const CATALOG: readonly M1Model[] = [
  model("gpt-oss-120b", "GPT-OSS 120B"),
  model("deepseek-v4-1-flash", "DeepSeek V4.1 Flash"),
  model("gemma4-31b", "Gemma 4 31B"),
  model("inkling-2-small", "Inkling 2 Small"),
  model("kimi-k3-1-pro", "Kimi K3.1 Pro"),
  model("glm-5-3", "GLM-5.3"),
  model("llama3-3-70b", "Llama 3.3 70B"),
  model("gpt-oss-safeguard-120b", "GPT-OSS Safeguard 120B")
];

function overview(overrides: Partial<BillingOverview> = {}): BillingOverview {
  return {
    plan: "free",
    subscription: null,
    usage: { state: "normal", resetsAt: null },
    plans: [],
    canPurchase: true,
    manageProvider: null,
    manageUrl: null,
    modelPolicy: POLICY,
    ...overrides
  };
}

const END = "2027-01-08T10:30:00.000Z";

describe("model tier derivation", () => {
  test("free and trial_available stay free; trial_available does not unlock Pro", () => {
    const base = overview({
      trial: {
        status: "available",
        eligible: true,
        days: 7,
        plan: "pro",
        consentVersion: "v1"
      }
    });
    expect(modelTierForOverview(overview())).toBe("free");
    expect(modelTierForOverview(base)).toBe("free");
    expect(effectiveModelPolicy(base).voiceAllowed).toBe(false);
    expect(effectiveModelPolicy(base).isAllowed("deepseek-v4-1-flash")).toBe(false);
  });

  test("pro, team, active or canceled trial, and active reward unlock Pro", () => {
    const pro = overview({
      plan: "pro",
      billedPlan: "pro",
      entitlementSource: "paid",
      subscription: {
        plan: "pro",
        status: "active",
        billingCycle: "monthly",
        currency: "USD",
        amountMinor: 2900,
        baseMinor: 2900,
        taxMinor: 0,
        taxIncluded: false,
        currentPeriodEnd: END,
        cancelAtPeriodEnd: false,
        channel: "razorpay",
        trialEndsAt: null
      }
    });
    const team = overview({
      plan: "pro",
      activeWorkspaceId: "team-1",
      workspaces: [
        {
          id: "team-1",
          kind: "team",
          name: "Team",
          role: "owner",
          seatCount: 3,
          active: true
        }
      ]
    });
    const activeTrial = overview({
      plan: "pro",
      entitlementSource: "trial",
      trial: {
        status: "active",
        eligible: true,
        days: 7,
        plan: "pro",
        consentVersion: "v1",
        endsAt: END
      }
    });
    const canceledTrial = overview({
      ...activeTrial,
      trial: { ...activeTrial.trial!, status: "canceled" }
    });
    const reward = overview({
      plan: "pro",
      entitlementSource: "reward",
      referral: {
        enabled: true,
        canClaim: false,
        rewards: [{ id: "r1", days: 15, originalDays: 15, status: "active", endsAt: END }],
        rewardDays: { pro: 15, max: 30, ultra: 60 }
      }
    });
    for (const item of [pro, team, activeTrial, canceledTrial, reward]) {
      const policy = effectiveModelPolicy(item);
      expect(policy.tier).toBe("pro");
      expect(policy.isAllowed("deepseek-v4-1-flash")).toBe(true);
      expect(policy.isAllowed("gemma4-31b")).toBe(true);
      expect(policy.isLocked("kimi-k3-1-pro")).toBe(true);
      expect(policy.voiceAllowed).toBe(true);
      expect(policy.voiceHint).toBeNull();
    }
  });

  test("max and ultra unlock max models", () => {
    for (const plan of ["max", "ultra"] as const) {
      const policy = effectiveModelPolicy(
        overview({
          plan,
          billedPlan: plan,
          entitlementSource: "paid",
          subscription: {
            plan,
            status: "active",
            billingCycle: "monthly",
            currency: "USD",
            amountMinor: 9900,
            baseMinor: 9900,
            taxMinor: 0,
            taxIncluded: false,
            currentPeriodEnd: END,
            cancelAtPeriodEnd: false,
            channel: "razorpay",
            trialEndsAt: null
          }
        })
      );
      expect(policy.tier).toBe("max");
      expect(policy.isAllowed("kimi-k3-1-pro")).toBe(true);
      expect(policy.isAllowed("glm-5-3")).toBe(true);
      expect(policy.isLocked("glm-5-3")).toBe(false);
      expect(policy.voiceAllowed).toBe(true);
    }
  });
});

describe("model policy filtering and fallback", () => {
  test("hides off-policy provider models and uses policy names", () => {
    const policy = effectiveModelPolicy(overview());
    const visible = modelsForPolicy(CATALOG, policy);
    expect(visible.map((entry) => entry.id)).not.toContain("llama3-3-70b");
    expect(visible.map((entry) => entry.id)).not.toContain("gpt-oss-safeguard-120b");
    expect(visible).toHaveLength(6);
    expect(visible.find((entry) => entry.id === "gemma4-31b")?.name).toBe("Gemma 4");
  });

  test("missing overview allows only the baseline and warns without unlocking paid models", () => {
    const policy = effectiveModelPolicy(null);
    expect(policy.status).toBe("unavailable");
    expect(policy.notice).toBe(MODEL_POLICY_UNAVAILABLE_NOTICE);
    expect(policy.isAllowed(FREE_BASELINE_MODEL_ID)).toBe(true);
    expect(policy.isAllowed("deepseek-v4-1-flash")).toBe(false);
    expect(policy.voiceAllowed).toBe(false);
    expect(policy.voiceHint).toBe(VOICE_PLAN_HINT);
    expect(modelsForPolicy(CATALOG, policy).map((entry) => entry.id)).toEqual([
      FREE_BASELINE_MODEL_ID
    ]);
    expect(resolveEffectiveModel(CATALOG, "deepseek-v4-1-flash", policy)).toEqual({
      modelId: FREE_BASELINE_MODEL_ID,
      changed: true,
      error: null
    });
  });

  test("missing baseline while the policy is unavailable fails closed", () => {
    const policy = effectiveModelPolicy(null);
    const withoutBaseline = CATALOG.filter((entry) => entry.id !== FREE_BASELINE_MODEL_ID);
    expect(resolveEffectiveModel(withoutBaseline, "deepseek-v4-1-flash", policy)).toEqual({
      modelId: null,
      changed: false,
      error: MODEL_POLICY_NO_MODEL_ERROR
    });
  });

  test("a valid but empty policy fails closed", () => {
    const policy = effectiveModelPolicy(overview({ modelPolicy: [] }));
    expect(policy.status).toBe("empty");
    expect(policy.error).toBe(MODEL_POLICY_EMPTY_ERROR);
    expect(modelsForPolicy(CATALOG, policy)).toEqual([]);
    expect(resolveEffectiveModel(CATALOG, "gpt-oss-120b", policy)).toEqual({
      modelId: null,
      changed: false,
      error: MODEL_POLICY_EMPTY_ERROR
    });
  });

  test("a downgrade falls back to the first allowed model, preferring the baseline", () => {
    const policy = effectiveModelPolicy(overview());
    expect(resolveEffectiveModel(CATALOG, "deepseek-v4-1-flash", policy)).toEqual({
      modelId: FREE_BASELINE_MODEL_ID,
      changed: true,
      error: null
    });
    expect(resolveEffectiveModel(CATALOG, "kimi-k3-1-pro", policy)).toEqual({
      modelId: FREE_BASELINE_MODEL_ID,
      changed: true,
      error: null
    });
  });

  test("a locked Pro account cannot select a Max model", () => {
    const policy = effectiveModelPolicy(
      overview({
        plan: "pro",
        billedPlan: "pro",
        entitlementSource: "paid",
        subscription: {
          plan: "pro",
          status: "active",
          billingCycle: "monthly",
          currency: "USD",
          amountMinor: 2900,
          baseMinor: 2900,
          taxMinor: 0,
          taxIncluded: false,
          currentPeriodEnd: END,
          cancelAtPeriodEnd: false,
          channel: "razorpay",
          trialEndsAt: null
        }
      })
    );
    expect(resolveEffectiveModel(CATALOG, "glm-5-3", policy).modelId).toBe(FREE_BASELINE_MODEL_ID);
  });
});
