/**
 * Execution-device target model for the chat device picker.
 *
 * One list merges the account's synced device rows, control relay presence and
 * capability flags, plus SSH config aliases reported by online desktop hosts.
 * Local is always listed first as "This device". Offline or incapable entries
 * stay visible but disabled with a readable reason. On web the local entry is
 * chat-only: it stays selectable for local chat, while agent turns must target
 * an online host.
 *
 * Persistence stays in `conversation.executionDeviceId`: NULL/blank means this
 * device, a raw device id targets that host, and `ssh:<desktopId>:<alias>`
 * targets one SSH alias nested under that desktop. This file is pure: no React,
 * no Tauri, no network.
 */

import type { DeviceRow, M1Evolu } from "../evoluSchema";
import { allDevicesQuery } from "../evoluSchema";
import { shortDeviceId } from "../device";
import { isBrowserDeviceLabel, isGeneratedDeviceLabel } from "../deviceLabel";
import type { ControlPresence, HostCapabilities, PeerPresence } from "../control/protocol";
import { normalizeCapabilities } from "../control/protocol";

export const WEB_LOCAL_CHAT_ONLY_REASON =
  "Chat only on the web. Choose an online host to run agent turns.";
export const DEVICE_OFFLINE_REASON = "Offline. Open Cottage on this device to run turns here.";
export const DEVICE_HOST_CAPABILITY_REASON = "This device can't host agent turns.";
export const DEVICE_AGENT_CAPABILITY_REASON = "This device can't run agent turns.";
export const SSH_PARENT_OFFLINE_REASON = "Offline. Its desktop host is offline.";
export const SSH_UNAVAILABLE_REASON = "SSH isn't available on this desktop right now.";

export const EXECUTION_TARGET_SSH_PREFIX = "ssh:";
export const EXECUTION_TARGET_MAX_LENGTH = 100;

/** A selected execution target, before it is encoded for Evolu. */
export type ExecutionTarget =
  | { readonly kind: "local" }
  | { readonly kind: "host"; readonly deviceId: string }
  | { readonly kind: "ssh"; readonly desktopDeviceId: string; readonly sshAlias: string }
  | { readonly kind: "invalid"; readonly stored: string; readonly reason: string };

export const INVALID_EXECUTION_TARGET_REASON =
  "The saved device selection isn't valid. Choose a device.";

/** A linked/active device row as the picker needs it. */
export interface LinkedDeviceRecord {
  readonly deviceId: string;
  readonly label?: string | null;
  readonly revokedAt?: string | null;
  readonly state?: "active" | "revoked" | "unverified";
  /** Account-scoped opaque machine id; equal non-null values are one machine. */
  readonly machineId?: string | null;
  /** Native realm (`macos`, `windows`, `linux`, `android`, `ios`) or null. */
  readonly platform?: string | null;
  /** Row credential timestamp, used to pick the newest group representative. */
  readonly signedAt?: string | null;
}

/** One SSH config alias reported by a desktop host's `ssh.list`. */
export interface SshHostEntry {
  readonly alias: string;
  readonly hostname: string | null;
  readonly user: string | null;
  readonly port: number | null;
}

/** Which desktop reported which SSH aliases. */
export interface SshHostList {
  readonly deviceId: string;
  readonly hosts: readonly SshHostEntry[];
}

export interface ExecutionDeviceEntry {
  /** Stable key for React and focus bookkeeping; not persisted. */
  readonly key: string;
  /** Target encoded to `conversation.executionDeviceId` (null for local). */
  readonly persistedId: string | null;
  readonly target: ExecutionTarget;
  /** Local id, host device id, or the desktop hosting an SSH alias. */
  readonly deviceId: string;
  readonly label: string;
  readonly kind: "local" | "host" | "ssh";
  /** Native realm (`macos`, `windows`, `linux`, `android`, `ios`) or null. */
  readonly platform?: string | null;
  readonly sshAlias?: string;
  readonly parentKey?: string;
  /** 0 for top-level devices, 1 for SSH aliases nested under a desktop. */
  readonly depth: number;
  readonly local: boolean;
  readonly chatOnly: boolean;
  readonly online: boolean;
  readonly capabilities: HostCapabilities;
  readonly available: boolean;
  readonly disabledReason: string | null;
  /**
   * Every physical-machine group member id represented by this entry. Present
   * only when a group collapsed more than one id; lookup helpers canonicalize
   * saved targets that still name a non-representative copy.
   */
  readonly memberDeviceIds?: readonly string[];
}

