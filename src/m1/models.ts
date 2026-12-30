/**
 * The models this build may send to, and the one the next new conversation
 * starts with.
 *
 * The router publishes the catalog at `/v1/models`; the client reads it through
 * the verified connection and keeps only the chat models. That list is
 * untrusted data, so every field is checked before it reaches a request, and a
 * list that cannot be read leaves the build's default model in place instead of
 * blocking the chat.
 *
 * The default for a new conversation belongs to the browser profile, not to an
 * account: one namespaced `localStorage` record, no sync, and it survives
 * sign-out. It leaves the device only as the model name
 * of an inference request. A conversation stores the model it was created with
 * (or last switched to), so reopening it on another device keeps its choice.
 */

import { M1_CONTEXT_WINDOW_TOKENS, M1_MODEL, M1_SHIPPED_MODEL } from "./config";

/** The one key this module owns. The suffix is the schema, mirrored in the record. */
export const M1_MODEL_STORAGE_KEY = "cottage.m1.model.v1";

/** The record shape this module writes. Any other version is ignored. */
export const M1_MODEL_STORAGE_VERSION = 1;

/** A catalog the client will not grow past, so a broken server cannot flood the sheet. */
export const M1_MAX_CATALOG_MODELS = 50;

const M1_MAX_MODEL_ID = 100;
const M1_MAX_MODEL_NAME = 100;
const M1_MAX_MODEL_DESCRIPTION = 240;

/** The effort vocabulary the enclave accepts, highest first. */
export const M1_REASONING_EFFORTS = ["max", "xhigh", "high", "medium", "low", "minimal"] as const;

export type M1ReasoningEffort = "none" | (typeof M1_REASONING_EFFORTS)[number];

/**
 * The catalog's reasoning contract for one model. Every field is normalized
 * before the composer offers a control; absent or malformed metadata reads as
 * `null`, which hides the control rather than guessing an effort the sealed
 * enclave may reject.
 */
export interface M1ModelReasoning {
  /** `none` is rejected when this is true. */
  readonly mandatory: boolean;
  /** The model reasons when the request names no effort. */
  readonly defaultEnabled: boolean | null;
  /** Accepted efforts, highest first, without `none`; `null` means no tiers. */
  readonly supportedEfforts: readonly Exclude<M1ReasoningEffort, "none">[] | null;
  /** The effort used when the request names none. */
  readonly defaultEffort: M1ReasoningEffort | null;
}

/** A model the picker may offer. Every field has been checked by the parser. */
export interface M1Model {
  readonly id: string;
  /** The router's display name, or the id when it publishes none. */
  readonly name: string;
  /** The first word of `name`, for the narrow composer trigger. */
  readonly shortName: string;
  readonly description: string | null;
  /** The prompt budget this model is read against; never zero. */
  readonly contextWindow: number;
  /** The router marks this model as not for general use yet. */
  readonly experimental: boolean;
  /** How this model exposes reasoning; `null` when it publishes no control. */
  readonly reasoning: M1ModelReasoning | null;
  /** Whether the catalog says the model accepts image input (`multimodal: true`). */
  readonly supportsImages?: boolean;
}

/**
 * What the UI knows about the catalog right now.
 *
 * `idle` is "not fetched yet"; the sheet asks for it on first open. `fallback`
 * is a failed fetch: the default model still works, but the wider list is not
 * available and the sheet offers a retry.
 */
export type M1ModelListState = "idle" | "loading" | "ready" | "fallback";

export interface M1ModelPreference {
  readonly version: typeof M1_MODEL_STORAGE_VERSION;
  readonly modelId: string;
}

/** Names for models this build may name before any catalog arrives. */
const KNOWN_MODEL_NAMES: Readonly<Record<string, string>> = {
  "gpt-oss-120b": "GPT-OSS 120B",
  "deepseek-v4-1-flash": "DeepSeek V4.1 Flash",
  "glm-5-3": "GLM-5.3",
  "kimi-k3-1-pro": "Kimi K3.1 Pro",
  "gemma4-31b": "Gemma 4 31B",
  "llama3-3-70b": "Llama 3.3 70B",
  "inkling-2-small": "Inkling 2 Small",
  "gpt-oss-safeguard-120b": "GPT-OSS Safeguard 120B"
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A model id is printable ASCII without whitespace. The id is written into the
 * sealed JSON request body, so a space or control character is not a model the
 * core can be asked for.
 */
export function isModelId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= M1_MAX_MODEL_ID &&
    /^[\x21-\x7e]+$/.test(value)
  );
}

/**
 * The first word of a display name: enough for the narrow composer trigger,
 * where the full name would crowd the toolbar.
 */
export function modelShortName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "") return "";
  return trimmed.split(/\s+/)[0] ?? "";
}

/** The display name this build knows for an id before a catalog arrives. */
export function modelName(modelId: string): string {
  return KNOWN_MODEL_NAMES[modelId] ?? modelId;
}

