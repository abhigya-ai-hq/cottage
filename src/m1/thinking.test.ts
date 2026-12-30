import { expect, test } from "bun:test";
import type { M1ModelReasoning } from "./models";
import {
  M1_THINKING_STORAGE_KEY,
  M1_THINKING_STORAGE_VERSION,
  normalizeThinkingChoice,
  readThinkingPreference,
  thinkingLabel,
  thinkingOptions,
  thinkingRequest,
  writeThinkingPreference,
  type ThinkingPreferenceStorage
} from "./thinking";

function reasoning(overrides: Partial<M1ModelReasoning> = {}): M1ModelReasoning {
  return {
    mandatory: false,
    defaultEnabled: null,
    supportedEfforts: ["high", "medium", "low"],
    defaultEffort: null,
    ...overrides
  };
}

function storage(initial: string | null = null, refuseWrites = false): ThinkingPreferenceStorage {
  const values = new Map<string, string>();
  if (initial !== null) values.set(M1_THINKING_STORAGE_KEY, initial);
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      if (refuseWrites) throw new Error("quota");
      values.set(key, value);
    }
  };
}

test("a model with no reasoning metadata offers no control", () => {
  expect(thinkingOptions(null)).toEqual([]);
  expect(normalizeThinkingChoice("high", null)).toBe("default");
  expect(thinkingRequest("high", null)).toEqual({ willReason: false });
});

test("tiered models offer Auto, Off, and exactly the published efforts", () => {
  const contract = reasoning();
  expect(thinkingOptions(contract)).toEqual([
    { value: "default", label: "Auto" },
    { value: "off", label: "Off" },
    { value: "high", label: "High" },
    { value: "medium", label: "Medium" },
    { value: "low", label: "Low" }
  ]);
  expect(thinkingLabel("medium", contract)).toBe("Medium");
  expect(thinkingLabel("max", contract)).toBe("Auto");
  expect(normalizeThinkingChoice("max", contract)).toBe("default");
  expect(normalizeThinkingChoice("off", contract)).toBe("off");
});

test("Auto sends no field and Off sends none", () => {
  expect(thinkingRequest("default", reasoning())).toEqual({ willReason: false });
  // A default effort names what On sends; it does not turn Auto into thinking.
  expect(thinkingRequest("default", reasoning({ defaultEffort: "medium" }))).toEqual({
    willReason: false
  });
  expect(thinkingRequest("off", reasoning())).toEqual({
    effort: "none",
    willReason: false
  });
  expect(thinkingRequest("high", reasoning())).toEqual({
    effort: "high",
    willReason: true
  });
});

test("a mandatory model cannot be turned off and reasons on Auto", () => {
  const contract = reasoning({ mandatory: true, supportedEfforts: ["high", "medium"] });
  expect(thinkingOptions(contract)).toEqual([
    { value: "default", label: "Auto" },
    { value: "high", label: "High" },
    { value: "medium", label: "Medium" }
  ]);
  expect(normalizeThinkingChoice("off", contract)).toBe("default");
  expect(thinkingRequest("default", contract)).toEqual({ willReason: true });
  expect(thinkingRequest("off", contract)).toEqual({ willReason: true });
});

test("a model without tiers has one On switch, not invented levels", () => {
  const off = reasoning({ supportedEfforts: null, defaultEnabled: false });
  expect(thinkingOptions(off)).toEqual([
    { value: "default", label: "Auto" },
    { value: "off", label: "Off" },
    { value: "on", label: "On" }
  ]);
  expect(thinkingRequest("default", off)).toEqual({ willReason: false });
  expect(thinkingRequest("on", off)).toEqual({ effort: "medium", willReason: true });

  // When the model already reasons by default, Auto and On are the same send.
  const on = reasoning({ supportedEfforts: null, defaultEnabled: true, defaultEffort: "minimal" });
  expect(thinkingOptions(on)).toEqual([
    { value: "default", label: "Auto" },
    { value: "off", label: "Off" }
  ]);
  expect(thinkingRequest("default", on)).toEqual({ willReason: true });
  // On is not a row this model offers, so it is read as Auto rather than sent.
  expect(thinkingRequest("on", on)).toEqual({ willReason: true });
  expect(thinkingRequest("off", on)).toEqual({ effort: "none", willReason: false });

  // A published non-none default is what an offered On asks for.
  const withDefault = reasoning({
    supportedEfforts: null,
    defaultEnabled: false,
    defaultEffort: "minimal"
  });
  expect(thinkingOptions(withDefault).map((option) => option.value)).toEqual([
    "default",
    "off",
    "on"
  ]);
  expect(thinkingRequest("on", withDefault)).toEqual({
    effort: "minimal",
    willReason: true
  });
});

test("a mandatory model with no tiers offers nothing to choose", () => {
  const contract = reasoning({ mandatory: true, supportedEfforts: null });
  expect(thinkingOptions(contract)).toEqual([{ value: "default", label: "Auto" }]);
  expect(normalizeThinkingChoice("off", contract)).toBe("default");
  expect(thinkingRequest("default", contract)).toEqual({ willReason: true });
});

test("an empty effort list still leaves Off available", () => {
  const contract = reasoning({ supportedEfforts: [] });
  expect(thinkingOptions(contract)).toEqual([
    { value: "default", label: "Auto" },
    { value: "off", label: "Off" }
  ]);
});

test("a stored thinking level survives only from this schema", () => {
  const record = (value: unknown) => storage(JSON.stringify(value));

  expect(
    readThinkingPreference(record({ version: M1_THINKING_STORAGE_VERSION, choice: "high" }))
  ).toBe("high");
  expect(
    readThinkingPreference(record({ version: M1_THINKING_STORAGE_VERSION, choice: "off" }))
  ).toBe("off");
  expect(readThinkingPreference(record({ version: 2, choice: "high" }))).toBe(null);
  expect(readThinkingPreference(record({ version: 1, choice: "none" }))).toBe(null);
  expect(readThinkingPreference(record({ version: 1, choice: "turbo" }))).toBe(null);
  expect(readThinkingPreference(storage("not json"))).toBe(null);
  expect(readThinkingPreference(storage(null))).toBe(null);
  expect(readThinkingPreference(null)).toBe(null);
});

test("a thinking level is written in one canonical shape", () => {
  const store = storage();
  expect(writeThinkingPreference("high", store)).toBe(true);
  expect(store.getItem(M1_THINKING_STORAGE_KEY)).toBe(
    JSON.stringify({ version: M1_THINKING_STORAGE_VERSION, choice: "high" })
  );

  expect(writeThinkingPreference("off", null)).toBe(false);
  expect(writeThinkingPreference("off", storage(null, true))).toBe(false);
});
