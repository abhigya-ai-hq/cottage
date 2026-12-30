/**
 * The webview end of the agent's two history channels.
 *
 * Rust streams a completed assistant message on `agent://message` and every
 * tool-card state on `agent://tool`. This module is the only subscriber: it
 * parses each payload, drops anything that is not the shape the runtime
 * promises, and hands the rest to `createEvoluAgentWriter`, which owns the row
 * mapping.
 *
 * Three decisions shape it:
 *
 * - Native only. The channels exist in every Tauri shell, desktop and mobile,
 *   so the hook returns before it touches `@tauri-apps/api/event` on web.
 * - Assistant text only. The chat send path already stores the user turn under
 *   a random row id, and the writer derives its ids from the event, so
 *   mirroring the same user turn would store a second row. The bridge therefore
 *   drops every message whose role is not `assistant`.
 *   A future direct `agent_prompt` path that bypasses the chat composer must
 *   store its own user row: otherwise the transcript shows the assistant reply
 *   with no turn above it.
 * - No listener of our own. A subscription is the Tauri event API on this app's
 *   own window; nothing here opens a server, a port, or a proxy.
 *
 * Validation stops at shape and type, including the exact timestamp form the
 * runtime serialises. The writer still owns the Evolu-level checks — id syntax
 * and the tool-status union — so a value the schema refuses is rejected at the
 * write boundary instead of being duplicated here.
 *
 * A refused write leaves history unchanged and is not surfaced: the session
 * that produced the event is still live, and a transient local write failure is
 * not something the reader can act on from a transcript row.
 */

import { useEffect } from "react";
import type { M1Evolu } from "./evoluSchema";
import {
  AGENT_MESSAGE_CHANNEL,
  AGENT_TOOL_CHANNEL,
  createEvoluAgentWriter,
  type AgentHistoryWriter,
  type AgentMessageEvent,
  type AgentToolEvent
} from "./evoluAgent";
import { parseThinkingParts } from "./messageThinking";

/**
 * A channel subscription. The Tauri implementation is below; tests supply
 * their own, so the bridge and the hook do not need a webview.
 */
export interface AgentEventSource {
  /** Attaches `handler` to `channel`; the returned function detaches it. */
  listen(channel: string, handler: (payload: unknown) => void): Promise<() => void>;
}

/** One subscription over both channels, for one writer. */
export interface AgentHistoryBridge {
  /** Arms both channels. The returned function stops them. */
  start(): Promise<() => void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A string that can name a row or a channel field, or null. */
function requiredString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * The exact `DateIso` shape the runtime sends: UTC, millisecond precision,
 * `YYYY-MM-DDTHH:mm:ss.sssZ`.
 *
 * An offset, a missing fraction or a nanosecond fraction is refused here rather
 * than normalised: the contract says every timestamp already has this form, so
 * a different one means the emitter and this client disagree, not that the
 * moment is merely spelled differently.
 */
const AGENT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * A timestamp in that shape whose value survives a round trip, or null.
 *
 * The round trip catches an impossible date: `Date` rolls `2026-02-30` and
 * `24:00` into the next valid moment, so a value that reformats differently was
 * never a real instant.
 */
function requiredTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || !AGENT_TIMESTAMP.test(value)) return null;
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) return null;
  return new Date(millis).toISOString() === value ? value : null;
}

/**
 * One `agent://message` payload, or null when it is not the promised shape.
 *
 * `text` may be empty here: the writer trims it and skips a blank turn, which
 * is the same path a tool-only or aborted message takes.
 */
export function parseAgentMessagePayload(payload: unknown): AgentMessageEvent | null {
  if (!isRecord(payload)) return null;

  const conversationId = requiredString(payload.conversationId);
  const messageId = requiredString(payload.messageId);
  const role = requiredString(payload.role);
  const createdAt = requiredTimestamp(payload.createdAt);
  if (conversationId === null || messageId === null || role === null || createdAt === null) {
    return null;
  }
  if (typeof payload.text !== "string") return null;

  // Absent is the ordinary case for a reply that did not reason, and for every
  // payload from a runtime that predates the field. A present value must be
  // the array the writer stores; anything else is refused with the message.
  let thinking;
  if (payload.thinking !== undefined && payload.thinking !== null) {
    const parsed = parseThinkingParts(payload.thinking);
    if (parsed === null) return null;
    thinking = parsed;
  }

  return {
    conversationId,
    messageId,
    role,
    text: payload.text,
    createdAt,
    ...(thinking === undefined ? {} : { thinking })
  };
}

/**
 * One `agent://tool` payload, or null when it is not the promised shape.
 *
 * Every event carries the complete card, so the payload is passed through
 * rather than merged with an earlier one. A null `messageId` or `output` is
 * normal; an omitted one is read as null, the same way the writer does.
 */
