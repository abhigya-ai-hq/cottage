/**
 * The composer's thinking control.
 *
 * The catalog publishes what a model accepts; this module turns that contract
 * into one small choice the reader can make. `default` names no effort, so the
 * request body stays exactly what it was before this control existed. Every
 * other choice is either `none` (Off) or one of the model's accepted efforts.
 *
 * A model without tiers has a single on/off switch rather than invented levels:
 * `on` asks for the model's published default, or `medium` when it publishes
 * none. `off` is offered only when the catalog says reasoning can be disabled.
 * An unsupported stored choice is read as `default`, never sent and rejected.
 */

import type { M1ModelReasoning, M1ReasoningEffort } from "./models";
import { M1_REASONING_EFFORTS } from "./models";

/** The choice this browser remembered. The suffix is the schema. */
export const M1_THINKING_STORAGE_KEY = "cottage.m1.thinking.v1";

/** The record shape this module writes. Any other version is ignored. */
export const M1_THINKING_STORAGE_VERSION = 1;

/** `default` sends no field; `off` sends `none`; `on` sends an effort. */
export type M1ThinkingChoice = "default" | "off" | "on" | Exclude<M1ReasoningEffort, "none">;

export interface M1ThinkingOption {
  readonly value: M1ThinkingChoice;
  readonly label: string;
}

export interface M1ThinkingPreference {
  readonly version: typeof M1_THINKING_STORAGE_VERSION;
  readonly choice: M1ThinkingChoice;
}

const EFFORT_LABELS: Readonly<Record<Exclude<M1ReasoningEffort, "none">, string>> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max"
};

const THINKING_CHOICES: readonly M1ThinkingChoice[] = [
  "default",
  "off",
  "on",
  ...M1_REASONING_EFFORTS
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isThinkingChoice(value: unknown): value is M1ThinkingChoice {
  return THINKING_CHOICES.some((choice) => choice === value);
}

/**
 * The rows the control offers for one model, in reading order. Empty when the
 * model publishes no reasoning metadata; a single row means there is nothing
 * to choose, so the composer hides the trigger.
 */
export function thinkingOptions(reasoning: M1ModelReasoning | null): readonly M1ThinkingOption[] {
  if (reasoning === null) return [];

  const options: M1ThinkingOption[] = [{ value: "default", label: "Auto" }];

  if (reasoning.mandatory) {
    // Off is rejected by this model, so it is not offered.
    for (const effort of reasoning.supportedEfforts ?? []) {
      options.push({ value: effort, label: EFFORT_LABELS[effort] });
    }
    return options;
  }

  options.push({ value: "off", label: "Off" });

  if (reasoning.supportedEfforts === null) {
    // No tiers: any effort but `none` means "on". When the model already
    // reasons by default, Auto and On would send the same request.
    if (reasoning.defaultEnabled !== true) options.push({ value: "on", label: "On" });
    return options;
  }

  for (const effort of reasoning.supportedEfforts) {
    options.push({ value: effort, label: EFFORT_LABELS[effort] });
  }
  return options;
}

/**
 * The choice this model can actually honor. A stored level from another model,
 * or one the catalog no longer lists, falls back to Auto rather than becoming
 * a request the enclave rejects.
 */
export function normalizeThinkingChoice(
  choice: string | null | undefined,
  reasoning: M1ModelReasoning | null
): M1ThinkingChoice {
  const options = thinkingOptions(reasoning);
  if (options.length <= 1) return "default";
  return options.some((option) => option.value === choice)
    ? (choice as M1ThinkingChoice)
    : "default";
}

/** The label the trigger shows for the choice this model honors. */
export function thinkingLabel(
  choice: string | null | undefined,
  reasoning: M1ModelReasoning | null
): string {
  const normalized = normalizeThinkingChoice(choice, reasoning);
  return thinkingOptions(reasoning).find((option) => option.value === normalized)?.label ?? "Auto";
}

export interface M1ThinkingRequest {
  /** Present only when this choice asks the enclave for an effort. */
  readonly effort?: M1ReasoningEffort;
  /** Whether this request is expected to reason before its first visible token. */
  readonly willReason: boolean;
}

/**
 * What one choice becomes in the request body.
 *
 * `default` adds no field, preserving the pre-control body byte for byte. The
 * expected-reasoning flag is derived only from the catalog: a model that is
 * mandatory or says it reasons by default will reason before its first visible
 * delta. A `default_effort` alone does not prove that, because a model may name
 * the effort it uses when switched on while still starting off.
 */
export function thinkingRequest(
  choice: string | null | undefined,
  reasoning: M1ModelReasoning | null
): M1ThinkingRequest {
  if (reasoning === null) return { willReason: false };

  const normalized = normalizeThinkingChoice(choice, reasoning);

  if (normalized === "default") {
    return {
      willReason: reasoning.mandatory || reasoning.defaultEnabled === true
    };
  }

  if (normalized === "off") {
    return { effort: "none", willReason: false };
  }

  if (normalized === "on") {
    return {
      effort:
        reasoning.defaultEffort !== null && reasoning.defaultEffort !== "none"
          ? reasoning.defaultEffort
          : "medium",
      willReason: true
    };
  }

  return { effort: normalized, willReason: true };
}

/** The only storage operations a thinking preference needs. */
export type ThinkingPreferenceStorage = Pick<Storage, "getItem" | "setItem">;

/** `localStorage`, or null when there is none and when reading it throws. */
function defaultStorage(): ThinkingPreferenceStorage | null {
  try {
    return (
      (globalThis as { readonly localStorage?: ThinkingPreferenceStorage }).localStorage ?? null
    );
  } catch {
    return null;
  }
}

/** The stored choice, or null when there is no readable preference. */
export function readThinkingPreference(
  storage: ThinkingPreferenceStorage | null = defaultStorage()
): M1ThinkingChoice | null {
  if (storage === null) return null;

  let raw: string | null;
  try {
    raw = storage.getItem(M1_THINKING_STORAGE_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.version !== M1_THINKING_STORAGE_VERSION) return null;
  return isThinkingChoice(parsed.choice) ? parsed.choice : null;
}

/**
 * Persists one choice and reports whether it reached the store. The choice
 * still applies to this session when the write fails; the caller just must not
 * promise it will survive the next launch.
 */
export function writeThinkingPreference(
  choice: M1ThinkingChoice,
  storage: ThinkingPreferenceStorage | null = defaultStorage()
): boolean {
  if (storage === null || !isThinkingChoice(choice)) return false;

  const next: M1ThinkingPreference = {
    version: M1_THINKING_STORAGE_VERSION,
    choice
  };
  try {
    storage.setItem(M1_THINKING_STORAGE_KEY, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}
