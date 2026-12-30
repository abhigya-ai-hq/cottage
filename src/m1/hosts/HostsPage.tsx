/**
 * Hosts: the one place a person sets up and checks where threads run.
 *
 * The page reads the same execution entries as the Run on picker, so it never
 * lists a host the picker would not offer. Copy stays to names and states;
 * setup and refresh live behind their controls.
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from "react";
import { ArrowLeft, ChevronRight, Plus, RefreshCw } from "lucide-react";
import { cn } from "@/utils/utils";
import { getPlatformType } from "@/utils/platform";
import { DeviceIcon } from "../DeviceIcon";
import { deviceFormFactorFor } from "../deviceFormFactor";
import type { RemoteHostInfo, RemoteHostInput } from "../agentRemote";
import {
  isAddDeviceAvailable,
  requestAddDevice,
  subscribeAddDeviceAvailability
} from "../link/addDeviceEntry";
import type { ExecutionDeviceEntry } from "../remoteControl/deviceModel";
import { M1Button } from "../ui/M1Button";
import { M1IconButton } from "../ui/M1IconButton";
import {
  buildHostsInventory,
  indexRemoteHosts,
  type HostDesktopGroup,
  type HostSshView
} from "./hostsModel";
import {
  getSshReadyKeys,
  markSshHostReady,
  sshHostReadinessKey,
  subscribeSshReadiness
} from "./sshReadiness";

export interface HostsPageProps {
  /** Closes the page and returns to the thread, or to the rail on desktop. */
  onBack: () => void;
  /** Draws the Back control. Desktop uses the rail row to close instead. */
  showBack?: boolean;
  entries: readonly ExecutionDeviceEntry[];
  localDeviceId?: string | null;
  currentLabel?: string | null;
  /** Reads the SSH config metadata from this desktop's native host helper. */
  listRemoteHosts?: (() => Promise<readonly RemoteHostInfo[]>) | null;
  /** Re-asks online hosts for their SSH aliases before a manual refresh lands. */
  onRefresh?: (() => Promise<void>) | null;
  /** Appends an SSH host block to SSH config; absent without the desktop helper. */
  onAddSshHost?: ((input: RemoteHostInput) => Promise<RemoteHostInfo>) | null;
  /** Installs the remote helper and starts its daemon for a local SSH host. */
  onSetupSshHost?: ((alias: string) => Promise<void>) | null;
  /** Adds an SSH host on one online desktop over control (`ssh.add`). */
  onAddRemoteSshHost?:
    | ((desktopDeviceId: string, input: RemoteHostInput) => Promise<RemoteHostInfo>)
    | null;
  /** Installs the helper for a remote desktop's SSH host over control (`ssh.setup`). */
  onSetupRemoteSshHost?: ((desktopDeviceId: string, alias: string) => Promise<void>) | null;
}

const INPUT_CLASS =
  "h-11 min-h-11 w-full min-w-0 rounded-m1-sm border border-m1-line-strong bg-m1-surface px-3 text-m1-sm text-m1-ink outline-none placeholder:text-m1-ink-3 focus-visible:ring-2 focus-visible:ring-m1-signal-text md:h-9";
const ADD_HOST_ERRORS: Readonly<Record<string, string>> = {
  "host-exists": "That name is already in SSH config.",
  "host-alias-invalid": "Use letters, numbers, dots, underscores or dashes for the name.",
  "host-hostname-invalid": "Enter a valid hostname or IP address.",
  "host-user-invalid": "Enter a valid user name.",
  "host-port-invalid": "Enter a port from 1 to 65535.",
  "host-config-read": "Couldn't read SSH config.",
  "host-config-write": "Couldn't save to SSH config."
};

/** Pulls a stable, code-shaped value from a local invoke or control rejection. */
function errorCodeOf(error: unknown): string {
  if (typeof error === "string") return error;
  let code: string | null = null;
  let message: string | null = null;
  if (error instanceof Error) {
    const maybeCode = (error as Error & { code?: unknown }).code;
    if (typeof maybeCode === "string" && maybeCode !== "") code = maybeCode;
    if (error.message !== "") message = error.message;
  } else if (error !== null && typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (typeof record.code === "string" && record.code !== "") code = record.code;
    if (typeof record.message === "string" && record.message !== "") message = record.message;
  }
  return code ?? message ?? "";
}

