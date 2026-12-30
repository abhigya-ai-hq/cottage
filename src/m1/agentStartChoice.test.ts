/**
 * The composer's visible choice becomes the start call's fields.
 *
 * The chat stream and the agent must agree on what a choice means, so each case
 * here states both the visible choice and the request it has to produce. The
 * last two cases are the starvation this module exists to close: an entry that
 * reasons without publishing tiers used to leave Off ignored on the agent path
 * while the chat stream sent `none`.
 */

import { expect, test } from "bun:test";
import { agentStartChoice } from "./agentStartChoice";
import type { M1ModelReasoning } from "./models";

/** A tiered entry: the shipped model's own published list. */
const TIERED: M1ModelReasoning = {
  mandatory: false,
  defaultEnabled: null,
  supportedEfforts: ["high", "medium", "low"],
  defaultEffort: null
};

/** A reasoning entry the catalog gives no tier names. */
const TIERLESS: M1ModelReasoning = {
  mandatory: false,
  defaultEnabled: null,
  supportedEfforts: null,
  defaultEffort: null
};

test("an entry with no reasoning control sends the model and nothing else", () => {
  expect(agentStartChoice("plain-model", null, "default")).toEqual({ model: "plain-model" });
  expect(agentStartChoice("plain-model", null, "off")).toEqual({ model: "plain-model" });
});

test("Off is none, and the tiers travel with it", () => {
  expect(agentStartChoice("glm-5-3", TIERED, "off")).toEqual({
    model: "glm-5-3",
    reasoning: true,
    reasoningEffort: "none",
    reasoningEfforts: ["high", "medium", "low"]
  });
});

test("Auto and On ask for the lowest advertised tier", () => {
  for (const choice of ["default", "on"]) {
    expect(agentStartChoice("glm-5-3", TIERED, choice)).toEqual({
      model: "glm-5-3",
      reasoning: true,
      reasoningEffort: "low",
      reasoningEfforts: ["high", "medium", "low"]
    });
  }
});

test("a listed tier stays itself", () => {
  expect(agentStartChoice("glm-5-3", TIERED, "high").reasoningEffort).toBe("high");
  expect(agentStartChoice("glm-5-3", TIERED, "minimal").reasoningEffort).toBe("low");
});

test("a published default wins for Auto only when the entry lists it", () => {
  const published: M1ModelReasoning = { ...TIERED, defaultEffort: "medium" };
  expect(agentStartChoice("glm-5-3", published, "default").reasoningEffort).toBe("medium");

  // Published but not advertised: never sent, because the catalog does not list
  // it for this model.
  const unlisted: M1ModelReasoning = { ...TIERED, defaultEffort: "xhigh" };
  expect(agentStartChoice("glm-5-3", unlisted, "default").reasoningEffort).toBe("low");
});

test("a mandatory entry offers no Off, so a stored one reads as Auto", () => {
  const mandatory: M1ModelReasoning = { ...TIERED, mandatory: true };
  expect(agentStartChoice("glm-5-3", mandatory, "off").reasoningEffort).toBe("low");
});

test("Off is none for a reasoning entry with no advertised tiers", () => {
  // The hole this module closes: the composer offers Off for this entry, so the
  // agent has to say `none` instead of sending nothing and reasoning anyway.
  expect(agentStartChoice("tierless-model", TIERLESS, "off")).toEqual({
    model: "tierless-model",
    reasoning: true,
    reasoningEffort: "none"
  });
});

test("Auto asks for low when the entry publishes no tiers", () => {
  expect(agentStartChoice("tierless-model", TIERLESS, "default")).toEqual({
    model: "tierless-model",
    reasoning: true,
    reasoningEffort: "low"
  });
  // And its own published default is the value it names.
  expect(
    agentStartChoice("tierless-model", { ...TIERLESS, defaultEffort: "high" }, "default")
  ).toEqual({ model: "tierless-model", reasoning: true, reasoningEffort: "high" });
});

test("a model that already reasons offers no On, so On reads as Auto", () => {
  const onByDefault: M1ModelReasoning = { ...TIERLESS, defaultEnabled: true };
  expect(agentStartChoice("tierless-model", onByDefault, "on").reasoningEffort).toBe("low");
  expect(agentStartChoice("tierless-model", onByDefault, "off").reasoningEffort).toBe("none");
});
