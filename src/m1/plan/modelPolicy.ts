/**
 * Client view of the server-owned model policy.
 *
 * The billing overview carries the only model table the client knows: which
 * provider model IDs exist and the minimum plan tier each needs. Billing also
 * states the account's effective plan; the client derives an access tier from
 * that and never keeps a second policy table of its own.
 *
 * While the overview is missing or has no policy (loading, offline, legacy
 * server), the only model the client will use is the known free baseline. A
 * loaded but empty policy, or a catalog that lacks every model the policy
 * allows, fails closed and says why. The server remains the enforcement point.
 */

import type {
  BillingModelPolicyEntry,
  BillingModelTier,
  BillingOverview,
  BillingPlanId
} from "@/ports/billing";
import { copyForAccess, type OfferCopyOptions } from "./offers/offerCopy";
import type { M1Model } from "../models";

export type ModelTier = BillingModelTier;

export const MODEL_TIER_RANK: Readonly<Record<ModelTier, number>> = {
  free: 0,
  pro: 1,
  max: 2
};

/** The one model a free account can use and the fallback before a policy loads. */
export const FREE_BASELINE_MODEL_ID = "gpt-oss-120b";

export const MODEL_POLICY_UNAVAILABLE_NOTICE =
  "Only GPT-OSS 120B is available while your plan details are unavailable.";
export const MODEL_POLICY_EMPTY_ERROR =
  "No model is available for your account right now. Check your plan to continue.";
export const MODEL_POLICY_NO_MODEL_ERROR =
  "No model is available for your account right now. Check your plan and try again.";
export const MODEL_POLICY_MODEL_CHANGED = "Your previous model isn't available on this plan.";
export const MAX_MODEL_HINT = "Max models come with Max";
export const VOICE_PLAN_HINT = "Voice comes with Pro";

export type ModelPolicyStatus = "ready" | "unavailable" | "empty";

export interface EffectiveModelPolicy {
  readonly status: ModelPolicyStatus;
  readonly tier: ModelTier;
  readonly entries: readonly BillingModelPolicyEntry[];
  /** Non-blocking note shown while the overview/policy is unavailable. */
  readonly notice: string | null;
  /** Blocking configuration error when sending must fail closed. */
  readonly error: string | null;
  /** Voice and read-aloud access from the same plan state. */
  readonly voiceAllowed: boolean;
  readonly voiceHint: string | null;
  readonly isKnown: (modelId: string) => boolean;
  readonly isAllowed: (modelId: string) => boolean;
  readonly isLocked: (modelId: string) => boolean;
  readonly minPlan: (modelId: string) => ModelTier | null;
}

export function planTierFromPlanId(plan: BillingPlanId | null | undefined): ModelTier {
  switch (plan) {
    case "pro":
      return "pro";
    case "max":
    case "ultra":
      return "max";
    default:
      return "free";
  }
}

/** Effective access tier for the overview's plan, trial, reward, team, or paid state. */
export function modelTierForOverview(
  overview: BillingOverview,
  options: OfferCopyOptions = {}
): ModelTier {
  const access = copyForAccess(overview, options);
  switch (access.state) {
    case "team":
    case "trial_active":
    case "trial_canceled":
    case "reward_active":
      return "pro";
    case "paid":
    case "past_due": {
      const plan =
        overview.billedPlan ??
        overview.subscription?.plan ??
        (overview.plan === "free" ? "pro" : overview.plan);
      return planTierFromPlanId(plan);
    }
    case "free":
    case "trial_available":
    case "trial_pending":
    case "trial_exhausted":
      return "free";
  }
}

function emptyPolicy(error: string, tier: ModelTier): EffectiveModelPolicy {
  return Object.freeze({
    status: "empty",
    tier,
    entries: [],
    notice: null,
    error,
    voiceAllowed: false,
    voiceHint: VOICE_PLAN_HINT,
    isKnown: () => false,
    isAllowed: () => false,
    isLocked: () => false,
    minPlan: () => null
  });
}

