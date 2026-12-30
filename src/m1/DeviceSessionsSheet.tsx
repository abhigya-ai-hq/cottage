/**
 * The device and session manager, exported as a panel.
 *
 * A session is a sign-in, not an Evolu device. The Settings Devices tab renders
 * the panel inline: it asks for devices only (`showSessions={false}`), so the
 * sign-in list, its notice, and its read never mount.
 */

import { useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  DeviceSessionsListResult,
  DeviceSessionsPort,
  DeviceSessionsRevokeResult
} from "@/ports/sessions";
import { listLocalDeviceTable, type DeviceTableEntry, type DeviceTableRead } from "./device";
import { DeviceIcon } from "./DeviceIcon";
import { deviceFormFactorFor } from "./deviceFormFactor";
import { describeSessionDevice, formatSessionDate } from "./sessionsDisplay";
import {
  DEVICE_RENAME_MAX_LENGTH,
  renameLocalDevice,
  validateDeviceLabel,
  type LocalDeviceRenameInput
} from "./deviceRename";
import { M1Button } from "./ui/M1Button";
import { cn } from "@/utils/utils";

const LOAD_FAILED = "Sessions couldn't be loaded.";
const REVOKE_FAILED = "That session couldn't be revoked.";
const SIGNED_OUT = "Your session expired. Sign in again.";
const DEVICES_UNAVAILABLE = "Devices couldn't be read on this install.";
const RENAME_FAILED = "That device name couldn't be saved.";
const RENAME_EMPTY = "Enter a device name.";
const RENAME_TOO_LONG = `Device names can't be longer than ${DEVICE_RENAME_MAX_LENGTH} characters.`;

/** Reads and renames the account's locally synced device table. */
export interface DeviceTablePort {
  list(input: { readonly userId: string }): Promise<DeviceTableRead>;
  /** Omitted by read-only test doubles; production writes the synced label. */
  rename?(input: LocalDeviceRenameInput): Promise<void>;
}

const localDeviceTable: DeviceTablePort = {
  list: ({ userId }) => listLocalDeviceTable(userId),
  rename: (input) => renameLocalDevice(input)
};

/** Standalone surfaces (the sheet) use the page's section step. */
const SHEET_SECTION_HEADING = "text-m1-title font-semibold text-m1-ink";
/** The inline Settings panel is the documented 22/15/13 scale. */
const PANEL_SECTION_HEADING = "text-m1-body font-semibold text-m1-ink";

function failureCopy(kind: string): string {
  if (kind === "signed-out" || kind === "unauthorized") return SIGNED_OUT;
  if (kind === "rate-limited") return "Too many requests. Try again in a moment.";
  if (kind === "not-found") return "That session is already gone.";
  return LOAD_FAILED;
}

function sortRows(sessions: DeviceSessionsListResult & { kind: "ok" }) {
  return [...sessions.sessions].sort((left, right) => {
    if (left.current !== right.current) return left.current ? -1 : 1;
    return new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime();
  });
}

export interface DeviceSessionsPanelProps {
  sessions: DeviceSessionsPort;
  /** The signed-in account; the local device table is account-scoped. */
  userId?: string | null;
  /** Injection point for tests; defaults to the local encrypted table. */
  localDevices?: DeviceTablePort;
  /**
   * The current row was revoked; the token is already gone in Rust. A
   * devices-only host passes none: the list that can answer that question is
   * the one it asked not to draw.
   */
  onRevokedCurrent?: () => void;
  /** A hosting sheet closes once the current session is revoked. */
  onClose?: () => void;
  /**
   * Draws the sign-in list. The Settings Devices tab manages devices only, so
   * it passes `false`: no sessions list, notice, or session read, and only the
   * linked-device table remains.
   */
  showSessions?: boolean;
  /**
   * Inline in the Settings Devices tab, which runs the documented 22/15/13
   * scale. A sheet is a surface of its own and keeps the page's section step.
   */
  embedded?: boolean;
}

/**
 * The list and the linked-device table, without a container. Mounting it
 * performs both reads, so a tab change refetches exactly like reopening the
 * sheet does.
 */
