/**
 * The typed commands the webview sends to drive an agent on another host.
 *
 * These are the eleven `agent_remote_*` commands, one method each: the same
 * name, the same camelCase keys, and a local check on the arguments so an empty
 * value never reaches IPC. Two of a local session's commands have no remote
 * form on purpose: status and consent. The helper owns the run and the app
 * cannot ask what an unattached session is doing. A permission has a form with
 * three answers: once, deny, and a remember that stores exact user rules on the
 * daemon.
 *
 * Like `agentCommands.ts` it is dependency-injected and imports no Tauri API.
 * It does not retry and does not poll: a caller that loses its session says so
 * and reconnects once.
 */

import type { Invoke } from "../platform/invoke";
import type { Message } from "./session";

/** One host from the reader's SSH config. */
export interface RemoteHostInfo {
  readonly alias: string;
  readonly hostname: string | null;
  readonly user: string | null;
  readonly port: number;
}

/** A host block the reader adds from Hosts when it is not in SSH config. */
export interface RemoteHostInput {
  readonly alias: string;
  readonly hostname: string;
  readonly user: string | null;
  readonly port: number;
}

/** One entry in a remote folder. */
export interface RemoteFsEntry {
  readonly name: string;
  readonly kind: "file" | "dir" | "symlink" | "other";
}

/** One folder in a remote picker listing. */
export interface RemoteFsBrowseEntry {
  readonly name: string;
  readonly path: string;
}

/** One folder listing for the remote picker. */
export interface RemoteFsBrowse {
  /** The absolute folder this listing names. */
  readonly path: string;
  /** The parent folder, or null at the filesystem root. */
  readonly parent: string | null;
  /** The folders inside it. */
  readonly entries: RemoteFsBrowseEntry[];
  /** True when the daemon stopped at its entry cap. */
  readonly truncated: boolean;
  /** Whether this folder itself can be a project root. */
  readonly selectable: boolean;
  /** A policy refusal, or a warning label when a selectable folder is broad. */
  readonly reason: string | null;
}

/** What one connect opened. */
export interface RemoteStartInfo {
  readonly conversationId: string;
  readonly sessionId: string;
  readonly alias: string;
  readonly workspace: string;
  readonly installed: boolean;
}

/** Whether the daemon accepted a prompt. */
export interface RemotePromptInfo {
  readonly accepted: boolean;
}

/** Whether the daemon cancelled the current turn. */
export interface RemoteCancelInfo {
  readonly cancelled: boolean;
}

/** Whether the daemon acknowledged the stop before the entry was dropped. */
export interface RemoteStopInfo {
  readonly stopped: boolean;
}

/** What one shell prefix rule decides. */
export type RemoteRuleEffect = "allow" | "ask" | "deny";

/** One user shell rule on the remote host. */
export interface RemoteRuleView {
  readonly id: string;
  /** The argv prefix, joined by one space for display. */
  readonly pattern: string;
  readonly effect: RemoteRuleEffect;
  readonly note: string | null;
  readonly createdAt: string;
}

/** What one revoke left behind. */
export interface RemoteRuleRevocation {
  /** False for an unknown id or a built-in rule, which never changes. */
  readonly removed: boolean;
  readonly rules: RemoteRuleView[];
}

/** One earlier turn sent with a connect, so the new session has context. */
export interface RemoteHistoryMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

/** What one connect needs besides the conversation. */
export interface RemoteConnectOptions {
  /** The SSH alias this device saved for the project. */
  readonly alias: string;
  /** The absolute folder on that host, or omitted for the app-managed folder. */
  readonly workspace?: string;
  /** The proxy the remote helper reaches; omitted lets the shell resolve it. */
  readonly proxyUrl?: string;
  /** The model the composer names, as the local start takes it. */
  readonly model?: string;
  /** The effort tiers the catalog advertises for that model. */
  readonly reasoningEfforts?: readonly string[];
  /** Whether the selected model reasons at all. */
  readonly reasoning?: boolean;
  /** Earlier turns, oldest first; see [`remoteHistory`]. */
  readonly history?: readonly RemoteHistoryMessage[];
}

