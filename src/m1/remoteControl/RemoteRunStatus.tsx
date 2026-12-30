/**
 * Remote run status rendered with the ordinary thread surfaces.
 *
 * A host run keeps the normal transcript, permission card and composer Stop.
 * This module owns only the extra facts the local path does not have: the host
 * line in the header, an inline offline/snapshot note, the truncation note and
 * a loading skeleton. It never draws a separate status card or a second Stop,
 * and pending approvals stay in the standard permission card.
 */

import { useCallback, useState } from "react";
import { cn } from "@/utils/utils";
import { M1Button } from "../ui/M1Button";
import type { RemoteControllerState } from "./controllerModel";

export const REMOTE_RUN_LOADING_TEXT = "Loading live session from the host…";
export const REMOTE_RUN_TRUNCATED_TEXT = "Earlier activity was truncated.";
export const REMOTE_RUN_FAILED_TEXT = "The run failed on the host.";
export const REMOTE_RUN_OFFLINE_FALLBACK = "This device is offline.";

export type RemoteRunPhase =
  | "loading"
  | "idle"
  | "running"
  | "needs_approval"
  | "failed"
  | "stopped"
  | "offline";

export interface RemoteRunHeaderState {
  readonly hostLabel: string;
  readonly phase: RemoteRunPhase;
  readonly text: string;
  readonly projectLabel: string | null;
}

/** The one status phase a host run reads as, from the controller snapshot. */
export function remoteRunPhase(controller: RemoteControllerState): RemoteRunPhase {
  if (!controller.online) return "offline";
  if (controller.loading) return "loading";
  switch (controller.status) {
    case "running":
      return "running";
    case "needs_approval":
      return "needs_approval";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
    case "idle":
    default:
      return "idle";
  }
}

const PHASE_DOT_CLASS: Readonly<Record<RemoteRunPhase, string>> = {
  loading: "bg-m1-warning",
  idle: "bg-m1-success",
  running: "bg-m1-signal",
  needs_approval: "bg-m1-warning",
  failed: "bg-m1-danger",
  stopped: "bg-m1-ink-3",
  offline: "bg-m1-ink-3"
};

export function remoteRunDotClass(phase: RemoteRunPhase): string {
  return PHASE_DOT_CLASS[phase];
}

/** Host identity and status in one phrase, never color alone. */
export function remoteRunStatusText(phase: RemoteRunPhase, hostLabel: string): string {
  switch (phase) {
    case "loading":
      return `Connecting to ${hostLabel}`;
    case "idle":
      return `Idle on ${hostLabel}`;
    case "running":
      return `Running on ${hostLabel}`;
    case "needs_approval":
      return `Waiting for approval on ${hostLabel}`;
    case "failed":
      return `Failed on ${hostLabel}`;
    case "stopped":
      return `Stopped on ${hostLabel}`;
    case "offline":
      return `Offline on ${hostLabel}`;
  }
}

export function remoteRunHeaderState(
  controller: RemoteControllerState,
  hostLabel: string,
  projectLabel: string | null = null
): RemoteRunHeaderState {
  const phase = remoteRunPhase(controller);
  return {
    hostLabel,
    phase,
    text: remoteRunStatusText(phase, hostLabel),
    projectLabel: projectLabel === null || projectLabel.trim() === "" ? null : projectLabel
  };
}

/** The host line in a thread header: status dot + text + project. */
export function RemoteRunStatusLine({
  state,
  align = "center"
}: {
  readonly state: RemoteRunHeaderState;
  readonly align?: "center" | "left";
}) {
  return (
    <p
      data-testid="m1-chat-remote-status"
      data-status={state.phase}
      role="status"
      className={cn(
        "flex max-w-full min-w-0 items-center gap-1.5 text-m1-xs leading-4 text-m1-ink-2",
        align === "left" ? "justify-start" : "justify-center"
      )}
    >
      <span
        aria-hidden="true"
        className={cn("h-1.5 w-1.5 shrink-0 rounded-full", remoteRunDotClass(state.phase))}
      />
      <span className="min-w-0 truncate">{state.text}</span>
      {state.projectLabel === null ? null : (
        <span className="min-w-0 truncate text-m1-ink-3">· {state.projectLabel}</span>
      )}
    </p>
  );
}

/** The composer Stop is the only Stop a host run uses. */
export function remoteRunNeedsStop(controller: RemoteControllerState): boolean {
  return controller.status === "running" || controller.status === "needs_approval";
}