const NO_CAPABILITIES: HostCapabilities = {
  host: false,
  agent: false,
  ssh: false,
  push: false
};

export function isEmptyCapabilities(capabilities: HostCapabilities): boolean {
  return !capabilities.host && !capabilities.agent && !capabilities.ssh && !capabilities.push;
}

/** Stable picker key for a target. */
export function executionTargetKey(target: ExecutionTarget): string {
  switch (target.kind) {
    case "local":
      return "local";
    case "host":
      return `host:${target.deviceId}`;
    case "ssh":
      return `ssh:${target.desktopDeviceId}:${target.sshAlias}`;
    case "invalid":
      return `invalid:${target.stored}`;
  }
}

/**
 * Encodes a target for `conversation.executionDeviceId`. Local is NULL, so old
 * rows and the default selection stay identical.
 */
export function encodeExecutionTarget(target: ExecutionTarget): string | null {
  switch (target.kind) {
    case "local":
      return null;
    case "host": {
      const trimmed = target.deviceId.trim();
      if (
        trimmed === "" ||
        trimmed.length > EXECUTION_TARGET_MAX_LENGTH ||
        trimmed.startsWith(EXECUTION_TARGET_SSH_PREFIX)
      ) {
        throw new Error("The execution device id is not valid.");
      }
      return trimmed;
    }
    case "ssh": {
      const desktop = target.desktopDeviceId.trim();
      const alias = target.sshAlias.trim();
      if (desktop === "" || alias === "" || desktop.includes(":") || alias.includes(":")) {
        throw new Error("The SSH execution target is not valid.");
      }
      const encoded = `${EXECUTION_TARGET_SSH_PREFIX}${desktop}:${alias}`;
      if (encoded.length > EXECUTION_TARGET_MAX_LENGTH) {
        throw new Error("The SSH execution target is too long to store.");
      }
      return encoded;
    }
    case "invalid":
      throw new Error("The saved execution target is not valid.");
  }
}

/** Maps every group member's old device id to its representative id. */
export type CanonicalDeviceIdMap = ReadonlyMap<string, string>;

const EMPTY_CANONICAL_IDS: CanonicalDeviceIdMap = new Map();

/**
 * Builds the old-id -> representative-id mapping from built entries. Local
 * group copies map to the local id, and host groups map to their representative
 * real device id. Un-grouped devices map to themselves.
 */
export function canonicalDeviceIdMap(
  entries: readonly ExecutionDeviceEntry[]
): CanonicalDeviceIdMap {
  const map = new Map<string, string>();
  for (const entry of entries) {
    if (entry.kind !== "local" && entry.kind !== "host") continue;
    const rep = entry.deviceId.trim();
    if (rep === "") continue;
    map.set(rep, rep);
    for (const member of entry.memberDeviceIds ?? []) {
      const id = member.trim();
      if (id !== "") map.set(id, rep);
    }
  }
  return map;
}

/**
 * Resolves a saved target through a canonical group map. `host` old ids map to
 * the representative host (or local when this machine is the representative);
 * `ssh:<oldId>:<alias>` maps to the representative desktop under the same
 * alias. An id absent from the map stays unchanged, so a missing or invalid
 * group still fails lookup and blocks instead of silently becoming local.
 */
