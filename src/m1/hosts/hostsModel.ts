/**
 * Hosts inventory, derived from the execution model the chat already builds.
 *
 * The page never asks the network for device identity: entries arrive from the
 * same `buildExecutionDevices` result the Run on picker uses, and the SSH host
 * addresses are optional metadata read from the local/peer SSH config. Missing
 * metadata leaves the alias alone instead of inventing an address.
 */

import { shortDeviceId } from "../device";
import type { RemoteHostInfo } from "../agentRemote";
import type { ExecutionDeviceEntry } from "../remoteControl/deviceModel";

function remoteHostAddress(host: RemoteHostInfo): string {
  const address = [host.user, host.hostname]
    .filter((part) => part !== null && part !== "")
    .join("@");
  if (address === "") return "";
  return `${address}:${host.port}`;
}

export interface HostSshView {
  readonly alias: string;
  readonly address: string | null;
  readonly available: boolean;
  readonly disabledReason: string | null;
  /** True only after a successful connect confirmed the remote helper is installed. */
  readonly ready: boolean;
}

export interface HostDesktopGroup {
  readonly key: string;
  readonly deviceId: string;
  readonly label: string;
  readonly kind: "local" | "host";
  /** Native realm (`macos`, `windows`, `linux`, `android`, `ios`) or null. */
  readonly platform?: string | null;
  readonly local: boolean;
  readonly online: boolean;
  readonly available: boolean;
  readonly disabledReason: string | null;
  /** True when the owning desktop advertises SSH capability over control. */
  readonly canSsh: boolean;
  /** True when the desktop is an online SSH add/setup target right now. */
  readonly canAddSsh: boolean;
  readonly sshHosts: readonly HostSshView[];
}

export interface HostsInventory {
  readonly thisDevice: {
    readonly deviceId: string;
    readonly shortId: string | null;
    readonly label: string;
    readonly chatOnly: boolean;
    readonly available: boolean;
    readonly disabledReason: string | null;
  };
  readonly linked: readonly HostDesktopGroup[];
  /** SSH aliases grouped by the desktop whose SSH config owns them. */
  readonly sshGroups: readonly HostDesktopGroup[];
  readonly hasSshHosts: boolean;
}

function sshViewsFor(
  entries: readonly ExecutionDeviceEntry[],
  parentKey: string,
  remoteHosts: ReadonlyMap<string, RemoteHostInfo> | null,
  readyKeys: ReadonlySet<string>
): readonly HostSshView[] {
  return entries
    .filter((entry) => entry.kind === "ssh" && entry.parentKey === parentKey)
    .map((entry) => {
      const alias = entry.sshAlias ?? entry.label;
      const info = remoteHosts?.get(alias) ?? null;
      const address = info === null ? null : remoteHostAddress(info) || null;
      return {
        alias,
        address,
        available: entry.available,
        disabledReason: entry.disabledReason,
        ready: readyKeys.has(entry.key)
      };
    });
}

/** Builds the Hosts page view from picker entries and optional SSH metadata. */
export function buildHostsInventory(input: {
  readonly entries: readonly ExecutionDeviceEntry[];
  readonly localDeviceId?: string | null;
  readonly currentLabel?: string | null;
  readonly remoteHosts?: ReadonlyMap<string, RemoteHostInfo> | null;
  /** Keys of SSH hosts whose helper a successful connect has confirmed. */
  readonly readyKeys?: ReadonlySet<string>;
}): HostsInventory {
  const { entries } = input;
  const remoteHosts = input.remoteHosts ?? null;
  const readyKeys = input.readyKeys ?? new Set<string>();
  const localDeviceId = input.localDeviceId?.trim() ?? "";
  const localEntry = entries.find((entry) => entry.kind === "local") ?? null;
  const localLabel = (input.currentLabel?.trim() || localEntry?.label || "This device").slice(
    0,
    100
  );

  const localGroup: HostDesktopGroup = {
    key: "local",
    deviceId: localEntry?.deviceId ?? localDeviceId,
    label: localLabel,
    kind: "local",
    local: true,
    online: true,
    available: localEntry?.available ?? true,
    disabledReason: localEntry?.disabledReason ?? null,
    canSsh: false,
    canAddSsh: false,
    sshHosts: sshViewsFor(entries, "local", remoteHosts, readyKeys),
    ...(localEntry?.platform != null ? { platform: localEntry.platform } : {})
  };

  const linked: HostDesktopGroup[] = entries
    .filter((entry) => entry.kind === "host")
    .map((entry) => ({
      key: entry.key,
      deviceId: entry.deviceId,
      label: entry.label,
      kind: "host" as const,
      local: false,
      online: entry.online,
      available: entry.available,
      disabledReason: entry.disabledReason,
      canSsh: entry.capabilities.ssh,
      canAddSsh: entry.online && entry.capabilities.ssh,
      sshHosts: sshViewsFor(entries, entry.key, remoteHosts, readyKeys),
      ...(entry.platform != null ? { platform: entry.platform } : {})
    }));

  const sshGroups: HostDesktopGroup[] = [
    ...(localGroup.sshHosts.length > 0 ? [localGroup] : []),
    ...linked.filter((group) => group.sshHosts.length > 0)
  ];

  return {
    thisDevice: {
      deviceId: localGroup.deviceId,
      shortId: localGroup.deviceId === "" ? null : shortDeviceId(localGroup.deviceId),
      label: localLabel,
      chatOnly: localEntry?.chatOnly ?? false,
      available: localGroup.available,
      disabledReason: localGroup.disabledReason
    },
    linked,
    sshGroups,
    hasSshHosts: sshGroups.length > 0
  };
}

/**
 * Indexes `remoteCommands.hosts()` metadata by alias for the page view. Duplicate
 * aliases keep the first report, matching SSH config's first-match lookup.
 */
export function indexRemoteHosts(
  hosts: readonly RemoteHostInfo[]
): ReadonlyMap<string, RemoteHostInfo> {
  const map = new Map<string, RemoteHostInfo>();
  for (const host of hosts) {
    if (host.alias.trim() === "" || map.has(host.alias)) continue;
    map.set(host.alias, host);
  }
  return map;
}
