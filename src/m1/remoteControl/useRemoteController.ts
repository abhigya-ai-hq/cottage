/**
 * Remote controller engine: gates live control events through snapshot-based
 * reconciliation for the active remote conversation.
 *
 * Lifecycle:
 * 1. On target switch, reconnect, or explicit retry, request `sessions.list`
 *    then `session.snapshot` for the conversation.
 * 2. While a snapshot load is in flight, matching live events are buffered;
 *    events older than or equal to the snapshot `seq` are dropped afterwards.
 * 3. A forward `eventSeq` gap triggers another snapshot load. No events are
 *    buffered while the host or control transport is offline.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { isPlainRecord } from "../control/protocol";
import {
  applyControllerEvent,
  applyControllerSnapshot,
  beginControllerLoad,
  EMPTY_REMOTE_CONTROLLER_STATE,
  findSnapshotFailure,
  finishControllerLoadUnavailable,
  markControllerApprovalResolved,
  markControllerOffline,
  parseHostSessionList,
  parseSessionSnapshot,
  REMOTE_CONTROLLER_DISCONNECTED_MESSAGE,
  REMOTE_CONTROLLER_OFFLINE_MESSAGE,
  snapshotErrorFromPortError,
  type RemoteControllerState,
  type RemoteResolutionReason
} from "./controllerModel";
import {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  parseControlEvent,
  type ControlEventHub
} from "./eventBridge";
import type { ControlEventMessage, ControlPort } from "./types";

export interface UseRemoteControllerOptions {
  readonly port: ControlPort | null;
  readonly hub: ControlEventHub | null;
  readonly active: boolean;
  readonly hostDeviceId: string | null;
  readonly conversationId: string | null;
  readonly controlConnected: boolean;
  readonly hostOnline: boolean;
  readonly offlineReason: string | null;
  readonly connectionEpoch: number;
  readonly retryTick: number;
  /** Called before snapshot events replay so the live reducer starts clean. */
  readonly onSnapshotReset?: () => void;
}

export interface UseRemoteControllerResult {
  readonly controller: RemoteControllerState;
  readonly markApprovalResolved: (
    conversationId: string,
    approvalRequestId: string,
    confirmed: boolean,
    reason: RemoteResolutionReason
  ) => void;
}

function eventMatches(message: ControlEventMessage, host: string, conversation: string): boolean {
  return message.deviceId === host && message.conversationId === conversation;
}

function normalizeSnapshotEvent(raw: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.kind === "session.event" && isPlainRecord(raw.event)) return raw.event;
  return raw;
}