export function resolveCanonicalExecutionTarget(
  target: ExecutionTarget,
  localDeviceId: string,
  canonicalIds: CanonicalDeviceIdMap
): ExecutionTarget {
  const local = localDeviceId.trim();
  if (target.kind === "host") {
    const mapped = canonicalIds.get(target.deviceId.trim()) ?? target.deviceId;
    if (local !== "" && mapped === local) return { kind: "local" };
    return mapped === target.deviceId ? target : { kind: "host", deviceId: mapped };
  }
  if (target.kind === "ssh") {
    const mapped = canonicalIds.get(target.desktopDeviceId.trim()) ?? target.desktopDeviceId;
    if (mapped === target.desktopDeviceId) return target;
    return { kind: "ssh", desktopDeviceId: mapped, sshAlias: target.sshAlias };
  }
  return target;
}

/**
 * Decodes a stored `executionDeviceId`. NULL/blank or this device's own id is
 * the local target. A malformed or ambiguous `ssh:` value becomes an
 * `invalid` target that blocks sends and stays visible for recovery; it never
 * silently runs on this device. An optional canonical group map resolves saved
 * targets that still name a non-representative copy of a physical machine.
 */
export function decodeExecutionTarget(
  stored: string | null | undefined,
  localDeviceId: string,
  canonicalIds: CanonicalDeviceIdMap = EMPTY_CANONICAL_IDS
): ExecutionTarget {
  if (typeof stored !== "string") return { kind: "local" };
  const trimmed = stored.trim();
  if (trimmed === "" || trimmed === localDeviceId.trim()) return { kind: "local" };
  if (trimmed.startsWith(EXECUTION_TARGET_SSH_PREFIX)) {
    const rest = trimmed.slice(EXECUTION_TARGET_SSH_PREFIX.length);
    const separator = rest.indexOf(":");
    if (separator > 0) {
      const desktopDeviceId = rest.slice(0, separator);
      const sshAlias = rest.slice(separator + 1);
      if (
        desktopDeviceId !== "" &&
        sshAlias !== "" &&
        !desktopDeviceId.includes(":") &&
        !sshAlias.includes(":")
      ) {
        return resolveCanonicalExecutionTarget(
          { kind: "ssh", desktopDeviceId, sshAlias },
          localDeviceId,
          canonicalIds
        );
      }
    }
    // A malformed SSH selection must block sends and stay visible in the
    // picker; never silently run the turn on this device instead.
    return {
      kind: "invalid",
      stored: trimmed,
      reason: INVALID_EXECUTION_TARGET_REASON
    };
  }
  return resolveCanonicalExecutionTarget(
    { kind: "host", deviceId: trimmed },
    localDeviceId,
    canonicalIds
  );
}

/**
 * Reads non-deleted device rows for the picker. Labels fall back at build time.
 * Revoked rows stay in the result so a device that is still online (revocation
 * is attribution metadata) can keep its saved label instead of a short id.
 */
function deletedRow(value: unknown): boolean {
  return value === 1 || value === true;
}

export async function readLinkedDevices(
  evolu: Pick<M1Evolu, "loadQuery">
): Promise<readonly LinkedDeviceRecord[]> {
  const rows: readonly DeviceRow[] = await evolu.loadQuery(allDevicesQuery);
  const seen = new Set<string>();
  const result: LinkedDeviceRecord[] = [];
  for (const row of rows) {
    if (deletedRow(row.isDeleted)) continue;
    const deviceId = typeof row.deviceId === "string" ? row.deviceId.trim() : "";
    if (deviceId === "" || seen.has(deviceId)) continue;
    seen.add(deviceId);
    const label =
      typeof row.label === "string" && row.label.trim() !== "" ? row.label.trim() : null;
    const machineId =
      typeof row.machineId === "string" && row.machineId.trim() !== ""
        ? row.machineId.trim()
        : null;
    const platform =
      typeof row.platform === "string" && row.platform.trim() !== "" ? row.platform.trim() : null;
    const signedAt =
      typeof row.signedAt === "string" && row.signedAt.trim() !== "" ? row.signedAt.trim() : null;
    const revokedAt =
      typeof row.revokedAt === "string" && row.revokedAt.trim() !== ""
        ? row.revokedAt.trim()
        : null;
    result.push({
      deviceId,
      label,
      revokedAt,
      state: revokedAt === null ? "active" : "revoked",
      machineId,
      platform,
      signedAt
    });
  }
  return result;
}

