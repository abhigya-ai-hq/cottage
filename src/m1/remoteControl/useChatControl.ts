/**
 * Chat-level control hook: account device list, picker selection persistence,
 * SSH alias discovery, approval routing, and the remote prompt entry point.
 *
 * Pure model work lives in `deviceModel.ts`, `eventBridge.ts`, and
 * `remotePrompt.ts`; this file only holds React state and subscriptions.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentEventSource } from "../useAgentHistory";
import type { RemoteHostInfo } from "../agentRemote";
import { readExecutionDeviceId, setExecutionDeviceId } from "../controlTargets";
import { markSshHostReady, sshHostReadinessKey } from "../hosts/sshReadiness";
import { allDevicesQuery } from "../evoluSchema";
import {
  buildExecutionDevices,
  canonicalDeviceIdMap,
  currentExecutionEntry,
  decodeExecutionTarget,
  encodeExecutionTarget,
  executionEntryBlocker,
  parseSshHostList,
  readLinkedDevices,
  resolveCanonicalExecutionTarget,
  type ExecutionDeviceEntry,
  type ExecutionTarget,
  type LinkedDeviceRecord,
  type SshHostEntry
} from "./deviceModel";
import { hasLocalTargetOverride, setLocalTargetOverride } from "./conversationTargetOverride";
import {
  effectiveRunTarget,
  type ProjectRunTargetStorage,
  type ResolvedProjectRunTarget,
  type StoredProjectRunTarget
} from "./projectRunTarget";
import type { RemoteTarget } from "../remote/remoteTarget";
import type { PermissionMode } from "../permissionMode";
import {
  EMPTY_REMOTE_CONTROLLER_STATE,
  isAlreadyResolvedError,
  REMOTE_CONTROLLER_DISCONNECTED_MESSAGE,
  REMOTE_CONTROLLER_OFFLINE_MESSAGE,
  type RemoteControllerState
} from "./controllerModel";
import { createControlEventHub, type ControlEventHub } from "./eventBridge";
import {
  prepareRemoteControl,
  REMOTE_PROMPT_CONFIG_MESSAGE,
  RemoteControlPromptError,
  sendRemotePrompt
} from "./remotePrompt";
import { useRemoteController } from "./useRemoteController";
import type { ControlPort, ControlPresence, ControlStatus, M1ChatControl } from "./types";

export const TARGET_LOADING_REASON = "Checking the selected device for this thread…";
const NEW_CHAT_KEY = "__new_chat__";
const LOCAL_TARGET: ExecutionTarget = { kind: "local" };

function hostDeviceIdOf(target: ExecutionTarget): string | null {
  if (target.kind === "host") return target.deviceId;
  if (target.kind === "ssh") return target.desktopDeviceId;
  return null;
}

export interface ChatApprovalResolution {
  readonly conversationId: string;
  readonly approvalRequestId: string;
  readonly confirmed: boolean;
}

/** Runtime object M1Chat hands to ChatPanel for picker rendering and prompt routing. */
export interface ChatControlRuntime {
  readonly entries: readonly ExecutionDeviceEntry[];
  readonly currentTarget: ExecutionTarget;
  /** The resolved effective target and remote folder for this view. */
  readonly currentRun: ResolvedProjectRunTarget;
  /** Why the selected target cannot run a turn right now, or null when it can. */
  readonly blocker: string | null;
  readonly remoteActive: boolean;
  /** True while the persisted target for the opened conversation is still loading. */
  readonly targetLoading: boolean;
  readonly eventSource: AgentEventSource | null;
  /** Evolu store for live tool rows when no native agent exists (web). */
  readonly evolu: M1ChatControl["evolu"] | null;
  readonly selectEntry: (entry: ExecutionDeviceEntry) => Promise<void>;
  /** Drops a draft target choice so the draft follows its project default again. */
  readonly clearDraftTarget: () => void;
  /** Keeps the draft's current non-local target when its project is cleared. */
  readonly pinDraftTarget: () => void;
  /** Binds a target picked in a new chat to the conversation it creates. */
  readonly bindNewConversation: (conversationId: string) => void;
  /** Persists the current selection after a new conversation row is created. */
  readonly persistTarget: (conversationId: string) => Promise<void>;
  /** Prepares control and sends `session.start` + `session.prompt` to the target. */
  readonly promptRemote: (input: {
    readonly conversationId: string;
    readonly text: string;
    readonly workspaceRoot?: string | null;
    readonly instructions?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly permissionMode?: PermissionMode;
    readonly webSearchEnabled?: boolean;
  }) => Promise<void>;
  /** Updates live remote-session approval and web search settings. */
  readonly configureRemote: (input: {
    readonly conversationId: string;
    readonly permissionMode?: PermissionMode;
    readonly webSearchEnabled?: boolean;
  }) => Promise<void>;
  /** Cancels the active host turn (`session.cancel`). */
  readonly cancelRemote: (conversationId: string) => Promise<void>;
  /** Host device id that sent a control approval request, or null if not a control card. */
  readonly approvalHostFor: (requestId: string) => string | null;
  /** Answers a control approval request through `session.approval_reply`. */
  readonly respondApproval: (
    conversationId: string,
    requestId: string,
    confirmed: boolean,
    remember: boolean
  ) => Promise<void>;
  /** Notifies the chat when a host resolves an approval on its own or elsewhere. */
  readonly subscribeApprovalResolved: (
    listener: (resolved: ChatApprovalResolution) => void
  ) => () => void;
  /** Reconciled host snapshot + live event state for the remote controller view. */
  readonly controller: RemoteControllerState;
  /** Reconnects control and re-requests `sessions.list` + `session.snapshot`. */
  readonly retryController: () => Promise<void>;
  /** Label of the selected remote host, when known. */
  readonly hostLabel: string | null;
  /** Fires right before snapshot replay so the live view starts clean. */
  readonly subscribeControllerReset: (listener: () => void) => () => void;
  /** Tells the event hub to wait for the live reducer's channel listeners. */
  readonly expectLiveReplay: () => void;
  /** Fails open a pending live-listener wait when attachment cancels/errors. */
  readonly failOpenLiveReplay: () => void;
}

