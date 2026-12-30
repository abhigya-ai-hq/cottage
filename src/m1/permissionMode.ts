/**
 * The composer's approval mode and live capability ports.
 *
 * An approval mode is a per-conversation, local-chat policy: the OS sandbox,
 * workspace boundary, and deny rules stay in force in every mode. These types
 * and ports are shared by the chat, the composer, the permission picker, and
 * the settings page so there is one owner for each state.
 */

import type { AgentCommands } from "./agentCommands";

export const PERMISSION_MODES = ["ask", "auto", "full"] as const;

export type PermissionMode = (typeof PERMISSION_MODES)[number];

const MODE_SET = new Set<string>(PERMISSION_MODES);

/** Parses a mode reply; anything else is refused rather than defaulted. */
export function parsePermissionMode(value: unknown): PermissionMode | null {
  return typeof value === "string" && MODE_SET.has(value) ? (value as PermissionMode) : null;
}

/** The short label on the composer pill and the picker options. */
export const PERMISSION_MODE_LABELS: Record<PermissionMode, string> = {
  ask: "Ask",
  auto: "Auto",
  full: "Full"
};

/** The exact one-line descriptions of the three modes. */
export const PERMISSION_MODE_DESCRIPTIONS: Record<PermissionMode, string> = {
  ask: "Ask before edits and commands",
  auto: "Run sandboxed actions; ask for the rest",
  full: "No prompts; sandbox and folder limits apply"
};

export const PERMISSION_MODE_OPTIONS: ReadonlyArray<{
  readonly value: PermissionMode;
  readonly label: string;
  readonly description: string;
}> = PERMISSION_MODES.map((value) => ({
  value,
  label: PERMISSION_MODE_LABELS[value],
  description: PERMISSION_MODE_DESCRIPTIONS[value]
}));

/**
 * The per-conversation approval mode, as the composer reads and writes it.
 * Only local chats use this port; remote sessions keep their own rules.
 */
export interface PermissionModePort {
  get(conversationId: string): Promise<PermissionMode>;
  set(conversationId: string, mode: PermissionMode): Promise<PermissionMode>;
}

/**
 * The persisted "run shell commands on this device" setting, as the composer
 * popover reads and writes it. Off by default; the desktop agent owns the file.
 */
export interface LocalBashPort {
  /** Whether this device is set to run sandboxed shell commands. */
  get(): Promise<boolean>;
  /** Persist the choice; resolves with the value that was stored. */
  set(enabled: boolean): Promise<boolean>;
}

/**
 * The persisted opt-in web search setting, as the composer globe reads and
 * writes it. Off by default: turning it on lets the agent send queries and page
 * addresses through Kagi outside the sealed service.
 */
export interface WebSearchPort {
  /** Whether this device is set to allow web search and page reading. */
  get(): Promise<boolean>;
  /** Persist the choice; resolves with the value that was stored. */
  set(enabled: boolean): Promise<boolean>;
}

/** The permission-mode port, built only when the shell exposes both commands. */
export function permissionModePort(
  commands: AgentCommands | undefined
): PermissionModePort | undefined {
  if (commands === undefined) return undefined;
  const { permissionModeGet, permissionModeSet } = commands;
  if (permissionModeGet === undefined || permissionModeSet === undefined) return undefined;
  return {
    get: (conversationId) => permissionModeGet(conversationId),
    set: (conversationId, mode) => permissionModeSet(conversationId, mode)
  };
}

/** The shell port, built only when the desktop commands exist. */
export function localBashPort(commands: AgentCommands | undefined): LocalBashPort | undefined {
  if (commands === undefined) return undefined;
  const { localBashGet, localBashSet } = commands;
  if (localBashGet === undefined || localBashSet === undefined) return undefined;
  return {
    get: () => localBashGet(),
    set: (enabled) => localBashSet(enabled)
  };
}

/** The web search port, built only when the agent commands expose it. */
export function webSearchPort(commands: AgentCommands | undefined): WebSearchPort | undefined {
  if (commands === undefined) return undefined;
  const { webSearchGet, webSearchSet } = commands;
  if (webSearchGet === undefined || webSearchSet === undefined) return undefined;
  return {
    get: () => webSearchGet(),
    set: (enabled) => webSearchSet(enabled)
  };
}