/**
 * Parses one `ssh.list` result `{hosts:[{alias,hostname,user,port}]}`. Entries
 * without a non-empty alias are dropped instead of inventing a target.
 */
export function parseSshHostList(raw: unknown): readonly SshHostEntry[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  const hosts = (raw as Record<string, unknown>).hosts;
  if (!Array.isArray(hosts)) return [];
  const seen = new Set<string>();
  const result: SshHostEntry[] = [];
  for (const item of hosts) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const alias = typeof record.alias === "string" ? record.alias.trim() : "";
    if (alias === "" || seen.has(alias)) continue;
    seen.add(alias);
    const hostname =
      typeof record.hostname === "string" && record.hostname.trim() !== ""
        ? record.hostname.trim()
        : null;
    const user =
      typeof record.user === "string" && record.user.trim() !== "" ? record.user.trim() : null;
    const port =
      typeof record.port === "number" && Number.isInteger(record.port) && record.port > 0
        ? record.port
        : null;
    result.push({ alias, hostname, user, port });
  }
  return result;
}

export interface BuildExecutionDevicesInput {
  readonly localDeviceId: string;
  /** True for a browser build where this device cannot run agent turns. */
  readonly isWeb: boolean;
  readonly devices: readonly LinkedDeviceRecord[];
  readonly presence?: ControlPresence | readonly PeerPresence[];
  /**
   * Cached or freshly read SSH aliases per desktop host. Children stay listed
   * (disabled) when the desktop goes offline if their aliases were read before.
   */
  readonly sshHosts?: ReadonlyMap<string, readonly SshHostEntry[]> | readonly SshHostList[];
  /** Optional last-known capabilities for offline hosts, e.g. from a prior presence event. */
  readonly knownCapabilities?: ReadonlyMap<string, HostCapabilities>;
}

function onlineList(
  presence: ControlPresence | readonly PeerPresence[] | undefined
): readonly PeerPresence[] {
  if (presence === undefined) return [];
  if (Array.isArray(presence)) return presence as readonly PeerPresence[];
  const maybe = presence as ControlPresence;
  return Array.isArray(maybe.online) ? maybe.online : [];
}

function sshMapOf(
  sshHosts: BuildExecutionDevicesInput["sshHosts"]
): ReadonlyMap<string, readonly SshHostEntry[]> {
  const map = new Map<string, readonly SshHostEntry[]>();
  if (sshHosts === undefined) return map;
  if (sshHosts instanceof Map) {
    for (const [deviceId, hosts] of sshHosts) map.set(deviceId, hosts);
    return map;
  }
  for (const entry of sshHosts as readonly SshHostList[]) {
    if (typeof entry.deviceId === "string" && entry.deviceId.trim() !== "") {
      map.set(entry.deviceId.trim(), entry.hosts);
    }
  }
  return map;
}

function nonEmptyText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function normalizeRealm(value: string | null): string | null {
  if (value === null) return null;
  const lower = value.toLowerCase();
  if (lower === "ios" || lower === "iphone" || lower === "ipad") return "ios";
  return lower;
}

const LEGACY_NATIVE_LABEL =
  /^(?:Confide|Cottage) on (Android|iPhone|iPad|iOS|macOS|Windows|Linux)$/;

/**
 * Derives a native realm from a historical `Confide on ...` or current
 * `Cottage on ...` generated label. Both names are persisted row data.
 */
function legacyPlatformFromLabel(label: string | null): string | null {
  if (label === null) return null;
  const match = LEGACY_NATIVE_LABEL.exec(label.trim());
  return match === null ? null : normalizeRealm(match[1]!);
}

function platformOfRecord(record: LinkedDeviceRecord): string | null {
  return (
    normalizeRealm(nonEmptyText(record.platform)) ??
    legacyPlatformFromLabel(nonEmptyText(record.label))
  );
}