function RetryButton({
  label,
  busyLabel,
  testId,
  busy,
  onRetry
}: {
  readonly label: string;
  readonly busyLabel: string;
  readonly testId: string;
  readonly busy: boolean;
  readonly onRetry: () => void;
}) {
  return (
    <M1Button
      type="button"
      variant="secondary"
      size="sm"
      data-testid={testId}
      disabled={busy}
      onClick={onRetry}
      className="shrink-0"
    >
      {busy ? busyLabel : label}
    </M1Button>
  );
}

export interface RemoteRunNoticeProps {
  readonly controller: RemoteControllerState;
  readonly onRetry?: () => Promise<void> | void;
}

/**
 * Inline notes inside the transcript column. Returns null when the host is
 * healthy, so an ordinary running turn has no extra strip above the composer.
 */
export function RemoteRunNotice({ controller, onRetry }: RemoteRunNoticeProps) {
  const [retrying, setRetrying] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const handleRetry = useCallback(async () => {
    if (retrying || onRetry === undefined) return;
    setRetrying(true);
    setActionError(null);
    try {
      await onRetry();
    } catch {
      setActionError("Retry failed. Check the connection and try again.");
    } finally {
      setRetrying(false);
    }
  }, [onRetry, retrying]);

  const offline = !controller.online;
  const snapshotError = !controller.loading && controller.snapshotError !== null;
  const failureMessage =
    controller.online && controller.status === "failed"
      ? controller.lastFailure?.message !== undefined &&
        controller.lastFailure.message.trim() !== ""
        ? controller.lastFailure.message
        : REMOTE_RUN_FAILED_TEXT
      : null;
  const showTruncated = controller.online && controller.truncated;

  if (
    !offline &&
    !snapshotError &&
    failureMessage === null &&
    !showTruncated &&
    actionError === null
  ) {
    return null;
  }

  return (
    <div className="flex flex-col gap-2">
      {offline ? (
        <div
          data-testid="m1-remote-run-offline"
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 text-m1-sm leading-5 text-m1-ink-2"
        >
          <p className="min-w-0 flex-1 break-words">
            {controller.offlineReason ?? REMOTE_RUN_OFFLINE_FALLBACK}
          </p>
          {onRetry === undefined ? null : (
            <RetryButton
              label="Retry connection"
              busyLabel="Retrying…"
              testId="m1-remote-run-retry"
              busy={retrying}
              onRetry={() => void handleRetry()}
            />
          )}
        </div>
      ) : null}

      {snapshotError ? (
        <div
          data-testid="m1-remote-run-snapshot-error"
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 text-m1-sm leading-5 text-m1-ink-2"
        >
          <p className="min-w-0 flex-1 break-words">{controller.snapshotError}</p>
          {onRetry === undefined ? null : (
            <RetryButton
              label="Retry loading"
              busyLabel="Retrying…"
              testId="m1-remote-run-snapshot-retry"
              busy={retrying}
              onRetry={() => void handleRetry()}
            />
          )}
        </div>
      ) : null}

      {showTruncated ? (
        <p
          data-testid="m1-remote-run-truncated"
          role="status"
          className="text-m1-xs leading-5 text-m1-ink-3"
        >
          {REMOTE_RUN_TRUNCATED_TEXT}
        </p>
      ) : null}

      {failureMessage === null ? null : (
        <p
          data-testid="m1-remote-run-failed"
          role="alert"
          className="break-words text-m1-sm leading-5 text-m1-danger"
        >
          {failureMessage}
        </p>
      )}

      {actionError === null ? null : (
        <p
          data-testid="m1-remote-run-action-error"
          role="alert"
          className="text-m1-sm leading-5 text-m1-danger"
        >
          {actionError}
        </p>
      )}
    </div>
  );
}

/** Quiet placeholder rows while the host snapshot loads. */
export function RemoteRunSkeleton() {
  return (
    <div
      data-testid="m1-remote-run-loading"
      role="status"
      aria-label={REMOTE_RUN_LOADING_TEXT}
      className="flex flex-col gap-3"
    >
      <span className="sr-only">{REMOTE_RUN_LOADING_TEXT}</span>
      <div aria-hidden="true" className="flex flex-col gap-3 motion-safe:animate-pulse">
        <span className="h-3 w-2/5 rounded-full bg-m1-surface-2" />
        <span className="h-3 w-full rounded-full bg-m1-surface-2" />
        <span className="h-3 w-4/5 rounded-full bg-m1-surface-2" />
        <span className="h-3 w-1/2 rounded-full bg-m1-surface-2" />
      </div>
    </div>
  );
}
