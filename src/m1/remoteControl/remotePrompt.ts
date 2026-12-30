/**
 * Remote prompt path for the control relay.
 *
 * Local targets keep the existing native agent path; this module is reached
 * only when another device is selected. It prepares the control transport
 * (identity, configuration, synced peer keys, connection), then calls the
 * inner protocol's `session.start` followed by `session.prompt`.
 *
 * The host owns the persisted assistant transcript. The controller stores the
 * user message once, mirrors live `session.event` frames, and never writes a
 * duplicate assistant row. Any failure becomes a fixed, user-readable error;
 * callers must keep the typed text recoverable and must never fall back to
 * running the prompt locally.
 */

import type { M1Evolu } from "../evoluSchema";
import {
  ControlTargetError,
  parseControlKey,
  readDeviceControlKeys,
  setOwnDeviceControlKey
} from "../controlTargets";
import type {
  ControlConfigureInput,
  ControlPort,
  ControlPeerKey,
  ControlStatus,
  ControlTokenSource
} from "./types";

export const REMOTE_PROMPT_OFFLINE_MESSAGE =
  "This device is offline. Choose an online device or try again when it reconnects.";
export const REMOTE_PROMPT_TIMEOUT_MESSAGE =
  "The device didn't answer in time. Your message is still here.";
export const REMOTE_PROMPT_UNSUPPORTED_MESSAGE = "This device can't run agent turns.";
export const REMOTE_PROMPT_FAILED_MESSAGE =
  "The message wasn't sent to the selected device. Your text is still here.";
export const REMOTE_PROMPT_START_FAILED_MESSAGE =
  "The selected device didn't start a session. Your text is still here.";
export const REMOTE_PROMPT_CONFIG_MESSAGE =
  "Remote control isn't ready on this device. Your text is still here.";
export const REMOTE_PROMPT_CONNECT_TIMEOUT_MESSAGE =
  "Remote control didn't connect in time. Your message is still here.";

/** How long a fresh control connection may take to report connected. */
export const CONTROL_CONNECT_TIMEOUT_MS = 5000;
const CONNECT_POLL_MS = 25;

export type RemotePromptErrorCode =
  | "configuration"
  | "offline"
  | "timeout"
  | "unsupported"
  | "start_failed"
  | "prompt_failed";

export class RemoteControlPromptError extends Error {
  readonly code: RemotePromptErrorCode;
  readonly stage: "prepare" | "start" | "prompt";
  /** Safe underlying code (for example a control client code); never a token. */
  readonly causeCode: string | null;

