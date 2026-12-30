/**
 * The webview end of `agent://receipt`.
 *
 * Every local bash call emits one receipt: a rule allow or denial, an approved
 * or rejected approval, a timeout, a cancellation, or a failure before the
 * command started. The row shows the newest receipt for this conversation and
 * the reader dismisses it; it is a notice, not a transcript row.
 *
 * Native only, like every other agent channel: off a Tauri shell the hook
 * returns before it subscribes.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { tauriAgentEventSource, type AgentEventSource } from "./useAgentHistory";

export const AGENT_RECEIPT_CHANNEL = "agent://receipt";

export const RECEIPT_DECISIONS = [
  "allow",
  "modeApproved",
  "askApproved",
  "askRejected",
  "denied",
  "error"
] as const;

export type ReceiptDecision = (typeof RECEIPT_DECISIONS)[number];

/** One shell receipt, tagged with the conversation it belongs to. */
export interface ShellReceipt {
  readonly conversationId: string;
  readonly command: string;
  readonly cwd: string;
  readonly decision: ReceiptDecision;
  readonly matchedRule: string | null;
  /** `seatbelt`, `bwrap`, `landlock`, or `none`. */
  readonly sandboxKind: string;
  readonly filesystemOnly: boolean;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly cancelled: boolean;
  /** The remote host that ran it, when the call did not run on this device. */
  readonly remoteAlias?: string;
}

/** Bounds on what the row will accept, so a malformed or hostile payload
 * cannot push an unbounded string into the render tree. */
const MAX_COMMAND_CHARS = 4096;
const MAX_PATH_CHARS = 4096;
const MAX_LABEL_CHARS = 256;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() !== "" && value.length <= max ? value : null;
}

function optionalString(value: unknown, max: number): string | null | undefined {
  if (value === null) return null;
  return requiredString(value, max) ?? undefined;
}

function requiredBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function nonNegative(value: unknown, integer: boolean): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return integer && !Number.isInteger(value) ? null : value;
}

function optionalExitCode(value: unknown): number | null | undefined {
  if (value === null) return null;
  return nonNegative(value, true) ?? undefined;
}

function receiptDecision(value: unknown): ReceiptDecision | null {
  return typeof value === "string" && (RECEIPT_DECISIONS as readonly string[]).includes(value)
    ? (value as ReceiptDecision)
    : null;
}

/** One `agent://receipt` payload, or null when it is not the promised shape. */
export function parseAgentReceipt(payload: unknown): ShellReceipt | null {
  if (!isRecord(payload)) return null;
  const conversationId = requiredString(payload.conversationId, MAX_LABEL_CHARS);
  const raw = payload.receipt;
  if (conversationId === null || !isRecord(raw)) return null;

  const command = requiredString(raw.command, MAX_COMMAND_CHARS);
  const cwd = requiredString(raw.cwd, MAX_PATH_CHARS);
  const decision = receiptDecision(raw.decision);
  const matchedRule = optionalString(raw.matchedRule, MAX_LABEL_CHARS);
  const sandboxKind = requiredString(raw.sandboxKind, MAX_LABEL_CHARS);
  const filesystemOnly = requiredBoolean(raw.filesystemOnly);
  const exitCode = optionalExitCode(raw.exitCode);
  const durationMs = nonNegative(raw.durationMs, false);
  const truncated = requiredBoolean(raw.truncated);
  const cancelled = requiredBoolean(raw.cancelled);
  const remoteAlias = payload.remoteAlias;
  if (
    remoteAlias !== undefined &&
    (typeof remoteAlias !== "string" || remoteAlias.trim() === "" || remoteAlias.length > 128)
  ) {
    return null;
  }

  if (
    command === null ||
    cwd === null ||
    decision === null ||
    matchedRule === undefined ||
    sandboxKind === null ||
    filesystemOnly === null ||
    exitCode === undefined ||
    durationMs === null ||
    truncated === null ||
    cancelled === null
  ) {
    return null;
  }

  return {
    conversationId,
    command,
    cwd,
    decision,
    matchedRule,
    sandboxKind,
    filesystemOnly,
    exitCode,
    durationMs,
    truncated,
    cancelled,
    ...(remoteAlias === undefined ? {} : { remoteAlias })
  };
}

/**
 * Subscribes to receipts for one conversation. A newer receipt replaces an
 * older one, so a burst of commands cannot stack into a wall of rows.
 */
export function useAgentReceipts(options: {
  conversationId: string | null;
  native: boolean;
  source?: AgentEventSource;
}): { receipt: ShellReceipt | null; dismiss: () => void } {
  const { conversationId, native, source } = options;
  const [slot, setSlot] = useState<{
    conversationId: string;
    receipt: ShellReceipt;
  } | null>(null);
  // Read by the listener, which runs outside render. A changed conversation
  // must be compared against without resubscribing on every render.
  const current = useRef(conversationId);
  current.current = conversationId;

  useEffect(() => {
    if (!native || conversationId === null) return;
    let cancelled = false;
    let detach: (() => void) | null = null;
    const listener = source ?? tauriAgentEventSource();

    listener
      .listen(AGENT_RECEIPT_CHANNEL, (payload) => {
        if (cancelled) return;
        const receipt = parseAgentReceipt(payload);
        if (receipt === null || receipt.conversationId !== current.current) return;
        setSlot({ conversationId: receipt.conversationId, receipt });
      })
      .then((unsubscribe) => {
        if (cancelled) unsubscribe();
        else detach = unsubscribe;
      })
      .catch(() => {
        // No channels on this host: stay quiet rather than surface a failure.
      });

    return () => {
      cancelled = true;
      detach?.();
    };
  }, [native, conversationId, source]);

  const dismiss = useCallback(() => setSlot(null), []);

  const receipt =
    native && conversationId !== null && slot?.conversationId === conversationId
      ? slot.receipt
      : null;

  return { receipt, dismiss };
}
