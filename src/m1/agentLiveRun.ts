/**
 * The transient state of one live agent turn.
 *
 * This is the only place a turn's in-flight text, its pending permission and
 * its error live. Anything that must survive a reload is a row: a completed
 * assistant message and a tool card reach Evolu through `useAgentHistory`, and
 * the tool events are parsed here only so the event union matches the channels.
 *
 * Three decisions shape it:
 *
 * - Native shells only. The channels exist only where the Rust agent runs, so
 *   the hook returns before it subscribes in the browser.
 * - One conversation. The reducer is per turn, so the hook drops every event
 *   that names another conversation before it reaches the reducer.
 * - One session. A start that changes the model ends the live session and
 *   builds another, and the ended run's last events can arrive after the
 *   replacement was prompted. The hook watches the session a start reported and
 *   ignores a settle that names any other, so an aborted reply cannot close the
 *   turn that replaced it.
 * - Settled keeps the text. The final frame does not clear `liveText`, so the
 *   reply does not flash empty before Evolu's row for it lands.
 * - One optional observer. A caller may receive the events this turn accepted,
 *   which is how a hands-free turn speaks a reply it never streamed itself.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AGENT_MESSAGE_CHANNEL, AGENT_TOOL_CHANNEL, agentMessageRowId } from "./evoluAgent";
import { ToolCallStatus, type AgentToolStatus } from "./evoluSchema";
import type { ThinkingPart } from "./messageThinking";
import {
  parseAgentMessagePayload,
  parseAgentToolPayload,
  tauriAgentEventSource,
  type AgentEventSource
} from "./useAgentHistory";

const DELTA_CHANNEL = "agent://delta";
const THINKING_CHANNEL = "agent://thinking";
const PERMISSION_CHANNEL = "agent://permission";
const SETTLED_CHANNEL = "agent://settled";
const ERROR_CHANNEL = "agent://error";

/** Every channel a live turn listens to, in the order the hook attaches them. */
const RUN_CHANNELS = [
  DELTA_CHANNEL,
  THINKING_CHANNEL,
  AGENT_MESSAGE_CHANNEL,
  AGENT_TOOL_CHANNEL,
  PERMISSION_CHANNEL,
  SETTLED_CHANNEL,
  ERROR_CHANNEL
] as const;

export type AgentRunEvent =
  | { kind: "delta"; conversationId: string; text: string }
  | {
      kind: "thinking";
      conversationId: string;
      index: number;
      phase: "start" | "delta" | "end";
      text: string;
    }
  | {
      kind: "message";
      conversationId: string;
      messageId: string;
      role: string;
      text: string;
      createdAt: string;
      thinking?: readonly ThinkingPart[];
    }
  | {
      kind: "tool";
      conversationId: string;
      toolCallId: string;
      messageId: string | null;
      name: string;
      status: AgentToolStatus;
      input: unknown;
      output: unknown;
      startedAt: string;
    }
  | {
      kind: "permission";
      conversationId: string;
      requestId: string;
      toolName: string;
      summary: string;
      timeoutMs: number;
      /** True only when this exact name is a device tool the answer can keep. */
      deviceTool: boolean;
      /** True when the request can be kept: a device tool or a shell rule. */
      canRemember: boolean;
      /** True when the card came from a remote host. */
      remote: boolean;
      /** The host the card came from, when it is remote. */
      remoteAlias?: string;
    }
  | { kind: "settled"; conversationId: string; sessionId: string; aborted: boolean }
  | { kind: "error"; conversationId: string; sessionId: string; code: string; message: string };

export interface PendingPermission {
  readonly requestId: string;
  readonly toolName: string;
  readonly summary: string;
  /** Epoch ms when the request expires. */
  readonly expiresAt: number;
  /** True only when the device can keep this answer for the exact tool. */
  readonly deviceTool: boolean;
  /** True when this answer can be kept at all, local or remote. */
  readonly canRemember: boolean;
  /** True when the card came from a remote host, not this device. */
  readonly remote: boolean;
  /** The host the card came from, when it is remote. */
  readonly remoteAlias?: string;
}