  constructor(
    code: RemotePromptErrorCode,
    message: string,
    options: { readonly stage: "prepare" | "start" | "prompt"; readonly causeCode?: string | null }
  ) {
    super(message);
    this.name = "RemoteControlPromptError";
    this.code = code;
    this.stage = options.stage;
    this.causeCode = options.causeCode ?? null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function causeCode(error: unknown): string | null {
  if (isRecord(error) && typeof error.code === "string" && error.code !== "") return error.code;
  return null;
}

function causeText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return "";
}

function classifyFailure(error: unknown): {
  readonly code: Exclude<RemotePromptErrorCode, "configuration" | "start_failed" | "prompt_failed">;
  readonly message: string;
} {
  const code = (causeCode(error) ?? "").toLowerCase();
  const text = causeText(error).toLowerCase();
  if (
    code.includes("offline") ||
    code.includes("disconnected") ||
    code.includes("not_connected") ||
    text.includes("offline") ||
    text.includes("not connected") ||
    text.includes("disconnected")
  ) {
    return { code: "offline", message: REMOTE_PROMPT_OFFLINE_MESSAGE };
  }
  if (code.includes("timeout") || text.includes("timed out") || text.includes("timeout")) {
    return { code: "timeout", message: REMOTE_PROMPT_TIMEOUT_MESSAGE };
  }
  if (
    code.includes("unsupported") ||
    code.includes("capability") ||
    text.includes("not supported") ||
    text.includes("capability")
  ) {
    return { code: "unsupported", message: REMOTE_PROMPT_UNSUPPORTED_MESSAGE };
  }
  return { code: "offline", message: REMOTE_PROMPT_FAILED_MESSAGE };
}

export async function resolveControlToken(token: ControlTokenSource): Promise<string> {
  const resolved = typeof token === "function" ? await token() : token;
  if (typeof resolved !== "string" || resolved.trim() === "") {
    throw new RemoteControlPromptError("configuration", REMOTE_PROMPT_CONFIG_MESSAGE, {
      stage: "prepare",
      causeCode: "invalid_token"
    });
  }
  return resolved;
}

interface PortLifecycle {
  readonly userId: string;
  readonly relayUrl: string;
  readonly deviceId: string;
  readonly token: ControlTokenSource;
  readonly proxyUrl: string | null;
}

/**
 * Last configuration applied per port instance. The port stays configured
 * across prompts; only a changed account/relay/proxy or a rotated token touches it.
 */
const portLifecycles = new WeakMap<ControlPort, PortLifecycle>();

function isControlStatus(value: unknown): value is ControlStatus {
  return isRecord(value) && typeof value.configured === "boolean" && typeof value.connected === "boolean";
}

async function safeStatus(port: ControlPort): Promise<ControlStatus | null> {
  try {
    return await port.status();
  } catch {
    return null;
  }
}

/**
 * Waits until the control transport reports connected after `connect()`, using
 * status events and status polling. A fresh relay socket is not usable on the
 * synchronous return of `connect()`, so requests must not be sent before this.
 */
export async function waitForControlConnected(
  port: ControlPort,
  timeoutMs: number = CONTROL_CONNECT_TIMEOUT_MS
): Promise<ControlStatus> {
  const initial = await safeStatus(port);
  if (initial !== null && initial.connected) return initial;

  return new Promise<ControlStatus>((resolve, reject) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let offStatus: (() => void) | null = null;
    const deadline = Date.now() + Math.max(0, timeoutMs);

    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      offStatus?.();
      offStatus = null;
    };
    const finish = (status: ControlStatus) => {
      if (done) return;
      done = true;
      cleanup();
      resolve(status);
    };
    const fail = () => {
      if (done) return;
      done = true;
      cleanup();
      reject(
        new RemoteControlPromptError("offline", REMOTE_PROMPT_CONNECT_TIMEOUT_MESSAGE, {
          stage: "prepare",
          causeCode: "connect_timeout"
        })
      );
    };

    try {
      offStatus = port.subscribeStatus((status) => {
        if (!status.connected || done) return;
        void safeStatus(port).then((fresh) => {
          if (fresh !== null && fresh.connected) finish(fresh);
        });
      });
    } catch {
      offStatus = null;
    }

    const poll = async () => {
      if (done) return;
      const status = await safeStatus(port);
      if (done) return;
      if (status !== null && status.connected) {
        finish(status);
        return;
      }
      if (Date.now() >= deadline) {
        fail();
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        void poll();
      }, CONNECT_POLL_MS);
    };

    timer = setTimeout(() => {
      timer = null;
      void poll();
    }, CONNECT_POLL_MS);
  });
}

/** Reads the account's synced peer control keys and shapes them for Rust/web. */
export async function resolvePeerControlKeys(
  evolu: Pick<M1Evolu, "loadQuery">
): Promise<readonly ControlPeerKey[]> {
  const keys = await readDeviceControlKeys(evolu);
  const list: ControlPeerKey[] = [];
  for (const [deviceId, controlKey] of keys) {
    const trimmedId = deviceId.trim();
    const parsed = parseControlKey(controlKey);
    if (trimmedId === "" || parsed === null) continue;
    list.push({ deviceId: trimmedId, controlKey: parsed });
  }
  return list;
}

export interface PrepareRemoteControlOptions {
  readonly port: ControlPort;
  readonly relayUrl: string;
  readonly token: ControlTokenSource;
  readonly localDeviceId: string;
  readonly userId: string;
  readonly evolu: Pick<M1Evolu, "loadQuery"> & Partial<Pick<M1Evolu, "update">>;
  readonly pushUrl?: string | null;
  readonly proxyUrl?: string | null;
  /** Publish this install's own key on its existing device row when that row exists. */
  readonly publishOwnKey?: boolean;
  /** Open the relay connection after configuring; true unless already open. */
  readonly connect?: boolean;
  /** Maximum time to wait for `status().connected` after `connect()`. */
  readonly connectTimeoutMs?: number;
}

export interface PreparedRemoteControl {
  readonly publicKey: string;
  readonly peerKeys: readonly ControlPeerKey[];
  readonly status: ControlStatus | null;
}