export interface UseChatControlOptions {
  readonly control: M1ChatControl | null;
  readonly isWeb: boolean;
  readonly conversationId: string | null;
  /** True when the active conversation already has messages (a mid-chat switch). */
  readonly midChat: boolean;
  /** The active project's canonical default, when it has one. */
  readonly projectTarget?: StoredProjectRunTarget | null;
  /** A legacy project default still pending migration, used while canonical is absent. */
  readonly pendingLegacyTarget?: RemoteTarget | null;
  /** Browser storage for an explicit local choice that must beat a remote project default. */
  readonly targetStorage?: ProjectRunTargetStorage | null;
  /** Reads this desktop's own SSH aliases so canonical local SSH targets resolve as entries. */
  readonly loadLocalSshHosts?: () => Promise<readonly SshHostEntry[]>;
}

/** One SSH host block a controller asks a desktop host to add. */
export interface RemoteSshHostInput {
  readonly alias: string;
  readonly hostname: string;
  readonly user?: string | null;
  readonly port?: number;
}

export interface UseChatControlResult {
  readonly runtime: ChatControlRuntime | null;
  /** Exposed for tests and future remote-control UI. */
  readonly hub: ControlEventHub | null;
  readonly entries: readonly ExecutionDeviceEntry[];
  readonly currentTarget: ExecutionTarget;
  readonly currentRun: ResolvedProjectRunTarget;
  readonly blocker: string | null;
  /** Re-asks this device and every online SSH-capable peer for SSH aliases. */
  readonly refreshSshHosts: () => Promise<void>;
  /** Adds an SSH host block on one online desktop host (`ssh.add`). */
  readonly addRemoteSshHost: (
    desktopDeviceId: string,
    input: RemoteSshHostInput
  ) => Promise<RemoteHostInfo>;
  /** Installs or refreshes the remote helper on one SSH host (`ssh.setup`). */
  readonly setupRemoteSshHost: (desktopDeviceId: string, alias: string) => Promise<void>;
  /** Drops a draft target choice so the draft follows its project default again. */
  readonly clearDraftTarget: () => void;
  /** Keeps the draft's current non-local target when its project is cleared. */
  readonly pinDraftTarget: () => void;
}

const LOADING_RUN: ResolvedProjectRunTarget = Object.freeze({
  kind: "resolved",
  target: LOCAL_TARGET,
  path: null
});
const PENDING_RUN_REASON = "The saved SSH target isn't ready on this device yet. Choose a device.";

