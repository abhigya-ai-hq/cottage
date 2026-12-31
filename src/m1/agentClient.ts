/**
 * The webview's seam onto the desktop agent commands.
 *
 * Two commands matter before the agent runs: `agent_seed_pin` hands Rust the
 * pins the chat surface already accepted, and `agent_start` builds the session.
 * The native runtime keeps its own pin store, so seeding is what stops it from
 * treating the same router as first use and pinning whatever discovery chose.
 *
 * The client carries one proxy URL through both calls. Rust validates it and
 * falls back to its build configuration only when the webview sends nothing,
 * so the two halves cannot end up on different proxies.
 *
 * A phone passes the device-tool manifest into `agent_start`, and Rust rejects
 * or ignores it off the phone. Desktop callers pass nothing, so a desktop
 * session gains no device tools. A project's chosen folder travels as
 * `workspaceRoot` on the same call; with none the runtime keeps the
 * app-managed workspace. The instruction block a new session appends travels
 * as `instructions`, and a live session ignores it. The conversation's catalog
 * entry travels as `model`, whether it reasons as `reasoning`, its advertised
 * tiers as `reasoningEfforts`, and the level this turn asks for as
 * `reasoningEffort`; a start that names no model keeps the runtime's documented
 * default.
 *
 * It is dependency-injected and imports no Tauri API: production passes
 * `invoke` from `@tauri-apps/api/core` at the composition boundary, and tests
 * pass a double.
 */

import type { Invoke } from "../platform/invoke";
import type { DeviceToolSpec } from "../ports/deviceActionTools";
import type { M1ReasoningEffort } from "./models";
import { splitLegacyPinsForProxy, type TrustPinStore } from "./trustPin";
import {
  AGENT_IMPORT_LEGACY_PINS_COMMAND,
  AGENT_LEGACY_IMPORT_COMPLETE_COMMAND
} from "./releaseTrust/native";

/** What `agent_start` reports: the session's workspace, tools and model. */
export type AgentStartInfo = {
  readonly conversationId: string;
  /**
   * The session that answers. A start that replaced a live session reports a
   * new value, so the live turn can tell the two apart in the events that end a
   * run.
   */
  readonly sessionId: string;
  readonly workspace: string;
  readonly tools: readonly string[];
  readonly model: string;
};

export type AgentClientOptions = {
  readonly invoke: Invoke;
  /** The pins the chat surface accepted, or null when storage is unavailable. */
  readonly storage: TrustPinStore | null;
  /** The sealed proxy this build uses; the same value reaches both commands. */
  readonly proxyUrl: string;
};

export type AgentClient = {
  /** Seed every accepted pin into the native store, in storage order. */
  seedPins(): Promise<void>;
  /**
   * Seed first, then start, and return the session's details.
   *
   * One options object carries what a start may add: a phone's device-tool
   * manifest, a project's chosen folder, and the instruction block new
   * sessions append. Desktop passes no tools; each absent field sends nothing.
   */
  start(conversationId: string, options?: AgentStartOptions): Promise<AgentStartInfo>;
};

/** What one start may carry beyond its conversation. */
export type AgentStartOptions = {
  /** A phone's manifest. Desktop leaves it out, so it gains no device tools. */
  readonly deviceTools?: readonly DeviceToolSpec[];
  /** The project folder a new session runs in; without one the runtime keeps its own. */
  readonly workspaceRoot?: string | null;
  /** The instructions a new session's prompt appends; ignored by a live one. */
  readonly instructions?: string;
  /**
   * The catalog model this conversation runs, so the agent asks for the model
   * the composer names instead of the build's default. Absent or blank keeps
   * the runtime's documented default.
   */
  readonly model?: string;
  /**
   * The effort this turn asks for: an advertised tier, or `none` for off.
   * Absent asks the runtime for its lowest safe tier, so a reasoning model
   * cannot spend the reply budget before writing anything.
   */
  readonly reasoningEffort?: M1ReasoningEffort;
  /**
   * Whether the catalog says this model reasons at all. A model that reasons
   * without publishing tier names still honors `none` and an on-switch, and
   * this is what tells the runtime so; absent keeps a non-reasoning model.
   */
  readonly reasoning?: boolean;
  /**
   * The effort tiers the catalog advertises for this model, highest first. The
   * runtime only ever sends one of these; a model with none gets no effort
   * field at all unless `reasoning` says the effort is its switch.
   */
  readonly reasoningEfforts?: readonly Exclude<M1ReasoningEffort, "none">[];
  /** Whether the catalog marks this model as accepting image input. */
  readonly imageInput?: boolean;
};