export interface AgentLiveRunState {
  readonly liveText: string;
  /**
   * Reasoning streamed for this turn, one entry per stretch. It survives the
   * settle so a finished thought keeps its block until the stored row lands.
   */
  readonly thinking: readonly ThinkingPart[];
  /**
   * The stored row the reply will become, not the Pi message id it arrived
   * under. The transcript and the tool cards both name the row, so `M1Chat`
   * compares this with Evolu's ids directly.
   */
  readonly activeMessageId: string | null;
  readonly permission: PendingPermission | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly settled: boolean;
  readonly aborted: boolean;
}

export const EMPTY_AGENT_RUN: AgentLiveRunState = {
  liveText: "",
  thinking: [],
  activeMessageId: null,
  permission: null,
  error: null,
  settled: false,
  aborted: false
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A string that can name a conversation, a request or a code, or null. */
function requiredString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * One `agent://delta` payload, or null. An empty text is a valid frame that
 * adds nothing, so it is kept and the reducer leaves the state as it was.
 */
function parseDelta(payload: unknown): AgentRunEvent | null {
  if (!isRecord(payload)) return null;
  const conversationId = requiredString(payload.conversationId);
  if (conversationId === null || typeof payload.text !== "string") return null;
  return { kind: "delta", conversationId, text: payload.text };
}

/**
 * One `agent://thinking` frame. `phase` decides whether this starts a new
 * stretch, adds to the open one, or closes it. A blank delta adds nothing and
 * is dropped here; start and end frames carry no text.
 */
function parseThinking(payload: unknown): AgentRunEvent | null {
  if (!isRecord(payload)) return null;
  const conversationId = requiredString(payload.conversationId);
  if (conversationId === null) return null;
  if (typeof payload.index !== "number" || !Number.isInteger(payload.index)) return null;
  if (payload.index < 0) return null;
  const phase = payload.phase;
  if (phase !== "start" && phase !== "delta" && phase !== "end") return null;
  if (typeof payload.text !== "string") return null;
  return { kind: "thinking", conversationId, index: payload.index, phase, text: payload.text };
}

/**
 * One `agent://message` payload. The shape check is the history bridge's, so
 * the live and the stored view of a turn refuse the same payloads.
 */
function parseMessage(payload: unknown): AgentRunEvent | null {
  const event = parseAgentMessagePayload(payload);
  if (event === null) return null;
  return {
    kind: "message",
    conversationId: event.conversationId,
    messageId: event.messageId,
    role: event.role,
    text: event.text,
    createdAt: event.createdAt,
    ...(event.thinking === undefined ? {} : { thinking: event.thinking })
  };
}

/**
 * One `agent://tool` payload. The bridge's parser leaves `status` as a cast, so
 * the union check happens here: a status the schema does not list is refused.
 */
function parseTool(payload: unknown): AgentRunEvent | null {
  const event = parseAgentToolPayload(payload);
  if (event === null || !ToolCallStatus.is(event.status)) return null;
  return {
    kind: "tool",
    conversationId: event.conversationId,
    toolCallId: event.toolCallId,
    messageId: event.messageId,
    name: event.name,
    status: event.status,
    input: event.input,
    output: event.output,
    startedAt: event.startedAt
  };
}

/**
 * One `agent://permission` payload. The runtime waits on one request per
 * conversation, and `timeoutMs` must be a positive finite duration: anything
 * else would produce a countdown that never ends or ends at once. `deviceTool`
 * must be an explicit boolean, like `aborted`: a missing flag would let the
 * card offer a device answer the runtime never keeps.
 */
function parsePermission(payload: unknown): AgentRunEvent | null {
  if (!isRecord(payload)) return null;
  const conversationId = requiredString(payload.conversationId);
  const requestId = requiredString(payload.requestId);
  const toolName = requiredString(payload.toolName);
  const summary = requiredString(payload.summary);
  if (conversationId === null || requestId === null || toolName === null || summary === null) {
    return null;
  }
  const timeoutMs = payload.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
  if (typeof payload.deviceTool !== "boolean") return null;
  // Older payloads carry no canRemember; the flag is only ever widened when a
  // daemon says so, never inferred from the tool name.
  if (payload.canRemember !== undefined && typeof payload.canRemember !== "boolean") return null;
  const remoteAlias = payload.remoteAlias;
  if (remoteAlias !== undefined && (typeof remoteAlias !== "string" || remoteAlias.length > 128)) {
    return null;
  }
  return {
    kind: "permission",
    conversationId,
    requestId,
    toolName,
    summary,
    timeoutMs,
    deviceTool: payload.deviceTool,
    canRemember: payload.canRemember === true,
    remote: remoteAlias !== undefined,
    ...(remoteAlias === undefined ? {} : { remoteAlias })
  };
}

/**
 * One `agent://settled` payload. `aborted` must be a boolean, not a missing
 * flag, and `sessionId` names the session that ended: a start that replaced one
 * emits its own id, so the settle of the session it replaced is told apart.
 */
function parseSettled(payload: unknown): AgentRunEvent | null {
  if (!isRecord(payload)) return null;
  const conversationId = requiredString(payload.conversationId);
  const sessionId = requiredString(payload.sessionId);
  if (conversationId === null || sessionId === null) return null;
  if (typeof payload.aborted !== "boolean") return null;
  return { kind: "settled", conversationId, sessionId, aborted: payload.aborted };
}

/**
 * One `agent://error` payload. A blank code or message would render an empty
 * error, and a failure that names no session cannot be told from the one an
 * aborted run leaves behind, so neither is a run event.
 */
function parseError(payload: unknown): AgentRunEvent | null {
  if (!isRecord(payload)) return null;
  const conversationId = requiredString(payload.conversationId);
  const sessionId = requiredString(payload.sessionId);
  const code = requiredString(payload.code);
  const message = requiredString(payload.message);
  if (conversationId === null || sessionId === null || code === null || message === null) {
    return null;
  }
  return { kind: "error", conversationId, sessionId, code, message };
}

/**
 * Turns one channel payload into a run event, or null when the channel is not
 * a run channel or the payload is not the shape the runtime promises.
 */
export function parseAgentRunEvent(channel: string, payload: unknown): AgentRunEvent | null {
  switch (channel) {
    case DELTA_CHANNEL:
      return parseDelta(payload);
    case THINKING_CHANNEL:
      return parseThinking(payload);
    case AGENT_MESSAGE_CHANNEL:
      return parseMessage(payload);
    case AGENT_TOOL_CHANNEL:
      return parseTool(payload);
    case PERMISSION_CHANNEL:
      return parsePermission(payload);
    case SETTLED_CHANNEL:
      return parseSettled(payload);
    case ERROR_CHANNEL:
      return parseError(payload);
    default:
      return null;
  }
}

/** Closes the open stretch, if any, at the moment the run ended. */
function closeThinking(
  thinking: readonly ThinkingPart[],
  now: number
): readonly ThinkingPart[] {
  const last = thinking[thinking.length - 1];
  if (last === undefined || last.endedAt !== null) return thinking;
  return [
    ...thinking.slice(0, -1),
    { ...last, endedAt: new Date(now).toISOString() }
  ];
}

/**
 * Applies one event to a turn's state. Every event that changes nothing
 * returns the same object, so a caller can tell an ignored event by identity.
 */
export function reduceAgentRun(
  state: AgentLiveRunState,
  event: AgentRunEvent,
  now: number
): AgentLiveRunState {
  switch (event.kind) {
    case "delta":
      if (event.text === "") return state;
      return { ...state, liveText: state.liveText + event.text };
    case "thinking": {
      if (event.phase === "start") {
        return {
          ...state,
          thinking: [
            ...state.thinking,
            { text: "", startedAt: new Date(now).toISOString(), endedAt: null }
          ]
        };
      }
      if (event.phase === "delta") {
        if (event.text === "") return state;
        const last = state.thinking[state.thinking.length - 1];
        if (last === undefined || last.endedAt !== null) {
          return {
            ...state,
            thinking: [
              ...state.thinking,
              {
                text: event.text,
                startedAt: new Date(now).toISOString(),
                endedAt: null
              }
            ]
          };
        }
        return {
          ...state,
          thinking: [
            ...state.thinking.slice(0, -1),
            { ...last, text: last.text + event.text }
          ]
        };
      }
      // An end frame closes the latest open stretch. One that has no open
      // stretch (a duplicate or a late frame) changes nothing.
      const last = state.thinking[state.thinking.length - 1];
      if (last === undefined || last.endedAt !== null) return state;
      return {
        ...state,
        thinking: [
          ...state.thinking.slice(0, -1),
          { ...last, endedAt: new Date(now).toISOString() }
        ]
      };
    }
    case "message":
      // A user turn is already in the transcript: the composer stored it, and
      // showing it again here would read as a second copy.
      if (event.role !== "assistant") return state;
      return {
        ...state,
        liveText: event.text,
        // The row id the writer stores is derived from the two ids, so the turn
        // holds that derivation rather than the raw Pi id. Comparing the raw id
        // with Evolu's rows never matches, and the live copy then paints on top
        // of the stored reply until the hand-off removes it.
        activeMessageId: agentMessageRowId(event.conversationId, event.messageId),
        // The payload's parts are the authoritative record; the streamed copy
        // is a fallback for a runtime that did not send them.
        thinking: event.thinking ?? state.thinking,
        error: null
      };
    case "tool":
      // Evolu stores tool cards, so the live turn has nothing to hold for them.
      return state;
    case "permission":
      // Rust waits on one permission at a time, so a newer request replaces
      // an older one rather than queueing behind it.
      return {
        ...state,
        permission: {
          requestId: event.requestId,
          toolName: event.toolName,
          summary: event.summary,
          expiresAt: now + event.timeoutMs,
          deviceTool: event.deviceTool,
          canRemember: event.canRemember,
          remote: event.remote,
          ...(event.remoteAlias === undefined ? {} : { remoteAlias: event.remoteAlias })
        }
      };
    case "settled":
      return {
        ...state,
        settled: true,
        aborted: event.aborted,
        thinking: closeThinking(state.thinking, now),
        permission: null
      };
    case "error":
      // `liveText` is kept: a failed turn can still show what it had produced.
      return {
        ...state,
        thinking: closeThinking(state.thinking, now),
        error: { code: event.code, message: event.message },
        permission: null
      };
  }
}

/**
 * The turn a hook is showing and the conversation it belongs to. Keeping the
 * conversation next to the state means a switch never shows the previous
 * conversation's text for one render before the effect clears it.
 */
interface LiveRunSlot {
  readonly conversationId: string | null;
  readonly state: AgentLiveRunState;
}

const IDLE_SLOT: LiveRunSlot = { conversationId: null, state: EMPTY_AGENT_RUN };

/**
 * Subscribes to the live turn channels of one conversation.
 *
 * Off a native shell, or with no conversation, it returns the empty state and
 * does not subscribe. A change of conversation, source or platform detaches the old
 * listeners before the next pair attaches, and a late listener that resolves
 * after cleanup is detached at once.
 *
 * `watchSession` binds the turn to the session a start reported. An end or a
 * failure that names another session is dropped: it is the aborted run of the
 * session the start replaced, and taking it for this turn's would end the
 * reply before it streamed. Before any start has reported one, nothing is known
 * to ignore.
 *
 * The permission countdown is not timed here: the UI derives it from
 * `expiresAt`, so the hook needs no interval.
 */
export function useAgentLiveRun(options: {
  conversationId: string | null;
  native: boolean;
  source?: AgentEventSource;
  now?: () => number;
  /**
   * Every event this turn accepted, after the hook's own filters: never
   * another conversation's, and only when it changed the state. This is a
   * viewer, not a second reducer, and a throw from it cannot stop the turn.
   */
  onEvent?: (event: AgentRunEvent) => void;
}): AgentLiveRunState & { reset(): void; watchSession(sessionId: string | null): void } {
  const { conversationId, native, source, now } = options;
  const [slot, setSlot] = useState<LiveRunSlot>(IDLE_SLOT);
  // Read by the listeners, which run outside render. A changed callback is
  // picked up on the next render without resubscribing every channel.
  const tap = useRef(options.onEvent);
  tap.current = options.onEvent;
  // Read by the listeners, which run outside render. Kept in step with the
  // state so an ignored event can be dropped before any `setState` call: React
  // still re-renders once for a no-op updater after a commit.
  const slotRef = useRef(IDLE_SLOT);
  // The session this turn is watching, or null before a start has named one.
  // Written imperatively by `watchSession`, never through state: the start
  // returns the new id and the next prompt is sent in the same continuation, so
  // a render must not stand between them.
  const watched = useRef<string | null>(null);
  // A ref, not a dependency: an inline `now` changes identity on every render,
  // and resubscribing each time would detach listeners mid-turn.
  const clock = useRef(now ?? Date.now);

  const commit = useCallback((next: LiveRunSlot) => {
    slotRef.current = next;
    setSlot(next);
  }, []);

  useEffect(() => {
    clock.current = now ?? Date.now;
  }, [now]);

  useEffect(() => {
    if (!native || conversationId === null) return;

    let cancelled = false;
    const detach: Array<() => void> = [];
    const listener = source ?? tauriAgentEventSource();

    // A new subscription starts from nothing, so the previous conversation's
    // text cannot carry into this one, and it watches no session yet: the next
    // start is what names one.
    watched.current = null;
    commit({ conversationId, state: EMPTY_AGENT_RUN });

    function apply(event: AgentRunEvent): void {
      if (cancelled || event.conversationId !== conversationId) return;
      // An end or a failure from the session a start replaced is not this
      // turn's news. It is the aborted run unwinding, and taking it would
      // close the reply the replacement is streaming and overwrite the note
      // that says why. A failure this run raises itself — the empty reply said
      // at its own settle — names the session being watched, so it is kept.
      if (
        (event.kind === "settled" || event.kind === "error") &&
        watched.current !== null &&
        event.sessionId !== watched.current
      ) {
        return;
      }
      const previous = slotRef.current;
      const next = reduceAgentRun(previous.state, event, clock.current());
      if (next === previous.state) return;
      commit({ conversationId, state: next });
      // After the commit, so the screen already holds the text the observer is
      // handed. The observer is a voice port, and a port that throws must not
      // take the transcript down with it.
      try {
        tap.current?.(event);
      } catch {
        // Nothing to report: the turn itself is unaffected.
      }
    }

    async function attach(): Promise<void> {
      // Sequential, so the detach list is complete when a failure is caught.
      for (const channel of RUN_CHANNELS) {
        const unsubscribe = await listener.listen(channel, (payload) => {
          if (cancelled) return;
          const event = parseAgentRunEvent(channel, payload);
          if (event !== null) apply(event);
        });
        if (cancelled) {
          unsubscribe();
          return;
        }
        detach.push(unsubscribe);
      }
    }

    // No channels on this host: the hook stays quiet rather than surfacing the
    // failure. A half-attached set is detached, never left to show one channel
    // without the others.
    attach().catch(() => {
      for (const unsubscribe of detach.splice(0)) unsubscribe();
    });

    return () => {
      cancelled = true;
      for (const unsubscribe of detach.splice(0)) unsubscribe();
    };
  }, [native, conversationId, source, commit]);

  const reset = useCallback(() => {
    const previous = slotRef.current;
    if (previous.state === EMPTY_AGENT_RUN) return;
    commit({ conversationId: previous.conversationId, state: EMPTY_AGENT_RUN });
  }, [commit]);

  /**
   * Bind the turn to the session a start reported. Called with the new id
   * before the reply is prompted, so the settle of the session that start ended
   * is already known not to belong here.
   */
  const watchSession = useCallback((sessionId: string | null) => {
    watched.current = sessionId;
  }, []);

  const current =
    native && conversationId !== null && slot.conversationId === conversationId
      ? slot.state
      : EMPTY_AGENT_RUN;

  // Memoised on the state, so the returned object keeps its identity across a
  // render that changed nothing.
  return useMemo(() => ({ ...current, reset, watchSession }), [current, reset, watchSession]);
}