const UPDATE_DESKTOP_SETUP = "Update Cottage on that desktop to set up SSH hosts from here.";
const UPDATE_DESKTOP_ADD = "Update Cottage on that desktop to add SSH hosts from here.";
const OFFLINE_DESKTOP = "That desktop is offline. Try again when it reconnects.";

function addHostErrorText(error: unknown): string {
  const code = errorCodeOf(error);
  const mapped = ADD_HOST_ERRORS[code];
  if (mapped !== undefined) return mapped;
  if (code === "unsupported") return UPDATE_DESKTOP_ADD;
  if (code === "offline" || code === "disconnected") return OFFLINE_DESKTOP;
  return "Couldn't add host.";
}

function setupErrorText(error: unknown): string {
  const code = errorCodeOf(error);
  if (code === "unsupported") return UPDATE_DESKTOP_SETUP;
  if (code === "offline" || code === "disconnected") return OFFLINE_DESKTOP;
  return "Couldn't set up that host.";
}

const SECTION_LABEL_CLASS = "text-m1-title font-semibold leading-6 text-m1-ink";
const CARD_CLASS = "overflow-hidden rounded-m1-lg border border-m1-line bg-m1-surface";
const EMPTY_CLASS = "px-1 text-m1-sm leading-6 text-m1-ink-3";

function StatusDot({ tone }: { tone: "ready" | "waiting" | "offline" }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block h-1.5 w-1.5 shrink-0 rounded-full",
        tone === "ready" && "bg-m1-success",
        tone === "waiting" && "bg-m1-warning",
        tone === "offline" && "bg-m1-ink-3/60"
      )}
    />
  );
}

function DeviceStatus({ online, available }: { online: boolean; available: boolean }) {
  const label = !online ? "Offline" : !available ? "Unavailable" : "Online";
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-m1-xs leading-5 text-m1-ink-3">
      <StatusDot tone={online && available ? "ready" : "offline"} />
      {label}
    </span>
  );
}

function LinkedDeviceRow({ group }: { group: HostDesktopGroup }) {
  return (
    <li
      data-testid={`m1-hosts-device-${group.deviceId}`}
      className="flex min-h-14 items-center gap-3 px-4 py-3 [&+&]:border-t [&+&]:border-m1-line"
    >
      <span
        aria-hidden="true"
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-m1-surface-2 text-m1-ink-2"
      >
        <DeviceIcon
          formFactor={deviceFormFactorFor({
            kind: "host",
            label: group.label,
            platform: group.platform
          })}
        />
      </span>
      <p className="min-w-0 flex-1 truncate text-m1-body font-medium leading-6 text-m1-ink">
        {group.label}
      </p>
      <DeviceStatus online={group.online} available={group.available} />
    </li>
  );
}