function errorMessage(error: unknown): string {
  if (error instanceof RemoteControlPromptError) return error.message;
  return REMOTE_PROMPT_CONFIG_MESSAGE;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keeps a protocol error's code while ensuring the message is readable. */
function controlRequestError(error: unknown, fallback: string): Error {
  const record = isRecord(error) ? error : null;
  const code =
    record !== null && typeof record.code === "string" && record.code !== ""
      ? record.code
      : undefined;
  const rawMessage =
    error instanceof Error
      ? error.message
      : record !== null && typeof record.message === "string"
        ? record.message
        : typeof error === "string"
          ? error
          : "";
  const message = rawMessage.trim() !== "" ? rawMessage : fallback;
  if (
    error instanceof Error &&
    error.message === message &&
    (code === undefined || (error as Error & { code?: unknown }).code === code)
  ) {
    return error;
  }
  const wrapped = new Error(message) as Error & { code?: string };
  if (code !== undefined) wrapped.code = code;
  return wrapped;
}

function parseRemoteHostInfo(raw: unknown): RemoteHostInfo | null {
  if (!isRecord(raw)) return null;
  const alias = typeof raw.alias === "string" ? raw.alias.trim() : "";
  if (alias === "" || alias.length > 128) return null;
  if (raw.hostname !== null && typeof raw.hostname !== "string") return null;
  const hostname =
    typeof raw.hostname === "string" && raw.hostname.trim() !== ""
      ? raw.hostname.trim()
      : null;
  if (hostname !== null && hostname.length > 253) return null;
  if (raw.user !== null && typeof raw.user !== "string") return null;
  const user =
    typeof raw.user === "string" && raw.user.trim() !== "" ? raw.user.trim() : null;
  if (user !== null && user.length > 64) return null;
  if (
    typeof raw.port !== "number" ||
    !Number.isInteger(raw.port) ||
    raw.port < 1 ||
    raw.port > 65535
  ) {
    return null;
  }
  return { alias, hostname, user, port: raw.port };
}

export function useChatControl(options: UseChatControlOptions): UseChatControlResult {
  const { control, isWeb, conversationId } = options;
  const projectTarget = options.projectTarget ?? null;
  const pendingLegacyTarget = options.pendingLegacyTarget ?? null;
  const targetStorage = options.targetStorage ?? null;
  const loadLocalSshHosts = options.loadLocalSshHosts;
  const port: ControlPort | null = control?.port ?? null;
  const evolu = control?.evolu ?? null;
  const localDeviceId = control?.localDeviceId.trim() ?? "";
  const userId = control?.userId.trim() ?? "";
  const relayUrl = control?.relayUrl.trim() ?? "";
  const token = control?.token ?? "";
  const pushUrl = control?.pushUrl ?? null;
  const proxyUrl = control?.proxyUrl ?? null;
  const onEvent = control?.onEvent;

  const [devices, setDevices] = useState<readonly LinkedDeviceRecord[]>([]);
  const [presence, setPresence] = useState<ControlPresence>({ online: [] });
  const [sshHosts, setSshHosts] = useState<ReadonlyMap<string, readonly SshHostEntry[]>>(
    () => new Map()
  );
  const [targetOverride, setTargetOverride] = useState<ExecutionTarget | null>(null);
  const [loadedTargetKey, setLoadedTargetKey] = useState<string | null>(null);
  const [connection, setConnection] = useState<{ connected: boolean; reason: string | null }>({
    connected: false,
    reason: null
  });
  const connectionRef = useRef(connection);
  const [connectionEpoch, setConnectionEpoch] = useState(0);
  const [retryTick, setRetryTick] = useState(0);

  const applyConnection = useCallback((connected: boolean, reason?: string | null) => {
    const previous = connectionRef.current;
    const next = {
      connected,
      reason: connected ? null : (reason ?? previous.reason ?? null)
    };
    if (previous.connected === next.connected && previous.reason === next.reason) return;
    connectionRef.current = next;
    setConnection(next);
    if (connected && !previous.connected) {
      setConnectionEpoch((epoch) => epoch + 1);
    }
  }, []);
  const targetOverrideRef = useRef<ExecutionTarget | null>(null);
  const entriesRef = useRef<readonly ExecutionDeviceEntry[]>([]);
  const pendingNewChatTargetRef = useRef<ExecutionTarget | null>(null);
  /** One-shot handoff from a target picked in an unsent new chat to the row it creates. */
  const creationHandoffRef = useRef<{
    readonly conversationId: string;
    readonly target: ExecutionTarget;
  } | null>(null);
  const loadSeqRef = useRef(0);
  const conversationIdRef = useRef<string | null>(conversationId);
  conversationIdRef.current = conversationId;
  const fetchedSshRef = useRef<Set<string>>(new Set());
  const approvalHostsRef = useRef(new Map<string, string>());
  const resolvedListenersRef = useRef(new Set<(resolved: ChatApprovalResolution) => void>());
  const controllerResetListenersRef = useRef(new Set<() => void>());
  const promptHostsRef = useRef(new Map<string, string>());

  const targetKey = conversationId ?? NEW_CHAT_KEY;
  const hasControl = control !== null;
  const targetLoading = hasControl && evolu !== null && loadedTargetKey !== targetKey;
  const entries = useMemo(
    () =>
      buildExecutionDevices({
        localDeviceId,
        isWeb,
        devices,
        presence,
        sshHosts
      }),
    [localDeviceId, isWeb, devices, presence, sshHosts]
  );
  entriesRef.current = entries;
  const canonicalIds = useMemo(() => canonicalDeviceIdMap(entries), [entries]);
  const canonicalIdsRef = useRef(canonicalIds);
  canonicalIdsRef.current = canonicalIds;

  const effectiveRun = useMemo(
    () =>
      effectiveRunTarget(
        targetOverride,
        projectTarget,
        localDeviceId,
        pendingLegacyTarget,
        canonicalIds
      ),
    [targetOverride, projectTarget, localDeviceId, pendingLegacyTarget, canonicalIds]
  );
  const effectiveRunRef = useRef(effectiveRun);
  effectiveRunRef.current = effectiveRun;
  const visibleRun = targetLoading ? LOADING_RUN : effectiveRun;
  const visibleTarget: ExecutionTarget =
    visibleRun.kind === "resolved" ? visibleRun.target : LOCAL_TARGET;

  const hub = useMemo<ControlEventHub | null>(() => {
    if (port === null) return null;
    // The controller engine owns the single port event subscription so it can
    // reconcile snapshots and gate offline events before the hub fans out.
    return createControlEventHub(port, { autoSubscribe: false });
  }, [port]);

  useEffect(() => {
    return () => {
      hub?.dispose();
    };
  }, [hub]);

  // Track which host sent each approval request and tell the chat when the
  // host (or another controller) resolves it so the pending card clears.
  useEffect(() => {
    if (hub === null) return;
    return hub.subscribe((event) => {
      if (event.kind === "session.approval_request") {
        approvalHostsRef.current.set(event.approvalRequestId, event.deviceId);
        return;
      }
      if (event.kind !== "session.approval_resolved") return;
      approvalHostsRef.current.delete(event.approvalRequestId);
      for (const listener of [...resolvedListenersRef.current]) {
        try {
          listener({
            conversationId: event.conversationId,
            approvalRequestId: event.approvalRequestId,
            confirmed: event.confirmed
          });
        } catch {
          // UI listeners are observers; one failure must not block the rest.
        }
      }
    });
  }, [hub]);

  // Presence/status subscriptions and initial control preparation. A failure
  // to configure leaves online presence empty, so remote entries disable with
  // their offline reason instead of pretending a host is reachable.
  useEffect(() => {
    if (
      port === null ||
      evolu === null ||
      localDeviceId === "" ||
      userId === "" ||
      relayUrl === ""
    ) {
      setDevices([]);
      setPresence({ online: [] });
      return;
    }
    let alive = true;
    const offPresence = port.subscribePresence((next) => {
      if (alive) setPresence(next);
    });
    const offStatus = port.subscribeStatus((status) => {
      if (!alive) return;
      if (!status.connected) {
        setPresence({ online: [] });
        applyConnection(false, status.reason ?? null);
        return;
      }
      applyConnection(true);
    });
    const offRaw = onEvent === undefined ? null : port.subscribeEvents(onEvent);
    // Device rows sync their labels (a refreshed Android model, a rename) from
    // other devices while this picker is open; keep the list current.
    const offDevices =
      typeof evolu.subscribeQuery === "function"
        ? evolu.subscribeQuery(allDevicesQuery)(() => {
            void readLinkedDevices(evolu)
              .then((rows) => {
                if (alive) setDevices(rows);
              })
              .catch(() => {});
          })
        : null;

    void (async () => {
      try {
        const status: ControlStatus = await port.status();
        if (alive) {
          applyConnection(
            status.connected,
            status.connected ? null : "Control connection is offline."
          );
          if (status.online.length > 0) {
            setPresence({ online: status.online });
          }
        }
      } catch {
        // Transport may not be ready until configure/connect below.
      }
      try {
        const rows = await readLinkedDevices(evolu);
        if (alive) setDevices(rows);
      } catch {
        if (alive) setDevices([]);
      }
      try {
        const prepared = await prepareRemoteControl({
          port,
          relayUrl,
          token,
          localDeviceId,
          userId,
          evolu,
          ...(pushUrl === null ? {} : { pushUrl }),
          ...(proxyUrl === null ? {} : { proxyUrl }),
          connect: true
        });
        if (alive && prepared.status !== null) {
          applyConnection(prepared.status.connected);
          if (prepared.status.online.length > 0) {
            setPresence({ online: prepared.status.online });
          }
        }
      } catch {
        // Keep local chat usable; linked remote devices show offline.
      }
    })();

    return () => {
      alive = false;
      offPresence();
      offStatus();
      offRaw?.();
      offDevices?.();
    };
  }, [
    port,
    evolu,
    localDeviceId,
    userId,
    relayUrl,
    token,
    pushUrl,
    proxyUrl,
    onEvent,
    applyConnection
  ]);

  // Device rows and their control keys arrive through Evolu sync after the
  // first prepare. Republish our own key and refresh the Rust peer-key cache
  // whenever the device table changes, so a later-login peer can handshake
  // without another mount or a remote prompt on this device.
  useEffect(() => {
    if (
      port === null ||
      evolu === null ||
      localDeviceId === "" ||
      userId === "" ||
      relayUrl === ""
    ) {
      return;
    }
    if (typeof evolu.subscribeQuery !== "function") return;
    let alive = true;
    const unsubscribe = evolu.subscribeQuery(allDevicesQuery)(() => {
      if (!alive) return;
      void prepareRemoteControl({
        port,
        relayUrl,
        token,
        localDeviceId,
        userId,
        evolu,
        ...(pushUrl === null ? {} : { pushUrl }),
        ...(proxyUrl === null ? {} : { proxyUrl }),
        connect: true
      }).catch(() => {
        // The initial prepare reports connection failures; a later table
        // refresh must not disturb a working chat or surface a duplicate error.
      });
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [port, evolu, localDeviceId, userId, relayUrl, token, pushUrl, proxyUrl]);

  // Ask every online desktop with SSH capability for its config aliases.
  // Cached aliases stay nested under a host that later goes offline, disabled.
  useEffect(() => {
    if (port === null || localDeviceId === "") return;
    const peers = presence.online.filter(
      (peer) => peer.deviceId !== localDeviceId && peer.capabilities.ssh
    );
    const onlineIds = new Set(peers.map((peer) => peer.deviceId));
    for (const id of [...fetchedSshRef.current]) {
      if (!onlineIds.has(id)) fetchedSshRef.current.delete(id);
    }
    for (const peer of peers) {
      if (fetchedSshRef.current.has(peer.deviceId)) continue;
      fetchedSshRef.current.add(peer.deviceId);
      const deviceId = peer.deviceId;
      void port
        .request(deviceId, "ssh.list", {})
        .then((raw) => {
          const hosts = parseSshHostList(raw);
          setSshHosts((current) => {
            const next = new Map(current);
            next.set(deviceId, hosts);
            return next;
          });
        })
        .catch(() => {
          fetchedSshRef.current.delete(deviceId);
        });
    }
  }, [presence, port, localDeviceId]);

  // This desktop's own SSH aliases cannot come through `ssh.list` on the
  // relay (the Rust host refuses a peer request to itself). Ask the local
  // remote helper instead so canonical `ssh:<localId>:<alias>` targets resolve
  // to the same nested picker entries as peers' aliases.
  useEffect(() => {
    if (localDeviceId === "" || loadLocalSshHosts === undefined) return;
    let alive = true;
    void loadLocalSshHosts().then(
      (hosts) => {
        if (!alive) return;
        setSshHosts((current) => {
          const next = new Map(current);
          next.set(localDeviceId, hosts);
          return next;
        });
      },
      () => {
        // A desktop with no SSH config or helper leaves its local aliases
        // unresolved; a saved SSH target then blocks instead of running here.
      }
    );
    return () => {
      alive = false;
    };
  }, [loadLocalSshHosts, localDeviceId]);

  // A manual refresh repeats both SSH sources above on demand: the local
  // helper and every online peer advertising `ssh.list`. A failed source
  // keeps its last cached aliases instead of erasing what was known.
  const refreshSshHosts = useCallback(async () => {
    if (localDeviceId === "") return;
    const next = new Map<string, readonly SshHostEntry[]>();
    const tasks: Promise<void>[] = [];
    if (loadLocalSshHosts !== undefined) {
      tasks.push(
        loadLocalSshHosts()
          .then((hosts) => {
            next.set(localDeviceId, hosts);
          })
          .catch(() => {})
      );
    }
    if (port !== null) {
      const peers = presence.online.filter(
        (peer) => peer.deviceId !== localDeviceId && peer.capabilities.ssh
      );
      for (const peer of peers) {
        fetchedSshRef.current.add(peer.deviceId);
        tasks.push(
          port
            .request(peer.deviceId, "ssh.list", {})
            .then((raw) => {
              next.set(peer.deviceId, parseSshHostList(raw));
            })
            .catch(() => {
              fetchedSshRef.current.delete(peer.deviceId);
            })
        );
      }
    }
    await Promise.all(tasks);
    if (next.size === 0) return;
    setSshHosts((current) => {
      const merged = new Map(current);
      for (const [deviceId, hosts] of next) merged.set(deviceId, hosts);
      return merged;
    });
  }, [loadLocalSshHosts, localDeviceId, port, presence]);

  const addRemoteSshHost = useCallback(
    async (desktopDeviceId: string, input: RemoteSshHostInput): Promise<RemoteHostInfo> => {
      const deviceId = desktopDeviceId.trim();
      if (deviceId === "" || deviceId === localDeviceId) {
        throw new Error("Choose an online desktop host.");
      }
      if (port === null) {
        throw new Error("Remote control is unavailable.");
      }
      const alias = input.alias.trim();
      const hostname = input.hostname.trim();
      if (alias === "") throw new Error("Enter a name for the SSH host.");
      if (hostname === "") throw new Error("Enter a valid hostname or IP address.");
      if (
        input.user !== undefined &&
        input.user !== null &&
        typeof input.user !== "string"
      ) {
        throw new Error("Enter a valid user name.");
      }
      let user: string | null = null;
      if (typeof input.user === "string") {
        const trimmed = input.user.trim();
        user = trimmed === "" ? null : trimmed;
      }
      let requestedPort: number | undefined;
      if (input.port !== undefined && input.port !== null) {
        if (
          typeof input.port !== "number" ||
          !Number.isInteger(input.port) ||
          input.port < 1 ||
          input.port > 65535
        ) {
          throw new Error("Enter a port from 1 to 65535.");
        }
        requestedPort = input.port;
      }
      const payload: Record<string, unknown> = { alias, hostname };
      if (user !== null) payload.user = user;
      if (requestedPort !== undefined) payload.port = requestedPort;
      let raw: unknown;
      try {
        raw = await port.request(deviceId, "ssh.add", payload);
      } catch (error) {
        throw controlRequestError(error, "Couldn't add the SSH host.");
      }
      const host = isRecord(raw) ? parseRemoteHostInfo(raw.host) : null;
      if (host === null) {
        throw new Error("The desktop sent an invalid host reply.");
      }
      const cached: SshHostEntry = {
        alias: host.alias,
        hostname: host.hostname,
        user: host.user,
        port: host.port
      };
      setSshHosts((current) => {
        const next = new Map(current);
        const existing = current.get(deviceId) ?? [];
        const kept = existing.filter(
          (entry) => entry.alias.toLowerCase() !== host.alias.toLowerCase()
        );
        next.set(deviceId, [...kept, cached]);
        return next;
      });
      return host;
    },
    [port, localDeviceId]
  );

  const setupRemoteSshHost = useCallback(
    async (desktopDeviceId: string, aliasInput: string): Promise<void> => {
      const deviceId = desktopDeviceId.trim();
      if (deviceId === "" || deviceId === localDeviceId) {
        throw new Error("Choose an online desktop host.");
      }
      if (port === null) {
        throw new Error("Remote control is unavailable.");
      }
      const alias = aliasInput.trim();
      if (alias === "") throw new Error("Choose an SSH host.");
      let raw: unknown;
      try {
        raw = await port.request(deviceId, "ssh.setup", { alias });
      } catch (error) {
        throw controlRequestError(error, "Couldn't set up the SSH host.");
      }
      if (!isRecord(raw) || raw.ready !== true) {
        throw new Error("The desktop did not confirm SSH host setup.");
      }
    },
    [port, localDeviceId]
  );

  // Read the persisted target when a conversation opens. A selection made in
  // an unsent new chat stays bound to that draft only; opening an existing
  // conversation clears it instead of overwriting that conversation's target.
  useEffect(() => {
    if (!hasControl || evolu === null) {
      loadSeqRef.current += 1;
      creationHandoffRef.current = null;
      targetOverrideRef.current = null;
      setTargetOverride(null);
      setLoadedTargetKey(targetKey);
      return;
    }
    if (conversationId === null) {
      // Keep an unconsumed creation handoff across a transient null render;
      // its target is still the selected one for the chat being created.
      const storedTarget =
        creationHandoffRef.current?.target ?? pendingNewChatTargetRef.current ?? null;
      const next: ExecutionTarget | null =
        storedTarget === null
          ? null
          : resolveCanonicalExecutionTarget(storedTarget, localDeviceId, canonicalIdsRef.current);
      targetOverrideRef.current = next;
      setTargetOverride(next);
      setLoadedTargetKey(NEW_CHAT_KEY);
      return;
    }
    const handoff = creationHandoffRef.current;
    if (handoff !== null) {
      // Consume the creation handoff exactly once, and only for the row it was
      // bound to. Any later visit to that conversation reads persisted state.
      creationHandoffRef.current = null;
      if (handoff.conversationId === conversationId) {
        pendingNewChatTargetRef.current = null;
        const handoffTarget = resolveCanonicalExecutionTarget(
          handoff.target,
          localDeviceId,
          canonicalIdsRef.current
        );
        targetOverrideRef.current = handoffTarget;
        setTargetOverride(handoffTarget);
        setLoadedTargetKey(conversationId);
        return;
      }
    }
    pendingNewChatTargetRef.current = null;
    const seq = ++loadSeqRef.current;
    let alive = true;
    targetOverrideRef.current = null;
    setTargetOverride(null);
    setLoadedTargetKey(null);
    void (async () => {
      let next: ExecutionTarget | null = null;
      try {
        const stored = await readExecutionDeviceId(evolu, conversationId);
        if (stored !== null) {
          next = decodeExecutionTarget(stored, localDeviceId, canonicalIdsRef.current);
        } else if (hasLocalTargetOverride(targetStorage, conversationId)) {
          next = LOCAL_TARGET;
        }
      } catch {
        // An unreadable conversation row has no explicit override; the
        // project default still applies and an invalid default blocks.
        next = null;
      }
      if (!alive || loadSeqRef.current !== seq) return;
      targetOverrideRef.current = next;
      setTargetOverride(next);
      setLoadedTargetKey(conversationId);
    })();
    return () => {
      alive = false;
    };
  }, [hasControl, evolu, conversationId, localDeviceId, targetKey, targetStorage]);

  // A persisted or handed-off target may name an old copy of a collapsed
  // device. Once the execution inventory (and its canonical map) is known,
  // replace the stored selection with the representative id.
  useEffect(() => {
    if (targetOverride === null) return;
    const next = resolveCanonicalExecutionTarget(targetOverride, localDeviceId, canonicalIds);
    if (next === targetOverride) return;
    targetOverrideRef.current = next;
    setTargetOverride(next);
  }, [targetOverride, localDeviceId, canonicalIds]);

  const currentEntry = currentExecutionEntry(entries, visibleTarget);
  const pendingTarget = !targetLoading && visibleRun.kind === "pending";
  /**
   * An alias under this desktop runs through its native remote helper, not
   * the control relay: a control peer cannot send a request to itself. Peer
   * SSH aliases and linked hosts use control.
   */
  const localSshTarget =
    visibleTarget.kind === "ssh" && visibleTarget.desktopDeviceId === localDeviceId;
  const remoteActive =
    !targetLoading &&
    visibleRun.kind === "resolved" &&
    visibleTarget.kind !== "local" &&
    !localSshTarget &&
    control !== null;
  const blocker = targetLoading
    ? TARGET_LOADING_REASON
    : pendingTarget
      ? PENDING_RUN_REASON
      : visibleTarget.kind === "local"
        ? null
        : executionEntryBlocker(currentEntry, visibleTarget);

  const activeControllerHost = remoteActive ? hostDeviceIdOf(visibleTarget) : null;
  const controllerHostOnline =
    activeControllerHost !== null &&
    presence.online.some((peer) => peer.deviceId === activeControllerHost);
  const controllerOfflineReason = !remoteActive
    ? null
    : !connection.connected
      ? (blocker ?? REMOTE_CONTROLLER_DISCONNECTED_MESSAGE)
      : !controllerHostOnline
        ? (blocker ?? REMOTE_CONTROLLER_OFFLINE_MESSAGE)
        : blocker;

  const notifyControllerReset = useCallback(() => {
    for (const listener of [...controllerResetListenersRef.current]) {
      try {
        listener();
      } catch {
        // A UI listener throw must not stop snapshot replay.
      }
    }
  }, []);

  const { controller, markApprovalResolved } = useRemoteController({
    port,
    hub,
    active: remoteActive,
    hostDeviceId: activeControllerHost,
    conversationId,
    controlConnected: connection.connected,
    hostOnline: controllerHostOnline,
    offlineReason: controllerOfflineReason,
    connectionEpoch,
    retryTick,
    onSnapshotReset: notifyControllerReset
  });

  const selectEntry = useCallback(
    async (entry: ExecutionDeviceEntry) => {
      if (control === null || evolu === null) return;
      if (!entry.available) throw new Error(entry.disabledReason ?? "The device is unavailable.");
      const selectedConversationId = conversationId;
      const seq = ++loadSeqRef.current;
      if (selectedConversationId !== null) {
        if (entry.target.kind === "local") {
          // Record the explicit local choice before the NULL column, so a
          // remote project default cannot claim this conversation again.
          if (!setLocalTargetOverride(targetStorage, selectedConversationId, true)) {
            throw new Error("The device choice could not be saved.");
          }
        }
        try {
          await setExecutionDeviceId(
            evolu,
            selectedConversationId,
            encodeExecutionTarget(entry.target)
          );
        } catch (error) {
          if (entry.target.kind === "local") {
            setLocalTargetOverride(targetStorage, selectedConversationId, false);
          }
          throw error;
        }
        if (entry.target.kind !== "local") {
          // The non-NULL row overrides the project default; a stale local
          // marker must not claim it again if the row is later cleared.
          setLocalTargetOverride(targetStorage, selectedConversationId, false);
        }
        // The reader may have switched chats while the save was pending. Only
        // commit selection state if this is still the same conversation and
        // no newer selection/hydration superseded it.
        if (conversationIdRef.current !== selectedConversationId || loadSeqRef.current !== seq) {
          return;
        }
        pendingNewChatTargetRef.current = null;
        creationHandoffRef.current = null;
        targetOverrideRef.current = entry.target;
        setTargetOverride(entry.target);
        setLoadedTargetKey(selectedConversationId);
        return;
      }
      creationHandoffRef.current = null;
      pendingNewChatTargetRef.current = entry.target;
      targetOverrideRef.current = entry.target;
      setTargetOverride(entry.target);
      setLoadedTargetKey(NEW_CHAT_KEY);
    },
    [control, evolu, conversationId, targetStorage]
  );

  const clearDraftTarget = useCallback(() => {
    if (conversationId !== null) return;
    creationHandoffRef.current = null;
    pendingNewChatTargetRef.current = null;
    targetOverrideRef.current = null;
    setTargetOverride(null);
  }, [conversationId]);

  const pinDraftTarget = useCallback(() => {
    if (conversationId !== null || targetOverrideRef.current !== null) return;
    const run = effectiveRunRef.current;
    if (run.kind !== "resolved") return;
    if (run.target.kind === "local") return;
    const target = resolveCanonicalExecutionTarget(
      run.target,
      localDeviceId,
      canonicalIdsRef.current
    );
    creationHandoffRef.current = null;
    pendingNewChatTargetRef.current = target;
    targetOverrideRef.current = target;
    setTargetOverride(target);
  }, [conversationId, localDeviceId]);

  const bindNewConversation = useCallback(
    (conversationIdForTarget: string) => {
      const stored = targetOverrideRef.current;
      if (stored === null) return;
      const current = resolveCanonicalExecutionTarget(
        stored,
        localDeviceId,
        canonicalIdsRef.current
      );
      creationHandoffRef.current = {
        conversationId: conversationIdForTarget,
        target: current
      };
      pendingNewChatTargetRef.current = null;
    },
    [localDeviceId]
  );

  const persistTarget = useCallback(
    async (conversationIdForTarget: string) => {
      const stored = targetOverrideRef.current;
      if (stored === null) return;
      const current = resolveCanonicalExecutionTarget(
        stored,
        localDeviceId,
        canonicalIdsRef.current
      );
      if (current !== stored) {
        targetOverrideRef.current = current;
        setTargetOverride(current);
      }
      if (current.kind === "local") {
        if (!setLocalTargetOverride(targetStorage, conversationIdForTarget, true)) {
          throw new Error("The device choice could not be saved.");
        }
        return;
      }
      if (evolu === null) return;
      await setExecutionDeviceId(evolu, conversationIdForTarget, encodeExecutionTarget(current));
      setLocalTargetOverride(targetStorage, conversationIdForTarget, false);
    },
    [evolu, localDeviceId, targetStorage]
  );

  const promptRemote = useCallback<ChatControlRuntime["promptRemote"]>(
    async (input) => {
      if (
        port === null ||
        evolu === null ||
        localDeviceId === "" ||
        userId === "" ||
        relayUrl === ""
      ) {
        throw new RemoteControlPromptError("configuration", REMOTE_PROMPT_CONFIG_MESSAGE, {
          stage: "prepare",
          causeCode: "control_unavailable"
        });
      }
      const run = effectiveRunRef.current;
      if (run.kind === "pending") {
        throw new RemoteControlPromptError("configuration", PENDING_RUN_REASON, {
          stage: "prepare",
          causeCode: "pending_target"
        });
      }
      const current = run.target;
      if (current.kind === "local") {
        throw new RemoteControlPromptError("configuration", REMOTE_PROMPT_CONFIG_MESSAGE, {
          stage: "prepare",
          causeCode: "local_target"
        });
      }
      if (current.kind === "invalid") {
        throw new RemoteControlPromptError("configuration", current.reason, {
          stage: "prepare",
          causeCode: "invalid_target"
        });
      }
      const blocked = executionEntryBlocker(
        currentExecutionEntry(entriesRef.current, current),
        current
      );
      if (blocked !== null) {
        throw new RemoteControlPromptError("offline", blocked, {
          stage: "prepare",
          causeCode: "target_unavailable"
        });
      }
      const hostDeviceId = hostDeviceIdOf(current);
      if (hostDeviceId === null) {
        throw new RemoteControlPromptError("configuration", REMOTE_PROMPT_CONFIG_MESSAGE, {
          stage: "prepare",
          causeCode: "invalid_target"
        });
      }
      if (current.kind === "ssh" && hostDeviceId === localDeviceId) {
        throw new RemoteControlPromptError("configuration", REMOTE_PROMPT_CONFIG_MESSAGE, {
          stage: "prepare",
          causeCode: "local_ssh_target"
        });
      }
      // Bind the host before the first await: Stop may be pressed while the
      // transport is still preparing, and must cancel this conversation's host.
      promptHostsRef.current.set(input.conversationId, hostDeviceId);
      try {
        await prepareRemoteControl({
          port,
          relayUrl,
          token,
          localDeviceId,
          userId,
          evolu,
          ...(pushUrl === null ? {} : { pushUrl }),
          ...(proxyUrl === null ? {} : { proxyUrl }),
          connect: true
        });
      } catch (error) {
        if (error instanceof RemoteControlPromptError) throw error;
        throw new RemoteControlPromptError("configuration", REMOTE_PROMPT_CONFIG_MESSAGE, {
          stage: "prepare"
        });
      }
      const workspaceRoot = current.kind === "ssh" ? (run.path ?? undefined) : input.workspaceRoot;
      await sendRemotePrompt({
        port,
        target:
          current.kind === "ssh"
            ? { deviceId: current.desktopDeviceId, sshAlias: current.sshAlias }
            : { deviceId: current.deviceId },
        conversationId: input.conversationId,
        text: input.text,
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
        ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
        ...(input.webSearchEnabled === undefined
          ? {}
          : { webSearchEnabled: input.webSearchEnabled })
      });
      if (current.kind === "ssh") {
        markSshHostReady(sshHostReadinessKey(current.desktopDeviceId, current.sshAlias));
      }
    },
    [port, evolu, localDeviceId, userId, relayUrl, token, pushUrl, proxyUrl]
  );

  const configureRemote = useCallback<ChatControlRuntime["configureRemote"]>(
    async (input) => {
      if (port === null) return;
      const run = effectiveRunRef.current;
      if (run.kind !== "resolved") return;
      const hostDeviceId = hostDeviceIdOf(run.target);
      if (hostDeviceId === null) return;
      const payload: Record<string, unknown> = { conversationId: input.conversationId };
      if (input.permissionMode !== undefined) payload.permissionMode = input.permissionMode;
      if (input.webSearchEnabled !== undefined) {
        payload.webSearchEnabled = input.webSearchEnabled;
      }
      try {
        await port.request(hostDeviceId, "session.configure", payload);
      } catch {
        // Best-effort live update: the next session.start carries the same
        // settings, so an absent/untracked session or offline relay is harmless.
      }
    },
    [port]
  );

  const cancelRemote = useCallback<ChatControlRuntime["cancelRemote"]>(
    async (conversationIdToCancel) => {
      if (port === null) return;
      const hostDeviceId =
        promptHostsRef.current.get(conversationIdToCancel) ??
        (conversationIdRef.current === conversationIdToCancel
          ? effectiveRunRef.current.kind === "resolved"
            ? hostDeviceIdOf(effectiveRunRef.current.target)
            : null
          : null);
      if (hostDeviceId === null) return;
      await port.request(hostDeviceId, "session.cancel", {
        conversationId: conversationIdToCancel
      });
    },
    [port]
  );

  const approvalHostFor = useCallback((requestId: string): string | null => {
    return approvalHostsRef.current.get(requestId) ?? null;
  }, []);

  const notifyApprovalResolved = useCallback(
    (conversationIdForApproval: string, requestId: string, confirmed: boolean) => {
      approvalHostsRef.current.delete(requestId);
      for (const listener of [...resolvedListenersRef.current]) {
        try {
          listener({
            conversationId: conversationIdForApproval,
            approvalRequestId: requestId,
            confirmed
          });
        } catch {
          // UI listeners are observers; one failure must not block the rest.
        }
      }
    },
    []
  );

  const respondApproval = useCallback<ChatControlRuntime["respondApproval"]>(
    async (conversationIdForApproval, requestId, confirmed, remember) => {
      if (port === null) {
        throw new RemoteControlPromptError("configuration", REMOTE_PROMPT_CONFIG_MESSAGE, {
          stage: "prepare",
          causeCode: "control_unavailable"
        });
      }
      const run = effectiveRunRef.current;
      const hostDeviceId =
        approvalHostsRef.current.get(requestId) ??
        (run.kind === "resolved" ? hostDeviceIdOf(run.target) : null);
      if (hostDeviceId === null) return;
      try {
        await port.request(hostDeviceId, "session.approval_reply", {
          conversationId: conversationIdForApproval,
          approvalRequestId: requestId,
          confirmed,
          remember: confirmed && remember
        });
      } catch (error) {
        if (isAlreadyResolvedError(error)) {
          // First reply wins: another controller or the host already answered.
          // Clear the pending prompt without surfacing an error.
          markApprovalResolved(conversationIdForApproval, requestId, confirmed, "already_resolved");
          notifyApprovalResolved(conversationIdForApproval, requestId, confirmed);
          return;
        }
        throw error;
      }
      markApprovalResolved(conversationIdForApproval, requestId, confirmed, "controller");
      notifyApprovalResolved(conversationIdForApproval, requestId, confirmed);
    },
    [port, markApprovalResolved, notifyApprovalResolved]
  );

  const subscribeControllerReset = useCallback<ChatControlRuntime["subscribeControllerReset"]>(
    (listener) => {
      controllerResetListenersRef.current.add(listener);
      return () => {
        controllerResetListenersRef.current.delete(listener);
      };
    },
    []
  );

  const expectLiveReplay = useCallback<ChatControlRuntime["expectLiveReplay"]>(() => {
    hub?.expectLiveListeners();
  }, [hub]);

  const failOpenLiveReplay = useCallback<ChatControlRuntime["failOpenLiveReplay"]>(() => {
    hub?.failOpenLiveListeners();
  }, [hub]);

  const retryController = useCallback<ChatControlRuntime["retryController"]>(async () => {
    if (
      port === null ||
      evolu === null ||
      localDeviceId === "" ||
      userId === "" ||
      relayUrl === ""
    ) {
      return;
    }
    try {
      const prepared = await prepareRemoteControl({
        port,
        relayUrl,
        token,
        localDeviceId,
        userId,
        evolu,
        ...(pushUrl === null ? {} : { pushUrl }),
        ...(proxyUrl === null ? {} : { proxyUrl }),
        connect: true
      });
      if (prepared.status !== null) applyConnection(prepared.status.connected);
    } catch {
      // Retry is best-effort; the controller stays in its offline state.
    }
    try {
      const status = await port.status();
      applyConnection(
        status.connected,
        status.connected ? null : REMOTE_CONTROLLER_DISCONNECTED_MESSAGE
      );
      if (status.online.length > 0) setPresence({ online: status.online });
    } catch {
      // Presence will arrive through the status subscription if available.
    }
    setRetryTick((tick) => tick + 1);
  }, [port, evolu, localDeviceId, userId, relayUrl, token, pushUrl, proxyUrl, applyConnection]);

  const subscribeApprovalResolved = useCallback<ChatControlRuntime["subscribeApprovalResolved"]>(
    (listener) => {
      resolvedListenersRef.current.add(listener);
      return () => {
        resolvedListenersRef.current.delete(listener);
      };
    },
    []
  );

  const runtime = useMemo<ChatControlRuntime | null>(() => {
    if (control === null) return null;
    return {
      entries,
      currentTarget: visibleTarget,
      currentRun: visibleRun,
      blocker,
      remoteActive,
      targetLoading,
      eventSource: hub?.source ?? null,
      evolu,
      selectEntry,
      clearDraftTarget,
      pinDraftTarget,
      bindNewConversation,
      persistTarget,
      promptRemote,
      configureRemote,
      cancelRemote,
      approvalHostFor,
      respondApproval,
      subscribeApprovalResolved,
      controller: remoteActive ? controller : EMPTY_REMOTE_CONTROLLER_STATE,
      retryController,
      hostLabel: remoteActive ? (currentEntry?.label ?? null) : null,
      subscribeControllerReset,
      expectLiveReplay,
      failOpenLiveReplay
    };
  }, [
    control,
    entries,
    visibleTarget,
    visibleRun,
    blocker,
    remoteActive,
    targetLoading,
    hub,
    evolu,
    selectEntry,
    clearDraftTarget,
    pinDraftTarget,
    bindNewConversation,
    persistTarget,
    promptRemote,
    configureRemote,
    cancelRemote,
    approvalHostFor,
    respondApproval,
    subscribeApprovalResolved,
    controller,
    retryController,
    currentEntry?.label,
    subscribeControllerReset,
    expectLiveReplay,
    failOpenLiveReplay
  ]);

  return {
    runtime,
    hub,
    entries,
    currentTarget: visibleTarget,
    currentRun: visibleRun,
    blocker,
    refreshSshHosts,
    addRemoteSshHost,
    setupRemoteSshHost,
    clearDraftTarget,
    pinDraftTarget
  };
}

export { errorMessage as remoteControlErrorMessage };