export function parseAgentToolPayload(payload: unknown): AgentToolEvent | null {
  if (!isRecord(payload)) return null;

  const conversationId = requiredString(payload.conversationId);
  const toolCallId = requiredString(payload.toolCallId);
  const name = requiredString(payload.name);
  const status = requiredString(payload.status);
  const startedAt = requiredTimestamp(payload.startedAt);
  if (
    conversationId === null ||
    toolCallId === null ||
    name === null ||
    status === null ||
    startedAt === null
  ) {
    return null;
  }

  const rawMessageId = payload.messageId;
  if (rawMessageId !== null && rawMessageId !== undefined && typeof rawMessageId !== "string") {
    return null;
  }
  // An empty id names no row: hashing it would store a reference the transcript
  // can never resolve, so it reads as "no turn".
  const messageId = typeof rawMessageId === "string" && rawMessageId !== "" ? rawMessageId : null;

  const rawOutput = payload.output;
  if (rawOutput !== null && rawOutput !== undefined && typeof rawOutput !== "string") {
    return null;
  }
  const output = typeof rawOutput === "string" ? rawOutput : null;

  // `input` is any JSON value, including null, but the field itself is always
  // present. A missing one is a payload this bridge did not expect.
  if (!("input" in payload)) return null;

  return {
    conversationId,
    toolCallId,
    messageId,
    name,
    // The writer's union check is this field's validation: a status the schema
    // does not list is refused there rather than re-listed here.
    status: status as AgentToolEvent["status"],
    input: payload.input,
    output,
    startedAt
  };
}

/**
 * Wires both channels to one writer.
 *
 * Events that fail validation, name a role the bridge does not mirror, or
 * arrive after `stop` are dropped. `start` resolves to the same stop function,
 * so a caller that unmounted while the listeners were attaching can detach
 * them without a second code path.
 */
export function createAgentHistoryBridge(
  writer: AgentHistoryWriter,
  source: AgentEventSource
): AgentHistoryBridge {
  let stopped = false;
  let detach: readonly (() => void)[] = [];

  function handleMessage(payload: unknown): void {
    if (stopped) return;
    const event = parseAgentMessagePayload(payload);
    if (event === null) return;
    // The chat send path is the only user-turn writer: see the module comment.
    if (event.role !== "assistant") return;
    void writer.writeMessage(event).catch(() => {});
  }

  function handleTool(payload: unknown): void {
    if (stopped) return;
    const event = parseAgentToolPayload(payload);
    if (event === null) return;
    void writer.writeTool(event).catch(() => {});
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    for (const unsubscribe of detach) unsubscribe();
    detach = [];
  }

  async function attach(): Promise<() => void> {
    const attached: Array<() => void> = [];
    try {
      attached.push(await source.listen(AGENT_MESSAGE_CHANNEL, handleMessage));
      attached.push(await source.listen(AGENT_TOOL_CHANNEL, handleTool));
    } catch (error) {
      // A half-attached bridge is worse than none: one channel would mirror
      // text without its cards.
      for (const unsubscribe of attached) unsubscribe();
      throw error;
    }

    if (stopped) {
      for (const unsubscribe of attached) unsubscribe();
      return stop;
    }

    detach = attached;
    return stop;
  }

  let starting: Promise<() => void> | null = null;

  return {
    start(): Promise<() => void> {
      // A second start shares the first pair instead of overwriting `detach`
      // and leaking the listeners the first call attached.
      if (stopped) return Promise.resolve(stop);
      starting ??= attach();
      return starting;
    }
  };
}

/** The Tauri-backed source. Imported lazily so a web build never loads it. */
export function tauriAgentEventSource(): AgentEventSource {
  return {
    async listen(channel: string, handler: (payload: unknown) => void): Promise<() => void> {
      const { listen } = await import("@tauri-apps/api/event");
      return listen<unknown>(channel, (event) => handler(event.payload));
    }
  };
}

export interface UseAgentHistoryOptions {
  /** The live Evolu instance for the ready owner, or null. */
  readonly evolu: M1Evolu | null;
  /** `device.localDeviceId`; the writer stamps every row with it. */
  readonly deviceId: string | null;
  /**
   * Native only: the agent and its channels ship in the Tauri shell, so web
   * never subscribes.
   */
  readonly native: boolean;
  /** Injectable for tests. Production uses the Tauri source above. */
  readonly source?: AgentEventSource;
}

/**
 * Mirrors the agent's history channels into Evolu while a runtime is live.
 *
 * Subscribes only when the shell is native, an Evolu instance exists, and this
 * install has a device id. Any change to those inputs, or unmount, detaches
 * both listeners before the next pair is attached.
 */
export function useAgentHistory(options: UseAgentHistoryOptions): void {
  const { evolu, deviceId, native, source } = options;

  useEffect(() => {
    if (!native || evolu === null || deviceId === null || deviceId.trim() === "") return;

    const writer = createEvoluAgentWriter(evolu, { deviceId });
    // Built inside the effect: the Tauri module is imported by `listen`, so it
    // is never evaluated where the channels do not exist.
    const bridge = createAgentHistoryBridge(writer, source ?? tauriAgentEventSource());
    let stopped = false;
    let detach: (() => void) | null = null;

    bridge.start().then(
      (stop) => {
        // The effect may have cleaned up while the listeners were attaching.
        if (stopped) {
          stop();
          return;
        }
        detach = stop;
      },
      // No channels on this host: the session stays live-only.
      () => {}
    );

    return () => {
      stopped = true;
      detach?.();
      detach = null;
    };
  }, [deviceId, evolu, native, source]);
}