/** Fixed copy: a reply that is not the promised shape is a client failure. */
const INVALID_START_REPLY = "The agent start reply was not valid.";

/**
 * Fixed copy for a pin store that cannot be trusted. The native runtime would
 * otherwise fall back to pinning whatever discovery returned.
 */
const UNREADABLE_PINS = "The saved trust pin could not be read.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Check the exact shape the runtime promises. Rust serialises camelCase field
 * names, so a renamed or missing field is rejected here instead of rendering
 * an undefined workspace.
 */
function parseStartInfo(payload: unknown): AgentStartInfo {
  if (!isRecord(payload)) throw new Error(INVALID_START_REPLY);

  const { conversationId, sessionId, workspace, tools, model } = payload;
  if (typeof conversationId !== "string" || conversationId === "") {
    throw new Error(INVALID_START_REPLY);
  }
  if (typeof sessionId !== "string" || sessionId === "") {
    throw new Error(INVALID_START_REPLY);
  }
  if (typeof workspace !== "string" || workspace === "") {
    throw new Error(INVALID_START_REPLY);
  }
  if (typeof model !== "string" || model === "") throw new Error(INVALID_START_REPLY);
  if (!Array.isArray(tools) || !tools.every((tool) => typeof tool === "string")) {
    throw new Error(INVALID_START_REPLY);
  }

  return { conversationId, sessionId, workspace, tools: [...tools], model };
}

export function createAgentClient(options: AgentClientOptions): AgentClient {
  const { invoke, storage, proxyUrl } = options;

  async function seedPins(): Promise<void> {
    // Enumerate fully before any call: a store that cannot be trusted must not
    // seed a partial accepted set, and must not start the agent at all.
    const split = splitLegacyPinsForProxy(storage, proxyUrl);
    if (split.kind === "unreadable") throw new Error(UNREADABLE_PINS);

    // Browser legacy core records are imported to native as pending migration
    // constraints before core initialization. The import is marked complete
    // even with no records so native admission never remains blocked.
    await invoke(AGENT_IMPORT_LEGACY_PINS_COMMAND, {
      pins: split.core.map(({ host, pin }) => ({ host, digest: pin.digest })),
      proxyUrl
    });
    await invoke(AGENT_LEGACY_IMPORT_COMPLETE_COMMAND, { proxyUrl });

    // Sequential on purpose: the order is the caller's, and a rejected seed
    // stops the loop so a later pin cannot mask a failed one.
    for (const { host, pin } of split.unrelated) {
      await invoke("agent_seed_pin", { host, digest: pin.digest, proxyUrl });
    }
  }

  async function start(
    conversationId: string,
    options: AgentStartOptions = {}
  ): Promise<AgentStartInfo> {
    // Never start after a failed seed: the runtime would check a different
    // accepted set than the webview already has.
    await seedPins();

    const args: Record<string, unknown> = { conversationId, proxyUrl };
    const deviceTools = options.deviceTools;
    // An empty manifest means the same as none, so it is left out rather than
    // sent as an argument the runtime would only discard.
    if (deviceTools && deviceTools.length > 0) args.deviceTools = deviceTools;
    // The same rule for a folder: no project, no chosen root, or a root that
    // is only whitespace sends nothing, and the runtime keeps its own
    // app-managed workspace.
    const root = options.workspaceRoot?.trim() ?? "";
    if (root !== "") args.workspaceRoot = root;
    // And for the instruction block: only text the runtime can use travels,
    // never a blank one it would have to discard.
    const instructions = options.instructions?.trim() ?? "";
    if (instructions !== "") args.instructions = instructions;
    // The model and its effort are one catalog entry, so they travel together:
    // an id with no tiers is still the id, and an effort is only ever one the
    // caller read from the same entry.
    const model = options.model?.trim() ?? "";
    if (model !== "") args.model = model;
    const efforts = options.reasoningEfforts ?? [];
    if (efforts.length > 0) args.reasoningEfforts = [...efforts];
    if (options.reasoning === true) args.reasoning = true;
    if (options.reasoningEffort !== undefined) {
      args.reasoningEffort = options.reasoningEffort;
    }
    if (options.imageInput === true) args.imageInput = true;
    return parseStartInfo(await invoke("agent_start", args));
  }

  return { seedPins, start };
}
