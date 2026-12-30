/**
 * The typed commands the webview sends to the desktop agent once a session
 * exists.
 *
 * `start` stays in `agentClient.ts`, because pin seeding has to run before
 * `agent_start` and that ordering lives in one place. Every other method is one
 * command: the same name, the same camelCase keys, and a local check on the
 * arguments so an empty value never reaches IPC.
 *
 * Like `agentClient.ts` it is dependency-injected and imports no Tauri API. It
 * does not retry and does not poll: a caller that wants fresh status asks again.
 */

import type { Invoke } from "../platform/invoke";
import type { DeviceToolSpec } from "../ports/deviceActionTools";
import type { AgentStartInfo, AgentStartOptions } from "./agentClient";
import { createAgentClient } from "./agentClient";
import type { TrustPinStore } from "./trustPin";
import { parsePermissionMode, type PermissionMode } from "./permissionMode";

/**
 * What `agent_status` reports for one conversation.
 *
 * `model` and `effort` are the live session's own; both are null when no
 * session is live, and `effort` is also null for a model with no reasoning
 * control. A caller compares them with what it is about to ask for, instead of
 * with a copy of the last request it sent.
 */
export interface AgentStatus {
  readonly running: boolean;
  readonly queued: boolean;
  readonly consentRequired: boolean;
  readonly model: string | null;
  readonly effort: string | null;
}

export interface AgentPromptImage {
  readonly data: string;
  readonly mimeType: string;
}

export interface AgentCommands {
  start(conversationId: string, options?: AgentStartOptions): Promise<AgentStartInfo>;
  /**
   * Register the phone's device-tool manifest for host starts driven by a
   * remote controller. The webview owns the manifest; the native runtime keeps
   * the validated copy for `session.start` requests that carry none.
   */
  setDeviceTools?(deviceTools: readonly DeviceToolSpec[]): Promise<void>;
  prompt(conversationId: string, text: string, images?: readonly AgentPromptImage[]): Promise<void>;
  cancel(conversationId: string): Promise<void>;
  stop(conversationId: string): Promise<void>;
  status(conversationId: string): Promise<AgentStatus>;
  consent(conversationId: string, accepted: boolean): Promise<void>;
  permissionReply(
    conversationId: string,
    requestId: string,
    confirmed: boolean,
    remember: boolean
  ): Promise<void>;
  /** Every tool this device allows for every conversation, in name order. */
  grants(): Promise<string[]>;
  grantAdd(tool: string): Promise<void>;
  grantRemove(tool: string): Promise<void>;
  grantsClear(): Promise<void>;
  /** Whether this device runs sandboxed shell commands. Desktop only. */
  localBashGet?(): Promise<boolean>;
  /** Persist the setting; resolves with the stored value. Desktop only. */
  localBashSet?(enabled: boolean): Promise<boolean>;
  /** Whether web search is enabled on this device. Off by default. */
  webSearchGet?(): Promise<boolean>;
  /** Persist the setting; resolves with the stored value. */
  webSearchSet?(enabled: boolean): Promise<boolean>;
  /** The saved approval mode for one local conversation; Ask when none. */
  permissionModeGet(conversationId: string): Promise<PermissionMode>;
  /** Save one conversation's approval mode; resolves with the stored value. */
  permissionModeSet(conversationId: string, mode: PermissionMode): Promise<PermissionMode>;
}

/** Fixed copy: each local check names the argument it refused. */
const MISSING_CONVERSATION = "The agent conversation is missing.";
const MISSING_REQUEST = "The permission request is missing.";
const MISSING_TOOL = "The tool name is missing.";
const EMPTY_PROMPT = "The message is empty.";

/**
 * Fixed copy: a status reply that is not the promised shape is a client
 * failure. Returning defaults would show "idle" for a session that is running.
 */
const INVALID_STATUS_REPLY = "The agent status reply was not valid.";

/** The same rule for the allow list: a wrong shape is never read as empty. */
const INVALID_GRANTS_REPLY = "The allowed tools reply was not valid.";

/** The shell setting is a boolean: a wrong shape is never read as off. */
const INVALID_LOCAL_BASH_REPLY = "The local shell setting reply was not valid.";

/** The web search setting is the same rule: a wrong shape is never read as off. */
const INVALID_WEB_SEARCH_REPLY = "The web search setting reply was not valid.";

/** An approval mode reply must be exactly ask, auto, or full. */
const INVALID_PERMISSION_MODE_REPLY = "The permission mode reply was not valid.";

/** A mode argument that is not one of the three known names is refused locally. */
const INVALID_PERMISSION_MODE = "The permission mode is not valid.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A value that names something, or a refusal before any IPC call. */
function requireNonBlank(value: string, message: string): string {
  if (value.trim() === "") throw new Error(message);
  return value;
}

/**
 * Checks the booleans and the two session facts the runtime promises. Rust
 * serialises camelCase field names, so a missing or differently typed field is
 * rejected here rather than read as `false`.
 */