export interface AgentRemoteCommands {
  /** Every host this device's SSH config names. */
  hosts(): Promise<RemoteHostInfo[]>;
  /** Appends a host block to SSH config; absent on shells without SSH. */
  addHost?(input: RemoteHostInput): Promise<RemoteHostInfo>;
  /** Installs the remote helper and starts its daemon for one alias. */
  setupHost?(alias: string): Promise<void>;
  connect(conversationId: string, options: RemoteConnectOptions): Promise<RemoteStartInfo>;
  disconnect(conversationId: string): Promise<void>;
  fsList(conversationId: string, path: string): Promise<RemoteFsEntry[]>;
  /**
   * Lists the folders under one absolute host path, before a session exists.
   * An empty path starts at the account home. Optional so a build without the
   * browse command hides the picker instead of offering a dead control.
   */
  browse?(alias: string, path: string): Promise<RemoteFsBrowse>;
  prompt(conversationId: string, text: string): Promise<RemotePromptInfo>;
  cancel(conversationId: string): Promise<RemoteCancelInfo>;
  stop(conversationId: string): Promise<RemoteStopInfo>;
  /** Every user shell rule the host keeps. */
  rulesList(conversationId: string): Promise<RemoteRuleView[]>;
  /** Adds one command prefix rule and returns every user rule. */
  ruleAdd(
    conversationId: string,
    command: string,
    effect: RemoteRuleEffect
  ): Promise<RemoteRuleView[]>;
  /** Removes one user rule and returns what remains. */
  ruleRevoke(conversationId: string, id: string): Promise<RemoteRuleRevocation>;
  /**
   * Answers one shell confirmation the daemon is waiting for.
   *
   * False means the request already ended (timeout, cancel, or another answer);
   * the command does not run, and the caller does not retry. `remember` stores
   * the exact command as a user rule when the daemon offered one.
   */
  permissionReply(
    conversationId: string,
    requestId: string,
    approved: boolean,
    remember: boolean
  ): Promise<boolean>;
}

/** Fixed copy: each local check names the argument it refused. */
const MISSING_CONVERSATION = "The agent conversation is missing.";
const MISSING_ALIAS = "The remote host is missing.";
const EMPTY_PROMPT = "The message is empty.";
const MISSING_PATH = "The remote folder is missing.";
const INVALID_PATH = "The remote folder must be an absolute path.";
const MISSING_REQUEST = "The permission request is missing.";
const MISSING_RULE_COMMAND = "The rule command is missing.";
const MISSING_RULE_ID = "The rule id is missing.";
const INVALID_RULE_EFFECT = "The rule effect was not valid.";

/**
 * Fixed copy: a reply that is not the promised shape is a client failure.
 * Reading a default would show an idle session for one that is running, or
 * claim a prompt was accepted when the daemon said nothing.
 */
const INVALID_HOSTS_REPLY = "The remote host list was not valid.";
const INVALID_START_REPLY = "The remote session reply was not valid.";
const INVALID_FS_REPLY = "The remote folder listing was not valid.";
const INVALID_BROWSE_REPLY = "The remote folder browser reply was not valid.";
const INVALID_PROMPT_REPLY = "The remote prompt reply was not valid.";
const INVALID_CANCEL_REPLY = "The remote cancel reply was not valid.";
const INVALID_STOP_REPLY = "The remote stop reply was not valid.";
const INVALID_PERMISSION_REPLY = "The remote permission reply was not valid.";
const INVALID_RULES_REPLY = "The remote rule list was not valid.";
const INVALID_REVOKE_REPLY = "The remote rule revocation was not valid.";

/** The most turns and characters one connect may carry, matching the helper. */
export const REMOTE_HISTORY_MAX_MESSAGES = 200;
/** Bounds on strings a remote host returns, so one reply cannot freeze a view. */
const MAX_ALIAS_CHARS = 128;
const MAX_PATH_CHARS = 4096;
const MAX_NAME_CHARS = 255;
const MAX_RULE_CHARS = 4096;
const MAX_NOTE_CHARS = 1024;
const MAX_ID_CHARS = 64;
export const REMOTE_HISTORY_MAX_CHARS = 200_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A value that names something, or a refusal before any IPC call. */
function requireNonBlank(value: string, message: string): string {
  if (value.trim() === "") throw new Error(message);
  return value;
}

function isOptionalName(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value !== "");
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