/** Newest `signedAt` first; ties and missing times order by deviceId ascending. */
function compareNewest(left: LinkedDeviceRecord, right: LinkedDeviceRecord): number {
  const leftRaw = nonEmptyText(left.signedAt) ?? "";
  const rightRaw = nonEmptyText(right.signedAt) ?? "";
  const leftTime = leftRaw === "" ? NaN : Date.parse(leftRaw);
  const rightTime = rightRaw === "" ? NaN : Date.parse(rightRaw);
  if (!Number.isNaN(leftTime) && !Number.isNaN(rightTime) && leftTime !== rightTime) {
    return rightTime - leftTime;
  }
  if (!Number.isNaN(leftTime) && Number.isNaN(rightTime)) return -1;
  if (Number.isNaN(leftTime) && !Number.isNaN(rightTime)) return 1;
  if (leftRaw !== rightRaw) return leftRaw < rightRaw ? 1 : -1;
  return left.deviceId < right.deviceId ? -1 : left.deviceId > right.deviceId ? 1 : 0;
}

function uniqueIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    const trimmed = id.trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/** Representative priority: local, then an online member, then the newest. */
function chooseRepresentative(
  members: readonly LinkedDeviceRecord[],
  localId: string,
  online: ReadonlyMap<string, HostCapabilities>
): LinkedDeviceRecord {
  const local = members.find((member) => member.deviceId === localId);
  if (local !== undefined) return local;
  const onlineMembers = members.filter((member) => online.has(member.deviceId));
  const pool = onlineMembers.length > 0 ? onlineMembers : members;
  return [...pool].sort(compareNewest)[0]!;
}

/** Prefer the newest non-generated label/model over old generated defaults. */
function pickGroupLabel(members: readonly LinkedDeviceRecord[], repId: string): string {
  const sorted = [...members].sort(compareNewest);
  for (const member of sorted) {
    const label = nonEmptyText(member.label);
    if (label !== null && !isGeneratedDeviceLabel(label)) return label;
  }
  for (const member of sorted) {
    const label = nonEmptyText(member.label);
    if (label !== null) return label;
  }
  return shortDeviceId(repId);
}

/** Merges SSH aliases from group members in deterministic first-seen order. */
export function mergeSshHosts(
  memberIds: readonly string[],
  sshHosts: ReadonlyMap<string, readonly SshHostEntry[]>
): readonly SshHostEntry[] {
  const seen = new Set<string>();
  const result: SshHostEntry[] = [];
  for (const id of memberIds) {
    for (const host of sshHosts.get(id) ?? []) {
      if (seen.has(host.alias)) continue;
      seen.add(host.alias);
      result.push(host);
    }
  }
  return result;
}

/**
 * Builds the flat picker list in display order: local first, each remaining
 * device in table/presence order, with its SSH aliases immediately nested
 * underneath. Copies of one physical machine (same non-null account-scoped
 * machineId) collapse into one entry keyed by the representative's real id.
 * Offline legacy platform-label rows are hidden from this inventory only; no
 * device row is deleted, revoked, or filtered from management queries.
 */
