/**
 * The webview end of `agent://notice`.
 *
 * A notice is transient, not a transcript row: the runtime sends one when a
 * capability is unavailable, such as sandboxed bash staying off after the
 * reader asked for it. The banner shows the newest notice for this
 * conversation and the reader dismisses it; a reload is not owed it.
 *
 * Native only, like every other agent channel: off a Tauri shell the hook
 * returns before it subscribes.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { tauriAgentEventSource, type AgentEventSource } from "./useAgentHistory";

export const AGENT_NOTICE_CHANNEL = "agent://notice";

export type AgentNoticeLevel = "info" | "warning" | "error";

export interface AgentNotice {
  readonly conversationId: string;
  readonly message: string;
  readonly level: AgentNoticeLevel;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function noticeLevel(value: unknown): AgentNoticeLevel | null {
  return value === "info" || value === "warning" || value === "error" ? value : null;
}

/** One `agent://notice` payload, or null when it is not the promised shape. */
export function parseAgentNotice(payload: unknown): AgentNotice | null {
  if (!isRecord(payload)) return null;
  const conversationId = requiredString(payload.conversationId);
  const message = requiredString(payload.message);
  const level = noticeLevel(payload.level);
  if (conversationId === null || message === null || level === null) return null;
  return { conversationId, message, level };
}

/**
 * Subscribes to notices for one conversation. A newer notice replaces an older
 * one, so a burst of warnings cannot stack into a wall of banners.
 */
export function useAgentNotice(options: {
  conversationId: string | null;
  native: boolean;
  source?: AgentEventSource;
}): { notice: AgentNotice | null; dismiss: () => void } {
  const { conversationId, native, source } = options;
  const [slot, setSlot] = useState<{
    conversationId: string;
    notice: AgentNotice;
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
      .listen(AGENT_NOTICE_CHANNEL, (payload) => {
        if (cancelled) return;
        const notice = parseAgentNotice(payload);
        if (notice === null || notice.conversationId !== current.current) return;
        setSlot({ conversationId: notice.conversationId, notice });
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

  const notice =
    native && conversationId !== null && slot?.conversationId === conversationId
      ? slot.notice
      : null;

  return { notice, dismiss };
}