/** A host: an alias, an optional user and hostname, and a port. */
function parseHost(value: unknown): RemoteHostInfo {
  if (!isRecord(value)) throw new Error(INVALID_HOSTS_REPLY);
  const { alias, hostname, user, port } = value;
  if (!isNonBlankString(alias)) throw new Error(INVALID_HOSTS_REPLY);
  if (!isOptionalName(hostname) || !isOptionalName(user)) {
    throw new Error(INVALID_HOSTS_REPLY);
  }
  if (typeof port !== "number" || !Number.isInteger(port) || port <= 0) {
    throw new Error(INVALID_HOSTS_REPLY);
  }
  return { alias, hostname, user, port };
}

function parseHosts(payload: unknown): RemoteHostInfo[] {
  if (!Array.isArray(payload)) throw new Error(INVALID_HOSTS_REPLY);
  return payload.map(parseHost);
}

/** An opened session: the ids, the alias and folder it runs in, and whether a helper was installed. */
function parseStart(payload: unknown): RemoteStartInfo {
  if (!isRecord(payload)) throw new Error(INVALID_START_REPLY);
  const { conversationId, sessionId, alias, workspace, installed } = payload;
  if (
    !isNonBlankString(conversationId) ||
    conversationId.length > MAX_ID_CHARS ||
    !isNonBlankString(sessionId) ||
    sessionId.length > MAX_ID_CHARS ||
    !isNonBlankString(alias) ||
    alias.length > MAX_ALIAS_CHARS ||
    !isNonBlankString(workspace) ||
    workspace.length > MAX_PATH_CHARS ||
    !isBoolean(installed)
  ) {
    throw new Error(INVALID_START_REPLY);
  }
  return { conversationId, sessionId, alias, workspace, installed };
}

const FS_KINDS: Readonly<Record<string, true>> = {
  file: true,
  dir: true,
  symlink: true,
  other: true
};

function parseFsEntry(value: unknown): RemoteFsEntry {
  if (!isRecord(value)) throw new Error(INVALID_FS_REPLY);
  const { name, kind } = value;
  if (!isNonBlankString(name) || name.length > MAX_NAME_CHARS) throw new Error(INVALID_FS_REPLY);
  if (typeof kind !== "string" || FS_KINDS[kind] !== true) throw new Error(INVALID_FS_REPLY);
  return { name, kind: kind as RemoteFsEntry["kind"] };
}

function parseFsList(payload: unknown): RemoteFsEntry[] {
  if (!Array.isArray(payload)) throw new Error(INVALID_FS_REPLY);
  return payload.map(parseFsEntry);
}

/** One folder entry: a display name and the absolute path it opens. */
function parseBrowseEntry(value: unknown): RemoteFsBrowseEntry {
  if (!isRecord(value)) throw new Error(INVALID_BROWSE_REPLY);
  const { name, path } = value;
  if (!isNonBlankString(name) || name.length > MAX_NAME_CHARS) {
    throw new Error(INVALID_BROWSE_REPLY);
  }
  if (!isNonBlankString(path) || path.length > MAX_PATH_CHARS || !path.startsWith("/")) {
    throw new Error(INVALID_BROWSE_REPLY);
  }
  return { name, path };
}

function parseBrowse(payload: unknown): RemoteFsBrowse {
  if (!isRecord(payload)) throw new Error(INVALID_BROWSE_REPLY);
  const { path, parent, entries, truncated } = payload;
  if (!isNonBlankString(path) || path.length > MAX_PATH_CHARS || !path.startsWith("/")) {
    throw new Error(INVALID_BROWSE_REPLY);
  }
  if (parent !== null && (!isNonBlankString(parent) || parent.length > MAX_PATH_CHARS)) {
    throw new Error(INVALID_BROWSE_REPLY);
  }
  if (!Array.isArray(entries) || entries.length > 500) throw new Error(INVALID_BROWSE_REPLY);
  if (typeof truncated !== "boolean") throw new Error(INVALID_BROWSE_REPLY);
  // Older daemons omit the two fields: treat every listed folder as selectable
  // and without a warning.
  const selectable = payload.selectable === undefined ? true : payload.selectable;
  if (typeof selectable !== "boolean") throw new Error(INVALID_BROWSE_REPLY);
  const reason = payload.reason ?? null;
  if (
    reason !== null &&
    (typeof reason !== "string" || reason.length === 0 || reason.length > 64)
  ) {
    throw new Error(INVALID_BROWSE_REPLY);
  }
  return {
    path,
    parent,
    entries: entries.map(parseBrowseEntry),
    truncated,
    selectable,
    reason
  };
}

