/**
 * What one agent turn asks the runtime to run.
 *
 * The chat stream and the agent are two paths to the same request, so they must
 * not disagree about the model or about the effort the person chose. This module
 * turns the composer's visible choice into the start call's fields once, from
 * the same catalog entry the composer drew its control from.
 *
 * The model is always the conversation's. The effort is the visible choice:
 * Off is `none`, Auto is the entry's published default when it lists one and the
 * lowest tier otherwise, and a listed tier stays itself. A model the catalog
 * says reasons without naming any tier still honors Off and On, because its
 * effort is the only switch it has. Nothing here invents a tier the entry does
 * not advertise.
 */

import type { M1ModelReasoning, M1ReasoningEffort } from "./models";
import { normalizeThinkingChoice, type M1ThinkingChoice } from "./thinking";

/** A tier name, without the `none` spelling that means off. */
type M1Tier = Exclude<M1ReasoningEffort, "none">;

/**
 * The start call's model fields. `reasoning` is present for every entry the
 * catalog says reasons, so the runtime can honor an effort on a model that
 * publishes no tier names.
 */
export interface AgentModelChoice {
  readonly model: string;
  /** The entry reasons, with or without published tiers. */
  readonly reasoning?: boolean;
  /** The level this turn asks for: a listed tier, or `none` for off. */
  readonly reasoningEffort?: M1ReasoningEffort;
  /** The tiers the entry advertises, highest first; absent when it names none. */
  readonly reasoningEfforts?: readonly M1Tier[];
}

/**
 * The lowest tier an entry lists. A model with no tiers has no literal level,
 * so the value the runtime maps to its on-switch is `low`; `minimal` would be a
 * name the catalog never published.
 */
function lowestTier(tiers: readonly M1Tier[]): M1Tier | undefined {
  if (tiers.length === 0) return undefined;
  return tiers.includes("low") ? "low" : tiers[tiers.length - 1];
}

/** The entry's own default, when it publishes one this model actually lists. */
function publishedDefault(
  reasoning: M1ModelReasoning,
  tiers: readonly M1Tier[]
): M1Tier | undefined {
  const published = reasoning.defaultEffort;
  if (published === null || published === "none") return undefined;
  return tiers.includes(published) ? published : undefined;
}

/**
 * The effort this choice asks for, or undefined when the entry names no tier
 * and publishes no default: then no effort field is sent rather than a name the
 * catalog never advertised.
 */
function effortFor(
  reasoning: M1ModelReasoning,
  chosen: M1ThinkingChoice,
  tiers: readonly M1Tier[] | null
): M1Tier | undefined {
  if (tiers === null) {
    // No tiers: the effort is the switch. The entry's own default is the value
    // it publishes; without one, `low` is the lowest level the runtime maps to
    // "on". Auto and On ask for the same request here, as they do in the
    // composer, where On is not offered beside a model that already reasons.
    const published = reasoning.defaultEffort;
    return published !== null && published !== "none" ? published : "low";
  }

  // Auto and On both ask for the entry's own default before its lowest tier;
  // a listed tier stays itself. normalizeThinkingChoice only returns a choice
  // the entry offers, so nothing unadvertised reaches the request.
  if (chosen === "default" || chosen === "on") {
    return publishedDefault(reasoning, tiers) ?? lowestTier(tiers);
  }
  // Off is handled by the caller; a stored one for an entry that rejects it
  // reads as Auto.
  if (chosen === "off") return undefined;
  return tiers.includes(chosen) ? chosen : lowestTier(tiers);
}

/**
 * The start call's fields for one conversation, one catalog entry and one
 * visible thinking choice.
 *
 * `reasoning` is null when the entry publishes no reasoning control, and then
 * the request names the model alone: the runtime sends no effort field at all.
 */
export function agentStartChoice(
  modelId: string,
  reasoning: M1ModelReasoning | null,
  choice: M1ThinkingChoice | string | null | undefined
): AgentModelChoice {
  if (reasoning === null) return { model: modelId };

  const efforts = reasoning.supportedEfforts;
  const tiers = efforts !== null && efforts.length > 0 ? efforts : null;
  const chosen = normalizeThinkingChoice(choice, reasoning);
  const fields: AgentModelChoice = {
    model: modelId,
    reasoning: true,
    ...(tiers === null ? {} : { reasoningEfforts: tiers })
  };

  if (chosen === "off") return { ...fields, reasoningEffort: "none" };

  const effort = effortFor(reasoning, chosen, tiers);
  return effort === undefined ? fields : { ...fields, reasoningEffort: effort };
}