async function tryPublishOwnKey(
  evolu: PrepareRemoteControlOptions["evolu"],
  localDeviceId: string,
  publicKey: string
): Promise<void> {
  if (typeof evolu.update !== "function") return;
  try {
    await setOwnDeviceControlKey(evolu as Pick<M1Evolu, "loadQuery" | "update">, localDeviceId, publicKey);
  } catch (error) {
    // A missing device row or transient table failure must not stop a remote
    // turn: the handshake still uses the in-memory identity. Only the own-row
    // publication is best-effort here; peer keys are required below.
    if (!(error instanceof ControlTargetError)) throw error;
  }
}

/**
 * Ensures the control port has this device's identity, relay configuration,
 * fresh synced peer keys, and (by default) an open connection.
 */
export function prepareRemoteControl(
  options: PrepareRemoteControlOptions
): Promise<PreparedRemoteControl> {
  // Serialize per port so the mount-time prepare and an early remote prompt
  // cannot both observe "unconfigured" and abort each other's connection.
  const port = options.port;
  const previous = portPrepareQueue.get(port) ?? Promise.resolve();
  const run = previous
    .catch(() => {})
    .then(() => prepareRemoteControlInner(options));
  portPrepareQueue.set(port, run);
  return run.finally(() => {
    if (portPrepareQueue.get(port) === run) portPrepareQueue.delete(port);
  });
}

const portPrepareQueue = new WeakMap<ControlPort, Promise<unknown>>();

async function prepareRemoteControlInner(
  options: PrepareRemoteControlOptions
): Promise<PreparedRemoteControl> {
  const localDeviceId = options.localDeviceId.trim();
  const userId = options.userId.trim();
  const relayUrl = options.relayUrl.trim();
  if (localDeviceId === "" || userId === "" || relayUrl === "") {
    throw new RemoteControlPromptError("configuration", REMOTE_PROMPT_CONFIG_MESSAGE, {
      stage: "prepare",
      causeCode: "invalid_configuration"
    });
  }

  const resolveToken = async (): Promise<string> => {
    try {
      return await resolveControlToken(options.token);
    } catch (error) {
      if (error instanceof RemoteControlPromptError) throw error;
      throw new RemoteControlPromptError(
        "configuration",
        REMOTE_PROMPT_CONFIG_MESSAGE,
        { stage: "prepare", causeCode: causeCode(error) ?? "token_unavailable" }
      );
    }
  };

  let status = await safeStatus(options.port);
  const previous = portLifecycles.get(options.port);
  const sameConfig =
    previous !== undefined &&
    previous.userId === userId &&
    previous.relayUrl === relayUrl &&
    previous.deviceId === localDeviceId &&
    previous.proxyUrl === (options.proxyUrl ?? null);
  const statusMismatch =
    status !== null &&
    status.configured &&
    ((status.userId !== null && status.userId !== userId) ||
      (status.deviceId !== null && status.deviceId !== localDeviceId));
  const needsConfigure =
    status === null ||
    !status.configured ||
    statusMismatch ||
    (previous !== undefined && !sameConfig) ||
    (previous === undefined && !status.connected);
  const configureInput = (token: string): ControlConfigureInput => ({
    relayUrl,
    token,
    deviceId: localDeviceId,
    userId,
    ...(options.pushUrl === undefined ? {} : { pushUrl: options.pushUrl }),
    ...(options.proxyUrl === undefined ? {} : { proxyUrl: options.proxyUrl })
  });

  try {
    // Rust `control_identity` is rejected until `control_configure` ran. The
    // reverse is also true: re-configuring a connected port tears the relay
    // manager down, so only configure when the inputs actually changed.
    if (needsConfigure) {
      const token = await resolveToken();
      const configured = await options.port.configure(configureInput(token));
      if (isControlStatus(configured)) status = configured;
      portLifecycles.set(options.port, {
        userId,
        relayUrl,
        deviceId: localDeviceId,
        token: options.token,
        proxyUrl: options.proxyUrl ?? null
      });
    } else {
      // A function token source mints a fresh JWT each time it is read. Treat
      // its identity as the refresh trigger instead of the minted string, or
      // every prepare would look like rotation and restart the relay manager.
      const tokenSourceChanged = previous !== undefined && previous.token !== options.token;
      if (tokenSourceChanged) {
        const token = await resolveToken();
        if (typeof options.port.updateToken === "function") {
          await options.port.updateToken(token);
        } else {
          const configured = await options.port.configure(configureInput(token));
          if (isControlStatus(configured)) status = configured;
        }
      }
      portLifecycles.set(options.port, {
        userId,
        relayUrl,
        deviceId: localDeviceId,
        token: options.token,
        proxyUrl: options.proxyUrl ?? null
      });
    }
  } catch (error) {
    if (error instanceof RemoteControlPromptError) throw error;
    const classified = classifyFailure(error);
    throw new RemoteControlPromptError(classified.code, classified.message, {
      stage: "prepare",
      causeCode: causeCode(error)
    });
  }

  let publicKey: string;
  try {
    const identity = await options.port.identity();
    const parsed = parseControlKey(identity.publicKey);
    if (parsed === null) throw new Error("invalid_identity");
    publicKey = parsed;
  } catch (error) {
    throw new RemoteControlPromptError(
      "configuration",
      REMOTE_PROMPT_CONFIG_MESSAGE,
      { stage: "prepare", causeCode: causeCode(error) ?? "identity_unavailable" }
    );
  }

  if (options.publishOwnKey !== false) {
    await tryPublishOwnKey(options.evolu, localDeviceId, publicKey);
  }

  let peerKeys: readonly ControlPeerKey[];
  try {
    peerKeys = (await resolvePeerControlKeys(options.evolu)).filter(
      (key) => key.deviceId !== localDeviceId
    );
  } catch (error) {
    throw new RemoteControlPromptError(
      "configuration",
      REMOTE_PROMPT_CONFIG_MESSAGE,
      { stage: "prepare", causeCode: causeCode(error) ?? "peer_keys_unavailable" }
    );
  }

  try {
    await options.port.setPeerKeys(peerKeys);
    if (options.connect !== false) {
      const current = await safeStatus(options.port);
      if (current === null || !current.connected) {
        const connected = await options.port.connect();
        if (isControlStatus(connected)) status = connected;
        status = await waitForControlConnected(
          options.port,
          options.connectTimeoutMs ?? CONTROL_CONNECT_TIMEOUT_MS
        );
      } else {
        status = current;
      }
    } else {
      status = await safeStatus(options.port);
    }
  } catch (error) {
    if (error instanceof RemoteControlPromptError) throw error;
    const classified = classifyFailure(error);
    throw new RemoteControlPromptError(classified.code, classified.message, {
      stage: "prepare",
      causeCode: causeCode(error)
    });
  }

  return { publicKey, peerKeys, status };
}