function parsePrompt(payload: unknown): RemotePromptInfo {
  if (!isRecord(payload) || !isBoolean(payload.accepted)) {
    throw new Error(INVALID_PROMPT_REPLY);
  }
  return { accepted: payload.accepted };
}

function parseCancel(payload: unknown): RemoteCancelInfo {
  if (!isRecord(payload) || !isBoolean(payload.cancelled)) {
    throw new Error(INVALID_CANCEL_REPLY);
  }
  return { cancelled: payload.cancelled };
}

function parseStop(payload: unknown): RemoteStopInfo {
  if (!isRecord(payload) || !isBoolean(payload.stopped)) {
    throw new Error(INVALID_STOP_REPLY);
  }
  return { stopped: payload.stopped };
}

const RULE_EFFECTS: Readonly<Record<string, true>> = {
  allow: true,
  ask: true,
  deny: true
};

/** One user rule: the id, the argv prefix, and what it decides. */
function parseRule(value: unknown): RemoteRuleView {
  if (!isRecord(value)) throw new Error(INVALID_RULES_REPLY);
  const { id, pattern, effect, note, createdAt } = value;
  if (
    !isNonBlankString(id) ||
    id.length > MAX_ID_CHARS ||
    !isNonBlankString(pattern) ||
    pattern.length > MAX_RULE_CHARS ||
    !isNonBlankString(createdAt) ||
    createdAt.length > MAX_ID_CHARS
  ) {
    throw new Error(INVALID_RULES_REPLY);
  }
  if (typeof effect !== "string" || RULE_EFFECTS[effect] !== true) {
    throw new Error(INVALID_RULES_REPLY);
  }
  if (note !== null && (typeof note !== "string" || note.length > MAX_NOTE_CHARS)) {
    throw new Error(INVALID_RULES_REPLY);
  }
  return {
    id,
    pattern,
    effect: effect as RemoteRuleEffect,
    note,
    createdAt
  };
}

function parseRules(payload: unknown): RemoteRuleView[] {
  if (!Array.isArray(payload)) throw new Error(INVALID_RULES_REPLY);
  return payload.map(parseRule);
}

function parseRevocation(payload: unknown): RemoteRuleRevocation {
  if (!isRecord(payload) || !isBoolean(payload.removed)) {
    throw new Error(INVALID_REVOKE_REPLY);
  }
  return { removed: payload.removed, rules: parseRules(payload.rules) };
}

/** The connect arguments, with an omitted option left out rather than sent as undefined. */
function connectArgs(
  conversationId: string,
  options: RemoteConnectOptions
): Record<string, unknown> {
  const { alias, workspace, proxyUrl, model, reasoningEfforts, reasoning, history } = options;
  return {
    conversationId,
    alias: requireNonBlank(alias, MISSING_ALIAS),
    ...(workspace === undefined || workspace.trim() === "" ? {} : { workspace }),
    ...(proxyUrl === undefined ? {} : { proxyUrl }),
    ...(model === undefined ? {} : { model }),
    ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(history === undefined || history.length === 0 ? {} : { history })
  };
}

/**
 * The turns one remote session should start with: the stored transcript,
 * oldest first, without the prompt being sent now.
 *
 * A remote helper has no copy of this account's history, so the app seeds it
 * once per connect. The cap is the helper's own: over either limit, the oldest
 * complete turn is dropped until the rest fits. A turn is a question and its
 * reply, so trimming never leaves a reply with no question above it.
 */