export function effectiveModelPolicy(
  overview: BillingOverview | null,
  options: OfferCopyOptions = {}
): EffectiveModelPolicy {
  if (overview === null) {
    return Object.freeze({
      status: "unavailable",
      tier: "free",
      entries: [],
      notice: MODEL_POLICY_UNAVAILABLE_NOTICE,
      error: null,
      voiceAllowed: false,
      voiceHint: VOICE_PLAN_HINT,
      isKnown: (modelId: string) => modelId === FREE_BASELINE_MODEL_ID,
      isAllowed: (modelId: string) => modelId === FREE_BASELINE_MODEL_ID,
      isLocked: () => false,
      minPlan: () => null
    });
  }

  const tier = modelTierForOverview(overview, options);
  const entries = overview.modelPolicy;
  if (entries === undefined) {
    return Object.freeze({
      status: "unavailable",
      tier,
      entries: [],
      notice: MODEL_POLICY_UNAVAILABLE_NOTICE,
      error: null,
      voiceAllowed: false,
      voiceHint: VOICE_PLAN_HINT,
      isKnown: (modelId: string) => modelId === FREE_BASELINE_MODEL_ID,
      isAllowed: (modelId: string) => modelId === FREE_BASELINE_MODEL_ID,
      isLocked: () => false,
      minPlan: () => null
    });
  }
  if (entries.length === 0) return emptyPolicy(MODEL_POLICY_EMPTY_ERROR, tier);

  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const voiceAllowed = tier !== "free";
  const minPlan = (modelId: string): ModelTier | null => byId.get(modelId)?.minPlan ?? null;
  return Object.freeze({
    status: "ready",
    tier,
    entries,
    notice: null,
    error: null,
    voiceAllowed,
    voiceHint: voiceAllowed ? null : VOICE_PLAN_HINT,
    isKnown: (modelId: string) => byId.has(modelId),
    isAllowed: (modelId: string) => {
      const entry = byId.get(modelId);
      return entry !== undefined && MODEL_TIER_RANK[entry.minPlan] <= MODEL_TIER_RANK[tier];
    },
    isLocked: (modelId: string) => {
      const entry = byId.get(modelId);
      return entry !== undefined && MODEL_TIER_RANK[entry.minPlan] > MODEL_TIER_RANK[tier];
    },
    minPlan
  });
}

/**
 * Keeps only catalog entries the policy knows, replacing their names with the
 * provider names the policy publishes. While the policy is unavailable, only
 * the known free baseline survives; an empty policy shows nothing.
 */
export function modelsForPolicy(
  models: readonly M1Model[],
  policy: EffectiveModelPolicy
): readonly M1Model[] {
  if (policy.status === "empty") return [];
  if (policy.status === "unavailable") {
    return models.filter((model) => model.id === FREE_BASELINE_MODEL_ID);
  }
  const byId = new Map(policy.entries.map((entry) => [entry.id, entry]));
  const visible: M1Model[] = [];
  for (const model of models) {
    const entry = byId.get(model.id);
    if (entry === undefined) continue;
    visible.push({
      ...model,
      name: entry.name,
      shortName:
        model.name === entry.name ? model.shortName : (entry.name.split(/\s+/)[0] ?? entry.name)
    });
  }
  return visible;
}

export interface ModelSelection {
  /** The model an effective send uses, or null when sending must fail closed. */
  readonly modelId: string | null;
  /** True when the requested/default model was replaced by an allowed one. */
  readonly changed: boolean;
  /** Blocking explanation when no allowed model exists. */
  readonly error: string | null;
}

/**
 * Resolves the requested model against the visible catalog and the policy.
 * An allowed choice wins; otherwise the first allowed model (preferring the
 * free baseline) is used and the caller reports the change. No allowed model
 * means fail closed with a configuration error.
 */
export function resolveEffectiveModel(
  models: readonly M1Model[],
  selected: string | null | undefined,
  policy: EffectiveModelPolicy
): ModelSelection {
  if (policy.status === "empty") return { modelId: null, changed: false, error: policy.error };
  const allowed = models.filter((model) => policy.isAllowed(model.id));
  if (allowed.length === 0) {
    return { modelId: null, changed: false, error: MODEL_POLICY_NO_MODEL_ERROR };
  }
  const wanted = selected?.trim() ?? "";
  if (wanted !== "" && allowed.some((model) => model.id === wanted)) {
    return { modelId: wanted, changed: false, error: null };
  }
  const fallback =
    allowed.find((model) => model.id === FREE_BASELINE_MODEL_ID)?.id ?? allowed[0]!.id;
  return {
    modelId: fallback,
    changed: wanted !== "" && wanted !== fallback,
    error: null
  };
}