/** Refreshes only the synced peer keys before a request, so new devices appear. */
export async function refreshRemotePeerKeys(options: {
  readonly port: ControlPort;
  readonly evolu: Pick<M1Evolu, "loadQuery">;
}): Promise<readonly ControlPeerKey[]> {
  const peerKeys = await resolvePeerControlKeys(options.evolu);
  await options.port.setPeerKeys(peerKeys);
  return peerKeys;
}

export interface RemotePromptTarget {
  /** Host device id that executes the session. */
  readonly deviceId: string;
  /** SSH alias nested under that desktop host, for SSH sessions. */
  readonly sshAlias?: string | null;
}

export interface RemotePromptInput {
  readonly port: ControlPort;
  readonly target: RemotePromptTarget;
  readonly conversationId: string;
  readonly text: string;
  /** Project folder picked locally; ignored for an SSH target. */
  readonly workspaceRoot?: string | null;
  readonly instructions?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  /** The controller's chosen approval mode for this conversation. */
  readonly permissionMode?: "ask" | "auto" | "full";
  /** The controller's chosen web search capability for this run. */
  readonly webSearchEnabled?: boolean;
  readonly timeoutMs?: number;
  /** Optional hook called before each request (for key refresh/logging). */
  readonly beforeRequest?: () => Promise<void> | void;
}

export interface RemotePromptResult {
  readonly started: true;
  readonly hostKind: "local" | "ssh";
  readonly hostAlias: string | null;
  readonly accepted: true;
}

function parseStartResult(raw: unknown): { hostKind: "local" | "ssh"; hostAlias: string | null } | null {
  if (!isRecord(raw)) return null;
  if (raw.started !== true) return null;
  const hostKind = raw.hostKind === "ssh" ? "ssh" : raw.hostKind === "local" ? "local" : null;
  if (hostKind === null) return null;
  const hostAlias =
    typeof raw.hostAlias === "string" && raw.hostAlias.trim() !== "" ? raw.hostAlias : null;
  return { hostKind, hostAlias };
}

function parsePromptResult(raw: unknown): boolean {
  return isRecord(raw) && raw.accepted === true;
}

/**
 * Sends one turn to another device: `session.start` then `session.prompt`.
 * Throws `RemoteControlPromptError` on any failure; never calls a local agent.
 */
