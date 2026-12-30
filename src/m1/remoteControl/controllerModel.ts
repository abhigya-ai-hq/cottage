/**
 * Pure state model for the remote controller view.
 *
 * The controller mirrors a host session from `session.snapshot` plus live
 * control events (`session.event`, `session.state`, `session.approval_request`,
 * `session.approval_resolved`). Snapshot `seq` is the reconciliation baseline:
 * events at or below it are stale and dropped; a gap in `eventSeq` asks the
 * hook to re-request a snapshot instead of rendering an incomplete stream.
 */

import type {
  HostSessionSummary,
  PendingApproval,
  SessionSnapshot,
  SessionStatus
} from "../control/protocol";
import { isPlainRecord } from "../control/protocol";
import {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  parseControlEvent,
  type RemoteControlEvent,
  type RemoteSessionStatus
} from "./eventBridge";
import type { ControlEventMessage } from "./types";

export interface RemotePendingApproval {
  readonly approvalRequestId: string;
  readonly tool: string;
  readonly summary: string;
  readonly options: readonly string[];
  readonly timeoutMs: number;
}

export type RemoteResolutionReason = "host" | "controller" | "already_resolved";

export interface RemoteResolvedApproval {
  readonly approvalRequestId: string;
  readonly confirmed: boolean;
  readonly reason: RemoteResolutionReason;
}

export interface RemoteControllerFailure {
  readonly code: string | null;
  readonly message: string;
}

export interface RemoteControllerState {
  readonly hostDeviceId: string | null;
  readonly conversationId: string | null;
  readonly online: boolean;
  readonly loading: boolean;
  readonly snapshotLoaded: boolean;
  readonly truncated: boolean;
  readonly status: RemoteSessionStatus | null;
  readonly pendingApprovals: readonly RemotePendingApproval[];
  readonly resolvedApprovals: readonly RemoteResolvedApproval[];
  readonly lastResolved: RemoteResolvedApproval | null;
  readonly lastFailure: RemoteControllerFailure | null;
  readonly snapshotError: string | null;
  readonly offlineReason: string | null;
  readonly lastSeq: number | null;
  readonly snapshotSeq: number | null;
  readonly sessions: readonly HostSessionSummary[];
}

export const EMPTY_REMOTE_CONTROLLER_STATE: RemoteControllerState = {
  hostDeviceId: null,
  conversationId: null,
  online: false,
  loading: false,
  snapshotLoaded: false,
  truncated: false,
  status: null,
  pendingApprovals: [],
  resolvedApprovals: [],
  lastResolved: null,
  lastFailure: null,
  snapshotError: null,
  offlineReason: null,
  lastSeq: null,
  snapshotSeq: null,
  sessions: []
};

export const REMOTE_SNAPSHOT_UNAVAILABLE_MESSAGE =
  "Live session details could not be loaded from the host.";
export const REMOTE_CONTROLLER_OFFLINE_MESSAGE =
  "This device is offline. Choose an online device or try again when it reconnects.";
export const REMOTE_CONTROLLER_DISCONNECTED_MESSAGE =
  "Control connection is offline. Retry when this device reconnects.";

const SESSION_STATUSES: readonly SessionStatus[] = [
  "idle",
  "running",
  "needs_approval",
  "failed",
  "stopped"
];