export function useRemoteController(
  options: UseRemoteControllerOptions
): UseRemoteControllerResult {
  const {
    port,
    hub,
    active,
    hostDeviceId,
    conversationId,
    controlConnected,
    hostOnline,
    offlineReason,
    connectionEpoch,
    retryTick,
    onSnapshotReset
  } = options;

  const [controller, setController] = useState<RemoteControllerState>(
    EMPTY_REMOTE_CONTROLLER_STATE
  );
  const stateRef = useRef(controller);
  const commit = useCallback((next: RemoteControllerState) => {
    if (stateRef.current === next) return;
    stateRef.current = next;
    setController(next);
  }, []);

  const activeRef = useRef(false);
  const hubRef = useRef<ControlEventHub | null>(null);
  const hostRef = useRef<string | null>(null);
  const conversationRef = useRef<string | null>(null);
  const readyRef = useRef(false);
  const loadingRef = useRef(false);
  const bufferRef = useRef<ControlEventMessage[]>([]);
  const generationRef = useRef(0);
  const lastLoadKeyRef = useRef<string | null>(null);
  const loadRef = useRef<((host: string, conversation: string) => void) | null>(null);
  const onSnapshotResetRef = useRef(onSnapshotReset);
  onSnapshotResetRef.current = onSnapshotReset;

  activeRef.current = active;
  hubRef.current = hub;
  hostRef.current = hostDeviceId;
  conversationRef.current = conversationId;
  readyRef.current =
    active &&
    port !== null &&
    hub !== null &&
    hostDeviceId !== null &&
    conversationId !== null &&
    controlConnected &&
    hostOnline &&
    offlineReason === null;

  const emitSyntheticResolved = useCallback(
    (
      targetHub: ControlEventHub,
      host: string,
      conversation: string,
      approvalRequestIds: readonly string[]
    ) => {
      for (const approvalRequestId of approvalRequestIds) {
        targetHub.ingest({
          deviceId: host,
          v: 1,
          seq: 0,
          kind: "session.approval_resolved",
          conversationId: conversation,
          approvalRequestId,
          confirmed: false
        });
      }
    },
    []
  );

  const processLiveMessage = useCallback(
    (
      targetHub: ControlEventHub,
      host: string,
      conversation: string,
      message: ControlEventMessage,
      allowGap: boolean,
      onReload: () => void
    ) => {
      const parsed = parseControlEvent(message);
      if (parsed === null) return;
      const result = applyControllerEvent(stateRef.current, parsed, Date.now(), { allowGap });
      if (result.reload) {
        onReload();
        return;
      }
      if (!result.accepted) return;
      commit(result.state);
      if (
        result.resolvedRemoved.length > 0 &&
        message.kind !== "session.approval_resolved"
      ) {
        emitSyntheticResolved(targetHub, host, conversation, result.resolvedRemoved);
      }
      targetHub.ingest(message);
    },
    [commit, emitSyntheticResolved]
  );

  const runLoad = useCallback(
    async (host: string, conversation: string) => {
      if (port === null || hub === null) return;
      const generation = ++generationRef.current;
      loadingRef.current = true;
      bufferRef.current = [];

      const previous = stateRef.current;
      if (
        previous.pendingApprovals.length > 0 &&
        (previous.hostDeviceId !== host || previous.conversationId !== conversation)
      ) {
        emitSyntheticResolved(
          hub,
          previous.hostDeviceId ?? host,
          previous.conversationId ?? conversation,
          previous.pendingApprovals.map((approval) => approval.approvalRequestId)
        );
      }
      commit(beginControllerLoad(previous, host, conversation));

      const finishFallback = (snapshotError: string | null) => {
        if (generation !== generationRef.current) return;
        loadingRef.current = false;
        commit(finishControllerLoadUnavailable(stateRef.current, snapshotError));
        const buffered = bufferRef.current.splice(0);
        for (const message of buffered) {
          if (!eventMatches(message, host, conversation)) continue;
          processLiveMessage(hub, host, conversation, message, true, () => {});
        }
      };

      let listRaw: unknown;
      try {
        listRaw = await port.request(host, "sessions.list", {});
      } catch (error) {
        finishFallback(snapshotErrorFromPortError(error));
        return;
      }
      if (generation !== generationRef.current) return;
      const sessions = parseHostSessionList(listRaw);
      if (sessions === null) {
        finishFallback(snapshotErrorFromPortError(null));
        return;
      }
      commit({ ...stateRef.current, sessions });

      let snapshotRaw: unknown;
      try {
        snapshotRaw = await port.request(host, "session.snapshot", {
          conversationId: conversation
        });
      } catch (error) {
        finishFallback(snapshotErrorFromPortError(error));
        return;
      }
      if (generation !== generationRef.current) return;
      const snapshot = parseSessionSnapshot(snapshotRaw, conversation);
      if (snapshot === null) {
        finishFallback(snapshotErrorFromPortError(null));
        return;
      }

      const before = stateRef.current;
      const previousPending = before.pendingApprovals.map(
        (approval) => approval.approvalRequestId
      );
      const failure = findSnapshotFailure(host, conversation, snapshot.events);
      commit(applyControllerSnapshot(before, snapshot, failure));

      const snapshotPendingIds = new Set(
        snapshot.pendingApprovals.map((approval) => approval.approvalRequestId)
      );
      const cleared = previousPending.filter((id) => !snapshotPendingIds.has(id));
      if (cleared.length > 0 && before.hostDeviceId === host) {
        emitSyntheticResolved(hub, host, conversation, cleared);
      }

      // Wait deterministically for the live reducer's channel listeners before
      // replaying snapshot events. Headless consumers resolve immediately.
      await hub.waitForLiveListeners();
      if (generation !== generationRef.current) return;

      // Clear any live view rendered before this snapshot so replay is
      // idempotent (no duplicated deltas after reconnect or a gap reload).
      onSnapshotResetRef.current?.();

      for (const rawEvent of snapshot.events) {
        const normalized = normalizeSnapshotEvent(rawEvent);
        if (normalized === null) continue;
        const replayMessage: ControlEventMessage = {
          deviceId: host,
          v: 1,
          seq: 0,
          kind: "session.event",
          conversationId: conversation,
          event: normalized
        };
        // Historical permission frames stay in host snapshots; replaying them
        // would resurrect resolved approvals. Pending approvals are synthesized
        // below from the authoritative snapshot.pendingApprovals list.
        const parsedReplay = parseControlEvent(replayMessage);
        if (parsedReplay?.kind === "session.event" && parsedReplay.channel === "agent://permission") {
          continue;
        }
        hub.ingest(replayMessage);
      }
      const pendingTimeouts = new Map(
        stateRef.current.pendingApprovals.map((approval) => [
          approval.approvalRequestId,
          approval.timeoutMs
        ])
      );
      for (const approval of snapshot.pendingApprovals) {
        hub.ingest({
          deviceId: host,
          v: 1,
          seq: 0,
          kind: "session.approval_request",
          conversationId: conversation,
          approvalRequestId: approval.approvalRequestId,
          tool: approval.tool,
          summary: approval.summary,
          options: [...approval.options],
          timeoutMs:
            pendingTimeouts.get(approval.approvalRequestId) ?? DEFAULT_APPROVAL_TIMEOUT_MS
        });
      }

      loadingRef.current = false;
      const buffered = bufferRef.current.splice(0);
      let reload = false;
      for (const message of buffered) {
        if (!eventMatches(message, host, conversation)) continue;
        const parsed = parseControlEvent(message);
        if (parsed === null) continue;
        const result = applyControllerEvent(stateRef.current, parsed, Date.now(), {
          allowGap: false
        });
        if (result.reload) {
          reload = true;
          break;
        }
        if (!result.accepted) continue;
        commit(result.state);
        if (
          result.resolvedRemoved.length > 0 &&
          message.kind !== "session.approval_resolved"
        ) {
          emitSyntheticResolved(hub, host, conversation, result.resolvedRemoved);
        }
        hub.ingest(message);
      }
      if (reload) {
        const nextLoad = loadRef.current;
        if (nextLoad !== null) nextLoad(host, conversation);
      }
    },
    [port, hub, commit, emitSyntheticResolved, processLiveMessage]
  );

  loadRef.current = (host, conversation) => {
    void runLoad(host, conversation);
  };

  // Single port subscription; hub is created with autoSubscribe disabled.
  useEffect(() => {
    if (port === null) return;
    return port.subscribeEvents((message) => {
      const targetHub = hubRef.current;
      if (!activeRef.current) {
        targetHub?.ingest(message);
        return;
      }
      const host = hostRef.current;
      const conversation = conversationRef.current;
      if (targetHub === null || host === null || conversation === null) return;
      if (!eventMatches(message, host, conversation)) return;
      if (!readyRef.current) return;
      if (loadingRef.current) {
        bufferRef.current.push(message);
        return;
      }
      processLiveMessage(targetHub, host, conversation, message, false, () => {
        loadRef.current?.(host, conversation);
      });
    });
  }, [port, processLiveMessage]);

  // Reconcile on target switch, reconnect, offline/online transitions and retry.
  useEffect(() => {
    if (
      !active ||
      port === null ||
      hub === null ||
      hostDeviceId === null ||
      conversationId === null
    ) {
      generationRef.current += 1;
      loadingRef.current = false;
      bufferRef.current = [];
      lastLoadKeyRef.current = null;
      const previous = stateRef.current;
      if (
        hub !== null &&
        previous.pendingApprovals.length > 0 &&
        previous.hostDeviceId !== null &&
        previous.conversationId !== null
      ) {
        emitSyntheticResolved(
          hub,
          previous.hostDeviceId,
          previous.conversationId,
          previous.pendingApprovals.map((approval) => approval.approvalRequestId)
        );
      }
      commit(EMPTY_REMOTE_CONTROLLER_STATE);
      return;
    }

    const ready = controlConnected && hostOnline && offlineReason === null;
    if (!ready) {
      generationRef.current += 1;
      loadingRef.current = false;
      bufferRef.current = [];
      lastLoadKeyRef.current = null;
      const previous = stateRef.current;
      if (previous.pendingApprovals.length > 0) {
        emitSyntheticResolved(
          hub,
          hostDeviceId,
          previous.conversationId ?? conversationId,
          previous.pendingApprovals.map((approval) => approval.approvalRequestId)
        );
      }
      const reason =
        offlineReason ??
        (!controlConnected
          ? REMOTE_CONTROLLER_DISCONNECTED_MESSAGE
          : REMOTE_CONTROLLER_OFFLINE_MESSAGE);
      commit(markControllerOffline(previous, hostDeviceId, conversationId, reason));
      return;
    }

    const loadKey = `${hostDeviceId}|${conversationId}|${connectionEpoch}|${retryTick}`;
    if (lastLoadKeyRef.current === loadKey) return;
    lastLoadKeyRef.current = loadKey;
    void runLoad(hostDeviceId, conversationId);
  }, [
    active,
    port,
    hub,
    hostDeviceId,
    conversationId,
    controlConnected,
    hostOnline,
    offlineReason,
    connectionEpoch,
    retryTick,
    commit,
    emitSyntheticResolved,
    runLoad
  ]);

  useEffect(() => {
    return () => {
      generationRef.current += 1;
    };
  }, []);

  const markApprovalResolved = useCallback(
    (
      conversationIdForApproval: string,
      approvalRequestId: string,
      confirmed: boolean,
      reason: RemoteResolutionReason
    ) => {
      commit(
        markControllerApprovalResolved(
          stateRef.current,
          conversationIdForApproval,
          approvalRequestId,
          confirmed,
          reason
        )
      );
    },
    [commit]
  );

  return { controller, markApprovalResolved };
}