export async function sendRemotePrompt(input: RemotePromptInput): Promise<RemotePromptResult> {
  const conversationId = input.conversationId.trim();
  const deviceId = input.target.deviceId.trim();
  if (conversationId === "" || deviceId === "" || input.text.trim() === "") {
    throw new RemoteControlPromptError("configuration", REMOTE_PROMPT_CONFIG_MESSAGE, {
      stage: "start",
      causeCode: "invalid_request"
    });
  }

  const sshAlias = input.target.sshAlias?.trim() ?? "";
  const startPayload: Record<string, unknown> = { conversationId };
  if (sshAlias !== "") {
    startPayload.sshAlias = sshAlias;
  }
  const workspaceRoot = input.workspaceRoot?.trim() ?? "";
  if (workspaceRoot !== "") startPayload.workspaceRoot = workspaceRoot;
  const instructions = input.instructions?.trim() ?? "";
  if (instructions !== "") startPayload.instructions = instructions;
  const model = input.model?.trim() ?? "";
  if (model !== "") startPayload.model = model;
  const reasoningEffort = input.reasoningEffort?.trim() ?? "";
  if (reasoningEffort !== "") startPayload.reasoningEffort = reasoningEffort;
  if (input.permissionMode !== undefined) startPayload.permissionMode = input.permissionMode;
  if (input.webSearchEnabled !== undefined) {
    startPayload.webSearchEnabled = input.webSearchEnabled;
  }

  let hostKind: "local" | "ssh";
  let hostAlias: string | null;
  try {
    await input.beforeRequest?.();
    const started = await input.port.request(
      deviceId,
      "session.start",
      startPayload,
      input.timeoutMs
    );
    const parsed = parseStartResult(started);
    if (parsed === null) {
      throw new RemoteControlPromptError("start_failed", REMOTE_PROMPT_START_FAILED_MESSAGE, {
        stage: "start",
        causeCode: "invalid_start_reply"
      });
    }
    hostKind = parsed.hostKind;
    hostAlias = parsed.hostAlias;
  } catch (error) {
    if (error instanceof RemoteControlPromptError) throw error;
    const classified = classifyFailure(error);
    // Preserve timeout/offline distinctions while naming the failed stage.
    const code: RemotePromptErrorCode =
      classified.message === REMOTE_PROMPT_START_FAILED_MESSAGE ? "start_failed" : classified.code;
    const message =
      code === "start_failed" ? REMOTE_PROMPT_START_FAILED_MESSAGE : classified.message;
    throw new RemoteControlPromptError(code, message, {
      stage: "start",
      causeCode: causeCode(error)
    });
  }

  try {
    const accepted = await input.port.request(
      deviceId,
      "session.prompt",
      { conversationId, text: input.text },
      input.timeoutMs
    );
    if (!parsePromptResult(accepted)) {
      throw new RemoteControlPromptError("prompt_failed", REMOTE_PROMPT_FAILED_MESSAGE, {
        stage: "prompt",
        causeCode: "prompt_not_accepted"
      });
    }
  } catch (error) {
    if (error instanceof RemoteControlPromptError) throw error;
    const classified = classifyFailure(error);
    throw new RemoteControlPromptError(classified.code, classified.message, {
      stage: "prompt",
      causeCode: causeCode(error)
    });
  }

  return { started: true, hostKind, hostAlias, accepted: true };
}

/**
 * Convenience composition used by tests and future shells: prepare the port
 * from Evolu state, then send the remote prompt.
 */
export async function prepareAndSendRemotePrompt(
  options: PrepareRemoteControlOptions &
    Omit<RemotePromptInput, "port" | "beforeRequest"> & { readonly configureIfReady?: boolean }
): Promise<{ readonly prepared: PreparedRemoteControl; readonly result: RemotePromptResult }> {
  const prepared = await prepareRemoteControl(options);
  const result = await sendRemotePrompt({
    port: options.port,
    target: options.target,
    conversationId: options.conversationId,
    text: options.text,
    ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot }),
    ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: options.reasoningEffort }),
    ...(options.permissionMode === undefined
      ? {}
      : { permissionMode: options.permissionMode }),
    ...(options.webSearchEnabled === undefined
      ? {}
      : { webSearchEnabled: options.webSearchEnabled }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    beforeRequest: async () => {
      await refreshRemotePeerKeys({ port: options.port, evolu: options.evolu });
    }
  });
  return { prepared, result };
}