export function DeviceSessionsPanel({
  sessions,
  userId = null,
  localDevices = localDeviceTable,
  onRevokedCurrent,
  onClose,
  showSessions = true,
  embedded = false
}: DeviceSessionsPanelProps) {
  const [result, setResult] = useState<DeviceSessionsListResult | null>(null);
  const [deviceTable, setDeviceTable] = useState<DeviceTableRead | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameSaving, setRenameSaving] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const devicesHeadingId = useId();
  const renameHintId = useId();
  // The host may pass a fresh closure each render (Settings writes it inline).
  // Reading it through a ref keeps the reads keyed on identity that actually
  // changes, instead of refetching on every host render.
  const onRevokedCurrentRef = useRef(onRevokedCurrent);
  useEffect(() => {
    onRevokedCurrentRef.current = onRevokedCurrent;
  }, [onRevokedCurrent]);

  useEffect(() => {
    // A devices-only host has no group to show the answer in, so the read the
    // tab does not need is not made.
    if (!showSessions) {
      setResult(null);
      return;
    }
    let alive = true;
    setResult(null);
    void sessions.list().then((next) => {
      if (!alive) return;
      setResult(next);
      if (next.kind === "signed-out" || next.kind === "unauthorized") {
        onRevokedCurrentRef.current?.();
      }
    });
    return () => {
      alive = false;
    };
  }, [sessions, showSessions]);

  useEffect(() => {
    if (userId === null) {
      setDeviceTable(null);
      return;
    }
    let alive = true;
    setDeviceTable(null);
    void localDevices.list({ userId }).then((next) => {
      if (alive) setDeviceTable(next);
    });
    return () => {
      alive = false;
    };
  }, [userId, localDevices]);

  const activeDevices = useMemo<readonly DeviceTableEntry[]>(
    () =>
      deviceTable?.kind === "ok"
        ? deviceTable.entries.filter((entry) => entry.state !== "revoked")
        : [],
    [deviceTable]
  );

  const fresh = useMemo(() => (result?.kind === "ok" ? sortRows(result) : null), [result]);

  async function revoke(id: string): Promise<void> {
    if (revoking !== null) return;
    setRevoking(id);
    setNotice(null);
    const outcome: DeviceSessionsRevokeResult = await sessions.revoke(id);
    if (outcome.kind === "revoked") {
      if (outcome.current) {
        onRevokedCurrentRef.current?.();
        onClose?.();
        return;
      }
      const next = await sessions.list();
      setResult(next);
      setConfirming(null);
      setRevoking(null);
      return;
    }
    setRevoking(null);
    setConfirming(null);
    setNotice(outcome.kind === "signed-out" ? SIGNED_OUT : REVOKE_FAILED);
  }

  function beginRename(entry: DeviceTableEntry): void {
    if (renameSaving) return;
    setRenamingId(entry.deviceId);
    setRenameDraft(entry.label?.trim() ?? "");
    setRenameError(null);
  }

  function cancelRename(): void {
    if (renameSaving) return;
    setRenamingId(null);
    setRenameDraft("");
    setRenameError(null);
  }

  async function saveRename(deviceId: string): Promise<void> {
    if (renamingId === null || renameSaving) return;
    const validation = validateDeviceLabel(renameDraft);
    if (!validation.ok) {
      setRenameError(validation.reason === "empty" ? RENAME_EMPTY : RENAME_TOO_LONG);
      return;
    }
    if (userId === null) return;
    const rename = localDevices.rename;
    if (rename === undefined) {
      setRenameError(RENAME_FAILED);
      return;
    }
    setRenameSaving(true);
    setRenameError(null);
    try {
      await rename({ userId, deviceId, label: validation.label });
      const next = await localDevices.list({ userId });
      setDeviceTable(next);
      setRenamingId(null);
      setRenameDraft("");
      setRenameSaving(false);
    } catch {
      setRenameError(RENAME_FAILED);
      setRenameSaving(false);
    }
  }

  const list = (() => {
    if (result === null) {
      return (
        <p role="status" className="text-m1-sm leading-5 text-m1-ink-2">
          Loading sessions…
        </p>
      );
    }
    if (result.kind !== "ok") {
      return (
        <p role="alert" className="text-m1-sm leading-5 text-m1-danger">
          {failureCopy(result.kind)}
        </p>
      );
    }
    if (result.sessions.length === 0) {
      return <p className="text-m1-sm leading-5 text-m1-ink-2">No sessions.</p>;
    }
    return (
      <ul aria-label="Signed-in sessions" className="flex flex-col divide-y divide-m1-line">
        {fresh?.map((session) => {
          const label = describeSessionDevice(session);
          const isConfirming = confirming === session.id;
          const busy = revoking === session.id;
          return (
            <li key={session.id} className="flex items-start gap-3 py-3 first:pt-0 last:pb-0">
              <span
                aria-hidden="true"
                className="mt-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-m1-surface-2 text-m1-ink-3"
              >
                <DeviceIcon
                  formFactor={deviceFormFactorFor({ label, userAgent: session.userAgent })}
                  className="h-4 w-4"
                  strokeWidth={1.5}
                />
              </span>
              <div className="min-w-0 flex-1">
                <p className="flex min-w-0 flex-wrap items-center gap-2 text-m1-body font-medium leading-6 text-m1-ink">
                  <span className="truncate">{label}</span>
                  {session.current ? (
                    <span className="rounded-full bg-m1-verify-soft px-2 py-0.5 text-m1-xs font-medium text-m1-ink-2">
                      This session
                    </span>
                  ) : null}
                </p>
                <p className="text-m1-xs leading-5 text-m1-ink-3">
                  Signed in {formatSessionDate(session.createdAt)}
                </p>
                <p className="text-m1-xs leading-5 text-m1-ink-3">
                  Expires {formatSessionDate(session.expiresAt)}
                </p>
                {isConfirming ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <p className="text-m1-sm leading-5 text-m1-ink-2">
                      {session.current
                        ? "Sign out this device? You will need to sign in again."
                        : "Sign this device out? It will need to sign in again."}
                    </p>
                    <div className="flex items-center gap-2">
                      <M1Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        onClick={() => setConfirming(null)}
                        disabled={busy}
                        aria-label={`Cancel signing out ${label}`}
                      >
                        Cancel
                      </M1Button>
                      <M1Button
                        type="button"
                        size="sm"
                        variant="danger"
                        onClick={() => void revoke(session.id)}
                        disabled={busy}
                        aria-busy={busy || undefined}
                        aria-label={`Confirm signing out ${label}`}
                      >
                        {busy ? "Signing out…" : "Sign out"}
                      </M1Button>
                    </div>
                  </div>
                ) : (
                  <M1Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="mt-1"
                    onClick={() => setConfirming(session.id)}
                    disabled={revoking !== null}
                    aria-label={`Sign out ${label}`}
                  >
                    Sign out
                  </M1Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    );
  })();

  const sectionHeading = embedded ? PANEL_SECTION_HEADING : SHEET_SECTION_HEADING;
  // A devices-only surface is hosted under a heading that already names this
  // group, so the panel does not repeat the word above its own table.
  const hostNamesDeviceGroup = embedded && !showSessions;

  return (
    <div className="flex flex-col gap-5">
      {notice === null ? null : (
        <p role="alert" className="text-m1-sm leading-5 text-m1-danger">
          {notice}
        </p>
      )}

      {/* The hosting surface names this group: a sheet titles itself
          "Sessions", and the Settings tab is the page's own heading. */}
      {showSessions ? list : null}

      {userId === null ? null : (
        <section
          aria-labelledby={hostNamesDeviceGroup ? undefined : devicesHeadingId}
          className={cn("flex flex-col gap-3", showSessions && "border-t border-m1-line pt-5")}
        >
          {hostNamesDeviceGroup ? null : (
            <h3 id={devicesHeadingId} className={sectionHeading}>
              Devices
            </h3>
          )}
          <p className="text-m1-xs leading-5 text-m1-ink-3">
            Linked to this account. Removing a device is available on the web.
          </p>
          <div>
            {deviceTable === null ? (
              <p role="status" className="text-m1-sm leading-5 text-m1-ink-2">
                Loading devices…
              </p>
            ) : deviceTable.kind === "unavailable" ? (
              <p role="alert" className="text-m1-sm leading-5 text-m1-danger">
                {DEVICES_UNAVAILABLE}
              </p>
            ) : activeDevices.length === 0 ? (
              <p className="text-m1-sm leading-5 text-m1-ink-2">No devices.</p>
            ) : (
              <ul aria-label="Linked devices" className="flex flex-col divide-y divide-m1-line">
                {activeDevices.map((entry) => {
                  const label =
                    entry.state === "active" && entry.label?.trim() ? entry.label.trim() : "Device";
                  const isRenaming = renamingId === entry.deviceId;
                  const saving = isRenaming && renameSaving;
                  return (
                    <li
                      key={entry.deviceId}
                      className="flex items-start gap-3 py-3 first:pt-0 last:pb-0"
                    >
                      <span
                        aria-hidden="true"
                        className="mt-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-m1-surface-2 text-m1-ink-3"
                      >
                        <DeviceIcon
                          formFactor={deviceFormFactorFor({ label, platform: entry.platform })}
                          className="h-4 w-4"
                          strokeWidth={1.5}
                        />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="flex min-w-0 flex-wrap items-center gap-2 text-m1-body font-medium leading-6 text-m1-ink">
                          <span className="truncate">{label}</span>
                          {entry.local ? (
                            <span className="rounded-full bg-m1-verify-soft px-2 py-0.5 text-m1-xs font-medium text-m1-ink-2">
                              This device
                            </span>
                          ) : null}
                          {entry.state === "unverified" ? (
                            <span className="rounded-full border border-m1-line-strong px-2 py-0.5 text-m1-xs font-semibold text-m1-ink-3">
                              Unverified
                            </span>
                          ) : null}
                        </p>
                        {entry.state === "unverified" ? (
                          <p className="text-m1-xs leading-5 text-m1-ink-3">
                            We couldn&apos;t confirm this device. Remove it if you don&apos;t
                            recognise it.
                          </p>
                        ) : null}
                        {isRenaming ? (
                          <div className="flex flex-col gap-1.5 pt-2">
                            <input
                              type="text"
                              aria-label={`New name for ${label}`}
                              aria-describedby={renameHintId}
                              aria-invalid={renameError !== null || undefined}
                              placeholder="Device name"
                              maxLength={DEVICE_RENAME_MAX_LENGTH}
                              autoComplete="off"
                              spellCheck={false}
                              disabled={saving}
                              value={renameDraft}
                              onChange={(event) => {
                                setRenameDraft(event.target.value);
                                setRenameError(null);
                              }}
                              onKeyDown={(event) => {
                                if (event.key === "Enter") {
                                  event.preventDefault();
                                  void saveRename(entry.deviceId);
                                } else if (event.key === "Escape") {
                                  event.preventDefault();
                                  cancelRename();
                                }
                              }}
                              className="h-11 w-full min-w-0 rounded-m1-xs border border-m1-line-strong bg-m1-surface px-2 text-m1-sm font-medium text-m1-ink outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:h-8"
                            />
                            <p id={renameHintId} className="text-m1-xs leading-5 text-m1-ink-3">
                              {`Up to ${DEVICE_RENAME_MAX_LENGTH} characters.`}
                            </p>
                            {renameError === null ? null : (
                              <p role="alert" className="text-m1-sm leading-5 text-m1-danger">
                                {renameError}
                              </p>
                            )}
                            <div className="flex flex-wrap items-center gap-3">
                              <M1Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                onClick={cancelRename}
                                disabled={saving}
                                aria-label={`Cancel renaming ${label}`}
                              >
                                Cancel
                              </M1Button>
                              <M1Button
                                type="button"
                                size="sm"
                                variant="primary"
                                onClick={() => void saveRename(entry.deviceId)}
                                disabled={saving}
                                aria-busy={saving || undefined}
                                aria-label={`Save name for ${label}`}
                              >
                                {saving ? "Saving…" : "Save"}
                              </M1Button>
                            </div>
                          </div>
                        ) : entry.state === "active" ? (
                          <div className="pt-1">
                            <M1Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() => beginRename(entry)}
                              disabled={renamingId !== null}
                              aria-label={`Rename ${label}`}
                            >
                              Rename
                            </M1Button>
                          </div>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