function parseStatus(payload: unknown): AgentStatus {
  if (!isRecord(payload)) throw new Error(INVALID_STATUS_REPLY);

  const { running, queued, consentRequired, model, effort } = payload;
  if (
    typeof running !== "boolean" ||
    typeof queued !== "boolean" ||
    typeof consentRequired !== "boolean"
  ) {
    throw new Error(INVALID_STATUS_REPLY);
  }
  if (!isOptionalName(model) || !isOptionalName(effort)) {
    throw new Error(INVALID_STATUS_REPLY);
  }

  return { running, queued, consentRequired, model, effort };
}

/** A reported name: a non-empty string, or null when there is nothing to name. */
function isOptionalName(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value !== "");
}

/** Every entry must be a name: a mixed list is a client failure, not a filter. */
function parseGrants(payload: unknown): string[] {
  if (!Array.isArray(payload) || payload.some((name) => typeof name !== "string")) {
    throw new Error(INVALID_GRANTS_REPLY);
  }
  return payload as string[];
}

/** A stored setting is exactly a boolean; anything else is a client failure. */
function parseLocalBash(payload: unknown): boolean {
  if (typeof payload !== "boolean") throw new Error(INVALID_LOCAL_BASH_REPLY);
  return payload;
}

/** A stored web search setting is exactly a boolean too. */
function parseWebSearch(payload: unknown): boolean {
  if (typeof payload !== "boolean") throw new Error(INVALID_WEB_SEARCH_REPLY);
  return payload;
}

/** A mode reply is one of the three known names; anything else is refused. */
function parseModeReply(payload: unknown): PermissionMode {
  const mode = parsePermissionMode(payload);
  if (mode === null) throw new Error(INVALID_PERMISSION_MODE_REPLY);
  return mode;
}

export function createAgentCommands(options: {
  invoke: Invoke;
  storage: TrustPinStore | null;
  proxyUrl: string;
  /**
   * Whether this shell can honour the local shell setting. The phone can store
   * it but never runs bash, so it leaves the two commands out and the Trust
   * section stays hidden. Defaults to true for the desktop shell and tests.
   */
  localBash?: boolean;
  /**
   * Whether this shell exposes the web search setting. Defaults to true for
   * every native shell, desktop and phone; tests can turn it off.
   */
  webSearch?: boolean;
}): AgentCommands {
  const { invoke, storage, proxyUrl } = options;
  // Built once: `start` seeds the same accepted pins through the same proxy
  // on every call, so there is no second copy of that path to drift.
  const client = createAgentClient({ invoke, storage, proxyUrl });

  return {
    async start(conversationId, options) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      return client.start(conversationId, options);
    },

    async setDeviceTools(deviceTools) {
      await invoke("agent_set_device_tools", { deviceTools: [...deviceTools] });
    },

    async prompt(conversationId, text, images = []) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      requireNonBlank(text, EMPTY_PROMPT);
      await invoke("agent_prompt", {
        conversationId,
        text,
        ...(images.length === 0 ? {} : { images: [...images] })
      });
    },

    async cancel(conversationId) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      await invoke("agent_cancel", { conversationId });
    },

    async stop(conversationId) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      await invoke("agent_stop", { conversationId });
    },

    async status(conversationId) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      return parseStatus(await invoke("agent_status", { conversationId }));
    },

    async consent(conversationId, accepted) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      await invoke("agent_consent", { conversationId, accepted });
    },

    async permissionReply(conversationId, requestId, confirmed, remember) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      requireNonBlank(requestId, MISSING_REQUEST);
      await invoke("agent_permission_reply", { conversationId, requestId, confirmed, remember });
    },

    async grants() {
      return parseGrants(await invoke("agent_grants", {}));
    },

    async grantAdd(tool) {
      requireNonBlank(tool, MISSING_TOOL);
      await invoke("agent_grant_add", { tool });
    },

    async grantRemove(tool) {
      requireNonBlank(tool, MISSING_TOOL);
      await invoke("agent_grant_remove", { tool });
    },

    async grantsClear() {
      await invoke("agent_grants_clear", {});
    },

    async permissionModeGet(conversationId) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      return parseModeReply(await invoke("agent_permission_mode_get", { conversationId }));
    },

    async permissionModeSet(conversationId, mode) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      if (parsePermissionMode(mode) === null) throw new Error(INVALID_PERMISSION_MODE);
      return parseModeReply(await invoke("agent_permission_mode_set", { conversationId, mode }));
    },

    ...(options.localBash === false
      ? {}
      : {
          async localBashGet() {
            return parseLocalBash(await invoke("agent_local_bash_get", {}));
          },

          async localBashSet(enabled: boolean) {
            return parseLocalBash(await invoke("agent_local_bash_set", { enabled }));
          }
        }),
    ...(options.webSearch === false
      ? {}
      : {
          async webSearchGet() {
            return parseWebSearch(await invoke("agent_web_search_get", {}));
          },

          async webSearchSet(enabled: boolean) {
            return parseWebSearch(await invoke("agent_web_search_set", { enabled }));
          }
        })
  };
}