/** "Handles long documents" for any model that publishes a usable window. */
export function formatContextWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "";
  return "Handles long documents";
}

/**
 * The levels the shipped model publishes at the router before any catalog has
 * been read. It is the reviewed model every build already sends to, so the
 * thinking control can be shown while verification runs and when the catalog
 * read fails. A live catalog entry always replaces this value.
 */
const SHIPPED_MODEL_REASONING: M1ModelReasoning = {
  mandatory: true,
  defaultEnabled: true,
  supportedEfforts: ["high", "medium", "low"],
  defaultEffort: null
};

function modelFromId(modelId: string): M1Model {
  const name = modelName(modelId);
  return {
    id: modelId,
    name,
    shortName: modelShortName(name),
    description: null,
    contextWindow: M1_CONTEXT_WINDOW_TOKENS,
    experimental: false,
    reasoning: modelId === M1_SHIPPED_MODEL ? SHIPPED_MODEL_REASONING : null,
    supportsImages: false
  };
}

function isReasoningEffort(value: unknown): value is M1ReasoningEffort {
  return value === "none" || M1_REASONING_EFFORTS.some((effort) => effort === value);
}

function normalizeEfforts(value: unknown): Exclude<M1ReasoningEffort, "none">[] | null {
  if (!Array.isArray(value) || !value.every(isReasoningEffort)) return null;

  const efforts: Exclude<M1ReasoningEffort, "none">[] = [];
  for (const effort of value) {
    if (effort === "none" || efforts.includes(effort)) continue;
    efforts.push(effort);
  }
  efforts.sort(
    (left, right) => M1_REASONING_EFFORTS.indexOf(left) - M1_REASONING_EFFORTS.indexOf(right)
  );
  return efforts;
}

/**
 * Reads Maple's nested `reasoning` object. This is the richer contract: it can
 * name a default level and say whether reasoning is on when no effort is sent.
 */
function reasoningFromObject(value: Record<string, unknown>): M1ModelReasoning | null {
  let supportedEfforts: Exclude<M1ReasoningEffort, "none">[] | null = null;
  if (value.supported_efforts !== undefined) {
    supportedEfforts = normalizeEfforts(value.supported_efforts);
    if (supportedEfforts === null) return null;
  }

  if (value.mandatory !== undefined && typeof value.mandatory !== "boolean") {
    return null;
  }
  if (value.default_enabled !== undefined && typeof value.default_enabled !== "boolean") {
    return null;
  }
  if (value.default_effort !== undefined && !isReasoningEffort(value.default_effort)) {
    return null;
  }

  return {
    mandatory: value.mandatory === true,
    defaultEnabled: typeof value.default_enabled === "boolean" ? value.default_enabled : null,
    supportedEfforts,
    defaultEffort: value.default_effort ?? null
  };
}

/**
 * Reads the flat contract the Tinfoil router actually publishes: `reasoning`
 * is a boolean, and `supported_efforts` sits beside it on the model entry.
 *
 * The list always names `none` when reasoning can be turned off. Its absence
 * is the only published signal that Off must not be offered; it is not a
 * guess about a level. A true flag with no effort list means the model has no
 * tiers, so any effort but `none` switches it on.
 */
function reasoningFromFlatEntry(entry: Record<string, unknown>): M1ModelReasoning | null {
  const rawEfforts = entry.supported_efforts;
  if (rawEfforts === undefined) {
    return {
      mandatory: false,
      defaultEnabled: null,
      supportedEfforts: null,
      defaultEffort: null
    };
  }

  if (!Array.isArray(rawEfforts)) return null;
  const supportedEfforts = normalizeEfforts(rawEfforts);
  if (supportedEfforts === null) return null;

  const mandatory = !rawEfforts.includes("none");
  return {
    mandatory,
    defaultEnabled: mandatory ? true : null,
    supportedEfforts,
    defaultEffort: null
  };
}

/**
 * Reads one model's reasoning contract from either catalog shape. A model that
 * publishes no flag, or says `reasoning: false`, has no control. An unreadable
 * shape is treated the same way, because a guessed effort is a rejected
 * request, not a useful default.
 */
function reasoningFromEntry(entry: Record<string, unknown>): M1ModelReasoning | null {
  if (isRecord(entry.reasoning)) return reasoningFromObject(entry.reasoning);
  if (entry.reasoning !== true) return null;
  return reasoningFromFlatEntry(entry);
}

/**
 * The single model a build can always name, used before the catalog arrives and
 * when it cannot be read. It is the reviewed default, not a guess: the build
 * sent this model before model choice existed.
 */
export function fallbackModels(defaultModel: string = M1_MODEL): readonly M1Model[] {
  const configured = defaultModel.trim();
  const id = isModelId(configured) ? configured : isModelId(M1_MODEL) ? M1_MODEL : M1_SHIPPED_MODEL;
  return [modelFromId(id)];
}