function isSessionStatus(value: unknown): value is SessionStatus {
  return typeof value === "string" && SESSION_STATUSES.includes(value as SessionStatus);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

/** Validates a `sessions.list` result. Returns null when malformed. */
export function parseHostSessionList(raw: unknown): HostSessionSummary[] | null {
  if (!isPlainRecord(raw) || !Array.isArray(raw.sessions)) return null;
  const sessions: HostSessionSummary[] = [];
  for (const item of raw.sessions) {
    if (!isPlainRecord(item)) return null;
    if (
      !isNonEmptyString(item.conversationId) ||
      typeof item.title !== "string" ||
      !isSessionStatus(item.status) ||
      (item.hostKind !== "local" && item.hostKind !== "ssh") ||
      !nullableString(item.hostAlias) ||
      !nullableString(item.projectId)
    ) {
      return null;
    }
    sessions.push({
      conversationId: item.conversationId,
      title: item.title,
      status: item.status,
      hostKind: item.hostKind,
      hostAlias: item.hostAlias,
      projectId: item.projectId
    });
  }
  return sessions;
}

/** Validates a `session.snapshot` result for the expected conversation. */
export function parseSessionSnapshot(
  raw: unknown,
  expectedConversationId: string
): SessionSnapshot | null {
  if (!isPlainRecord(raw)) return null;
  if (
    raw.conversationId !== expectedConversationId ||
    !isSessionStatus(raw.status) ||
    (raw.hostKind !== "local" && raw.hostKind !== "ssh") ||
    !nullableString(raw.hostAlias) ||
    !Array.isArray(raw.events) ||
    !Array.isArray(raw.pendingApprovals) ||
    !isNonNegativeInteger(raw.seq) ||
    typeof raw.truncated !== "boolean"
  ) {
    return null;
  }
  const pendingApprovals: PendingApproval[] = [];
  for (const item of raw.pendingApprovals) {
    if (!isPlainRecord(item)) return null;
    if (
      !isNonEmptyString(item.approvalRequestId) ||
      !isNonEmptyString(item.tool) ||
      typeof item.summary !== "string" ||
      !Array.isArray(item.options)
    ) {
      return null;
    }
    const options = item.options.filter((option): option is string => typeof option === "string");
    if (options.length !== item.options.length) return null;
    pendingApprovals.push({
      approvalRequestId: item.approvalRequestId,
      tool: item.tool,
      summary: item.summary,
      options
    });
  }
  return {
    conversationId: raw.conversationId,
    status: raw.status,
    hostKind: raw.hostKind,
    hostAlias: raw.hostAlias,
    events: [...raw.events],
    pendingApprovals,
    seq: raw.seq,
    truncated: raw.truncated
  };
}

function sameContext(state: RemoteControllerState, host: string, conversation: string): boolean {
  return state.hostDeviceId === host && state.conversationId === conversation;
}

function withContext(host: string, conversation: string): RemoteControllerState {
  return {
    ...EMPTY_REMOTE_CONTROLLER_STATE,
    hostDeviceId: host,
    conversationId: conversation
  };
}

/** Enters the loading state before `sessions.list` + `session.snapshot` run. */
export function beginControllerLoad(
  previous: RemoteControllerState,
  hostDeviceId: string,
  conversationId: string
): RemoteControllerState {
  const base = sameContext(previous, hostDeviceId, conversationId)
    ? previous
    : withContext(hostDeviceId, conversationId);
  return {
    ...base,
    online: true,
    loading: true,
    snapshotLoaded: false,
    truncated: false,
    snapshotError: null,
    offlineReason: null,
    snapshotSeq: null,
    lastSeq: null
  };
}

export function applyControllerSnapshot(
  previous: RemoteControllerState,
  snapshot: SessionSnapshot,
  failure: RemoteControllerFailure | null = null
): RemoteControllerState {
  return {
    ...previous,
    online: true,
    loading: false,
    snapshotLoaded: true,
    truncated: snapshot.truncated,
    status: snapshot.status,
    pendingApprovals: snapshot.pendingApprovals.map((approval) => {
      const prior = previous.pendingApprovals.find(
        (entry) => entry.approvalRequestId === approval.approvalRequestId
      );
      return {
        approvalRequestId: approval.approvalRequestId,
        tool: approval.tool,
        summary: approval.summary,
        options: [...approval.options],
        timeoutMs: prior?.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
      };
    }),
    snapshotSeq: snapshot.seq,
    lastSeq: snapshot.seq,
    snapshotError: null,
    offlineReason: null,
    lastFailure:
      snapshot.status === "failed"
        ? (failure ?? previous.lastFailure ?? { code: null, message: "" })
        : null
  };
}

/**
 * Snapshot could not be fetched. Fall back to live-only reconciliation: events
 * flow without a sequence baseline until the next reconnect/target switch.
 */
export function finishControllerLoadUnavailable(
  state: RemoteControllerState,
  snapshotError: string | null
): RemoteControllerState {
  return {
    ...state,
    loading: false,
    snapshotLoaded: false,
    truncated: false,
    snapshotError,
    offlineReason: null,
    snapshotSeq: null,
    lastSeq: null
  };
}

/** Host or control transport is offline. Drops pending prompts and buffers. */
export function markControllerOffline(
  previous: RemoteControllerState,
  hostDeviceId: string,
  conversationId: string,
  reason: string,
  snapshotError: string | null = null
): RemoteControllerState {
  const base = sameContext(previous, hostDeviceId, conversationId)
    ? previous
    : withContext(hostDeviceId, conversationId);
  return {
    ...base,
    online: false,
    loading: false,
    snapshotLoaded: false,
    truncated: false,
    snapshotError: snapshotError ?? null,
    offlineReason: reason,
    pendingApprovals: [],
    snapshotSeq: null,
    lastSeq: null
  };
}

export interface ControllerEventResult {
  readonly state: RemoteControllerState;
  readonly accepted: boolean;
  readonly reload: boolean;
  /** Approval ids cleared by a terminal state transition. */
  readonly resolvedRemoved: readonly string[];
}

function isMatchingEvent(
  state: RemoteControllerState,
  event: RemoteControlEvent
): boolean {
  return (
    state.hostDeviceId === event.deviceId &&
    state.conversationId === event.conversationId
  );
}

function recordResolved(
  state: RemoteControllerState,
  approvalRequestId: string,
  confirmed: boolean,
  reason: RemoteResolutionReason
): RemoteControllerState {
  const existing = state.resolvedApprovals.find(
    (entry) => entry.approvalRequestId === approvalRequestId
  );
  if (existing !== undefined) return state;
  const entry: RemoteResolvedApproval = { approvalRequestId, confirmed, reason };
  return {
    ...state,
    resolvedApprovals: [...state.resolvedApprovals, entry],
    lastResolved: entry
  };
}

/**
 * Applies one live control event. Stale events are ignored; a forward gap asks
 * the caller to reload a snapshot (`reload: true`) and is not applied.
 */
export function applyControllerEvent(
  state: RemoteControllerState,
  event: RemoteControlEvent,
  now: number,
  options: { readonly allowGap?: boolean } = {}
): ControllerEventResult {
  if (!isMatchingEvent(state, event)) {
    return { state, accepted: false, reload: false, resolvedRemoved: [] };
  }
  const allowGap = options.allowGap ?? true;
  const base: RemoteControllerState = { ...state, online: true, offlineReason: null };

  if (event.kind === "session.event") {
    let lastSeq = base.lastSeq;
    if (event.eventSeq !== null && base.lastSeq !== null) {
      if (event.eventSeq <= base.lastSeq) {
        return { state, accepted: false, reload: false, resolvedRemoved: [] };
      }
      if (event.eventSeq > base.lastSeq + 1) {
        if (!allowGap) {
          return { state, accepted: false, reload: true, resolvedRemoved: [] };
        }
        // Live-only fallback: accept what arrives, then continue in order.
        lastSeq = event.eventSeq;
      } else {
        lastSeq = event.eventSeq;
      }
    } else if (event.eventSeq !== null) {
      lastSeq = event.eventSeq;
    }
    let lastFailure = base.lastFailure;
    if (event.channel === "agent://error") {
      const code =
        typeof event.payload.code === "string" && event.payload.code.trim() !== ""
          ? event.payload.code
          : null;
      const message =
        typeof event.payload.message === "string" && event.payload.message.trim() !== ""
          ? event.payload.message
          : typeof event.payload.error === "string" && event.payload.error.trim() !== ""
            ? event.payload.error
            : "";
      lastFailure = { code, message };
    }
    return {
      state: { ...base, lastSeq, lastFailure },
      accepted: true,
      reload: false,
      resolvedRemoved: []
    };
  }

  if (event.kind === "session.approval_request") {
    const pending: RemotePendingApproval = {
      approvalRequestId: event.approvalRequestId,
      tool: event.tool,
      summary: event.summary,
      options: [...event.options],
      timeoutMs: event.timeoutMs
    };
    const others = base.pendingApprovals.filter(
      (entry) => entry.approvalRequestId !== event.approvalRequestId
    );
    const status =
      base.status === "failed" || base.status === "stopped"
        ? base.status
        : "needs_approval";
    return {
      state: {
        ...base,
        status,
        pendingApprovals: [...others, pending]
      },
      accepted: true,
      reload: false,
      resolvedRemoved: []
    };
  }

  if (event.kind === "session.approval_resolved") {
    const pendingApprovals = base.pendingApprovals.filter(
      (entry) => entry.approvalRequestId !== event.approvalRequestId
    );
    let next: RemoteControllerState = { ...base, pendingApprovals };
    if (next.status === "needs_approval" && pendingApprovals.length === 0) {
      next = { ...next, status: "running" };
    }
    next = recordResolved(next, event.approvalRequestId, event.confirmed, "host");
    return { state: next, accepted: true, reload: false, resolvedRemoved: [] };
  }

  // session.state
  const status = event.status;
  let pendingApprovals = base.pendingApprovals;
  const resolvedRemoved: string[] = [];
  if (status === "idle" || status === "stopped" || status === "failed") {
    for (const pending of pendingApprovals) resolvedRemoved.push(pending.approvalRequestId);
    pendingApprovals = [];
  }
  let next: RemoteControllerState = {
    ...base,
    status,
    pendingApprovals,
    lastFailure: status === "failed" ? base.lastFailure : null
  };
  for (const approvalRequestId of resolvedRemoved) {
    // Terminal state cleared pending prompts; remember them for listeners
    // without claiming the last user-visible resolution was a denial.
    const existing = next.resolvedApprovals.find(
      (entry) => entry.approvalRequestId === approvalRequestId
    );
    if (existing !== undefined) continue;
    const entry: RemoteResolvedApproval = {
      approvalRequestId,
      confirmed: false,
      reason: "host"
    };
    next = { ...next, resolvedApprovals: [...next.resolvedApprovals, entry] };
  }
  void now;
  return { state: next, accepted: true, reload: false, resolvedRemoved };
}

/** Marks an approval resolved locally (controller reply or already_resolved). */
export function markControllerApprovalResolved(
  state: RemoteControllerState,
  conversationId: string,
  approvalRequestId: string,
  confirmed: boolean,
  reason: RemoteResolutionReason
): RemoteControllerState {
  if (state.conversationId !== conversationId) return state;
  const pendingApprovals = state.pendingApprovals.filter(
    (entry) => entry.approvalRequestId !== approvalRequestId
  );
  let next: RemoteControllerState = { ...state, pendingApprovals };
  if (next.status === "needs_approval" && pendingApprovals.length === 0) {
    next = { ...next, status: "running" };
  }
  const existing = next.resolvedApprovals.find(
    (entry) => entry.approvalRequestId === approvalRequestId
  );
  if (existing !== undefined && existing.reason === reason && existing.confirmed === confirmed) {
    return next;
  }
  const entry: RemoteResolvedApproval = { approvalRequestId, confirmed, reason };
  next = {
    ...next,
    resolvedApprovals: [
      ...next.resolvedApprovals.filter((item) => item.approvalRequestId !== approvalRequestId),
      entry
    ],
    lastResolved: entry
  };
  return next;
}

/** Reads the last failure event from snapshot events, if any. */
export function findSnapshotFailure(
  hostDeviceId: string,
  conversationId: string,
  events: readonly unknown[]
): RemoteControllerFailure | null {
  let failure: RemoteControllerFailure | null = null;
  for (let index = 0; index < events.length; index += 1) {
    const message: ControlEventMessage = {
      deviceId: hostDeviceId,
      v: 1,
      seq: index + 1,
      kind: "session.event",
      conversationId,
      eventSeq: index + 1,
      event: events[index]
    };
    const parsed = parseControlEvent(message);
    if (parsed === null || parsed.kind !== "session.event") continue;
    if (parsed.channel !== "agent://error") continue;
    failure = {
      code:
        typeof parsed.payload.code === "string" && parsed.payload.code.trim() !== ""
          ? parsed.payload.code
          : null,
      message:
        typeof parsed.payload.message === "string"
          ? parsed.payload.message
          : typeof parsed.payload.error === "string"
            ? parsed.payload.error
            : ""
    };
  }
  return failure;
}

/** Extracts a machine code from port errors across native and web transports. */
export function errorCodeOf(error: unknown): string | null {
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    const record = error as { code?: unknown; causeCode?: unknown; message?: unknown };
    if (typeof record.code === "string" && record.code.trim() !== "") return record.code;
    if (typeof record.causeCode === "string" && record.causeCode.trim() !== "") {
      return record.causeCode;
    }
    if (typeof record.message === "string" && record.message.trim() !== "") {
      return record.message;
    }
  }
  return null;
}

export function isAlreadyResolvedError(error: unknown): boolean {
  return errorCodeOf(error) === "already_resolved";
}

export function snapshotErrorFromPortError(error: unknown): string {
  void error;
  return REMOTE_SNAPSHOT_UNAVAILABLE_MESSAGE;
}