export function remoteHistory(
  messages: readonly Message[],
  prompt: string
): RemoteHistoryMessage[] {
  const wanted = prompt.trim();
  const turns: RemoteHistoryMessage[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    // The stored type promises a complete row, but a partial write can still
    // reach a caller: a half-saved reply is not history another host should
    // continue from.
    const status: string = message.status;
    if (status !== "complete") continue;
    const text = message.text.trim();
    if (text === "") continue;
    turns.push({ role: message.role, text });
  }

  // The prompt is already a stored row when this runs. Sending it as history
  // too would ask the same question twice: once before the new reply, then
  // again as the prompt.
  const last = turns.at(-1);
  if (wanted !== "" && last?.role === "user" && last.text === wanted) turns.pop();

  while (trims(turns)) {
    const pair = turns[0]?.role === "user" && turns[1]?.role === "assistant" ? 2 : 1;
    turns.splice(0, pair);
  }
  return turns;
}

/**
 * Code points, not UTF-16 units. The helper counts `chars().count()`, so an
 * emoji is one character there and two in `String.length`; counting the same
 * way here keeps the two ends agreeing on which turn fits.
 */
function charCount(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    // A surrogate pair is one character there, so the low half is skipped.
    const code = text.codePointAt(index);
    if (code !== undefined && code > 0xffff) index += 1;
    count += 1;
  }
  return count;
}

function trims(turns: readonly RemoteHistoryMessage[]): boolean {
  if (turns.length > REMOTE_HISTORY_MAX_MESSAGES) return true;
  let chars = 0;
  for (const turn of turns) chars += charCount(turn.text);
  return chars > REMOTE_HISTORY_MAX_CHARS;
}

export function createAgentRemoteCommands(options: { invoke: Invoke }): AgentRemoteCommands {
  const { invoke } = options;

  return {
    async hosts() {
      return parseHosts(await invoke("agent_remote_hosts", {}));
    },

    async addHost(input) {
      return parseHost(
        await invoke("agent_remote_add_host", {
          alias: requireNonBlank(input.alias, MISSING_ALIAS),
          hostname: requireNonBlank(input.hostname, MISSING_ALIAS),
          user: input.user === null || input.user.trim() === "" ? null : input.user.trim(),
          port: input.port
        })
      );
    },

    async setupHost(alias) {
      await invoke("agent_remote_setup_host", { alias: requireNonBlank(alias, MISSING_ALIAS) });
    },

    async connect(conversationId, options) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      return parseStart(await invoke("agent_remote_connect", connectArgs(conversationId, options)));
    },

    async disconnect(conversationId) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      await invoke("agent_remote_disconnect", { conversationId });
    },

    async fsList(conversationId, path) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      requireNonBlank(path, MISSING_PATH);
      return parseFsList(await invoke("agent_remote_fs_list", { conversationId, path }));
    },

    async browse(alias, path) {
      requireNonBlank(alias, MISSING_ALIAS);
      if (path !== "" && !path.startsWith("/")) throw new Error(INVALID_PATH);
      return parseBrowse(await invoke("agent_remote_browse", { alias, path }));
    },

    async prompt(conversationId, text) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      requireNonBlank(text, EMPTY_PROMPT);
      return parsePrompt(await invoke("agent_remote_prompt", { conversationId, text }));
    },

    async cancel(conversationId) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      return parseCancel(await invoke("agent_remote_cancel", { conversationId }));
    },

    async stop(conversationId) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      return parseStop(await invoke("agent_remote_stop", { conversationId }));
    },

    async rulesList(conversationId) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      const payload = await invoke("agent_remote_rules", { conversationId });
      return parseRules(payload);
    },

    async ruleAdd(conversationId, command, effect) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      requireNonBlank(command, MISSING_RULE_COMMAND);
      if (RULE_EFFECTS[effect] !== true) throw new Error(INVALID_RULE_EFFECT);
      const payload = await invoke("agent_remote_rule_add", {
        conversationId,
        command,
        effect
      });
      return parseRules(payload);
    },

    async ruleRevoke(conversationId, id) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      requireNonBlank(id, MISSING_RULE_ID);
      return parseRevocation(await invoke("agent_remote_rule_revoke", { conversationId, id }));
    },

    async permissionReply(conversationId, requestId, approved, remember) {
      requireNonBlank(conversationId, MISSING_CONVERSATION);
      requireNonBlank(requestId, MISSING_REQUEST);
      const resolved = await invoke("agent_remote_permission_reply", {
        conversationId,
        requestId,
        approved,
        remember
      });
      if (typeof resolved !== "boolean") throw new Error(INVALID_PERMISSION_REPLY);
      return resolved;
    }
  };
}
