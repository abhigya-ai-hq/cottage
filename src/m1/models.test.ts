import { expect, test } from "bun:test";
import { M1_CONTEXT_WINDOW_TOKENS } from "./config";
import {
  M1_MODEL_STORAGE_KEY,
  M1_MODEL_STORAGE_VERSION,
  contextWindowFor,
  fallbackModels,
  formatContextWindow,
  isModelId,
  modelFor,
  modelShortName,
  parseModelList,
  readModelPreference,
  resolveModelId,
  writeModelPreference,
  type ModelPreferenceStorage
} from "./models";

function storage(initial: string | null = null, refuseWrites = false): ModelPreferenceStorage {
  const values = new Map<string, string>();
  if (initial !== null) values.set(M1_MODEL_STORAGE_KEY, initial);
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      if (refuseWrites) throw new Error("quota");
      values.set(key, value);
    }
  };
}

function chatEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "gpt-oss-120b",
    object: "model",
    type: "chat",
    name: "GPT-OSS 120B",
    description: "Open-weight model designed for reasoning.",
    context_window: 131_072,
    endpoints: ["/v1/chat/completions", "/v1/responses"],
    ...overrides
  };
}

test("the catalog keeps the multimodal flag as image support", () => {
  const models = parseModelList({
    data: [
      chatEntry({ id: "deepseek-v4-1-flash", multimodal: true }),
      chatEntry(),
      chatEntry({ id: "odd", multimodal: "yes" })
    ]
  });
  expect(models.map((model) => model.supportsImages)).toEqual([true, false, false]);
});

test("the catalog keeps chat models and skips every other kind of entry", () => {
  const models = parseModelList({
    object: "list",
    data: [
      chatEntry(),
      chatEntry({ id: "embed", type: "embedding" }),
      chatEntry({ id: "audio", type: "audio" }),
      chatEntry({ id: "responses-only", endpoints: ["/v1/responses"] }),
      chatEntry({ id: "off", enabled: false }),
      chatEntry({ id: "old", deprecated: true }),
      chatEntry({ id: "no-endpoints", endpoints: undefined }),
      chatEntry({ id: "duplicate" }),
      chatEntry({ id: "duplicate" })
    ]
  });

  expect(models.map((model) => model.id)).toEqual(["gpt-oss-120b", "no-endpoints", "duplicate"]);
});

test("a catalog entry is reduced to checked display data", () => {
  const [model] = parseModelList({
    data: [
      chatEntry({
        id: "deepseek-v4-1-flash",
        name: "  DeepSeek V4.1 Flash  ",
        description: "d".repeat(500),
        context_window: 1_048_576,
        experimental: true
      })
    ]
  });

  expect(model).toEqual({
    id: "deepseek-v4-1-flash",
    name: "DeepSeek V4.1 Flash",
    shortName: "DeepSeek",
    description: "d".repeat(240),
    contextWindow: 1_048_576,
    experimental: true,
    reasoning: null,
    supportsImages: false
  });
});

test("the catalog's reasoning contract is read without inventing a level", () => {
  const [model] = parseModelList({
    data: [
      chatEntry({
        reasoning: {
          mandatory: true,
          default_enabled: true,
          supported_efforts: ["medium", "high", "none", "low", "high"],
          default_effort: "high"
        }
      })
    ]
  });

  expect(model?.reasoning).toEqual({
    mandatory: true,
    defaultEnabled: true,
    supportedEfforts: ["high", "medium", "low"],
    defaultEffort: "high"
  });

  // Absent metadata means the model publishes no control, not an empty one.
  expect(parseModelList({ data: [chatEntry()] })[0]?.reasoning).toBe(null);

  for (const reasoning of [
    null,
    "high",
    [],
    { mandatory: false, supported_efforts: "high" },
    { mandatory: false, supported_efforts: ["high", "turbo"] },
    { mandatory: "yes" },
    { mandatory: false, default_enabled: "yes" },
    { mandatory: false, default_effort: "turbo" }
  ]) {
    expect(parseModelList({ data: [chatEntry({ reasoning })] })[0]?.reasoning).toBe(null);
  }
});

test("the router's flat reasoning flag and effort list are read", () => {
  const models = parseModelList({
    data: [
      chatEntry({
        id: "gpt-oss-120b",
        reasoning: true,
        supported_efforts: ["low", "medium", "high"]
      }),
      chatEntry({
        id: "deepseek-v4-1-flash",
        reasoning: true,
        supported_efforts: ["none", "low", "high", "xhigh", "max"]
      }),
      chatEntry({ id: "llama3-3-70b", reasoning: false, supported_efforts: [] }),
      chatEntry({ id: "no-tiers", reasoning: true }),
      chatEntry({ id: "bad-list", reasoning: true, supported_efforts: "high" }),
      chatEntry({ id: "bad-effort", reasoning: true, supported_efforts: ["turbo"] })
    ]
  });

  // A flat entry names no `none`: the model cannot be turned off, so Off is
  // not offered. The levels are sorted highest first.
  expect(models[0]?.reasoning).toEqual({
    mandatory: true,
    defaultEnabled: true,
    supportedEfforts: ["high", "medium", "low"],
    defaultEffort: null
  });

  // `none` in the published list is what makes Off legal.
  expect(models[1]?.reasoning).toEqual({
    mandatory: false,
    defaultEnabled: null,
    supportedEfforts: ["max", "xhigh", "high", "low"],
    defaultEffort: null
  });

  expect(models[2]?.reasoning).toBe(null);
  expect(models[3]?.reasoning).toEqual({
    mandatory: false,
    defaultEnabled: null,
    supportedEfforts: null,
    defaultEffort: null
  });
  expect(models[4]?.reasoning).toBe(null);
  expect(models[5]?.reasoning).toBe(null);
});