function SshHostRow({
  host,
  canSetup,
  settingUp,
  busy,
  expanded,
  error,
  onToggle,
  onSetup
}: {
  host: HostSshView;
  canSetup: boolean;
  settingUp: boolean;
  busy: boolean;
  expanded: boolean;
  error: string | null;
  onToggle?: () => void;
  onSetup?: () => void;
}) {
  const panelId = useId();
  const status = !host.available ? "Unavailable" : host.ready ? "Ready" : "Setup needed";
  const tone: "ready" | "waiting" | "offline" = !host.available
    ? "offline"
    : host.ready
      ? "ready"
      : "waiting";
  const actionable =
    canSetup && host.available && !host.ready && onToggle !== undefined && onSetup !== undefined;
  const content = (
    <>
      <DeviceIcon formFactor="server" className="h-4 w-4 shrink-0 text-m1-ink-3" />
      <div className="flex min-w-0 flex-1 flex-col">
        <p className="min-w-0 truncate font-mono text-m1-sm font-medium leading-5 text-m1-ink">
          {host.alias}
        </p>
        {host.address === null ? null : (
          <p className="min-w-0 truncate font-mono text-m1-xs leading-4 text-m1-ink-3">
            {host.address}
          </p>
        )}
      </div>
      <span className="inline-flex shrink-0 items-center gap-1.5 text-m1-xs leading-5 text-m1-ink-3">
        <StatusDot tone={tone} />
        {settingUp ? "Setting up…" : status}
      </span>
      {actionable ? (
        <ChevronRight
          className={cn(
            "h-4 w-4 shrink-0 text-m1-ink-3 transition-transform",
            expanded && "rotate-90"
          )}
          aria-hidden="true"
        />
      ) : null}
    </>
  );
  return (
    <li
      data-testid={`m1-hosts-ssh-${host.alias}`}
      data-ready={host.ready ? "true" : "false"}
      className="[&+&]:border-t [&+&]:border-m1-line"
    >
      {actionable ? (
        <>
          <button
            type="button"
            data-testid={`m1-hosts-ssh-row-${host.alias}`}
            aria-expanded={expanded}
            aria-controls={panelId}
            disabled={busy}
            onClick={onToggle}
            className={cn(
              "flex min-h-12 w-full items-center gap-3 px-4 py-2.5 text-left transition-colors enabled:hover:bg-m1-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-m1-signal-text",
              settingUp ? "cursor-wait" : "disabled:cursor-default"
            )}
          >
            {content}
          </button>
          {expanded ? (
            <div
              id={panelId}
              data-testid={`m1-hosts-ssh-steps-${host.alias}`}
              className="flex flex-col gap-2 border-t border-m1-line bg-m1-surface-2 px-4 py-3"
            >
              <p className="text-m1-xs leading-5 text-m1-ink-2">
                Cottage installs a small helper on{" "}
                <span className="font-mono text-m1-ink">{host.alias}</span> and starts its agent.
                Nothing is installed on this device.
              </p>
              <ol className="grid list-decimal gap-1 pl-4 text-m1-xs leading-5 text-m1-ink-2">
                <li>Check the SSH connection.</li>
                <li>
                  Copy the helper to <span className="font-mono">~/.cottage/bin/cottage-agent</span>
                  .
                </li>
                <li>Start it and confirm it answers.</li>
              </ol>
              {error === null ? null : (
                <p role="alert" className="text-m1-sm leading-5 text-m1-danger">
                  {error}
                </p>
              )}
              <div className="flex items-center justify-end gap-2">
                <M1Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={onToggle}
                >
                  Close
                </M1Button>
                <M1Button
                  type="button"
                  variant="primary"
                  size="sm"
                  data-testid={`m1-hosts-ssh-setup-${host.alias}`}
                  disabled={busy}
                  onClick={onSetup}
                  className="font-medium"
                >
                  {settingUp ? "Setting up…" : "Set up host"}
                </M1Button>
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <div className="flex min-h-12 items-center gap-3 px-4 py-2.5">{content}</div>
      )}
    </li>
  );
}

function SshGroup({
  group,
  localLabel,
  canSetup,
  openSetupKey,
  settingUpKey,
  setupError,
  onToggleSetup,
  onSetup
}: {
  group: HostDesktopGroup;
  localLabel: string;
  canSetup: boolean;
  openSetupKey: string | null;
  settingUpKey: string | null;
  setupError: string | null;
  onToggleSetup: (key: string) => void;
  onSetup: (alias: string) => void;
}) {
  const label = group.local ? localLabel : group.label;
  const formFactor = deviceFormFactorFor({
    kind: group.kind,
    label,
    platform: group.local ? getPlatformType() : group.platform
  });
  return (
    <section
      aria-label={`SSH hosts on ${label}`}
      data-testid={`m1-hosts-ssh-group-${group.deviceId}`}
      className={CARD_CLASS}
    >
      <div className="flex min-h-10 items-center gap-2 border-b border-m1-line bg-m1-surface-2 px-4 py-2">
        <DeviceIcon formFactor={formFactor} className="h-3.5 w-3.5 shrink-0 text-m1-ink-3" />
        <h3 className="min-w-0 truncate text-m1-title font-medium leading-6 text-m1-ink-2">
          {label}
        </h3>
      </div>
      <ul>
        {group.sshHosts.map((host) => {
          const rowKey = `${group.key}:${host.alias}`;
          return (
            <SshHostRow
              key={host.alias}
              host={host}
              canSetup={canSetup}
              settingUp={settingUpKey === rowKey}
              busy={settingUpKey !== null}
              expanded={openSetupKey === rowKey}
              error={openSetupKey === rowKey ? setupError : null}
              onToggle={() => onToggleSetup(rowKey)}
              onSetup={() => onSetup(host.alias)}
            />
          );
        })}
      </ul>
    </section>
  );
}

/** A desktop the Add SSH host form can write to (local native or remote control). */
interface AddSshTarget {
  readonly key: string;
  readonly deviceId: string;
  readonly label: string;
  readonly local: boolean;
}

export function HostsPage({
  onBack,
  showBack = false,
  entries,
  localDeviceId = null,
  currentLabel = null,
  listRemoteHosts = null,
  onRefresh = null,
  onAddSshHost = null,
  onSetupSshHost = null,
  onAddRemoteSshHost = null,
  onSetupRemoteSshHost = null
}: HostsPageProps) {
  const idBase = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const [remoteHosts, setRemoteHosts] = useState<ReadonlyMap<string, RemoteHostInfo> | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [refreshed, setRefreshed] = useState(false);
  const [addingHost, setAddingHost] = useState(false);
  const [hostAlias, setHostAlias] = useState("");
  const [hostName, setHostName] = useState("");
  const [hostUser, setHostUser] = useState("");
  const [hostPort, setHostPort] = useState("22");
  const [addError, setAddError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [settingUpKey, setSettingUpKey] = useState<string | null>(null);
  const [openSetupKey, setOpenSetupKey] = useState<string | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [addTargetKey, setAddTargetKey] = useState<string>("local");
  const mountedRef = useRef(true);
  const addDeviceAvailable = useSyncExternalStore(
    subscribeAddDeviceAvailability,
    isAddDeviceAvailable,
    () => false
  );
  const readyKeys = useSyncExternalStore(subscribeSshReadiness, getSshReadyKeys, getSshReadyKeys);

  const loadRemoteHosts = useCallback(async (): Promise<boolean> => {
    if (listRemoteHosts === null) return true;
    try {
      const hosts = await listRemoteHosts();
      if (!mountedRef.current) return true;
      setRemoteHosts(indexRemoteHosts(hosts));
      return true;
    } catch {
      return false;
    }
  }, [listRemoteHosts]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  useEffect(() => {
    void loadRemoteHosts();
  }, [loadRemoteHosts]);

  const inventory = buildHostsInventory({
    entries,
    localDeviceId,
    currentLabel,
    remoteHosts,
    readyKeys
  });

  /**
   * Desktops the Add SSH host form can target: this device through its native
   * helper, plus every online desktop advertising SSH over control. On a phone
   * there is no native helper, so only online remote desktops remain.
   */
  const addTargets = useMemo<readonly AddSshTarget[]>(() => {
    const targets: AddSshTarget[] = [];
    if (onAddSshHost !== null) {
      targets.push({
        key: "local",
        deviceId: inventory.thisDevice.deviceId,
        label: "This device",
        local: true
      });
    }
    if (onAddRemoteSshHost !== null) {
      for (const group of inventory.linked) {
        if (!group.canAddSsh) continue;
        targets.push({
          key: group.key,
          deviceId: group.deviceId,
          label: group.label,
          local: false
        });
      }
    }
    return targets;
  }, [inventory.linked, inventory.thisDevice.deviceId, onAddSshHost, onAddRemoteSshHost]);

  const selectedAddTarget =
    addTargets.find((target) => target.key === addTargetKey) ?? addTargets[0] ?? null;

  const handleRefresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshFailed(false);
    setRefreshed(false);
    let ok = true;
    if (onRefresh !== null) {
      try {
        await onRefresh();
      } catch {
        ok = false;
      }
    }
    if (listRemoteHosts !== null) {
      const listed = await loadRemoteHosts();
      ok = ok && listed;
    }
    if (!mountedRef.current) return;
    setRefreshFailed(!ok);
    setRefreshed(ok);
    setRefreshing(false);
  }, [listRemoteHosts, loadRemoteHosts, onRefresh, refreshing]);

  const closeAddForm = useCallback(() => {
    setAddingHost(false);
    setHostAlias("");
    setHostName("");
    setHostUser("");
    setHostPort("22");
    setAddError(null);
  }, []);

  const handleAddHost = useCallback(async () => {
    if (adding) return;
    const target =
      addTargets.find((candidate) => candidate.key === addTargetKey) ?? addTargets[0] ?? null;
    if (target === null) return;
    const alias = hostAlias.trim();
    const hostname = hostName.trim();
    const port = Number(hostPort.trim() || "22");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(alias)) {
      setAddError(ADD_HOST_ERRORS["host-alias-invalid"]!);
      return;
    }
    if (hostname === "") {
      setAddError(ADD_HOST_ERRORS["host-hostname-invalid"]!);
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setAddError(ADD_HOST_ERRORS["host-port-invalid"]!);
      return;
    }
    const input: RemoteHostInput = {
      alias,
      hostname,
      user: hostUser.trim() === "" ? null : hostUser.trim(),
      port
    };
    setAdding(true);
    setAddError(null);
    let addSucceeded = false;
    try {
      if (target.local) {
        await onAddSshHost!(input);
      } else {
        const added = await onAddRemoteSshHost!(target.deviceId, input);
        // On a phone `listRemoteHosts` is null, so the returned block is the
        // only metadata for the new row; merge it so its address can render.
        setRemoteHosts((current) => {
          const map = new Map(current ?? new Map());
          map.set(added.alias, added);
          return map;
        });
      }
      addSucceeded = true;
    } catch (error) {
      if (mountedRef.current) setAddError(addHostErrorText(error));
    } finally {
      if (mountedRef.current) setAdding(false);
    }
    if (!addSucceeded || !mountedRef.current) return;
    // The host was added. Refresh failures are reported separately and never
    // turn a successful add into an invitation to retry a duplicate alias.
    closeAddForm();
    setRefreshed(false);
    let refreshOk = true;
    if (target.local) refreshOk = await loadRemoteHosts();
    if (onRefresh !== null) {
      try {
        await onRefresh();
      } catch {
        refreshOk = false;
      }
    }
    if (!mountedRef.current) return;
    setRefreshFailed(!refreshOk);
    setRefreshed(refreshOk);
  }, [
    adding,
    addTargetKey,
    addTargets,
    closeAddForm,
    hostAlias,
    hostName,
    hostPort,
    hostUser,
    loadRemoteHosts,
    onAddRemoteSshHost,
    onAddSshHost,
    onRefresh
  ]);

  const handleToggleSetup = useCallback(
    (key: string) => {
      if (settingUpKey !== null) return;
      setSetupError(null);
      setOpenSetupKey((current) => (current === key ? null : key));
    },
    [settingUpKey]
  );

  const handleSetupHost = useCallback(
    async (group: HostDesktopGroup, alias: string) => {
      if (settingUpKey !== null) return;
      const setup = group.local
        ? onSetupSshHost
        : onSetupRemoteSshHost === null
          ? null
          : (aliasToSetup: string) => onSetupRemoteSshHost(group.deviceId, aliasToSetup);
      if (setup === null) return;
      const key = `${group.key}:${alias}`;
      setSettingUpKey(key);
      setSetupError(null);
      try {
        await setup(alias);
        markSshHostReady(sshHostReadinessKey(group.deviceId, alias));
        if (mountedRef.current) {
          setOpenSetupKey((current) => (current === key ? null : current));
        }
      } catch (error) {
        if (mountedRef.current) setSetupError(setupErrorText(error));
      } finally {
        if (mountedRef.current) setSettingUpKey(null);
      }
    },
    [onSetupRemoteSshHost, onSetupSshHost, settingUpKey]
  );

  const linkedSectionId = `${idBase}-linked`;
  const thisDeviceId = `${idBase}-this-device`;
  const sshSectionId = `${idBase}-ssh`;
  const addTargetSelectId = `${idBase}-add-target`;

  return (
    <div
      ref={rootRef}
      data-testid="m1-hosts-page"
      tabIndex={-1}
      role="region"
      aria-labelledby="m1-hosts-title"
      className="m1-scroll flex min-h-0 min-w-0 flex-1 justify-center overflow-y-auto overflow-x-clip focus:outline-none ![scrollbar-gutter:auto] md:![scrollbar-gutter:stable_both-edges] [@media(max-width:767px)]:![scrollbar-width:none] [@media(max-width:767px)]:[&::-webkit-scrollbar]:hidden"
    >
      <div className="flex w-full max-w-[680px] flex-col gap-6 px-4 py-6 md:px-6 md:py-8">
        <header className="flex min-w-0 items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-1">
            {showBack ? (
              <M1IconButton aria-label="Back to thread" onClick={onBack}>
                <ArrowLeft />
              </M1IconButton>
            ) : null}
            <h1
              id="m1-hosts-title"
              data-testid="m1-hosts-title"
              tabIndex={-1}
              className="text-m1-display font-semibold text-m1-ink focus:outline-none"
            >
              Devices
            </h1>
          </div>
          {addDeviceAvailable ? (
            <M1Button
              type="button"
              variant="secondary"
              size="md"
              aria-haspopup="dialog"
              aria-label="Link a device"
              data-testid="m1-hosts-link-device"
              onClick={(event) => requestAddDevice(event.currentTarget)}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Link a device
            </M1Button>
          ) : null}
        </header>

        <section aria-labelledby={thisDeviceId} className="flex flex-col gap-2">
          <h2 id={thisDeviceId} className={SECTION_LABEL_CLASS}>
            This device
          </h2>
          <div className={cn(CARD_CLASS, "flex min-h-14 items-center gap-3 px-4 py-3")}>
            <span
              aria-hidden="true"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-m1-signal-soft text-m1-signal-text"
            >
              <DeviceIcon
                formFactor={deviceFormFactorFor({
                  kind: "local",
                  label: inventory.thisDevice.label,
                  platform: getPlatformType()
                })}
              />
            </span>
            <p className="min-w-0 flex-1 truncate text-m1-body font-medium leading-6 text-m1-ink">
              {inventory.thisDevice.label}
            </p>
            {inventory.thisDevice.available ? null : (
              <span className="shrink-0 text-m1-xs leading-5 text-m1-ink-3">Chat only</span>
            )}
          </div>
        </section>

        <section aria-labelledby={linkedSectionId} className="flex flex-col gap-2">
          <h2 id={linkedSectionId} className={SECTION_LABEL_CLASS}>
            Linked devices
          </h2>
          {inventory.linked.length === 0 ? (
            <p className={EMPTY_CLASS}>No linked devices.</p>
          ) : (
            <ul className={CARD_CLASS}>
              {inventory.linked.map((group) => (
                <LinkedDeviceRow key={group.key} group={group} />
              ))}
            </ul>
          )}
        </section>

        <section aria-labelledby={sshSectionId} className="flex flex-col gap-2">
          <div className="flex min-h-7 items-center justify-between gap-2">
            <h2 id={sshSectionId} className={SECTION_LABEL_CLASS}>
              SSH hosts
            </h2>
            <div className="flex items-center gap-1">
              {addTargets.length === 0 ? null : (
                <M1IconButton
                  data-testid="m1-hosts-add-ssh"
                  aria-label="Add SSH host"
                  title="Add SSH host"
                  aria-expanded={addingHost}
                  onClick={() => {
                    setSetupError(null);
                    if (addingHost) closeAddForm();
                    else {
                      setAddTargetKey(addTargets[0]!.key);
                      setAddingHost(true);
                    }
                  }}
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                </M1IconButton>
              )}
              <M1IconButton
                data-testid="m1-hosts-refresh"
                aria-label="Refresh SSH hosts"
                title="Refresh SSH hosts"
                disabled={refreshing || (onRefresh === null && listRemoteHosts === null)}
                onClick={() => void handleRefresh()}
              >
                <RefreshCw
                  className={cn("h-4 w-4", refreshing && "motion-safe:animate-spin")}
                  aria-hidden="true"
                />
              </M1IconButton>
            </div>
          </div>
          {addingHost && addTargets.length > 0 ? (
            <form
              data-testid="m1-hosts-ssh-form"
              className="flex flex-col gap-3 rounded-m1-lg border border-m1-line bg-m1-surface p-4"
              onSubmit={(event) => {
                event.preventDefault();
                void handleAddHost();
              }}
            >
              {addTargets.length > 1 ? (
                <div className="flex flex-col gap-1">
                  <label
                    htmlFor={addTargetSelectId}
                    className="text-m1-xs font-medium leading-4 text-m1-ink-3"
                  >
                    Add to
                  </label>
                  <select
                    id={addTargetSelectId}
                    className={INPUT_CLASS}
                    value={selectedAddTarget?.key ?? ""}
                    onChange={(event) => {
                      setAddTargetKey(event.target.value);
                      setAddError(null);
                    }}
                  >
                    {addTargets.map((target) => (
                      <option key={target.key} value={target.key}>
                        {target.local ? "This device" : target.label}
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <p className="text-m1-xs leading-5 text-m1-ink-3">
                  {`On ${selectedAddTarget?.local ? "this device" : selectedAddTarget?.label}`}
                </p>
              )}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <input
                  aria-label="SSH name"
                  placeholder="Name"
                  autoComplete="off"
                  spellCheck={false}
                  value={hostAlias}
                  onChange={(event) => {
                    setHostAlias(event.target.value);
                    setAddError(null);
                  }}
                  className={INPUT_CLASS}
                />
                <input
                  aria-label="SSH hostname or IP"
                  placeholder="Hostname or IP"
                  autoComplete="off"
                  spellCheck={false}
                  value={hostName}
                  onChange={(event) => {
                    setHostName(event.target.value);
                    setAddError(null);
                  }}
                  className={INPUT_CLASS}
                />
                <input
                  aria-label="SSH user"
                  placeholder="User (optional)"
                  autoComplete="off"
                  spellCheck={false}
                  value={hostUser}
                  onChange={(event) => setHostUser(event.target.value)}
                  className={INPUT_CLASS}
                />
                <input
                  aria-label="SSH port"
                  placeholder="Port"
                  inputMode="numeric"
                  autoComplete="off"
                  value={hostPort}
                  onChange={(event) => {
                    setHostPort(event.target.value);
                    setAddError(null);
                  }}
                  className={INPUT_CLASS}
                />
              </div>
              {addError === null ? null : (
                <p role="alert" className="text-m1-sm leading-5 text-m1-danger">
                  {addError}
                </p>
              )}
              <div className="flex items-center justify-end gap-2">
                <M1Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={adding}
                  onClick={closeAddForm}
                >
                  Cancel
                </M1Button>
                <M1Button type="submit" variant="primary" size="sm" disabled={adding}>
                  {adding ? "Adding…" : "Add host"}
                </M1Button>
              </div>
            </form>
          ) : null}
          {refreshFailed ? (
            <p role="alert" className="text-m1-sm leading-5 text-m1-danger">
              Couldn&apos;t refresh.
            </p>
          ) : null}
          {refreshed ? (
            <p role="status" className="text-m1-xs leading-5 text-m1-ink-3">
              Refreshed.
            </p>
          ) : null}
          {inventory.sshGroups.length === 0 ? (
            <p className={EMPTY_CLASS}>No SSH hosts.</p>
          ) : (
            <div className="flex flex-col gap-3">
              {inventory.sshGroups.map((group) => (
                <SshGroup
                  key={group.key}
                  group={group}
                  localLabel={inventory.thisDevice.label}
                  canSetup={
                    group.local
                      ? onSetupSshHost !== null
                      : group.canAddSsh && onSetupRemoteSshHost !== null
                  }
                  openSetupKey={openSetupKey}
                  settingUpKey={settingUpKey}
                  setupError={setupError}
                  onToggleSetup={handleToggleSetup}
                  onSetup={(alias) => void handleSetupHost(group, alias)}
                />
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
