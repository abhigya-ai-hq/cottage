/**
 * Control-event bridge for the chat UI.
 *
 * `session.event` inner messages carry the same event shapes the local
 * `agent://*` channels use. This module translates unsolicited host messages
 * (`session.event`, `session.approval_request`, `session.approval_resolved`,
 * `session.state`) into:
 *
 * - normalized `RemoteControlEvent` values for richer consumers (B7 can extend
 *   approval/state UI by subscribing to `ControlEventHub.subscribe` or by
 *   using `M1ChatControl.onEvent`), and
 * - `agent://*` channel payloads delivered through an `AgentEventSource`, so
 *   the existing live-run reducer and transcript render deltas, messages,
 *   thinking, tool cards, permission requests, settles and errors unchanged.
 *
 * Host writes persisted assistant messages; the controller only mirrors these
 * live events and never writes a second assistant row.
 */

import type { AgentEventSource } from "../useAgentHistory";
import type { ControlEventMessage, ControlPort } from "./types";
import { emitToListeners } from "./types";

export type RemoteSessionStatus = "idle" | "running" | "needs_approval" | "failed" | "stopped";

export interface RemoteControlSessionEvent {
  readonly kind: "session.event";
  readonly deviceId: string;
  readonly conversationId: string;
  readonly eventSeq: number | null;
  readonly channel: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface RemoteControlApprovalRequest {
  readonly kind: "session.approval_request";
  readonly deviceId: string;
  readonly conversationId: string;
  readonly approvalRequestId: string;
  readonly tool: string;
  readonly summary: string;
  readonly options: readonly string[];
  readonly timeoutMs: number;
}

export interface RemoteControlApprovalResolved {
  readonly kind: "session.approval_resolved";
  readonly deviceId: string;
  readonly conversationId: string;
  readonly approvalRequestId: string;
  readonly confirmed: boolean;
}

export interface RemoteControlSessionState {
  readonly kind: "session.state";
  readonly deviceId: string;
  readonly conversationId: string;
  readonly status: RemoteSessionStatus;
}

export type RemoteControlEvent =
  | RemoteControlSessionEvent
  | RemoteControlApprovalRequest
  | RemoteControlApprovalResolved
  | RemoteControlSessionState;

export const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;

const CHANNEL_PREFIX = "agent://";
const CHANNEL_BY_KIND: Readonly<Record<string, string>> = {
  delta: "agent://delta",
  thinking: "agent://thinking",
  message: "agent://message",
  tool: "agent://tool",
  permission: "agent://permission",
  settled: "agent://settled",
  error: "agent://error"
};
const ALL_CHANNELS: readonly string[] = Object.values(CHANNEL_BY_KIND);
const SESSION_STATUSES: readonly RemoteSessionStatus[] = [
  "idle",
  "running",
  "needs_approval",
  "failed",
  "stopped"
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function resolveChannel(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (trimmed.startsWith(CHANNEL_PREFIX)) {
    return ALL_CHANNELS.includes(trimmed) ? trimmed : null;
  }
  return CHANNEL_BY_KIND[trimmed] ?? null;
}

/**
 * Extracts one event from a `session.event` message. The inner `event` may
 * either name its channel (`{channel:"agent://delta", payload:{...}}`), name a
 * kind (`{kind:"delta", ...}`), or be the bare payload with a sibling
 * `eventKind`/`eventType` field. All shapes end at one channel + payload.
 */
function extractSessionEvent(message: ControlEventMessage): {
  channel: string;
  payload: Record<string, unknown>;
} | null {
  const raw = isRecord(message.event) ? message.event : null;
  if (raw === null) {
    const flatKind = message.eventKind ?? message.eventType;
    const channel = resolveChannel(flatKind);
    if (channel === null) return null;
    const rest: Record<string, unknown> = { ...message };
    delete rest.deviceId;
    delete rest.event;
    delete rest.eventSeq;
    return { channel, payload: rest };
  }

  const namedChannel = resolveChannel(raw.channel ?? raw.channelName);
  const kindChannel = resolveChannel(raw.kind ?? raw.type);
  const channel = namedChannel ?? kindChannel;
  if (channel === null) return null;

  const nested = isRecord(raw.payload) ? raw.payload : raw.data;
  if (isRecord(nested)) return { channel, payload: { ...nested } };
  const payload: Record<string, unknown> = { ...raw };
  delete payload.channel;
  delete payload.channelName;
  delete payload.kind;
  delete payload.type;
  delete payload.payload;
  delete payload.data;
  return { channel, payload };
}

/**
 * Normalizes one control event message. Returns null when the message is not a
 * shape this bridge understands; unknown kinds are ignored, not guessed at.
 */
export function parseControlEvent(message: ControlEventMessage): RemoteControlEvent | null {
  if (!isRecord(message) || typeof message.kind !== "string") return null;
  const deviceId = typeof message.deviceId === "string" ? message.deviceId : "";
  if (deviceId === "") return null;

  if (message.kind === "session.event") {
    const conversationId = nonEmptyString(message.conversationId);
    const extracted = extractSessionEvent(message);
    if (conversationId === null || extracted === null) return null;
    const payload: Record<string, unknown> = { ...extracted.payload };
    if (!nonEmptyString(payload.conversationId)) payload.conversationId = conversationId;
    // The local live hook validates a sessionId on settle/error frames. The
    // host event should carry it; if an older host omits it, the conversation
    // id keeps the frame acceptable without inventing a second session.
    if (extracted.channel === "agent://settled" || extracted.channel === "agent://error") {
      if (!nonEmptyString(payload.sessionId)) payload.sessionId = conversationId;
    }
    if (extracted.channel === "agent://message" && typeof payload.role !== "string") {
      payload.role = "assistant";
    }
    if (extracted.channel === "agent://permission") {
      if (typeof payload.deviceTool !== "boolean") payload.deviceTool = false;
      if (typeof payload.remoteAlias !== "string") payload.remoteAlias = deviceId.slice(0, 128);
    }
    const eventSeq =
      typeof message.eventSeq === "number" && Number.isFinite(message.eventSeq)
        ? message.eventSeq
        : null;
    return {
      kind: "session.event",
      deviceId,
      conversationId,
      eventSeq,
      channel: extracted.channel,
      payload
    };
  }

  const conversationId = nonEmptyString(message.conversationId);
  if (conversationId === null) return null;

  if (message.kind === "session.approval_request") {
    const approvalRequestId = nonEmptyString(message.approvalRequestId);
    const tool = nonEmptyString(message.tool);
    const summary = typeof message.summary === "string" ? message.summary : null;
    if (approvalRequestId === null || tool === null || summary === null) return null;
    const options = Array.isArray(message.options)
      ? message.options.filter((option): option is string => typeof option === "string")
      : [];
    const timeoutMs =
      typeof message.timeoutMs === "number" &&
      Number.isFinite(message.timeoutMs) &&
      message.timeoutMs > 0
        ? message.timeoutMs
        : DEFAULT_APPROVAL_TIMEOUT_MS;
    return {
      kind: "session.approval_request",
      deviceId,
      conversationId,
      approvalRequestId,
      tool,
      summary,
      options,
      timeoutMs
    };
  }

  if (message.kind === "session.approval_resolved") {
    const approvalRequestId = nonEmptyString(message.approvalRequestId);
    if (approvalRequestId === null || typeof message.confirmed !== "boolean") return null;
    return {
      kind: "session.approval_resolved",
      deviceId,
      conversationId,
      approvalRequestId,
      confirmed: message.confirmed
    };
  }

  if (message.kind === "session.state") {
    const status = message.status;
    if (typeof status !== "string" || !SESSION_STATUSES.includes(status as RemoteSessionStatus)) {
      return null;
    }
    return {
      kind: "session.state",
      deviceId,
      conversationId,
      status: status as RemoteSessionStatus
    };
  }

  return null;
}

/**
 * Maps one normalized event to the matching `agent://` channel payload, or null
 * for approval resolutions and state frames that have no local channel.
 */
export function controlEventToAgentChannel(
  event: RemoteControlEvent
): { readonly channel: string; readonly payload: Record<string, unknown> } | null {
  if (event.kind === "session.event") {
    return { channel: event.channel, payload: { ...event.payload } };
  }
  if (event.kind === "session.approval_request") {
    const rememberable = event.options.includes("remember");
    return {
      channel: "agent://permission",
      payload: {
        conversationId: event.conversationId,
        requestId: event.approvalRequestId,
        toolName: event.tool,
        summary: event.summary,
        timeoutMs: event.timeoutMs,
        deviceTool: false,
        canRemember: rememberable,
        // Remote permission frames in the existing renderer are recognised by
        // the presence of a host alias; the sending device id names that host.
        remoteAlias: event.deviceId.slice(0, 128)
      }
    };
  }
  return null;
}

/**
 * Wiring point for the chat UI and the future remote-control UI (B7):
 *
 * - `subscribe(listener)` receives every normalized event, including approval
 *   resolution and state frames. B7 adds approval cards/cancel/status on top.
 * - `source.listen(channel, handler)` receives mapped `agent://*` payloads and
 *   can be combined with the local source via `combineAgentEventSources` before
 *   passing to `useAgentLiveRun`.
 * - `M1ChatControl.onEvent` forwards every raw message before parsing so a host
 *   shell can tap the wire without a second subscription.
 */
export interface ControlEventHub {
  readonly source: AgentEventSource;
  subscribe(listener: (event: RemoteControlEvent) => void): () => void;
  /** Takes one raw control event message (used by tests and optional taps). */
  ingest(message: ControlEventMessage): void;
  /**
   * Arms a fresh attachment generation for a live consumer (the chat panel's
   * live hook). `waitForLiveListeners` resolves only after all seven channels
   * from this generation are registered, so snapshot replay has no timer race.
   */
  expectLiveListeners(): void;
  /** Resolves once this attachment generation is fully attached (or fails open). */
  waitForLiveListeners(): Promise<void>;
  /**
   * Fail-open escape hatch for cancelled/errored attachments: resolves the
   * pending readiness wait so the controller never buffers forever.
   */
  failOpenLiveListeners(): void;
  dispose(): void;
}

export interface ControlEventHubOptions {
  /**
   * When false, the hub never subscribes to the port itself. The owner must
   * feed events through `ingest` (used by the remote controller engine to
   * reconcile snapshots and gate offline events). Defaults to true.
   */
  readonly autoSubscribe?: boolean;
}

export function createControlEventHub(
  port: Pick<ControlPort, "subscribeEvents">,
  options: ControlEventHubOptions = {}
): ControlEventHub {
  const autoSubscribe = options.autoSubscribe !== false;
  const channelListeners = new Map<string, Set<(payload: unknown) => void>>();
  const eventListeners = new Set<(event: RemoteControlEvent) => void>();
  let detachPort: (() => void) | null = autoSubscribe ? port.subscribeEvents(ingest) : null;
  let disposed = false;
  const liveChannels: readonly string[] = ALL_CHANNELS;
  const listenerGenerations = new Map<string, Map<(payload: unknown) => void, number>>();
  let expectedLive = false;
  let liveGeneration = 0;
  let resolveLiveReady: (() => void) | null = null;
  let failOpenPending = false;
  let failedLiveGeneration: number | null = null;
  let liveReady: Promise<void> = Promise.resolve();

  function resolveLivePending(): void {
    const resolve = resolveLiveReady;
    resolveLiveReady = null;
    failOpenPending = false;
    resolve?.();
  }

  function armLiveWait(failOpen: boolean): void {
    failOpenPending = failOpen;
    liveReady = new Promise<void>((resolve) => {
      resolveLiveReady = resolve;
    });
  }

  function checkLiveReady(): void {
    if (!expectedLive || resolveLiveReady === null) return;
    const ready = liveChannels.every((channel) => {
      const generations = listenerGenerations.get(channel);
      if (generations === undefined) return false;
      for (const generation of generations.values()) {
        if (generation === liveGeneration) return true;
      }
      return false;
    });
    if (ready) resolveLivePending();
  }

  function ingest(message: ControlEventMessage): void {
    if (disposed) return;
    const parsed = parseControlEvent(message);
    if (parsed === null) return;
    emitToListeners(eventListeners, parsed);

    const mapped = controlEventToAgentChannel(parsed);
    if (mapped === null) return;
    const listeners = channelListeners.get(mapped.channel);
    if (listeners === undefined) return;
    for (const listener of [...listeners]) {
      try {
        listener(mapped.payload);
      } catch {
        // A UI subscriber throw must not drop delivery to other listeners.
      }
    }
  }

  const source: AgentEventSource = {
    async listen(channel, handler) {
      if (disposed) return () => {};
      if (autoSubscribe && detachPort === null) detachPort = port.subscribeEvents(ingest);
      let set = channelListeners.get(channel);
      if (set === undefined) {
        set = new Set();
        channelListeners.set(channel, set);
      }
      set.add(handler);
      const generation = liveGeneration;
      let generations = listenerGenerations.get(channel);
      if (generations === undefined) {
        generations = new Map();
        listenerGenerations.set(channel, generations);
      }
      generations.set(handler, generation);
      checkLiveReady();
      return () => {
        const current = channelListeners.get(channel);
        if (current !== undefined) {
          current.delete(handler);
          if (current.size === 0) channelListeners.delete(channel);
        }
        const channelGenerations = listenerGenerations.get(channel);
        const removedGeneration = channelGenerations?.get(handler);
        if (channelGenerations !== undefined) {
          channelGenerations.delete(handler);
          if (channelGenerations.size === 0) listenerGenerations.delete(channel);
        }
        if (!expectedLive || removedGeneration !== liveGeneration) return;
        if (resolveLiveReady === null) {
          // Once a generation failed/cancelled or was opened fail-open, its
          // remaining post-error detaches must not replace the resolved wait
          // with a fresh unresolved promise (which would hang replay).
          if (failedLiveGeneration === liveGeneration) return;
          // A complete generation was torn down; wait for the next expected
          // attachment generation instead of reporting stale readiness.
          armLiveWait(false);
          return;
        }
        if (failOpenPending) {
          // Detach before this generation fully attached: the attach was
          // cancelled or errored, so fail open instead of buffering forever.
          resolveLivePending();
          failedLiveGeneration = liveGeneration;
        }
      };
    }
  };

  return {
    source,
    subscribe(listener) {
      if (disposed) return () => {};
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
    ingest,
    expectLiveListeners() {
      if (disposed) return;
      expectedLive = true;
      liveGeneration += 1;
      failedLiveGeneration = null;
      armLiveWait(true);
      checkLiveReady();
    },
    waitForLiveListeners() {
      return expectedLive ? liveReady : Promise.resolve();
    },
    failOpenLiveListeners() {
      if (disposed) return;
      if (expectedLive) failedLiveGeneration = liveGeneration;
      resolveLivePending();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      resolveLivePending();
      detachPort?.();
      detachPort = null;
      channelListeners.clear();
      listenerGenerations.clear();
      eventListeners.clear();
    }
  };
}

/** Combines local and remote sources behind one `AgentEventSource`. */
export function combineAgentEventSources(
  ...sources: readonly (AgentEventSource | null | undefined)[]
): AgentEventSource {
  const present = sources.filter((source): source is AgentEventSource => source != null);
  if (present.length === 1) return present[0]!;
  return {
    async listen(channel, handler) {
      if (present.length === 0) return () => {};
      const attached: Array<() => void> = [];
      try {
        for (const source of present) {
          attached.push(await source.listen(channel, handler));
        }
      } catch (error) {
        for (const unsubscribe of attached) unsubscribe();
        throw error;
      }
      return () => {
        for (const unsubscribe of attached.splice(0)) unsubscribe();
      };
    }
  };
}

/** Convenience source for callers that only need channel events. */
export function createControlAgentEventSource(port: Pick<ControlPort, "subscribeEvents">): {
  readonly source: AgentEventSource;
  dispose(): void;
} {
  const hub = createControlEventHub(port);
  return { source: hub.source, dispose: () => hub.dispose() };
}