/** The fallback for a composer rendered without a live catalog, such as a story. */
export const M1_FALLBACK_MODELS: readonly M1Model[] = fallbackModels();

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function modelFromEntry(entry: unknown): M1Model | null {
  if (!isRecord(entry)) return null;

  if (!isModelId(entry.id)) return null;
  if (entry.enabled === false || entry.deprecated === true) return null;

  // The list also carries embedding, speech, safety, document, and tool
  // entries. A chat picker must never offer one of those as an answer model.
  if (entry.type !== undefined && entry.type !== "chat") return null;

  // Older servers may omit `endpoints`; a model that names its endpoints must
  // name the one this client sends to.
  if (entry.endpoints !== undefined) {
    if (
      !Array.isArray(entry.endpoints) ||
      !entry.endpoints.every((endpoint) => typeof endpoint === "string") ||
      !entry.endpoints.includes("/v1/chat/completions")
    ) {
      return null;
    }
  }

  const name =
    typeof entry.name === "string" && entry.name.trim() !== ""
      ? entry.name.trim().slice(0, M1_MAX_MODEL_NAME)
      : entry.id;
  const description =
    typeof entry.description === "string" && entry.description.trim() !== ""
      ? entry.description.trim().slice(0, M1_MAX_MODEL_DESCRIPTION)
      : null;

  return {
    id: entry.id,
    name,
    shortName: modelShortName(name),
    description,
    contextWindow: positiveInteger(entry.context_window)
      ? entry.context_window
      : M1_CONTEXT_WINDOW_TOKENS,
    experimental: entry.experimental === true,
    reasoning: reasoningFromEntry(entry),
    supportsImages: entry.multimodal === true
  };
}

/**
 * Reads the router's `/v1/models` body into the models a chat picker may offer.
 *
 * A malformed entry is skipped, not fatal: the list is server data and one
 * unreadable row must not hide every other model. A document that is not a
 * list, or a list with no usable chat model, reads as empty and the caller
 * keeps the build default.
 */
export function parseModelList(payload: unknown): M1Model[] {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return [];

  const models: M1Model[] = [];
  const seen = new Set<string>();

  for (const entry of payload.data) {
    if (models.length >= M1_MAX_CATALOG_MODELS) break;
    const model = modelFromEntry(entry);
    if (model === null || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }

  return models;
}

/** The model with this id, or a checked placeholder carrying the id. */
export function modelFor(models: readonly M1Model[], modelId: string): M1Model {
  const trimmed = modelId.trim();
  const id = trimmed === "" ? M1_MODEL : trimmed;
  return models.find((model) => model.id === id) ?? modelFromId(id);
}

/**
 * The model a new conversation should be created with: the preferred id when
 * the catalog lists it, else the first listed model. The build default is used
 * only when the list is empty, which the caller should never pass.
 */
export function resolveModelId(
  models: readonly M1Model[],
  preferred: string | null | undefined
): string {
  const wanted = preferred?.trim() ?? "";
  if (wanted !== "" && models.some((model) => model.id === wanted)) return wanted;
  return models[0]?.id ?? M1_MODEL;
}

/** The input budget for one model, falling back to the reviewed default's window. */
export function contextWindowFor(models: readonly M1Model[], modelId: string): number {
  return modelFor(models, modelId).contextWindow;
}

/** The only storage operations a model preference needs. */
export type ModelPreferenceStorage = Pick<Storage, "getItem" | "setItem">;

/** `localStorage`, or null when there is none and when reading it throws. */
function defaultStorage(): ModelPreferenceStorage | null {
  try {
    return (globalThis as { readonly localStorage?: ModelPreferenceStorage }).localStorage ?? null;
  } catch {
    // A blocked or disabled store can throw on access, not only on write.
    return null;
  }
}

/**
 * The stored model id, or null when there is no readable preference. A record
 * from a future schema is not interpreted, and neither is an id that is not a
 * model name; the caller falls back to the build default.
 */
export function readModelPreference(
  storage: ModelPreferenceStorage | null = defaultStorage()
): string | null {
  if (storage === null) return null;

  let raw: string | null;
  try {
    raw = storage.getItem(M1_MODEL_STORAGE_KEY);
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
  if (parsed.version !== M1_MODEL_STORAGE_VERSION) return null;
  return isModelId(parsed.modelId) ? parsed.modelId : null;
}

/**
 * Persists one choice and reports whether it reached the store. A blocked
 * store, a quota error, or a missing store leaves the previous value in place;
 * the caller may still use the choice for this session, but it must not claim
 * the next launch will.
 */
export function writeModelPreference(
  modelId: string,
  storage: ModelPreferenceStorage | null = defaultStorage()
): boolean {
  if (storage === null || !isModelId(modelId)) return false;

  const next: M1ModelPreference = {
    version: M1_MODEL_STORAGE_VERSION,
    modelId
  };
  try {
    storage.setItem(M1_MODEL_STORAGE_KEY, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}