export function buildExecutionDevices(
  input: BuildExecutionDevicesInput
): readonly ExecutionDeviceEntry[] {
  const localId = input.localDeviceId.trim();
  const web = input.isWeb;
  const online = new Map<string, HostCapabilities>();
  for (const peer of onlineList(input.presence)) {
    online.set(peer.deviceId, normalizeCapabilities(peer.capabilities));
  }
  const sshHosts = sshMapOf(input.sshHosts);
  const known = input.knownCapabilities;

  /** `platform: "web"` or a legacy browser label marks a web client. */
  const webClientRecord = (record: LinkedDeviceRecord): boolean => {
    const platform = platformOfRecord(record);
    if (platform === "web") return true;
    if (platform !== null) return false;
    const label = nonEmptyText(record.label);
    return label !== null && isBrowserDeviceLabel(label);
  };

  const records: LinkedDeviceRecord[] = [];
  const seen = new Set<string>();
  const hiddenWebIds = new Set<string>();
  const revokedFallbacks = new Map<string, Pick<LinkedDeviceRecord, "label" | "platform">>();
  for (const record of input.devices) {
    const id = typeof record.deviceId === "string" ? record.deviceId.trim() : "";
    if (id === "") continue;
    const revoked =
      record.state === "revoked" ||
      (record.revokedAt !== null && record.revokedAt !== undefined && record.revokedAt !== "");
    if (revoked) {
      if (!revokedFallbacks.has(id)) {
        revokedFallbacks.set(id, {
          label: nonEmptyText(record.label),
          platform: nonEmptyText(record.platform)
        });
      }
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    if (id !== localId && webClientRecord(record)) {
      hiddenWebIds.add(id);
      continue;
    }
    records.push({
      ...record,
      deviceId: id,
      machineId: nonEmptyText(record.machineId),
      platform: nonEmptyText(record.platform),
      signedAt: nonEmptyText(record.signedAt)
    });
  }
  // Presence may know a device before its row arrives, or while its row is
  // revoked. It is still a listed account device; reuse the saved label from a
  // revoked row rather than showing only the short id.
  for (const peer of online.keys()) {
    if (seen.has(peer) || peer === localId) continue;
    if (hiddenWebIds.has(peer)) {
      seen.add(peer);
      continue;
    }
    // A presence-only peer that advertises no control capability cannot run
    // turns or host SSH; hide it the same way as a browser client.
    if (isEmptyCapabilities(online.get(peer) ?? NO_CAPABILITIES)) {
      seen.add(peer);
      continue;
    }
    seen.add(peer);
    const fallback = revokedFallbacks.get(peer);
    records.push({
      deviceId: peer,
      label: fallback?.label ?? null,
      state: "active",
      machineId: null,
      platform: fallback?.platform ?? null,
      signedAt: null
    });
  }

  // Platforms with at least one identified active row. Offline legacy rows
  // carrying an old generated platform label for that platform are duplicates
  // written before machineId existed, so hide them from this inventory.
  const identifiedPlatforms = new Set<string>();
  for (const record of records) {
    if (record.machineId === null) continue;
    const platform = platformOfRecord(record);
    if (platform !== null) identifiedPlatforms.add(platform);
  }
  const visibleRecords = records.filter((record) => {
    if (record.deviceId === localId) return true;
    if (record.machineId !== null) return true;
    // An online legacy row stays visible so it can update and report its id.
    if (online.has(record.deviceId)) return true;
    const legacyPlatform = legacyPlatformFromLabel(nonEmptyText(record.label));
    if (legacyPlatform === null) return true;
    return !identifiedPlatforms.has(legacyPlatform);
  });

  const groups = new Map<string, LinkedDeviceRecord[]>();
  for (const record of visibleRecords) {
    const machineId = nonEmptyText(record.machineId);
    if (machineId === null) continue;
    const members = groups.get(machineId);
    if (members === undefined) groups.set(machineId, [record]);
    else members.push(record);
  }
  const localMachineIds = new Set<string>();
  for (const [machineId, members] of groups) {
    if (members.some((member) => member.deviceId === localId)) localMachineIds.add(machineId);
  }
  const localGroupIds: string[] = [];
  if (localId !== "") {
    for (const [machineId, members] of groups) {
      if (!localMachineIds.has(machineId)) continue;
      for (const member of members) localGroupIds.push(member.deviceId);
    }
  }
  const localMemberIds = uniqueIds([localId, ...localGroupIds]);
  const groupReps = new Map<string, LinkedDeviceRecord>();
  for (const [machineId, members] of groups) {
    if (localMachineIds.has(machineId)) continue;
    groupReps.set(machineId, chooseRepresentative(members, localId, online));
  }

  const entries: ExecutionDeviceEntry[] = [];

  /**
   * Nests a desktop's SSH aliases under its entry. The local desktop's own
   * aliases are first-class run targets too; on the web they stay listed but
   * disabled because this browser cannot run the turn.
   */
  const pushSshChildren = (
    parentKey: string,
    deviceId: string,
    hosts: readonly SshHostEntry[],
    isOnline: boolean,
    capabilities: HostCapabilities,
    localDesktop: boolean
  ): void => {
    const showSsh = localDesktop
      ? hosts.length > 0
      : isOnline
        ? capabilities.ssh
        : hosts.length > 0;
    if (!showSsh) return;
    for (const host of hosts) {
      let sshAvailable = true;
      let sshReason: string | null = null;
      if (localDesktop) {
        if (web) {
          sshAvailable = false;
          sshReason = WEB_LOCAL_CHAT_ONLY_REASON;
        }
      } else if (!isOnline) {
        sshAvailable = false;
        sshReason = SSH_PARENT_OFFLINE_REASON;
      } else if (!capabilities.ssh) {
        sshAvailable = false;
        sshReason = SSH_UNAVAILABLE_REASON;
      } else if (!capabilities.host || !capabilities.agent) {
        sshAvailable = false;
        sshReason = !capabilities.host
          ? DEVICE_HOST_CAPABILITY_REASON
          : DEVICE_AGENT_CAPABILITY_REASON;
      }
      entries.push({
        key: `ssh:${deviceId}:${host.alias}`,
        persistedId: `${EXECUTION_TARGET_SSH_PREFIX}${deviceId}:${host.alias}`,
        target: {
          kind: "ssh",
          desktopDeviceId: deviceId,
          sshAlias: host.alias
        },
        deviceId,
        label: host.alias,
        kind: "ssh",
        sshAlias: host.alias,
        parentKey,
        depth: 1,
        local: false,
        chatOnly: localDesktop && web,
        online: isOnline,
        capabilities,
        available: sshAvailable,
        disabledReason: sshReason
      });
    }
  };

  if (localId !== "") {
    entries.push({
      key: "local",
      persistedId: null,
      target: { kind: "local" },
      deviceId: localId,
      label: "This device",
      kind: "local",
      depth: 0,
      local: true,
      chatOnly: web,
      online: true,
      capabilities: NO_CAPABILITIES,
      available: true,
      disabledReason: null,
      ...(localMemberIds.length > 1 ? { memberDeviceIds: localMemberIds } : {})
    });
    pushSshChildren(
      "local",
      localId,
      mergeSshHosts(localMemberIds, sshHosts),
      true,
      NO_CAPABILITIES,
      true
    );
  }

  const pushHost = (rep: LinkedDeviceRecord, members: readonly LinkedDeviceRecord[]): void => {
    const memberIds = uniqueIds([rep.deviceId, ...members.map((member) => member.deviceId)]);
    const onlineCapabilities: HostCapabilities[] = [];
    for (const member of members) {
      const memberCapabilities = online.get(member.deviceId);
      if (memberCapabilities !== undefined) onlineCapabilities.push(memberCapabilities);
    }
    const isOnline = onlineCapabilities.length > 0;
    let capabilities = NO_CAPABILITIES;
    if (isOnline) {
      // A group is represented by one online member, but capabilities can be
      // split across copies of the same machine; keep everything any online
      // member advertises so the group does not lose host/agent/ssh support.
      capabilities = {
        host: onlineCapabilities.some((memberCapabilities) => memberCapabilities.host),
        agent: onlineCapabilities.some((memberCapabilities) => memberCapabilities.agent),
        ssh: onlineCapabilities.some((memberCapabilities) => memberCapabilities.ssh),
        push: onlineCapabilities.some((memberCapabilities) => memberCapabilities.push)
      };
    } else {
      for (const member of members) {
        const knownCapabilities = known?.get(member.deviceId);
        if (knownCapabilities !== undefined) {
          capabilities = knownCapabilities;
          break;
        }
      }
    }
    const label =
      members.length > 1
        ? pickGroupLabel(members, rep.deviceId)
        : (nonEmptyText(rep.label) ?? shortDeviceId(rep.deviceId));

    let available = true;
    let disabledReason: string | null = null;
    if (!isOnline) {
      available = false;
      disabledReason = DEVICE_OFFLINE_REASON;
    } else if (!capabilities.host) {
      available = false;
      disabledReason = DEVICE_HOST_CAPABILITY_REASON;
    } else if (!capabilities.agent) {
      available = false;
      disabledReason = DEVICE_AGENT_CAPABILITY_REASON;
    }

    const platform = platformOfRecord(rep);
    const hostKey = `host:${rep.deviceId}`;
    entries.push({
      key: hostKey,
      persistedId: rep.deviceId,
      target: { kind: "host", deviceId: rep.deviceId },
      deviceId: rep.deviceId,
      label,
      kind: "host",
      depth: 0,
      local: false,
      chatOnly: false,
      online: isOnline,
      capabilities,
      available,
      disabledReason,
      ...(platform !== null ? { platform } : {}),
      ...(memberIds.length > 1 ? { memberDeviceIds: memberIds } : {})
    });

    pushSshChildren(
      hostKey,
      rep.deviceId,
      mergeSshHosts(memberIds, sshHosts),
      isOnline,
      capabilities,
      false
    );
  };

  const emittedGroups = new Set<string>();
  for (const record of visibleRecords) {
    if (record.deviceId === localId) continue;
    const machineId = nonEmptyText(record.machineId);
    if (machineId !== null) {
      if (localMachineIds.has(machineId) || emittedGroups.has(machineId)) continue;
      emittedGroups.add(machineId);
      const members = groups.get(machineId) ?? [record];
      const rep = groupReps.get(machineId) ?? record;
      pushHost(rep, members);
      continue;
    }
    pushHost(record, [record]);
  }

  return entries;
}

function canonicalTargetForEntries(
  entries: readonly ExecutionDeviceEntry[],
  target: ExecutionTarget
): ExecutionTarget {
  if (target.kind === "local" || target.kind === "invalid") return target;
  const localId = entries.find((entry) => entry.kind === "local")?.deviceId ?? "";
  return resolveCanonicalExecutionTarget(target, localId, canonicalDeviceIdMap(entries));
}

/**
 * Finds the display entry for a target, resolving old group member ids to the
 * representative. A missing target has no entry; it never falls back to local.
 */
export function findExecutionEntry(
  entries: readonly ExecutionDeviceEntry[],
  target: ExecutionTarget
): ExecutionDeviceEntry | null {
  const resolved = canonicalTargetForEntries(entries, target);
  const key = executionTargetKey(resolved);
  return entries.find((entry) => entry.key === key) ?? null;
}

export function currentExecutionEntry(
  entries: readonly ExecutionDeviceEntry[],
  target: ExecutionTarget
): ExecutionDeviceEntry | null {
  if (target.kind === "local") {
    return entries.find((entry) => entry.kind === "local") ?? null;
  }
  const resolved = canonicalTargetForEntries(entries, target);
  const key = executionTargetKey(resolved);
  return entries.find((entry) => entry.key === key) ?? null;
}

/**
 * True when a selected target can run agent turns right now. A stale or
 * removed host selection is unavailable rather than silently local.
 */
export function executionEntryBlocker(
  entry: ExecutionDeviceEntry | null,
  target: ExecutionTarget
): string | null {
  if (target.kind === "invalid") return target.reason;
  if (entry === null) {
    if (target.kind === "local") return null;
    return "The selected device isn't available right now.";
  }
  if (!entry.available) return entry.disabledReason ?? "The selected device isn't available.";
  return null;
}

export function capabilitiesOfPresence(
  presence: ControlPresence | readonly PeerPresence[]
): ReadonlyMap<string, HostCapabilities> {
  const map = new Map<string, HostCapabilities>();
  for (const peer of onlineList(presence)) {
    map.set(peer.deviceId, normalizeCapabilities(peer.capabilities));
  }
  return map;
}