test("a missing name, window, or usable list falls back instead of throwing", () => {
  const [model] = parseModelList({ data: [chatEntry({ name: "", context_window: 0 })] });
  expect(model?.name).toBe("gpt-oss-120b");
  expect(model?.contextWindow).toBe(M1_CONTEXT_WINDOW_TOKENS);

  for (const payload of [null, {}, { data: "nope" }, { data: [] }, []]) {
    expect(parseModelList(payload)).toEqual([]);
  }

  // One bad row does not hide the good ones.
  const mixed = parseModelList({ data: [null, 7, chatEntry()] });
  expect(mixed.map((entry) => entry.id)).toEqual(["gpt-oss-120b"]);
});

test("the list is capped and a model id must be a header-safe token", () => {
  const many = Array.from({ length: 80 }, (_, index) => chatEntry({ id: `model-${index}` }));
  expect(parseModelList({ data: many })).toHaveLength(50);

  expect(isModelId("gpt-oss-120b")).toBe(true);
  expect(isModelId("auto:quick")).toBe(true);
  expect(isModelId("")).toBe(false);
  expect(isModelId("has space")).toBe(false);
  expect(isModelId("line\nbreak")).toBe(false);
  expect(isModelId("x".repeat(101))).toBe(false);
});

test("the fallback names the reviewed model and carries its published window", () => {
  const [model] = fallbackModels("gpt-oss-120b");
  expect(model).toEqual({
    id: "gpt-oss-120b",
    name: "GPT-OSS 120B",
    shortName: "GPT-OSS",
    description: null,
    contextWindow: M1_CONTEXT_WINDOW_TOKENS,
    experimental: false,
    reasoning: {
      mandatory: true,
      defaultEnabled: true,
      supportedEfforts: ["high", "medium", "low"],
      defaultEffort: null
    },
    supportsImages: false
  });

  // An empty or unusable build value cannot remove the fallback.
  expect(fallbackModels("")[0]?.id).toBe("gpt-oss-120b");
  expect(fallbackModels("bad id")[0]?.id).toBe("gpt-oss-120b");
});

test("a model the catalog does not list still has a usable shape", () => {
  const models = fallbackModels("gpt-oss-120b");
  const unknown = modelFor(models, "retired-model");
  expect(unknown.id).toBe("retired-model");
  expect(unknown.name).toBe("retired-model");
  expect(unknown.contextWindow).toBe(M1_CONTEXT_WINDOW_TOKENS);
  expect(contextWindowFor(models, "retired-model")).toBe(M1_CONTEXT_WINDOW_TOKENS);

  const listed = parseModelList({
    data: [chatEntry({ id: "glm-5-3", context_window: 1_048_576 })]
  });
  expect(contextWindowFor(listed, "glm-5-3")).toBe(1_048_576);
});

test("the preferred model survives only while the catalog lists it", () => {
  const models = parseModelList({
    data: [chatEntry(), chatEntry({ id: "glm-5-3", context_window: 1_048_576 })]
  });

  expect(resolveModelId(models, "glm-5-3")).toBe("glm-5-3");
  expect(resolveModelId(models, "retired-model")).toBe("gpt-oss-120b");
  expect(resolveModelId(models, null)).toBe("gpt-oss-120b");
  expect(resolveModelId([], "glm-5-3")).toBe("gpt-oss-120b");
});

test("the context window reads as a plain fact, never a raw count", () => {
  expect(formatContextWindow(131_072)).toBe("Handles long documents");
  expect(formatContextWindow(262_144)).toBe("Handles long documents");
  expect(formatContextWindow(524_288)).toBe("Handles long documents");
  expect(formatContextWindow(1_048_576)).toBe("Handles long documents");
  expect(formatContextWindow(2_097_152)).toBe("Handles long documents");
  expect(formatContextWindow(8192)).toBe("Handles long documents");
  expect(formatContextWindow(0)).toBe("");
  expect(formatContextWindow(Number.NaN)).toBe("");
});

test("the first word of a display name is the narrow trigger label", () => {
  expect(modelShortName("GPT-OSS 120B")).toBe("GPT-OSS");
  expect(modelShortName(" DeepSeek V4.1 Flash ")).toBe("DeepSeek");
  expect(modelShortName("")).toBe("");
});

test("a stored model preference is read only from this schema", () => {
  const record = (value: unknown) => storage(JSON.stringify(value));

  expect(
    readModelPreference(record({ version: M1_MODEL_STORAGE_VERSION, modelId: "glm-5-3" }))
  ).toBe("glm-5-3");
  expect(readModelPreference(record({ version: 2, modelId: "glm-5-3" }))).toBe(null);
  expect(readModelPreference(record({ version: 1, modelId: "bad id" }))).toBe(null);
  expect(readModelPreference(storage("not json"))).toBe(null);
  expect(readModelPreference(storage(null))).toBe(null);
  expect(readModelPreference(null)).toBe(null);
});

test("a model preference is written in one canonical shape", () => {
  const store = storage();
  expect(writeModelPreference("glm-5-3", store)).toBe(true);
  expect(store.getItem(M1_MODEL_STORAGE_KEY)).toBe(
    JSON.stringify({ version: M1_MODEL_STORAGE_VERSION, modelId: "glm-5-3" })
  );

  expect(writeModelPreference("", store)).toBe(false);
  expect(writeModelPreference("glm-5-3", null)).toBe(false);
  expect(writeModelPreference("glm-5-3", storage(null, true))).toBe(false);
});
