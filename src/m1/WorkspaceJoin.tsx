/**
 * Join surface for an account that already has a workspace.
 *
 * Shows the signed-in address, the known devices from the backend roster, and
 * the two existing ways in: link this device or paste a recovery key. The
 * component is presentational; the owner gate supplies restore and link
 * callbacks and owns the busy/error state.
 */

import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { M1Button } from "./ui/M1Button";
import { M1Seal } from "./ui/M1Seal";
import { cn } from "@/utils/utils";
import type { WorkspaceDevice } from "./workspaceAccess";
import {
  fullLastSeen,
  hasValidLastSeen,
  relativeLastSeen,
  sortWorkspaceDevices
} from "./workspaceJoinTime";

export function WorkspaceJoin({
  email,
  devices,
  busy,
  error,
  onLink,
  onRestored,
  onReset,
  nowMs,
  initialRecoveryOpen = false
}: {
  readonly email: string | null;
  readonly devices: readonly WorkspaceDevice[];
  readonly busy: boolean;
  readonly error?: string | null;
  readonly onLink: () => void;
  readonly onRestored: (recoveryKey: string) => void;
  readonly onReset?: () => void;
  readonly nowMs?: number;
  readonly initialRecoveryOpen?: boolean;
}) {
  const [recoveryKey, setRecoveryKey] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(initialRecoveryOpen);
  const recoveryId = useId();
  const recoveryLabelId = useId();
  const sorted = sortWorkspaceDevices(devices);

  return (
    <section data-testid="m1-workspace-gate" data-join-surface="true" className="w-full">
      <M1Seal state="neutral" size={24} />
      <div className="mt-4 flex flex-col gap-2">
        <h1 className="text-balance font-sans text-m1-display font-semibold leading-[2.375rem] tracking-[-0.022em] text-m1-ink">
          Your account is already set up
        </h1>
        {email === null ? null : (
          <p data-testid="m1-owner-email" className="break-words text-m1-xs text-m1-ink-2">
            {email}
          </p>
        )}
      </div>

      {sorted.length > 0 ? (
        <div className="mt-8 border-t border-m1-line pt-5" data-testid="m1-join-devices">
          <p className="text-m1-xs font-medium text-m1-ink-2">Signed in on</p>
          <ul className="mt-3 flex flex-col gap-3">
            {sorted.map((device, index) => {
              const valid = hasValidLastSeen(device.lastSeenAt);
              const relative = relativeLastSeen(device.lastSeenAt, nowMs);
              const full = fullLastSeen(device.lastSeenAt);
              return (
                <li
                  key={`${device.label}-${device.lastSeenAt}-${index}`}
                  data-testid="m1-join-device-row"
                  className="flex items-baseline justify-between gap-3"
                >
                  <span className="min-w-0 break-words text-m1-sm text-m1-ink">{device.label}</span>
                  <time
                    dateTime={valid ? device.lastSeenAt : undefined}
                    aria-label={`last active ${valid ? full : "at an unknown time"}`}
                    className="shrink-0 whitespace-nowrap text-m1-xs text-m1-ink-3"
                  >
                    Last active {relative}
                  </time>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <div className="mt-8 border-t border-m1-line pt-5">
        <M1Button
          type="button"
          variant="primary"
          size="lg"
          className="w-full"
          onClick={onLink}
          disabled={busy}
        >
          Link this device
        </M1Button>
      </div>

      <div className="mt-3">
        <M1Button
          type="button"
          variant="secondary"
          size="lg"
          className="w-full justify-between"
          onClick={() => setDetailsOpen((open) => !open)}
          aria-expanded={detailsOpen}
          aria-controls={recoveryId}
          disabled={busy}
        >
          Use recovery key
          <ChevronDown
            className={cn(
              "h-4 w-4 transition-transform duration-120 ease-m1-out",
              detailsOpen && "rotate-180"
            )}
            aria-hidden="true"
          />
        </M1Button>
        <div id={recoveryId} className={detailsOpen ? "mt-4" : "hidden"}>
          <label
            id={recoveryLabelId}
            htmlFor="m1-recovery-key-input"
            className="mb-1.5 block text-m1-xs font-medium text-m1-ink-2"
          >
            Recovery key
          </label>
          <textarea
            id="m1-recovery-key-input"
            aria-labelledby={recoveryLabelId}
            value={recoveryKey}
            onChange={(event) => setRecoveryKey(event.target.value)}
            rows={3}
            spellCheck={false}
            autoComplete="off"
            placeholder="Paste recovery key"
            disabled={busy}
            className="m1-mono flex min-h-[5.5rem] w-full rounded-m1-md border border-m1-line-strong bg-m1-surface px-3 py-2 text-m1-xs leading-[1.125rem] text-m1-ink transition-[border-color] duration-120 ease-m1-out placeholder:text-m1-ink-3 focus:border-m1-signal-text focus:outline focus:outline-2 focus:outline-offset-2 focus:outline-m1-signal-text disabled:opacity-60"
          />
          <M1Button
            type="button"
            variant="secondary"
            size="lg"
            className="mt-3 w-full"
            disabled={busy || recoveryKey.trim() === ""}
            onClick={() => onRestored(recoveryKey)}
          >
            {busy ? "Checking key…" : "Use key"}
          </M1Button>
          {detailsOpen && error ? (
            <p
              role="alert"
              data-testid="m1-join-error"
              className="mt-3 text-m1-sm leading-[1.1875rem] text-m1-danger"
            >
              {error}
            </p>
          ) : null}
        </div>
      </div>

      {onReset === undefined ? null : (
        <div className="mt-8 border-t border-m1-line pt-5">
          <M1Button
            type="button"
            variant="danger"
            size="lg"
            className="w-full"
            data-testid="m1-join-reset-trigger"
            onClick={onReset}
            disabled={busy}
          >
            Delete threads and reset
          </M1Button>
        </div>
      )}
    </section>
  );
}
